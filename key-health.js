/**
 * Key health tracker shared by the Exa and Tavily rotators.
 *
 * A key that gets rejected is put on cooldown so later requests skip it instead
 * of wasting a round-trip on a key that is known to be exhausted.
 *
 * Cooldowns are persisted to a small JSON state file so they survive server
 * restarts (MCP clients usually start a fresh server per session) and are
 * shared between concurrent sessions. The file never contains keys — only a
 * short SHA-256 fingerprint of each key.
 *
 * State file location (client-agnostic, works with any MCP client):
 *   1. WEB_ACCESS_STATE_FILE env
 *   2. next to the config file: <config dir>/web-access-state.json
 *      (default ~/.openclaude/web-access-state.json)
 * Set WEB_ACCESS_STATE_FILE=off (or "none") to keep cooldowns in memory only.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { configPath } = require("./config");

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

// HTTP status → how long to skip the key. Only statuses that are about the
// KEY belong here. 403 is deliberately absent: Tavily uses it for "URL not
// supported" and Exa for prohibited content / disabled features — rotating
// keys would not help and would wrongly bench a healthy key.
const COOLDOWNS = {
  429: 1 * MINUTE, // rate limited — short pause (or Retry-After, if longer)
  402: 24 * HOUR, // out of credits / budget exceeded (Exa)
  432: 24 * HOUR, // Tavily: key or plan credit limit exceeded
  433: 24 * HOUR, // Tavily: pay-as-you-go limit exceeded
  401: 6 * HOUR, // invalid key — retried later in case it was a transient auth issue
};
const MAX_RETRY_AFTER = 1 * HOUR;

let _state = new Map(); // fingerprint → { until, status, at, provider }
let _loadedFrom = null;
let _loadedMtime = -1;

function stateFile() {
  const env = (process.env.WEB_ACCESS_STATE_FILE || "").trim();
  if (/^(off|none|false|0)$/i.test(env)) return null;
  if (env) return env;
  return path.join(path.dirname(configPath()), "web-access-state.json");
}

function fingerprint(provider, key) {
  return `${provider}:${crypto.createHash("sha256").update(`${provider}:${key}`).digest("hex").slice(0, 16)}`;
}

/** (Re)load the state file when it changed on disk (another session may have written it). */
function sync() {
  const file = stateFile();
  if (!file) return;
  let mtime = -1;
  try {
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    if (_loadedFrom !== file) {
      _state = new Map();
      _loadedFrom = file;
      _loadedMtime = -1;
    }
    return;
  }
  if (_loadedFrom === file && _loadedMtime === mtime) return;
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf-8"));
    const now = Date.now();
    _state = new Map(
      Object.entries(data?.cooldowns || {}).filter(([, v]) => v && Number(v.until) > now)
    );
  } catch {
    _state = new Map();
  }
  _loadedFrom = file;
  _loadedMtime = mtime;
}

/** Read the whole state file (other sections such as "spend" included). */
function readStateFile() {
  const file = stateFile();
  if (!file) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8")) || {};
  } catch {
    return {};
  }
}

/**
 * Break policy for a held lock:
 *   - owner pid CONFIRMED GONE (ESRCH, reliable on Linux) → break after the
 *     ordinary stale window (15 s).
 *   - owner alive or unverifiable (Windows pid reuse, EPERM) → never break
 *     on ordinary staleness: a paused holder is not a dead one. Only the
 *     absolute cap (10 min) bounds the wait, and even that break is safe
 *     because of the fence protocol below.
 *   - unreadable lock meta → break only after the corrupt window (30 s; a
 *     real holder writes the lock file in microseconds).
 *
 * Fence protocol (what makes ANY break safe): the state file carries a
 * monotonic fenceSeq. Every acquisition READS the current value under the
 * lock it just took; a commit advances the fence by one and is accepted
 * only while no commit has advanced it past the value seen at acquisition —
 * so a broken-over old holder that later resumes finds the fence superseded
 * and its commit is refused (fence violation), not silently clobbering the
 * new owner's data.
 *
 * WEB_ACCESS_LOCK_WAIT_MS / _STALE_MS / _ABS_STALE_MS / _CORRUPT_MS
 * override the limits (used by tests to exercise the paths without waiting).
 */
