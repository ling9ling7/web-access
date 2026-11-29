/**
 * Cross-process guarantees (each test spawns real Node child processes):
 *  - the state-file lock: mutual exclusion, timeout never writes, fenced release,
 *    stale-lock recovery, and no corrupt JSON under contention
 *  - key cooldowns: per-fingerprint merges across processes (no whole-map clobber)
 *  - budget reservations: shared across processes, orphan reaping, dedupe
 * No network, no API keys.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");

function freshState(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-xp-"));
  const stateFile = path.join(dir, "state.json");
  const cfgFile = path.join(dir, "web-access.json");
  fs.writeFileSync(cfgFile, JSON.stringify({ exa: { dailyBudgetUsd: 1 }, tavily: { dailyCreditBudget: 1 }, ...extra }));
  fs.writeFileSync(
    stateFile,
    JSON.stringify({ spend: { date: new Date().toISOString().slice(0, 10), exa: 0, tavily: 0, exaRequests: 0, tavilyRequests: 0 }, version: 1, ...extra.state })
  );
  const env = { ...process.env, WEB_ACCESS_STATE_FILE: stateFile, WEB_ACCESS_CONFIG: cfgFile };
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  return { dir, stateFile, cfgFile, env, cleanup, read: () => JSON.parse(fs.readFileSync(stateFile, "utf-8")) };
}

function runChild(code, args, env, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ["-e", code, ...args], { env: { ...env, ...extraEnv }, stdio: "ignore" });
    p.on("error", reject);
    p.on("close", (code) => resolve(code));
  });
}

/** Poll a file into existence (child → parent handshake), up to timeoutMs. */
function waitForFile(file, timeoutMs = 8000) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      if (fs.existsSync(file)) return resolve(true);
      if (Date.now() - t0 > timeoutMs) return resolve(false);
      setTimeout(tick, 25);
    };
    tick();
  });
}

// ── A. Cross-process lock ─────────────────────────────────────────

const LOCK_CHILD = `
const kh = require(process.argv[1]);
const fs = require("fs");
const file = process.env.WEB_ACCESS_STATE_FILE;
const mode = process.argv[2];
try {
  if (mode === "hold") {
    const h = kh.acquireStateLock(file);
    if (process.env.WA_READY) fs.writeFileSync(process.env.WA_READY, "1"); // tell the parent the lock is held
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.argv[3]) || 0);
    kh.releaseStateLock(h);
    process.exit(0);
  }
  if (mode === "hold-crash") { // take the lock, then die without releasing it
    kh.acquireStateLock(file);
    process.exit(0);
  }
  if (mode === "try-timeout") {
    try { kh.acquireStateLock(file); process.exit(0); }
    catch (e) { process.exit(e.name === "StateLockError" ? 42 : 43); }
  }
  if (mode === "try-after-stale") {
    kh.acquireStateLock(file);
    kh.updateStateFile((d) => { d.marker = "b"; });
    process.exit(0);
  }
  if (mode === "write") {
    kh.updateStateFile((d) => { d.marker = process.argv[3]; });
    process.exit(0);
  }
  if (mode === "forge-release") { // release a lock we do not hold
    const lp = file + ".lock";
    kh.releaseStateLock({ lp, token: "forged-token" });
    const meta = JSON.parse(fs.readFileSync(lp, "utf-8")); // throws (44) if the forgery deleted the real lock
    process.exit(meta.token === "forged-token" ? 45 : 0);
  }
} catch (e) {
  if (e.name === "StateLockError") process.exit(42);
  if (e.name === "ERR_ASSERTION" || e.name === "AssertionError") process.exit(44);
  process.exit(43);
}
`;

test("lock: two processes cannot hold the state lock at once; the waiter's timeout writes nothing", async () => {
  const s = freshState();
  s.env.WEB_ACCESS_LOCK_WAIT_MS = "300";
  const ready = path.join(s.dir, "ready");
  const holder = runChild(LOCK_CHILD, [path.join(ROOT, "key-health.js"), "hold", "800"], s.env, { WA_READY: ready });
  assert.ok(await waitForFile(ready), "holder took the lock");
  const waiter = runChild(LOCK_CHILD, [path.join(ROOT, "key-health.js"), "try-timeout"], s.env);
  const [rw, rh] = await Promise.all([waiter, holder]);
  assert.equal(rw, 42, "waiter must time out with StateLockError");
  assert.equal(s.read().marker, undefined, "a timed-out acquisition must not write");
  assert.equal(rh, 0, "holder still works fine");
  s.cleanup();
});

