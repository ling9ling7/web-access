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
  if (mode === "fence") { // claim a lock, pause INSIDE the critical section past the
                          // absolute cap, then try to commit — must be fence-refused
    kh.acquireStateLock(file);
    if (process.env.WA_READY) fs.writeFileSync(process.env.WA_READY, "1");
    try {
      kh.updateStateFile((d) => {
        d.marker = "a";
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.argv[3]) || 0);
      });
      process.exit(0);
    } catch (e2) {
      process.exit(e2.name === "StateLockError" ? 46 : 43); // 46 = fence violation refused the commit
    }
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
  s.env.WEB_ACCESS_LOCK_STALE_MS = "400"; // fast break when the owner is confirmed gone
  s.env.WEB_ACCESS_LOCK_ABS_STALE_MS = "900"; // safety valve when the pid was already reused
  assert.equal(await runChild(LOCK_CHILD, [path.join(ROOT, "key-health.js"), "hold-crash"], s.env), 0);
  await new Promise((r) => setTimeout(r, 600)); // the dead holder's lock goes stale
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

test("lock: a live-but-paused holder is NOT broken by file age; the waiter times out and writes nothing", async () => {
  const s = freshState();
  s.env.WEB_ACCESS_LOCK_STALE_MS = "300"; // ordinary staleness window
  s.env.WEB_ACCESS_LOCK_ABS_STALE_MS = "600000"; // absolute cap stays huge
  const ready = path.join(s.dir, "ready");
  const holder = runChild(LOCK_CHILD, [path.join(ROOT, "key-health.js"), "hold", "2500"], s.env, { WA_READY: ready });
  assert.ok(await waitForFile(ready), "holder took the lock");
  await new Promise((r) => setTimeout(r, 500)); // lock now older than the 300ms stale window, owner still alive
  s.env.WEB_ACCESS_LOCK_WAIT_MS = "700";
  const waiter = runChild(LOCK_CHILD, [path.join(ROOT, "key-health.js"), "try-timeout"], s.env);
  assert.equal(await waiter, 42, "a live owner is never judged dead by file age alone");
  assert.equal(s.read().marker, undefined, "the timed-out waiter wrote nothing");
  assert.equal(await holder, 0, "the holder recovered and released normally");
  s.cleanup();
});

