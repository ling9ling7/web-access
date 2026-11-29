/**
 * Daily spend tracking and optional budgets.
 *
 *   "tavily": { "dailyCreditBudget": 100 }   // Tavily credits per UTC day
 *   "exa":    { "dailyBudgetUsd": 1.5 }      // Exa dollars per UTC day
 *
 * Spend is taken from what the APIs report (Tavily usage.credits, Exa
 * costDollars) and stored in the state file next to the config, so it is
 * shared between sessions and survives restarts. With the state file off it
 * is kept in memory (single process only).
 *
 * Reservations are SHARED too: every paid call pre-occupies its estimate in
 * the state file before the request goes out, so concurrent MCP processes
 * can't each see the full budget and together sail past it. Orphaned
 * reservations (owner process died, or the request's TTL lapsed) are reaped
 * on the next locked write and booked at their estimate — conservatively,
 * never as zero.
 */

const crypto = require("crypto");
const fs = require("fs");
const { loadConfig } = require("./config");
const { readStateFile, updateStateFile, stateFile, StateLockError } = require("./key-health");

class BudgetError extends Error {}

let _mem = null; // filled lazily when the state file is disabled
const _memRes = { exa: new Map(), tavily: new Map() }; // memory-only mode (state file off)
const PER_CALL_CAP = { exa: 5, tavily: 100 }; // hard per-call cap for expensive one-shot calls
const DEFAULT_RES_TTL_MS = 10 * 60 * 1000; // a plain call's reservation lapses after this
const SETTLED_CAP = 200; // keep the dedupe list bounded
const AGENT_LEDGER_CAP = 500; // bound the agent-run reconciliation records (final entries only)
// Final ledger statuses: the run's cost is accounted, nothing may change them.
const AGENT_LEDGER_FINAL = new Set([
  "settled",
  "settled-estimated",
  "reconciled",
  "confirmed-estimated",
]);
// Non-final entries (reaped-estimated / carried-over) stay reconcilable for
// this long after they were written; then they are dropped and a late actual
// cost falls back to a plain record (documented residual, bounded window).
const AGENT_LEDGER_RETAIN_MS = 3 * 24 * 60 * 60 * 1000;

// Instance identity for this process: the pid ALONE is not proof of
// ownership — the OS reuses pids. Each reservation records pid + start-time
// bucket + a per-process uuid so a reused pid can be told apart from the
// original owner (see ownerAlive below).
const INSTANCE = {
  pid: process.pid,
  start: Math.round((Date.now() - process.uptime() * 1000) / 1000) * 1000, // start time, 1s bucket
  token: crypto.randomUUID(),
};

/**
 * Does a reservation's owner still exist?
 *  - pid missing (ESRCH) → the owner is gone, whatever that pid means now
 *  - pid present but its start time differs (Linux, verifiable) → the pid
 *    was REUSED: a different process now owns it, the original is gone
 *  - pid present, start time unverifiable (Windows) → assume alive and let
 *    the reservation's own TTL bound it (documented limitation, never
 *    underbook on an assumption)
 */
function ownerAlive(r, now) {
  if ((process.env.WEB_ACCESS_OWNER_CHECK || "auto").toLowerCase() === "off") return false; // TTL-only mode
  const pid = Number(r.pid);
  let alive = false;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch (e) {
    alive = e.code === "EPERM";
  }
  if (!alive) return false;
  if (process.platform === "linux" && Number.isFinite(Number(r.start))) {
    const s = linuxProcStart(pid);
    if (s === null) return false; // vanished between the two checks
    if (Math.abs(s - Number(r.start)) > 5000) return false; // reused pid: a different process
  }
  return true;
}

/** Process start time in ms (Linux, via /proc), or null when the pid is gone. */
function linuxProcStart(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" "); // comm can contain spaces
    const ticks = Number(fields[19]); // field 22: starttime, clock ticks since boot
    const btime = Number(
      fs
        .readFileSync("/proc/stat", "utf-8")
        .split("\n")
        .find((l) => l.startsWith("btime "))
        .split(" ")[1]
    );
    return btime * 1000 + (ticks * 1000) / 100; // USER_HZ=100 (documented assumption)
  } catch {
    return null;
  }
}