class StateLockError extends Error {
  constructor(message, { cause, retryable = true } = {}) {
    super(message);
    this.name = "StateLockError";
    this.retryable = retryable;
    if (cause) this.cause = cause;
  }
}
const _lockSAB = typeof SharedArrayBuffer !== "undefined" ? new Int32Array(new SharedArrayBuffer(4)) : null;
const syncSleep = (ms) => {
  if (_lockSAB) Atomics.wait(_lockSAB, 0, 0, ms);
};
const LOCK_RETRY_CODES = new Set(["EACCES", "EPERM", "EAGAIN", "EINTR", "EBUSY"]);
const envMs = (k, d) => {
  const n = Number(process.env[k]);
  return Number.isFinite(n) && n > 0 ? n : d;
};

/** Is a process with this pid running right now? (ESRCH = gone; EPERM counts as alive.) */
function pidAlive(pid) {
  const p = Number(pid);
  if (!Number.isFinite(p) || p <= 0) return false;
  try {
    process.kill(p, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

function acquireStateLock(file) {
  const lp = `${file}.lock`;
  const token = crypto.randomBytes(8).toString("hex");
  const waitMs = envMs("WEB_ACCESS_LOCK_WAIT_MS", 3000);
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      // Create the lock, then READ the state file's fence number under the
      // lock we now hold (read-only: the fence is advanced by COMMITS, not
      // by acquisitions — bumping it here would let a later acquirer's
      // fence supersede an earlier acquirer's not-yet-committed write and
      // make the commit guard falsely refuse it).
      fs.writeFileSync(lp, JSON.stringify({ pid: process.pid, at: Date.now(), token }), { flag: "wx", mode: 0o600 });
      sweepStaleLockFiles(file);
      let fence = 0;
      for (;;) {
        try {
          fence = Number(normalizeState(JSON.parse(fs.readFileSync(file, "utf-8"))).fenceSeq) || 0;
          break;
        } catch (e) {
          if (e.code === "ENOENT" || e instanceof SyntaxError) {
            fence = 0; // no file / corrupt: the commit path quarantines & rewrites
            break;
          }
          // transient I/O (sharing violation, AV lock): retry in place —
          // never re-enter the loop, which would spin on OUR OWN lock
          if (!LOCK_RETRY_CODES.has(e.code) || Date.now() >= deadline) {
            throw new StateLockError(`fence read failed for ${file}: ${e.code || "?"} ${e.message}`, { cause: e });
          }
          syncSleep(20);
        }
      }
      // Record the fence in the lock meta (best effort; the stale check
      // only needs pid/at, which are already in the file).
      try {
        fs.writeFileSync(lp, JSON.stringify({ pid: process.pid, at: Date.now(), token, fence }), { mode: 0o600 });
      } catch {}
      return { lp, token, fence };
    } catch (err) {
      if (err.code !== "EEXIST") {
        // Transient failure (antivirus scan, busy file): back off and retry
        // within the deadline. Anything else is reported as an error — the
        // caller must not proceed without the lock.
        if (LOCK_RETRY_CODES.has(err.code) && Date.now() < deadline) {
          syncSleep(20);
          continue;
        }
        throw new StateLockError(`cannot create state lock ${lp}: ${err.code || "?"} ${err.message}`, { cause: err });
      }
      let meta = null;
      let mtime = -1;
      try {
        mtime = fs.statSync(lp).mtimeMs;
        meta = JSON.parse(fs.readFileSync(lp, "utf-8"));
      } catch {}
      const now = Date.now();
      let stale;
      if (meta && Number.isFinite(Number(meta.at))) {
        const age = now - Number(meta.at);
        const staleMs = envMs("WEB_ACCESS_LOCK_STALE_MS", 15000);
        const absMs = envMs("WEB_ACCESS_LOCK_ABS_STALE_MS", 10 * 60 * 1000);
        // Confirmed-gone owner → break after the ordinary window. Everyone
        // else (live, pid-reused, unverifiable) → only the absolute safety
        // valve; a break over a live holder is safe because the fence
        // sequence refuses the old holder's late writes.
        const ownerGone = meta.pid !== undefined && meta.pid !== null && !pidAlive(meta.pid);
        stale = (ownerGone && age > staleMs) || age > absMs;
      } else {
        // Unreadable meta: unknown owner → conservative, break only after the
        // corrupt window (a real holder writes the lock file in microseconds).
        stale = mtime >= 0 && now - mtime > envMs("WEB_ACCESS_LOCK_CORRUPT_MS", 30 * 1000);
      }
      if (stale) {
        // Atomic break: only one waiter can rename the stale lock; everyone
        // else sees ENOENT and simply waits for the fresh one.
        try {
          fs.renameSync(lp, `${lp}.stale-${token}`);
        } catch (e2) {
          if (e2.code !== "ENOENT") {
            try {
              fs.unlinkSync(lp); // last resort on platforms where rename is refused
            } catch {}
          }
        }
        continue;
      }
      if (now >= deadline) {
        throw new StateLockError(`state lock ${lp} still held after ${waitMs}ms (owner pid ${meta?.pid ?? "?"}${pidAlive(meta?.pid) ? " is alive" : ""})`);
      }
      syncSleep(20);
    }
  }
}

function sweepStaleLockFiles(file) {
  // Best-effort, as the current lock holder: drop sidecars from old breaks.
  try {
    const dir = path.dirname(file);
    const prefix = `${path.basename(file)}.stale-`;
    const now = Date.now();
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(prefix)) continue;
      const p = path.join(dir, name);
      try {
        if (now - fs.statSync(p).mtimeMs > 30 * 60 * 1000) fs.unlinkSync(p);
      } catch {}
    }
  } catch {}
}