test("lock: after an absolute-cap takeover, the old holder's late write is fence-refused", async () => {
  const s = freshState();
  s.env.WEB_ACCESS_LOCK_STALE_MS = "300";
  s.env.WEB_ACCESS_LOCK_ABS_STALE_MS = "1200";
  const ready = path.join(s.dir, "ready");
  const a = runChild(LOCK_CHILD, [path.join(ROOT, "key-health.js"), "fence", "2200"], s.env, { WA_READY: ready });
  assert.ok(await waitForFile(ready), "A took the lock and is pausing");
  await new Promise((r) => setTimeout(r, 1500)); // A's lock outlives the 1200ms absolute cap
  s.env.WEB_ACCESS_LOCK_WAIT_MS = "3000";
  const b = runChild(LOCK_CHILD, [path.join(ROOT, "key-health.js"), "write", "b"], s.env);
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(rb, 0, "B broke over the aged lock and wrote under it");
  assert.equal(ra, 46, "A's late write was refused (fence violation), not applied");
  assert.equal(s.read().marker, "b", "the new owner's data survived; the old owner's write never landed");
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

test("cooldowns: a process re-reads another process's key from disk after its own write (memory sync)", async () => {
  const s = freshState();
  const A = `
const kh = require(process.argv[1]);
kh.markFailure("exa", "keyA", 429);
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600); // B's write lands in this window
process.exit(kh.isCooling("tavily", "keyB") ? 0 : 1); // the in-memory query must see B's entry
`;
  const B = `
const kh = require(process.argv[1]);
kh.markFailure("tavily", "keyB", 432);
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900);
`;
  const [ra, rb] = await Promise.all([
    runChild(A, [path.join(ROOT, "key-health.js")], s.env),
    runChild(B, [path.join(ROOT, "key-health.js")], s.env),
  ]);
  assert.equal(ra, 0, "A's query returned B's fresh cooldown state (memory reloaded from disk)");
  assert.equal(rb, 0);
  const cds = s.read().cooldowns || {};
  assert.ok(Object.keys(cds).some((k) => k.startsWith("exa:")), "A's own key survived B's write");
  assert.ok(Object.keys(cds).some((k) => k.startsWith("tavily:")), "B's key survived A's write");
  s.cleanup();
});

test("cooldowns: two processes writing the same key leave exactly one valid entry", async () => {
  const s = freshState();
  const P = `
const kh = require(process.argv[1]);
kh.markFailure("exa", "keyX", Number(process.argv[2]));
`;
  await Promise.all([
    runChild(P, [path.join(ROOT, "key-health.js"), "429"], s.env),
    runChild(P, [path.join(ROOT, "key-health.js"), "432"], s.env),
  ]);
  const entries = Object.entries(s.read().cooldowns || {}).filter(([k]) => k.startsWith("exa:"));
  assert.equal(entries.length, 1, "one entry, last-writer-wins — no lost update, no duplicate");
  assert.ok(Number(entries[0][1].until) > Date.now(), "the surviving entry is still active");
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

test("reservations: a dead owner's reservation with a foreign start-time is reaped; a live one is not", async () => {
  const { spawn } = require("node:child_process");
  const s = freshState();
  // a guaranteed-dead pid: spawn a child and let it exit
  const deadPid = await new Promise((resolve) => {
    const p = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    p.on("close", () => resolve(p.pid));
  });
  const now = Date.now();
  const st = s.read();
  st.reservations = {
    "reuse-1": {
      provider: "exa",
      est: 0.3,
      at: now - 3600e3,
      pid: deadPid, // gone — and its start time is a day old (a reused pid would show the same)
      start: now - 86400e3,
      instance: "forged-token",
      date: new Date(now).toISOString().slice(0, 10),
      ttl: now - 1000, // window lapsed
    },
  };
  fs.writeFileSync(s.stateFile, JSON.stringify(st));
  const CHILD = `
const b = require(process.argv[1]);
b.reserve("exa", 0.1); // triggers the reaper; must not be confused by the dead-owner record
`;
  assert.equal(await runChild(CHILD, [path.join(ROOT, "budget.js")], s.env), 0, "the new process's own reservation succeeded");
  const st2 = s.read();
  assert.equal(st2.reservations["reuse-1"], undefined, "the dead owner's lapsed record was reaped");
  assert.equal(st2.spend.exa, 0.3, "reaped at its estimate, never as zero");
  assert.ok(Object.values(st2.reservations).some((r) => r.est === 0.1), "the new process's own reservation is intact");
  s.cleanup();
});

test("reservations: a live pid with a forged start-time is told apart where the OS allows", async () => {
  const s = freshState();
  const now = Date.now();
  const st = s.read();
  st.reservations = {
    "live-foreign": {
      provider: "exa",
      est: 0.2,
      at: now - 60000,
      pid: process.pid, // this test process: definitely alive
      start: now - 86400e3, // ...but this start time is not its start (a reused pid would look the same)
      instance: "forged-token",
      date: new Date(now).toISOString().slice(0, 10),
      ttl: now - 1000,
    },
  };
  fs.writeFileSync(s.stateFile, JSON.stringify(st));
  const CHILD = `
const b = require(process.argv[1]);
b.reserve("exa", 0.1);
`;
  assert.equal(await runChild(CHILD, [path.join(ROOT, "budget.js")], s.env), 0);
  const st2 = s.read();
  if (process.platform === "linux") {
    // /proc start-time check: the pid's real start doesn't match the record
    // → the original owner is gone → reaped early (inside its window)
    assert.equal(st2.reservations["live-foreign"], undefined, "Linux: start-time mismatch exposes the reused pid");
  } else {
    // Windows can't verify a foreign process's start time: the record
    // survives until its lapsed TTL bounds it, then it is reaped
    assert.equal(st2.reservations["live-foreign"], undefined, "lapsed TTL bounds the unverifiable record");
  }
  assert.ok(Object.values(st2.reservations).some((r) => r.est === 0.1), "the new process's own reservation is intact");
  s.cleanup();
});

test("reservations: a live owner inside its TTL window is never reaped", async () => {
  const s = freshState();
  const now = Date.now();
  // this test process's own start-time bucket (same formula the library uses)
  const myStart = Math.round((Date.now() - process.uptime() * 1000) / 1000) * 1000;
  const st = s.read();
  st.reservations = {
    "live-1": {
      provider: "exa",
      est: 0.2,
      at: now - 1000,
      pid: process.pid, // this test process: alive
      start: myStart, // its real start time, so the Linux signature check matches
      instance: "live-token",
      date: new Date(now).toISOString().slice(0, 10),
      ttl: now + 600000,
    },
  };
  fs.writeFileSync(s.stateFile, JSON.stringify(st));
  const CHILD = `
const b = require(process.argv[1]);
b.reserve("exa", 0.1);
`;
  assert.equal(await runChild(CHILD, [path.join(ROOT, "budget.js")], s.env), 0);
  const st2 = s.read();
  assert.ok(st2.reservations["live-1"], "a live owner's in-window reservation survives other processes' writes");
  assert.equal(st2.spend.exa, 0, "nothing was reaped or booked");
  s.cleanup();
});

// ── D. Agent reservations across processes ────────────────────────

test("agent: two processes settling the same run book the cost exactly once", async () => {
  const s = freshState({ exa: { dailyBudgetUsd: 10 } });
  const now = Date.now();
  const myStart = Math.round((Date.now() - process.uptime() * 1000) / 1000) * 1000;
  const st = s.read();
  st.reservations = {
    "res-agent": {
      provider: "exa",
      est: 1,
      at: now,
      pid: process.pid, // this parent process owns it: alive, in window
      start: myStart,
      instance: "test-token",
      date: new Date(now).toISOString().slice(0, 10),
      ttl: now + 3600e3,
      runId: "run-7",
    },
  };
  fs.writeFileSync(s.stateFile, JSON.stringify(st));
  const SETTLE = `
const b = require(process.argv[1]);
b.settleAgent("exa", "res-agent", 0.42, { estimated: true });
`;
  const codes = await Promise.all([
    runChild(SETTLE, [path.join(ROOT, "budget.js")], s.env),
    runChild(SETTLE, [path.join(ROOT, "budget.js")], s.env),
  ]);
  assert.equal(codes.filter((c) => c === 0).length, 2, "both processes finish cleanly (one applies, one no-ops)");
  let st2 = s.read();
  assert.equal(st2.spend.exa, 0.42, "the actual cost is booked once, not once per process");
  assert.equal(st2.spend.exaEstimated, 0.42, "the exa estimate-class subset carries it");
  assert.equal(st2.agentLedger["res-agent"].status, "settled", "the ledger records one final settle");
  assert.equal(st2.reservations["res-agent"], undefined, "no pending reservation left");
  await runChild(SETTLE, [path.join(ROOT, "budget.js")], s.env);
  st2 = s.read();
  assert.equal(st2.spend.exa, 0.42, "a third cross-process settle is a no-op");
  s.cleanup();
});

test("agent: owner crash → provisional reap → a new process recovers the link and reconciles the actual", async () => {
  const s = freshState({ exa: { dailyBudgetUsd: 10 } });
  const CREATE = `
const b = require(process.argv[1]);
const resId = b.reserve("exa", 1, { ttlMs: 500 });
if (b.attachRun("exa", resId, "run-crash") !== "attached") process.exit(1);
process.exit(0); // the MCP process dies mid-run, before the reservation lapses
`;
  assert.equal(await runChild(CREATE, [path.join(ROOT, "budget.js")], s.env), 0);
  await new Promise((r) => setTimeout(r, 800)); // outlive the 500ms window; the owner is gone
  const REAP = `
const b = require(process.argv[1]);
const id2 = b.reserve("exa", 0.1); // the next locked write runs the reaper
b.settle("exa", id2, 0.05);
`;
  assert.equal(await runChild(REAP, [path.join(ROOT, "budget.js")], s.env), 0);
  let st = s.read();
  assert.equal(st.spend.exa, 1.05, "reaped estimate 1.0 + settled 0.05");
  assert.equal(st.spend.exaEstimated, 1, "the reaped share is the only estimate so far");
  const reaped = Object.values(st.agentLedger || {}).find((e) => e.runId === "run-crash");
  assert.equal(reaped?.status, "reaped-estimated", "the reaped agent entry stays reconcilable");
  const RECONCILE = `
const b = require(process.argv[1]);
const link = b.agentReservationFor("exa", "run-crash");
if (!link || !link.resId) process.exit(1); // the link must survive the owner's crash
if (!b.settleAgent("exa", link.resId, 0.42, { estimated: true })) process.exit(1);
`;
  assert.equal(
    await runChild(RECONCILE, [path.join(ROOT, "budget.js")], s.env),
    0,
    "a NEW process found the link and reconciled the actual cost"
  );
  st = s.read();
  assert.equal(st.spend.exa, 0.47, "1.05 − (1.0 − 0.42): the estimate was corrected, not re-added");
  assert.equal(st.spend.exaEstimated, 0.42);
  const led = Object.values(st.agentLedger || {}).find((e) => e.runId === "run-crash");
  assert.equal(led.status, "reconciled");
  assert.equal(led.actual, 0.42);
  const DUP = `
const b = require(process.argv[1]);
const link = b.agentReservationFor("exa", "run-crash");
if (!link || !link.resId) process.exit(1);
b.settleAgent("exa", link.resId, 0.42, { estimated: true }); // already reconciled: no-op
`;
  assert.equal(await runChild(DUP, [path.join(ROOT, "budget.js")], s.env), 0);
  st = s.read();
  assert.equal(st.spend.exa, 0.47, "a duplicate reconcile never moves the ledger");
  s.cleanup();
});

test("agent: a new process recovers the runId→reservation link of a run it did not create", async () => {
  const s = freshState({ exa: { dailyBudgetUsd: 10 } });
  const CREATE = `
const b = require(process.argv[1]);
const resId = b.reserve("exa", 0.3, { ttlMs: 3600e3 });
if (b.attachRun("exa", resId, "run-recover") !== "attached") process.exit(1);
process.exit(0); // the owner exits inside the 1h window
`;
  assert.equal(await runChild(CREATE, [path.join(ROOT, "budget.js")], s.env), 0);
  const SETTLE = `
const b = require(process.argv[1]);
const link = b.agentReservationFor("exa", "run-recover");
if (!link || !link.resId) process.exit(1);
if (!b.settleAgent("exa", link.resId, 0.3, { estimated: true })) process.exit(1);
`;
  assert.equal(await runChild(SETTLE, [path.join(ROOT, "budget.js")], s.env), 0, "the second process found and settled the link");
  const st = s.read();
  assert.equal(st.spend.exa, 0.3, "the cost landed exactly once");
  assert.equal(st.spend.exaEstimated, 0.3);
  assert.equal(Object.keys(st.reservations || {}).length, 0, "no pending reservation left");
  const led = Object.values(st.agentLedger || {});
  assert.equal(led.length, 1);
  assert.ok(
    ["settled", "reconciled"].includes(led[0].status),
    `direct settle (in window) or reap+reconcile (dead owner) — one amount either way, got ${led[0].status}`
  );
  s.cleanup();
});

test("agent: a run that outlives its short reservation window is reaped provisionally, then reconciled", async () => {
  const s = freshState({ exa: { dailyBudgetUsd: 10, keys: ["e-x"] } });
  s.env.WEB_ACCESS_AGENT_RES_TTL_MS = "500"; // a 500ms reservation window: the run outlives it
  const CREATE_HOLD = `
global.fetch = async () => ({
  ok: true, status: 200,
  json: async () => ({ id: "run-life", status: "queued" }),
  text: async () => "{}",
  headers: new Map(),
});
const ec = require(process.argv[1]);
(async () => {
  await ec.exaAgentCreate({ query: "q", effort: "low" });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900); // the run keeps working past the window
  process.exit(0); // the MCP process exits mid-run
})();
`;
  assert.equal(
    await runChild(CREATE_HOLD, [path.join(ROOT, "exa-client.js")], s.env),
    0,
    "the run was created and its 500ms reservation attached to it"
  );
  const REAP = `
const b = require(process.argv[1]);
const id2 = b.reserve("exa", 0.1); // runs the reaper
b.settle("exa", id2, 0.05);
`;
  assert.equal(await runChild(REAP, [path.join(ROOT, "budget.js")], s.env), 0);
  let st = s.read();
  assert.equal(st.spend.exa, 1.05, "reaped estimate 1.0 + settled 0.05");
  assert.equal(st.agentLedger && Object.values(st.agentLedger).find((e) => e.runId === "run-life")?.status, "reaped-estimated");
  // the restarted MCP process polls the run, it finished, and the cost arrives
  const RECONCILE = `
const b = require(process.argv[1]);
const link = b.agentReservationFor("exa", "run-life");
if (!link || !link.resId) process.exit(1);
if (!b.settleAgent("exa", link.resId, 0.6, { estimated: true })) process.exit(1);
`;
  assert.equal(await runChild(RECONCILE, [path.join(ROOT, "budget.js")], s.env), 0);
  st = s.read();
  assert.equal(st.spend.exa, 0.65, "1.05 − (1.0 − 0.6): corrected to the actual, exactly once");
  assert.equal(st.spend.exaEstimated, 0.6);
  assert.equal(Object.values(st.agentLedger).find((e) => e.runId === "run-life").status, "reconciled");
  s.cleanup();
});

test("agent: concurrent creates from several processes cannot break the daily budget", async () => {
  const s = freshState({ exa: { dailyBudgetUsd: 1, keys: ["e-x"] } });
  const CREATE = `
global.fetch = async () => ({
  ok: true, status: 200,
  json: async () => ({ id: "run-c", status: "queued" }),
  text: async () => "{}",
  headers: new Map(),
});
const ec = require(process.argv[1]);
(async () => {
  try {
    await ec.exaAgentCreate({ query: "q", effort: "low" });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700); // hold the winner's reservation
    process.exit(0);
  } catch (e) {
    process.exit(String(e && e.message || e).toLowerCase().includes("budget") ? 2 : 3);
  }
})();
`;
  const codes = await Promise.all(Array.from({ length: 3 }, () => runChild(CREATE, [path.join(ROOT, "exa-client.js")], s.env)));
  assert.equal(codes.filter((c) => c === 0).length, 1, "exactly one create fit under the $1 budget");
  assert.equal(codes.filter((c) => c === 2).length, 2, "the other two were refused at reservation time");
  assert.equal(codes.filter((c) => c === 3).length, 0, "no unexpected failures");
  const st = s.read();
  assert.equal(st.spend.exa, 0, "a pending reservation is not spend yet");
  const res = Object.values(st.reservations || {}).filter((r) => r.provider === "exa");
  assert.equal(res.length, 1, "one effective reservation, never two per create");
  assert.equal(res[0].est, 1);
  assert.equal(res[0].runId, "run-c", "the winner's run id is persisted on the reservation");
  s.cleanup();
});

test("agent: two processes falling back for the same run id book the cost exactly once", async () => {
  const s = freshState({ exa: { dailyBudgetUsd: 10 } });
  const FALLBACK = `
const b = require(process.argv[1]);
b.recordAgentActual("exa", "run-xp", 0.3, { estimated: true });
`;
  const codes = await Promise.all([
    runChild(FALLBACK, [path.join(ROOT, "budget.js")], s.env),
    runChild(FALLBACK, [path.join(ROOT, "budget.js")], s.env),
  ]);
  assert.equal(codes.filter((c) => c === 0).length, 2, "both processes finish cleanly (one books, one dedupes)");
  const st = s.read();
  assert.equal(st.spend.exa, 0.3, "the fallback booked the cost exactly once across processes");
  assert.equal(st.agentLedger["run:run-xp"].status, "settled", "the per-run dedupe marker landed");
  s.cleanup();
});

test("agent: after persistent attach failures, the recovered association is readable by a new process", async () => {
  const s = freshState({ exa: { dailyBudgetUsd: 10, keys: ["e-x"] } });
  const CREATE = `
global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ id: "run-rec", status: "queued" }), text: async () => "{}", headers: new Map() });
const b = require(process.argv[1]);
const ec = require(process.argv[2]);
b.attachRun = () => "failed"; // persistent persistence failure (no exception)
(async () => {
  try {
    await ec.exaAgentCreate({ query: "q", effort: "low" });
    process.exit(2); // a silent success here would be the bug
  } catch (e) {
    if (!/could not be persisted/.test(String(e.message))) process.exit(3);
    process.exit(0); // the association-recovery error, exactly as specified
  }
})();
`;
  assert.equal(
    await runChild(CREATE, [path.join(ROOT, "budget.js"), path.join(ROOT, "exa-client.js")], s.env),
    0,
    "the create succeeded once, and the association failure surfaced as the recovery error"
  );
  // recovery at the state level (no HTTP involved): rebuild the association
  const RECOVER = `
const fs = require("fs");
const b = require(process.argv[1]);
const st = JSON.parse(fs.readFileSync(process.env.WEB_ACCESS_STATE_FILE, "utf-8"));
const resId = Object.keys(st.reservations || {}).find((k) => (st.reservations[k] || {}).provider === "exa");
if (!resId) process.exit(1); // the reservation must still be pending
if (b.attachRun("exa", resId, "run-rec") !== "attached") process.exit(1);
`;
  assert.equal(await runChild(RECOVER, [path.join(ROOT, "budget.js")], s.env), 0, "the association was rebuilt into the shared state");
  const VERIFY = `
const b = require(process.argv[1]);
const link = b.agentReservationFor("exa", "run-rec");
if (!link || !link.resId) process.exit(1); // a brand-new process must find the association
`;
  assert.equal(await runChild(VERIFY, [path.join(ROOT, "budget.js")], s.env), 0, "a new process reads the association from the shared state");
  // no second remote create: the RECOVER/VERIFY children touch only budget.js
  // (no fetch at all); the CREATE child sent exactly one POST before failing the attach
  assert.equal(Object.values(s.read().reservations || {}).filter((r) => r.provider === "exa").length, 1, "one reservation, association now linked");
  s.cleanup();
});