const _sab = typeof SharedArrayBuffer !== "undefined" ? new Int32Array(new SharedArrayBuffer(4)) : null;
const nap = (ms) => {
  if (_sab) Atomics.wait(_sab, 0, 0, ms);
};

function today() {
  return new Date().toISOString().slice(0, 10);
}

function fresh() {
  return { date: today(), tavily: 0, exa: 0, tavilyEstimated: 0, exaEstimated: 0, tavilyRequests: 0, exaRequests: 0 };
}

function current() {
  const src = stateFile() ? readStateFile()?.spend : _mem;
  return src && src.date === today() ? { ...fresh(), ...src } : fresh();
}

const round6 = (n) => Math.round(n * 1e6) / 1e6;
const numOrNull = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

function budgetFor(provider) {
  const cfg = loadConfig() || {};
  const v = provider === "tavily" ? cfg.tavily?.dailyCreditBudget : cfg.exa?.dailyBudgetUsd;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function unitOf(provider) {
  return provider === "tavily" ? "credits" : "USD";
}

/**
 * Run fn under a finite retry on retryable lock errors; everything else
 * (BudgetError, write errors, exhausted retries) propagates — callers must
 * treat a failed reservation as "do not spend".
 */
function withBudgetLock(fn, retries = 2) {
  for (let i = 0; ; i++) {
    try {
      return fn();
    } catch (e) {
      if (e instanceof StateLockError && i < retries) {
        nap(50 * (i + 1));
        continue;
      }
      throw e;
    }
  }
}

/** Day rollover only: fresh spend counters for a new UTC day. */
function normalizeSpendBase(data) {
  const t = today();
  const s = data.spend && data.spend.date === t ? { ...fresh(), ...data.spend } : fresh();
  data.spend = s;
  return s;
}

/** Rollover + orphan reaping; run inside the lock before any budget math. */
function normalizeSpend(data) {
  return reapReservations(data, Date.now());
}

function pushSettled(data, id) {
  data.settled = data.settled || [];
  data.settled.push(id);
  if (data.settled.length > SETTLED_CAP) data.settled = data.settled.slice(-SETTLED_CAP);
}

/** Pending reservation total for a provider (state file mode). */
function pendingFor(data, provider) {
  let sum = 0;
  for (const r of Object.values(data?.reservations || {})) {
    if (r && r.provider === provider) sum += Number(r.est) || 0;
  }
  // Cross-day reaped agent runs: their estimate rolled over with the old day's
  // spend, but the run is still in flight — keep it in the gate until the
  // actual cost reconciles. Same-day reaped entries are already in `spent`,
  // so only non-today ones count here.
  for (const e of Object.values(data?.agentLedger || {})) {
    if (e && e.provider === provider && e.status === "reaped-estimated" && e.date !== today()) {
      sum += Number(e.estBooked) || 0;
    }
  }
  return round6(sum);
}

/** Reap-or-keep decision for one pending reservation (see ownerAlive above). */
function reapReservations(data, now) {
  const s = normalizeSpendBase(data);
  for (const id of Object.keys(data.reservations || {})) {
    const r = data.reservations[id];
    if (!r) {
      delete data.reservations[id];
      continue;
    }
    if (r.date !== today()) {
      if (r.runId) {
        // An agent run can legitimately span a UTC day boundary. Carry its
        // association forward instead of dropping it: re-stamp the date so
        // the record is no longer a stale orphan, but keep the ORIGINAL ttl —
        // the run's lifetime is still bounded by it, so nothing grows
        // unbounded. The spend counters rolled over above; only the pending
        // association survives.
        r.date = today();
      } else {
        delete data.reservations[id]; // plain REST orphans cannot outlive their day
        continue;
      }
    }
    const ttl = Number(r.ttl);
    const limit = Number.isFinite(ttl) && ttl > 0 ? ttl : (Number(r.at) || now) + DEFAULT_RES_TTL_MS;
    // Keep only while the window is open AND the owner is still plausibly
    // there. Out of the window → reap at the estimate no matter what (an
    // orphaned record must never occupy the budget forever, e.g. behind a
    // live-reused pid that can't be told apart on Windows). Inside the
    // window but the owner is provably gone (ESRCH, or a /proc start-time
    // mismatch on Linux) → reap early, booking the estimate.
    if (now <= limit && ownerAlive(r, now)) continue;
    const est = Number(r.est) || 0;
    s[r.provider] = round6((s[r.provider] || 0) + est);
    s[`${r.provider}Estimated`] = round6((s[`${r.provider}Estimated`] || 0) + est); // booked as an estimate
    // The RAW id (not "reaped:<id>"): a late settle/release of this same
    // reservation is then deduped by the settled list instead of re-booking.
    pushSettled(data, id);
    if (r.runId) {
      // agent run: this is PROVISIONAL — the run may still be upstream. A
      // later actual cost reconciles against this entry (settleAgent); the
      // estimate is never the final word while one is reachable.
      putAgentLedger(data, id, r.runId, r.provider, est, "reaped-estimated");
    }
    delete data.reservations[id];
  }
  pruneAgentLedger(data, now);
  return s;
}

/**
 * Ledger pruning, separate from the daily spend rollover:
 *  - final entries roll over with the day (nothing left to reconcile);
 *  - non-final entries (reaped-estimated / carried-over) are kept for
 *    AGENT_LEDGER_RETAIN_MS so a late actual cost can still reconcile, then
 *    dropped — a late cost after that window falls back to a plain record
 *    (documented residual).
 */
function pruneAgentLedger(data, now) {
  if (!data.agentLedger) return;
  for (const k of Object.keys(data.agentLedger)) {
    const e = data.agentLedger[k];
    if (AGENT_LEDGER_FINAL.has(e.status)) {
      if (e.date !== today()) delete data.agentLedger[k];
    } else if (now - (Number(e.at) || 0) > AGENT_LEDGER_RETAIN_MS) {
      delete data.agentLedger[k];
    }
  }
}

/**
 * Add/merge one agent-run ledger entry. Only reaped/carried entries are ever
 * overwritten later (by settleAgent). Capacity trimming trims FINAL entries
 * only — an entry that can still reconcile (reaped-estimated /
 * carried-over) must never be dropped for exceeding the cap, or its late
 * actual cost would lose its idempotency anchor. Non-final entries are
 * bounded by the number of in-flight agent runs (each holds its estimate in
 * the daily gate), so they cannot grow unbounded on their own.
 */
function putAgentLedger(data, resId, runId, provider, estBooked, status, extra = {}) {
  data.agentLedger = data.agentLedger || {};
  data.agentLedger[resId] = { runId, provider, estBooked, at: Date.now(), date: today(), status, ...extra };
  const ids = Object.keys(data.agentLedger);
  const finalIds = ids.filter((id) => AGENT_LEDGER_FINAL.has(data.agentLedger[id].status));
  if (finalIds.length > AGENT_LEDGER_CAP) {
    finalIds
      .sort((a, b) => (Number(data.agentLedger[a].at) || 0) - (Number(data.agentLedger[b].at) || 0))
      .slice(0, finalIds.length - AGENT_LEDGER_CAP)
      .forEach((id) => delete data.agentLedger[id]);
  }
}

function book(data, provider, amount, { estimated = false } = {}) {
  const s = normalizeSpend(data);
  s[provider] = round6((s[provider] || 0) + amount);
  s[`${provider}Requests`] = (s[`${provider}Requests`] || 0) + 1;
  if (estimated) s[`${provider}Estimated`] = round6((s[`${provider}Estimated`] || 0) + amount);
}

/** Add confirmed spend for today (legacy entry point; state-file writes are locked). */
function record(provider, amount, { estimated = false } = {}) {
  const n = numOrNull(amount);
  if (n === null) return;
  if (stateFile()) {
    withBudgetLock(() =>
      updateStateFile((data) => {
        book(data, provider, n, { estimated });
      })
    );
    return;
  }
  if (!_mem || _mem.date !== today()) _mem = fresh();
  book(_mem, provider, n, { estimated });
}

/**
 * Checked gate before a paid call: confirmed spend AND in-flight
 * reservations (this process and every other one) must fit under the
 * budget. (spend.<provider> already includes estimate-booked amounts;
 * spend.<provider>Estimated is only the estimate SUBSET, for display.)
 * Throws BudgetError when they don't.
 */
function assertBudget(provider) {
  const budget = budgetFor(provider);
  if (budget === null) return;
  const s = current();
  const spent = s[provider] || 0;
  const pending = reserved(provider);
  if (spent + pending >= budget) {
    const setting = provider === "tavily" ? "tavily.dailyCreditBudget" : "exa.dailyBudgetUsd";
    throw new BudgetError(
      `Daily ${provider === "tavily" ? "Tavily" : "Exa"} budget reached (${spent} / ${budget} ${unitOf(provider)} today` +
        (pending > 0 ? `, ${pending} reserved in-flight` : "") +
        `). It resets at 00:00 UTC; raise ${setting} in web-access.json to continue.`
    );
  }
}

/**
 * Pre-occupy `est` of provider spend before a paid call.
 * Returns a reservation id (pass it to settle/release); null when est is
 * invalid (nothing to pre-occupy). In state-file mode the reservation is
 * visible to every process; in memory-only mode it is this process's ledger.
 */
function reserve(provider, est, opts = {}) {
  const n = round6(Number(est));
  if (!Number.isFinite(n) || n <= 0) return null;
  const id = crypto.randomUUID();
  const at = Date.now();
  const ttl = at + (Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : DEFAULT_RES_TTL_MS);
  if (!stateFile()) {
    const mem = _memRes[provider] || (_memRes[provider] = new Map());
    mem.set(id, n);
    const budget = budgetFor(provider);
    if (budget !== null && (current()[provider] || 0) + reserved(provider) + n > budget) {
      mem.delete(id);
      throw new BudgetError(
        `Reserving ${n} would exceed the daily ${provider === "tavily" ? "Tavily" : "Exa"} budget ` +
          `(${reserved(provider)} already reserved in-flight, ${budget} ${unitOf(provider)} today).`
      );
    }
    return id;
  }
  withBudgetLock(() =>
    updateStateFile((data) => {
      const s = normalizeSpend(data);
      const pending = pendingFor(data, provider);
      const spent = s[provider] || 0; // includes estimate-booked amounts
      const budget = budgetFor(provider);
      if (budget !== null && spent + pending + n > budget) {
        throw new BudgetError(
          `Reserving ${n} would exceed the daily ${provider === "tavily" ? "Tavily" : "Exa"} budget ` +
            `(${spent} / ${budget} ${unitOf(provider)} used, ${pending} reserved in-flight by this or other processes).`
        );
      }
      data.reservations[id] = {
        provider,
        est: n,
        at,
        pid: INSTANCE.pid,
        start: INSTANCE.start,
        instance: INSTANCE.token,
        date: today(),
        ttl,
      };
    })
  );
  return id;
}

/**
 * Settle a reservation: remove it and record spend.
 * - estOrId string: the id from reserve(). Missing actual → the estimate is
 *   booked (conservative, marked as estimated). Already settled → no-op.
 * - estOrId number: legacy form — release the oldest matching pending
 *   reservation of the same size; record `actual` when given.
 */
function settle(provider, estOrId, actual, opts = {}) {
  if (typeof estOrId === "string") {
    const id = estOrId;
    if (!stateFile()) {
      _memRes[provider]?.delete(id);
      const real = numOrNull(actual);
      if (real !== null) record(provider, real, { estimated: !!opts.estimated });
      return true;
    }
    let done = false;
    withBudgetLock(() =>
      updateStateFile((data) => {
        const s = normalizeSpend(data);
        const res = data.reservations?.[id];
        if (res && res.provider === provider) {
          delete data.reservations[id];
          const real = numOrNull(actual);
          const bookAmt = real !== null ? real : res.est; // no actual reported → book the estimate
          s[provider] = round6((s[provider] || 0) + bookAmt);
          s[`${provider}Requests`] = (s[`${provider}Requests`] || 0) + 1;
          if (real === null || opts.estimated) s[`${provider}Estimated`] = round6((s[`${provider}Estimated`] || 0) + bookAmt);
          pushSettled(data, id);
        } else if (!(data.settled || []).includes(id)) {
          const real = numOrNull(actual);
          if (real !== null) {
            s[provider] = round6((s[provider] || 0) + real);
            s[`${provider}Requests`] = (s[`${provider}Requests`] || 0) + 1;
            if (opts.estimated) s[`${provider}Estimated`] = round6((s[`${provider}Estimated`] || 0) + real);
            pushSettled(data, id);
          }
          // duplicate settle of an unknown id: nothing to book — no double count
        }
        done = true;
      })
    );
    return done;
  }
  const legacyEst = numOrNull(estOrId);
  if (!stateFile()) {
    const mem = _memRes[provider];
    if (mem) for (const [rid, v] of mem) if (Math.abs(v - legacyEst) < 1e-6) { mem.delete(rid); break; }
    const real = numOrNull(actual);
    if (real !== null) record(provider, real, { estimated: !!opts.estimated });
    return true;
  }
  let done = false;
  withBudgetLock(() =>
    updateStateFile((data) => {
      normalizeSpend(data);
      let rid = null;
      if (legacyEst !== null) {
        for (const [k, r] of Object.entries(data.reservations)) {
          if (r.provider === provider && Math.abs((Number(r.est) || 0) - legacyEst) < 1e-6) {
            rid = k;
            break; // oldest (insertion order)
          }
        }
      }
      if (rid) delete data.reservations[rid];
      const real = numOrNull(actual);
      if (real !== null) {
        const s = normalizeSpend(data);
        s[provider] = round6((s[provider] || 0) + real);
        s[`${provider}Requests`] = (s[`${provider}Requests`] || 0) + 1;
        if (opts.estimated) s[`${provider}Estimated`] = round6((s[`${provider}Estimated`] || 0) + real);
      }
      done = true;
    })
  );
  return done;
}

/** Release a reservation without booking spend (the request never happened / failed free). */
function release(provider, id) {
  if (typeof id !== "string") return false;
  if (!stateFile()) {
    const ok = _memRes[provider]?.delete(id);
    return !!ok;
  }
  let done = false;
  withBudgetLock(() =>
    updateStateFile((data) => {
      normalizeSpend(data);
      const r = data.reservations?.[id];
      if (r && r.provider === provider) delete data.reservations[id]; // exact-id match: nothing else is touched
      done = true;
    })
  );
  return done;
}

/**
 * Link a run id to its reservation (agent create: the id is only known after
 * the API answers). Persisted in the state file so any later process can
 * recover the association after a restart. No-op when the state file is off
 * (the process-local map in exa-client covers that mode).
 *
 * Returns a result code so the caller can act on it — a bare call that is
 * ignored cannot prove the link landed on disk:
 *  - "attached" the link was written to the shared state file
 *  - "missing"  the reservation is already gone (reaped / settled): nothing
 *               to link; the run's cost will use the per-run fallback booking
 *  - "failed"   the link could not be written (commit did not reach disk);
 *               retry the same runId — the reservation is untouched
 * Lock contention past the bounded retries throws StateLockError.
 */
function attachRun(provider, resId, runId) {
  if (typeof resId !== "string" || typeof runId !== "string" || !runId) return "missing";
  if (!stateFile()) return "attached"; // memory-only mode: the process-local map is the link
  let result = "missing";
  withBudgetLock(() => {
    const wrote = updateStateFile((data) => {
      const r = data.reservations?.[resId];
      if (r && r.provider === provider) {
        r.runId = runId;
        result = "attached";
      }
    });
    if (!wrote && result === "attached") result = "failed"; // the commit did not reach disk
  });
  return result;
}

/** Find the reservation — or the reaped ledger entry — that a run id belongs to. */
function agentReservationFor(provider, runId) {
  if (typeof runId !== "string" || !runId) return null;
  if (!stateFile()) return null;
  const st = readStateFile() || {};
  for (const [resId, r] of Object.entries(st.reservations || {})) {
    if (r && r.provider === provider && r.runId === runId) return { resId, est: Number(r.est) || 0 };
  }
  for (const [resId, e] of Object.entries(st.agentLedger || {})) {
    if (e && e.provider === provider && e.runId === runId) return { resId, est: Number(e.estBooked) || 0, ledger: e };
  }
  return null;
}

/**
 * Settle an agent reservation, or reconcile one the reaper already booked at
 * its estimate. Exactly one final amount per reservation:
 *  - pending + actual        → book the actual into today's spend
 *                              (a reservation carried across a UTC day still
 *                              settles here; attribution is the settle day)
 *  - pending + no actual     → book the estimate (marked as such)
 *  - reaped-estimated + actual, same day → delta-reconcile: correct the
 *                              estimate, never add again
 *  - reaped-estimated + actual, cross day → the estimate rolled over with the
 *                              old day: book the full actual into today
 *  - reaped-estimated + no actual → confirm the estimate as final
 *  - any final ledger status → no-op (duplicate notices settle once)
 *
 * Returns a result code, never a bare boolean, so callers can act on the
 * distinction:
 *  - "applied"    this call changed the ledger (booked / reconciled / confirmed)
 *  - "deduped"    already accounted for (final ledger status) — a no-op
 *  - "missing"    neither the reservation nor any ledger entry exists: the
 *                 association is gone (pruned past retention / state wiped);
 *                 the caller falls back to the deterministic per-run booking
 * Throws (StateLockError / write errors) when persistence failed — that is a
 * "failed" outcome and the caller keeps its retry open.
 */
function settleAgent(provider, resId, actual, opts = {}) {
  if (typeof resId !== "string") return "missing";
  const real = numOrNull(actual);
  if (!stateFile()) {
    const mem = _memRes[provider];
    if (!mem || !mem.has(resId)) return "deduped"; // memory-only: settled or released already
    const est = mem.get(resId);
    mem.delete(resId);
    record(provider, real !== null ? real : est, { estimated: real === null || !!opts.estimated });
    return "applied";
  }
  let result = "missing";
  withBudgetLock(() =>
    updateStateFile((data) => {
      normalizeSpend(data); // the reaper may have already reaped this reservation
      const res = data.reservations?.[resId];
      if (res && res.provider === provider) {
        delete data.reservations[resId];
        const s = data.spend;
        const amt = real !== null ? real : Number(res.est) || 0;
        s[provider] = round6((s[provider] || 0) + amt);
        s[`${provider}Requests`] = (s[`${provider}Requests`] || 0) + 1;
        if (real === null || opts.estimated) s[`${provider}Estimated`] = round6((s[`${provider}Estimated`] || 0) + amt);
        putAgentLedger(
          data,
          resId,
          res.runId || null,
          provider,
          amt,
          real !== null ? "settled" : "settled-estimated",
          real !== null ? { actual: real } : {}
        );
        pushSettled(data, resId);
        result = "applied";
      } else {
        const entry = (data.agentLedger || {})[resId];
        if (entry && entry.provider === provider && entry.status === "reaped-estimated" && real !== null) {
          // reconciliation: the reaper booked estBooked provisionally; replace it
          // with the actual. Same day → a (possibly negative) correction. The
          // estimate was booked into a PREVIOUS day (rolled over, now gone) →
          // book the full actual into today; a cross-day negative delta would
          // corrupt the new day's ledger.
          const s = data.spend;
          if (entry.date === today()) {
            const delta = round6(real - (Number(entry.estBooked) || 0));
            s[provider] = round6((s[provider] || 0) + delta);
            s[`${provider}Estimated`] = round6((s[`${provider}Estimated`] || 0) + delta);
          } else {
            s[provider] = round6((s[provider] || 0) + real);
            if (opts.estimated) s[`${provider}Estimated`] = round6((s[`${provider}Estimated`] || 0) + real);
          }
          entry.status = "reconciled";
          entry.actual = real;
          entry.date = today(); // the dedupe marker now lives in today's ledger
          result = "applied";
        } else if (entry && entry.provider === provider && entry.status === "reaped-estimated") {
          entry.status = "confirmed-estimated"; // no cost ever reported: the estimate stands
          entry.date = today();
          result = "applied";
        } else if (entry) {
          result = "deduped"; // a final ledger status: already accounted for
        }
        // no reservation and no ledger entry: result stays "missing"
      }
    })
  );
  return result;
}

/**
 * Fallback booking for a run whose reservation/ledger association no longer
 * exists (state wiped, or entries pruned past the retention window): book
 * the actual once, under the deterministic `run:<id>` ledger key so a second
 * process settling the same run dedupes instead of double-counting.
 */
function recordAgentActual(provider, runId, actual, opts = {}) {
  const n = numOrNull(actual);
  if (n === null || typeof runId !== "string" || !runId) return false;
  if (!stateFile()) {
    record(provider, n, opts);
    return true;
  }
  const key = `run:${runId}`;
  let applied = false;
  withBudgetLock(() =>
    updateStateFile((data) => {
      normalizeSpend(data);
      const entry = (data.agentLedger || {})[key];
      if (entry && AGENT_LEDGER_FINAL.has(entry.status)) return; // already booked — dedupe
      const s = data.spend;
      s[provider] = round6((s[provider] || 0) + n);
      s[`${provider}Requests`] = (s[`${provider}Requests`] || 0) + 1;
      if (opts.estimated) s[`${provider}Estimated`] = round6((s[`${provider}Estimated`] || 0) + n);
      putAgentLedger(data, key, runId, provider, 0, "settled", { actual: n });
      applied = true;
    })
  );
  return applied;
}

/** Pending reservation total right now (all processes, state-file mode). */
function reserved(provider) {
  if (!stateFile()) {
    const mem = _memRes[provider];
    let sum = 0;
    for (const v of mem?.values() || []) sum += v;
    return round6(sum);
  }
  return pendingFor(readStateFile() || {}, provider);
}

/** Clamp an estimated single-call cost to its per-call cap (for expensive one-shots like web_research). */
function capPerCall(provider, est) {
  const cap = PER_CALL_CAP[provider];
  if (!cap) return Number(est) || 0;
  return Math.min(Number(est) || 0, cap);
}

/** Summary for web_access_status. */
function describe(provider) {
  const s = current();
  const budget = budgetFor(provider);
  const est = s[`${provider}Estimated`] || 0;
  const pending = reserved(provider);
  const unit = provider === "tavily" ? " credits" : "";
  const amount = provider === "exa" ? `$${s.exa.toFixed(4)}` : `${s.tavily}${unit}`;
  const of = budget === null ? "no daily budget" : `budget ${provider === "exa" ? `$${budget}` : `${budget}${unit}`}`;
  const extra = [];
  if (est > 0) extra.push(`incl ${provider === "exa" ? `$${est.toFixed(4)}` : est} estimated`);
  if (pending > 0) extra.push(`reserving ${provider === "exa" ? `$${pending.toFixed(4)}` : pending} in-flight`);
  return `today (UTC): ${amount} over ${s[`${provider}Requests`]} request(s) · ${of}` + (extra.length ? ` · ${extra.join(" · ")}` : "");
}

module.exports = {
  record,
  recordAgentActual,
  assertBudget,
  reserve,
  settle,
  release,
  attachRun,
  agentReservationFor,
  settleAgent,
  capPerCall,
  reserved,
  describe,
  current,
  BudgetError,
  PER_CALL_CAP,
};