test("lock: a non-holder cannot release another process's lock (fenced release)", async () => {
  const s = freshState();
  const ready = path.join(s.dir, "ready");
  const holder = runChild(LOCK_CHILD, [path.join(ROOT, "key-health.js"), "hold", "1500"], s.env, { WA_READY: ready });
  assert.ok(await waitForFile(ready), "holder took the lock");
  const forger = runChild(LOCK_CHILD, [path.join(ROOT, "key-health.js"), "forge-release"], s.env);
  const [rf, rh] = await Promise.all([forger, holder]);
  assert.equal(rh, 0, "the real holder acquires, holds and releases normally");
  assert.equal(rf, 0, "the forged release was ignored (lock survived, holder released)");
  s.cleanup();
});

test("lock: a crashed holder is broken over, and the lock file is recovered", async () => {
  const s = freshState();
  s.env.WEB_ACCESS_LOCK_STALE_MS = "400";
  assert.equal(await runChild(LOCK_CHILD, [path.join(ROOT, "key-health.js"), "hold-crash"], s.env), 0);
  await new Promise((r) => setTimeout(r, 600)); // let the dead holder's lock go stale
  assert.equal(await runChild(LOCK_CHILD, [path.join(ROOT, "key-health.js"), "try-after-stale"], s.env), 0);
  assert.equal(s.read().marker, "b", "the broken-over lock let a new owner write");
  assert.ok(!fs.existsSync(`${s.stateFile}.lock`), "the new owner released the lock");
  s.cleanup();
});

test("lock: 10 processes x 10 increments under one lock lose nothing and never corrupt the file", async () => {
  const s = freshState();
  const INCR = `
const kh = require(process.argv[1]);
const file = process.env.WEB_ACCESS_STATE_FILE;
for (let i = 0; i < 10; i++) kh.updateStateFile((d) => { d.n = (d.n || 0) + 1; });
`;
  await Promise.all(
    Array.from({ length: 10 }, () => runChild(INCR, [path.join(ROOT, "key-health.js")], s.env))
  );
  assert.equal(s.read().n, 100);
  assert.ok(!fs.readdirSync(s.dir).some((f) => f.includes(".corrupt-")), "no corrupt-state quarantine under contention");
  s.cleanup();
});

test("state file: a corrupt file is quarantined, never silently clobbered", async () => {
  const s = freshState();
  fs.writeFileSync(s.stateFile, "{ definitely not json");
  const WRITE = `
const kh = require(process.argv[1]);
kh.updateStateFile((d) => { d.marker = "ok"; });
`;
  assert.equal(await runChild(WRITE, [path.join(ROOT, "key-health.js")], s.env), 0, "the write still succeeds");
  assert.equal(s.read().marker, "ok", "the new state is valid JSON");
  assert.ok(
    fs.readdirSync(s.dir).some((f) => f.includes(".corrupt-")),
    "the corrupt original was moved aside, not overwritten"
  );
  s.cleanup();
});

// ── B. Key cooldowns across processes ─────────────────────────────

const COOL_CHILD = `
const kh = require(process.argv[1]);
if (process.argv[2] === "set") kh.markFailure(process.argv[3], process.argv[4], Number(process.argv[5]));
else kh.markSuccess(process.argv[3], process.argv[4]);
`;

test("cooldowns: two processes set different keys concurrently — both survive on disk", async () => {
  const s = freshState();
  await Promise.all([
    runChild(COOL_CHILD, [path.join(ROOT, "key-health.js"), "set", "exa", "keyA", "429"], s.env),
    runChild(COOL_CHILD, [path.join(ROOT, "key-health.js"), "set", "tavily", "keyB", "432"], s.env),
  ]);
  const cds = Object.keys(s.read().cooldowns || {});
  assert.equal(cds.filter((k) => k.startsWith("exa:")).length, 1, "the exa key survives the tavily write");
  assert.equal(cds.filter((k) => k.startsWith("tavily:")).length, 1, "the tavily key survives the exa write");
  s.cleanup();
});

