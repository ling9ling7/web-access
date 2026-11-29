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
 * Best-effort cross-process lock on the state file. A second process that
 * finds the lock waits (up to ~3s) and, if it is stale (holder died / too
 * old), takes it over. If it still cannot acquire it, it proceeds unlocked
 * rather than deadlock — for a local tool that is safer than hanging.
 *
 * Lock file carries { pid, at, token } in a single write, so it never sits
 * in an empty state long enough for a waiter to mistake init for a dead
 * holder. Release is fenced on the token: a holder whose lock was broken
 * over by a waiter cannot delete the lock a new holder has since taken.
 */
const _lockSAB = typeof SharedArrayBuffer !== "undefined" ? new Int32Array(new SharedArrayBuffer(4)) : null;
const syncSleep = (ms) => {
  if (_lockSAB) Atomics.wait(_lockSAB, 0, 0, ms);
};
const LOCK_WAIT_MS = 3000; // give up waiting after this (proceed unlocked rather than hang)
const LOCK_STALE_MS = 15000; // a lock whose meta is older than this was left by a dead holder
const LOCK_EMPTY_GRACE_MS = 2000; // an unreadable lock is only broken if it has persisted this long
const LOCK_RETRY_CODES = new Set(["EACCES", "EPERM", "EAGAIN", "EINTR", "EBUSY"]);

function acquireStateLock(file) {
  const lp = `${file}.lock`;
  const token = crypto.randomBytes(8).toString("hex");
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      // Create the lock and its meta in one call so the file never exists
      // empty in steady state.
      fs.writeFileSync(lp, JSON.stringify({ pid: process.pid, at: Date.now(), token }), { flag: "wx", mode: 0o600 });
      return { lp, token };
    } catch (err) {
      if (err.code !== "EEXIST") {
        // Transient failure (antivirus scan, busy file): back off briefly and
        // retry within the deadline instead of silently proceeding unlocked.
        if (!LOCK_RETRY_CODES.has(err.code) || Date.now() >= deadline) return null;
        syncSleep(20);
        continue;
      }
      let meta = null;
      let mtime = -1;
      try {
        mtime = fs.statSync(lp).mtimeMs;
        meta = JSON.parse(fs.readFileSync(lp, "utf-8"));
      } catch {}
      let stale;
      if (meta && Number.isFinite(Number(meta.at))) {
        stale = Date.now() - Number(meta.at) > LOCK_STALE_MS;
      } else {
        // Unreadable/empty lock: only break it if it has persisted — a fresh
        // one belongs to a holder that is still writing its meta.
        stale = mtime >= 0 && Date.now() - mtime > LOCK_EMPTY_GRACE_MS;
      }
      if (stale) {
        try {
          fs.unlinkSync(lp);
        } catch {}
        continue;
      }
      if (Date.now() >= deadline) return null;
      syncSleep(20);
    }
  }
}

function releaseStateLock(handle) {
  if (!handle) return;
  try {
    // Fenced release: only remove the lock we still hold.
    const meta = JSON.parse(fs.readFileSync(handle.lp, "utf-8"));
    if (meta && meta.token === handle.token) fs.unlinkSync(handle.lp);
  } catch {}
}

/** Atomically rewrite the state file under a cross-process lock; keeps other sections. */
function updateStateFile(mutate) {
  const file = stateFile();
  if (!file) return false;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch {}
  const lock = acquireStateLock(file);
  try {
    const data = readStateFile() || {};
    mutate(data);
    data.version = 1;
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch (err) {
    console.error(`[web-access] Could not save state to ${file}: ${err.message}`);
    return false;
  } finally {
    releaseStateLock(lock);
  }
}

function persist() {
  const file = stateFile();
  if (!file) return;
  const now = Date.now();
  const cooldowns = {};
  for (const [k, v] of _state) if (v.until > now) cooldowns[k] = v;
  if (updateStateFile((data) => (data.cooldowns = cooldowns))) {
    try {
      _loadedFrom = file;
      _loadedMtime = fs.statSync(file).mtimeMs;
    } catch {}
  }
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
  _state.set(fingerprint(provider, key), { until: now + ms, status, at: now, provider });
  persist();
}

function markSuccess(provider, key) {
  if (!key) return;
  sync();
  if (_state.delete(fingerprint(provider, key))) persist();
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
  persist();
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
};