function releaseStateLock(handle) {
  if (!handle) return;
  try {
    // Fenced release: only remove the lock we still hold.
    const meta = JSON.parse(fs.readFileSync(handle.lp, "utf-8"));
    if (meta && meta.token === handle.token) fs.unlinkSync(handle.lp);
  } catch {}
}

/**
 * Run fn (a single state-file rewrite) with finite retries on retryable
 * lock errors; persistent lock/write failures are logged, not thrown — the
 * callers here are fire-and-forget bookkeeping, never the request path.
 */
function withLockRetries(fn, { retries = 3, label = "state update" } = {}) {
  for (let i = 0; ; i++) {
    try {
      return fn();
    } catch (e) {
      if (e instanceof StateLockError && e.retryable !== false && i < retries) {
        syncSleep(40 * (i + 1));
        continue;
      }
      console.error(`[web-access] ${label}: ${e.message}`);
      return false;
    }
  }
}

const STATE_VERSION = 2;
let _tmpSeq = 0;

/** Atomic, durable rewrite of the state file under the cross-process lock. */
function writeStateFileLocked(file, data) {
  const tmp = `${file}.${process.pid}.${++_tmpSeq}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, "w", 0o600);
    fs.writeSync(fd, JSON.stringify(data, null, 2));
    fs.fsyncSync(fd); // durable before the rename makes it visible
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw new Error(`could not save state ${file}: ${err.code || "?"} ${err.message}`);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
  // On Windows the rename can hit a sharing violation while another process
  // momentarily holds the target open (synchronous reads finish in
  // microseconds, but antivirus scans widen the window). Bounded retry:
  // we hold the lock, so no competing WRITER can exist — only readers.
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      if (!LOCK_RETRY_CODES.has(err.code) || Date.now() >= deadline) {
        try {
          fs.unlinkSync(tmp);
        } catch {}
        throw new Error(`could not save state ${file}: ${err.code || "?"} ${err.message}`);
      }
      syncSleep(25);
    }
  }
}

/** Normalize loaded state (old files / v1 without the new sections). */
function normalizeState(raw) {
  const d = raw && typeof raw === "object" ? raw : {};
  if (!d.cooldowns || typeof d.cooldowns !== "object") d.cooldowns = {};
  if (!d.spend || typeof d.spend !== "object") d.spend = {};
  if (!d.reservations || typeof d.reservations !== "object") d.reservations = {};
  if (!Array.isArray(d.settled)) d.settled = [];
  if (!Number.isInteger(d.fenceSeq) || d.fenceSeq < 0) d.fenceSeq = 0;
  return d;
}

/** Rewrite the state file under the lock; quarantine a corrupt file instead of clobbering it. */
function updateStateFile(mutate) {
  const file = stateFile();
  if (!file) return false; // state file disabled (memory-only mode)
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch {}
  const lock = acquireStateLock(file); // throws StateLockError — no lock, no write
  try {
    let data = normalizeState(null);
    let raw = "";
    try {
      raw = fs.readFileSync(file, "utf-8");
    } catch (e) {
      if (e.code !== "ENOENT") {
        // transient I/O on the read: retry the whole operation, never treat
        // a busy file as empty
        throw new StateLockError(`state read failed for ${file}: ${e.code || "?"} ${e.message}`, { cause: e });
      }
    }
    if (raw.trim()) {
      try {
        data = normalizeState(JSON.parse(raw));
      } catch (e) {
        const q = `${file}.corrupt-${Date.now()}`;
        try {
          fs.renameSync(file, q);
          console.error(`[web-access] state file ${file} is corrupt (${e.message}); quarantined to ${q}`);
        } catch {
          try {
            fs.unlinkSync(file);
          } catch {}
        }
        data = normalizeState(null);
      }
    }
    mutate(data);
    data.version = STATE_VERSION;
    // Commit guard: re-read the on-disk fence. It must not have advanced
    // past the one observed at acquisition — if it did, our lock was
    // broken over and a new owner already committed; refuse to clobber.
    let diskFence = 0;
    try {
      diskFence = Number(normalizeState(JSON.parse(fs.readFileSync(file, "utf-8"))).fenceSeq) || 0;
    } catch (e) {
      if (e instanceof SyntaxError) diskFence = 0; // corrupt (will be quarantined below on re-read)
      else if (e.code !== "ENOENT" && LOCK_RETRY_CODES.has(e.code)) {
        throw new StateLockError(`fence verify read failed for ${file}: ${e.code || "?"} ${e.message}`, { cause: e });
      }
      // ENOENT: no commit happened since we read the fence — safe
    }
    if (diskFence > lock.fence) {
      throw new StateLockError(
        `fence violation on ${file}: my fence ${lock.fence} was claimed past (disk is at ${diskFence}) — ownership was taken over, commit refused`
      );
    }
    data.fenceSeq = lock.fence + 1; // advance the fence with the commit
    writeStateFileLocked(file, data);
    return true;
  } catch (err) {
    // Only filesystem I/O failures (they carry an err.code) are logged and
    // swallowed: the remaining callers are fire-and-forget bookkeeping.
    // Everything else propagates — a fence violation, a caller-side error
    // thrown inside mutate (e.g. BudgetError), or a failed final write
    // must never look like a success.
    if (err instanceof StateLockError || err.code === undefined) throw err;
    console.error(`[web-access] Could not save state: ${err.message}`);
    return false;
  } finally {
    releaseStateLock(lock);
  }
}

// ── Cooldowns (targeted cross-process merges — never a whole-map overwrite) ──

/** Upsert or remove ONE fingerprint; other processes' entries survive. */
function mutateCooldowns(data, fp, value) {
  const now = Date.now();
  const cds = data.cooldowns;
  for (const k of Object.keys(cds)) {
    if (!cds[k] || Number(cds[k].until) <= now) delete cds[k]; // drop only what already expired
  }
  if (value === null) delete cds[fp];
  else cds[fp] = value;
}

function refreshMemory() {
  // Reload the FULL on-disk cooldown map (not just the mtime stamp): after a
  // write we must see our own entry AND every entry another process wrote
  // — the disk is the shared source of truth, the memory map is a cache.
  sync();
}

function persistCooldownSet(fp, entry) {
  if (!stateFile()) return true;
  const ok = withLockRetries(() => updateStateFile((data) => mutateCooldowns(data, fp, entry)), { label: "cooldown update" });
  if (ok) refreshMemory();
  return ok;
}

function persistCooldownRemove(fp) {
  if (!stateFile()) return true;
  const ok = withLockRetries(() => updateStateFile((data) => mutateCooldowns(data, fp, null)), { label: "cooldown removal" });
  if (ok) refreshMemory();
  return ok;
}

function persistCooldownsReset() {
  if (!stateFile()) return true;
  const ok = withLockRetries(() =>
    updateStateFile((data) => {
      data.cooldowns = {};
    })
  );
  if (ok) refreshMemory();
  return ok;
}

function shouldRotate(status) {
  return Object.prototype.hasOwnProperty.call(COOLDOWNS, status);
}

/**
 * Put a key on cooldown. For 429, a Retry-After header (seconds or HTTP date)
 * extends the default pause, capped at 1 hour.
 */
function markFailure(provider, key, status, { retryAfter } = {}) {
  if (!key || !shouldRotate(status)) return;
  sync();
  const now = Date.now();
  let ms = COOLDOWNS[status];
  if (status === 429 && retryAfter) {
    const secs = Number(retryAfter);
    const ra = Number.isFinite(secs) ? secs * 1000 : Date.parse(retryAfter) - now;
    if (ra > ms) ms = Math.min(ra, MAX_RETRY_AFTER);
  }
  const fp = fingerprint(provider, key);
  const entry = { until: now + ms, status, at: now, provider };
  _state.set(fp, entry);
  persistCooldownSet(fp, entry); // targeted: other processes' cooldowns survive
}

function markSuccess(provider, key) {
  if (!key) return;
  sync();
  const fp = fingerprint(provider, key);
  _state.delete(fp);
  persistCooldownRemove(fp); // targeted: removes only this fingerprint
}

function cooldownOf(provider, key) {
  sync();
  const id = fingerprint(provider, key);
  const s = _state.get(id);
  if (!s) return null;
  if (s.until <= Date.now()) {
    _state.delete(id);
    return null;
  }
  return s;
}

function isCooling(provider, key) {
  return cooldownOf(provider, key) !== null;
}

function maskKey(key) {
  if (!key) return "(keyless)";
  return key.length <= 12 ? `${key.slice(0, 3)}…` : `${key.slice(0, 8)}…${key.slice(-4)}`;
}

/** Status rows for the web_access_status tool. Never exposes full keys. */
function describeKeys(provider, keys) {
  return keys.map((k) => {
    const s = cooldownOf(provider, k);
    if (!s) return { key: maskKey(k), state: "ready" };
    const mins = Math.ceil((s.until - Date.now()) / MINUTE);
    return { key: maskKey(k), state: `cooling (HTTP ${s.status}, ${mins} min left)` };
  });
}

function reset() {
  _state = new Map();
  persistCooldownsReset(); // clears only the cooldowns section; spend/reservations survive
}

module.exports = {
  COOLDOWNS,
  shouldRotate,
  markFailure,
  markSuccess,
  isCooling,
  describeKeys,
  maskKey,
  reset,
  stateFile,
  readStateFile,
  updateStateFile,
  acquireStateLock,
  releaseStateLock,
  fingerprint,
  StateLockError,
};