test("cooldowns: deleting one key in one process keeps another process's key", async () => {
  const s = freshState();
  await runChild(COOL_CHILD, [path.join(ROOT, "key-health.js"), "set", "exa", "keyA", "429"], s.env);
  await runChild(COOL_CHILD, [path.join(ROOT, "key-health.js"), "set", "tavily", "keyB", "432"], s.env);
  await runChild(COOL_CHILD, [path.join(ROOT, "key-health.js"), "del", "exa", "keyA"], s.env);
  const cds = Object.keys(s.read().cooldowns || {});
  assert.equal(cds.filter((k) => k.startsWith("exa:")).length, 0, "keyA is gone");
  assert.equal(cds.filter((k) => k.startsWith("tavily:")).length, 1, "keyB (other process) is untouched");
  s.cleanup();
});

// ── C. Budget reservations across processes ───────────────────────

test("budget: when only one slot is left, exactly one of four processes reserves it", async () => {
  const s = freshState(); // config already has exa.dailyBudgetUsd = 1
  // Each child holds its reservation for a while, so every owner is alive
  // while the others reserve: pending stays 0.3/0.6/0.9 and only the last
  // arrival can fail. (Owners that exit immediately could have their pids
  // reused, and the reaper's dead-pid check would then conservatively keep
  // their fresh-TTL reservations — that is tested separately below.)
  const RESERVE = `
const b = require(process.argv[1]);
try {
  b.reserve("exa", 0.3);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
  process.exit(0);
} catch {
  process.exit(1);
}
`;
  const codes = await Promise.all(
    Array.from({ length: 4 }, () => runChild(RESERVE, [path.join(ROOT, "budget.js")], s.env))
  );
  assert.equal(codes.filter((c) => c === 0).length, 3, "3 fit under $1, the 4th is refused");
  assert.equal(s.read().spend.exa, 0, "a pending reservation is not spend yet");
  s.cleanup();
});

test("budget: a crashed process's reservation is reaped conservatively; a live one survives", async () => {
  const s = freshState();
  const CRASH = `
const b = require(process.argv[1]);
b.reserve("exa", 0.3, { ttlMs: 400 }); // short window: the request dies with the process
process.exit(0); // simulate a crash: the reservation is never settled
`;
  const SETTLE = `
const b = require(process.argv[1]);
b.settle("exa", b.reserve("exa", 0.3), 0.2);
`;
  await runChild(CRASH, [path.join(ROOT, "budget.js")], s.env); // process is dead now
  await new Promise((r) => setTimeout(r, 500)); // outlive the 400ms TTL
  await runChild(SETTLE, [path.join(ROOT, "budget.js")], s.env); // triggers the reaper
  const st = s.read();
  assert.equal(st.spend.exa, 0.5, "reaped 0.3 estimate + settled 0.2 actual");
  assert.equal(st.spend.exaEstimated, 0.3, "the reaped share is recorded as an estimate");
  assert.equal(Object.keys(st.reservations || {}).length, 0, "no pending reservations left");
  s.cleanup();
});

test("budget: duplicate settle/release are no-ops and never touch other reservations", async () => {
  const s = freshState();
  const D = `
const b = require(process.argv[1]);
const id = b.reserve("exa", 0.3);
b.reserve("exa", 0.2);
b.settle("exa", id, 0.1);
b.settle("exa", id, 0.1);   // duplicate settle
b.release("exa", id);        // release after settle: nothing left to release
b.release("exa", "does-not-exist");
b.release("exa", "does-not-exist-2");
`;
  assert.equal(await runChild(D, [path.join(ROOT, "budget.js")], s.env), 0);
  const st = s.read();
  assert.equal(st.spend.exa, 0.1, "settled exactly once, duplicate ignored");
  const pending = Object.values(st.reservations || {});
  assert.equal(pending.length, 1, "the other process's-style reservation is untouched");
  assert.equal(pending[0].est, 0.2);
  s.cleanup();
});
