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
const { loadConfig } = require("./config");
const { readStateFile, updateStateFile, stateFile, StateLockError } = require("./key-health");

class BudgetError extends Error {}

let _mem = null; // filled lazily when the state file is disabled
const _memRes = { exa: new Map(), tavily: new Map() }; // memory-only mode (state file off)
const PER_CALL_CAP = { exa: 5, tavily: 100 }; // hard per-call cap for expensive one-shot calls
const DEFAULT_RES_TTL_MS = 10 * 60 * 1000; // a plain call's reservation lapses after this
const SETTLED_CAP = 200; // keep the dedupe list bounded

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

/** Is a reservation's owning process still alive? (ESRCH = dead; EPERM counts as alive.) */
function pidAlive(pid) {
  const p = Number(pid);
  if (!Number.isFinite(p) || p <= 0 || p === process.pid) return true;
  try {
    process.kill(p, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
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
  return round6(sum);
}

/**
 * Day rollover + orphan reaping, always done inside the lock before any
 * budget math: a reservation whose owner process is dead, or whose TTL has
 * lapsed, is booked at its ESTIMATE (the real cost is unknown — never zero)
 * and removed so it can't hold the budget hostage.
 */
function normalizeSpend(data) {
  const t = today();
  const s = data.spend && data.spend.date === t ? { ...fresh(), ...data.spend } : fresh();
  data.spend = s;
  const now = Date.now();
  for (const id of Object.keys(data.reservations || {})) {
    const r = data.reservations[id];
    if (!r || r.date !== t) {
      delete data.reservations[id];
      continue;
    }
    const ttl = Number(r.ttl);
    const limit = Number.isFinite(ttl) && ttl > 0 ? ttl : (Number(r.at) || now) + DEFAULT_RES_TTL_MS;
    // Reap only when BOTH the owner is gone AND the reservation has aged past
    // its own TTL. A reservation whose request may still be in flight (fresh
    // TTL) is kept even if the owning pid no longer answers — e.g. pid reuse
    // on Windows — so a live request is never released by a mere timeout.
    if (pidAlive(r.pid)) continue;
    if (now <= limit) continue;
    const est = Number(r.est) || 0;
    s[r.provider] = round6((s[r.provider] || 0) + est);
    s[`${r.provider}Estimated`] = round6((s[`${r.provider}Estimated`] || 0) + est); // booked as an estimate
    pushSettled(data, `reaped:${id}`);
    delete data.reservations[id];
  }
  return s;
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
      data.reservations[id] = { provider, est: n, at, pid: process.pid, owner: id, date: today(), ttl };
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
  assertBudget,
  reserve,
  settle,
  release,
  capPerCall,
  reserved,
  describe,
  current,
  BudgetError,
  PER_CALL_CAP,
};
