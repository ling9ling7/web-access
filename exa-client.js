/**
 * Exa client.
 *
 * - With API keys → Exa REST API (https://api.exa.ai): structured JSON, native
 *   domain/date/category filters, compact highlights, and /answer.
 * - Without keys (or when every key is exhausted and keylessFallback is on) →
 *   Exa's hosted MCP endpoint, which works anonymously with rate limits.
 *   (The REST API has no free keyless mode: it answers 402 / x402.)
 *
 * Both paths return the shared item shape { title, url, published, content }.
 */

const { keysInRotationOrder, hasKeys } = require("./exa-rotator");
const { loadConfig } = require("./config");
const { markFailure, markSuccess, shouldRotate } = require("./key-health");
const { parseExaResults, recencyToDate, snippetLimit, buildSearchQuery, toList, isoDate } = require("./formatter");
const budget = require("./budget");

const EXA_API = "https://api.exa.ai";
const EXA_MCP_URL = "https://mcp.exa.ai/mcp";

const DEFAULT_DEADLINE_MS = 45000; // total budget across all attempts
const MAX_ATTEMPT_MS = 30000; // cap for a single attempt

// Exa MCP sometimes reports quota problems inside a 200 response body.
const QUOTA_TEXT = /rate.?limit|too many requests|quota|insufficient credits|exceeded/i;

// Current Exa search categories (exa-spec.yaml). Other strings are accepted by
// Exa as hints, but these are the documented ones.
const EXA_CATEGORIES = ["company", "publication", "news", "personal site", "financial report", "people"];
// Current /search types; "neural"/"keyword" were removed from the spec and are mapped to "auto".
const EXA_TYPES = ["auto", "lite", "deep"];

// Running total of Exa REST spend reported in costDollars (this process only).
const _spend = { total: 0, requests: 0 };
function exaSpend() {
  return { ..._spend };
}

// Exa REST pay-as-you-go rates (exa.ai/pricing, fetched 2026-11-29), USD per
// request. Base prices include up to 10 results; every result above 10 adds
// $1/1k. AI page summaries add $1/1k pages. Contents bills $1/1k pages PER
// requested content type — only the types the call asks for are reserved
// (a text-only /contents call costs half what text+highlights does).
const EXA_SEARCH_USD = { lite: 0.004, auto: 0.007, deep: 0.012 }; // deep covers deep-lite too
const EXA_EXTRA_RESULT_USD = 0.001;
const EXA_ANSWER_USD = 0.005;
const EXA_CONTENTS_USD_PER_PAGE_TYPE = 0.001;

/** Per-endpoint cost estimate, computed from the request parameters BEFORE the call. */
function estimateExaCost(endpoint, payload = {}) {
  switch (endpoint) {
    case "/search": {
      const type = EXA_TYPES.includes(payload.type) ? payload.type : "auto";
      const base = EXA_SEARCH_USD[type] ?? EXA_SEARCH_USD.auto;
      const n = Math.max(1, Number(payload.numResults) || 5);
      const extra = Math.max(0, n - 10) * EXA_EXTRA_RESULT_USD;
      const summaries = payload.contents?.summary ? n * EXA_CONTENTS_USD_PER_PAGE_TYPE : 0;
      return Math.round((base + extra + summaries) * 1e6) / 1e6;
    }
    case "/answer":
      return EXA_ANSWER_USD;
    case "/contents": {
      const n = Array.isArray(payload.urls) && payload.urls.length ? payload.urls.length : 1;
      // Bill per requested content type: only the types the call asks for
      // (text / highlights / summary) count. A text-only call reserves one
      // type, not two — reserving a type that is never fetched over-books.
      const types = [payload.text, payload.highlights, payload.summary].filter(Boolean).length;
      return Math.round(n * types * EXA_CONTENTS_USD_PER_PAGE_TYPE * 1e6) / 1e6;
    }
    default:
      return 0.01; // unknown endpoint — reserve conservatively
  }
}

const _agentReserved = new Map(); // runId → { resId, est }: this process's mirror of the shared runId↔reservation link; cross-process recovery reads the state file

/** Error that is worth retrying with another key (or keyless). */
class RetryableError extends Error {}

function exaSettings() {
  const exa = loadConfig()?.exa || {};
  return {
    keylessFallback: exa.keylessFallback !== false,
    deadlineMs: Number(exa.timeoutMs) > 0 ? Number(exa.timeoutMs) : DEFAULT_DEADLINE_MS,
  };
}

/**
 * Run fn(key, timeoutMs) over the attempt list: healthy keys in rotation
 * order, then (optionally) a keyless attempt (key = null). Key/quota errors
 * bench the key; 5xx and network errors try the next attempt; anything else
 * fails fast. All attempts share one deadline.
 *
 * stopOnUncertain: stop the rotation at the first uncertain failure (a
 * request whose outcome can't be known — the server may have processed it).
 * For state-changing POSTs like agent create, re-sending under the next key
 * would create a duplicate remote task; the caller handles that case.
 */
async function withRotation(fn, { allowKeyless, stopOnUncertain } = {}) {
  const { keylessFallback, deadlineMs } = exaSettings();
  const configured = hasKeys();
  const keys = keysInRotationOrder();

  let attempts;
  if (!configured) attempts = allowKeyless ? [null] : [];
  else attempts = keylessFallback && allowKeyless ? [...keys, null] : keys;

  if (attempts.length === 0) {
    throw new Error(
      configured
        ? "All Exa keys are cooling down (rate-limited or out of credits) and keyless fallback is unavailable."
        : "This Exa feature requires an API key (add one with /plugin configure web-access@ling9ling7 or EXA_API_KEYS)."
    );
  }

  const deadline = Date.now() + deadlineMs;
  let lastError = null;
  for (let i = 0; i < attempts.length; i++) {
    const key = attempts[i];
    const remaining = deadline - Date.now();
    if (remaining < 1000) {
      lastError = new Error(`Exa request timed out after ${deadlineMs}ms (${i} attempt(s))`);
      break;
    }
    if (!key && configured) console.error("[exa] No usable key left, retrying keyless...");
    try {
      const out = await fn(key, Math.min(remaining, MAX_ATTEMPT_MS));
      markSuccess("exa", key);
      return out;
    } catch (err) {
      if (!(err instanceof RetryableError)) throw err;
      lastError = err;
      // an uncertain POST outcome (server may have already acted) must not
      // be re-sent under another key — that silently duplicates remote work
      if (stopOnUncertain && err.uncertain) break;
      if (i < attempts.length - 1) console.error(`[exa] ${err.message} — trying next...`);
    }
  }
  throw lastError || new Error("Exa request failed");
}

/** Error payloads are strings on /search but objects on /agent/runs: serialize, never String(). */
function errText(v) {
  if (v === null || v === undefined || v === "") return "";
  return typeof v === "string" ? v : JSON.stringify(v);
}

/** Classify a non-OK HTTP response; benches the key when it is the key's fault. */
async function httpError(response, key) {
  let detail = "";
  try {
    const body = await response.text();
    try {
      const j = JSON.parse(body);
      detail = [j.tag, errText(j.error), j.message].filter(Boolean).join(": ") || body;
    } catch {
      detail = body;
    }
  } catch {}
  const msg = `Exa error ${response.status}: ${String(detail).slice(0, 500)}`;
  if (key && shouldRotate(response.status)) {
    // definite rejection: the request was refused BEFORE any work started
    // (auth/rate/credit), so rotating to another key is safe
    markFailure("exa", key, response.status, { retryAfter: response.headers?.get?.("retry-after") });
    return new RetryableError(msg);
  }
  if (response.status >= 500) {
    const e = new RetryableError(msg);
    e.uncertain = true; // the server may have processed the request already
    return e;
  }
  return new Error(msg);
}

// ── REST (keyed) ─────────────────────────────────────────────

/**
 * POST a keyed Exa REST endpoint.
 * est: the reservation estimate for a call the caller has NOT pre-reserved.
 * opts.reservation: the caller already reserved and owns the id (agent
 * create) — no second reservation is made, so one logical request can never
 * occupy the budget twice.
 * opts.settleOnOk === false: on success the reservation stays PENDING and
 * the caller's lifecycle settles it later (an agent run keeps running after
 * the create response).
 */
async function restPost(endpoint, body, key, timeoutMs, est, opts = {}) {
  const owned = typeof opts.reservation === "string";
  if (!owned) budget.assertBudget("exa");
  const resId = owned ? opts.reservation : budget.reserve("exa", est ?? estimateExaCost(endpoint, body));
  const done = { v: false };
  const finishOk = (cost) => {
    if (done.v) return;
    done.v = true;
    if (owned && opts.settleOnOk === false) return; // the run owns the reservation from here
    budget.settle("exa", resId, cost, { estimated: true }); // costDollars is an API estimate, not an invoice
  };
  const finishFail = () => {
    if (done.v) return;
    done.v = true;
    if (owned) return; // the caller owns the reservation: it releases only when it gives up
    budget.release("exa", resId); // a failed request releases its reservation, books nothing
  };
  let response;
  try {
    response = await fetch(`${EXA_API}${endpoint}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": key },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    finishFail();
    const e = new RetryableError(`Exa network error: ${err.message}`);
    // the failure happened after the request was on the wire: the server may
    // already have processed it (e.g. created the agent run) — the outcome
    // is uncertain, and a state-changing POST must not be blindly re-sent
    e.uncertain = true;
    throw e;
  }
  if (!response.ok) {
    const e = await httpError(response, key);
    finishFail();
    throw e;
  }
  let data;
  try {
    data = await response.json();
  } catch (err) {
    if (owned) {
      // HTTP 200 was received: the server almost certainly PROCESSED the
      // request (for a create, the run may already exist upstream). A
      // truncated / corrupt / unreadable body is an UNCERTAIN outcome —
      // mark it so the caller holds the reservation instead of releasing
      // it, and so no second create POST is sent under another key.
      finishFail(); // no-op for the agent's owned reservation — the caller keeps it
      const e = new RetryableError(`Exa response body unreadable after HTTP 200: ${err.message}`);
      e.uncertain = true;
      throw e;
    }
    throw err; // plain REST endpoints keep their existing fail-fast semantics
  }
  const cost = Number(data?.costDollars?.total);
  if (Number.isFinite(cost)) {
    _spend.total += cost;
    _spend.requests += 1;
  }
  finishOk(Number.isFinite(cost) ? cost : undefined);
  return data;
}

function restSearchBody(opts) {
  const body = {
    query: opts.query,
    type: EXA_TYPES.includes(opts.type) ? opts.type : "auto",
    numResults: opts.numResults,
    contents: { highlights: { maxCharacters: opts.snippetChars } },
  };
  if (opts.category) body.category = opts.category;
  const include = toList(opts.site);
  const exclude = toList(opts.excludeSite);
  if (include.length) body.includeDomains = include;
  if (exclude.length) body.excludeDomains = exclude;
  const since = opts.startDate ? isoDate(opts.startDate) : recencyToDate(opts.recency);
  if (since) body.startPublishedDate = since;
  if (opts.endDate) body.endPublishedDate = isoDate(opts.endDate, true);
  // livecrawl (deprecated by Exa) → maxAgeHours
  if (opts.livecrawl === "always") body.contents.maxAgeHours = 0;
  else if (opts.livecrawl === "never") body.contents.maxAgeHours = -1;
  return body;
}

function restItems(data) {
  return (data?.results || []).map((r) => ({
    title: r.title || r.url,
    url: r.url,
    published: r.publishedDate || "",
    content:
      (Array.isArray(r.highlights) && r.highlights.length ? r.highlights.join(" … ") : "") ||
      r.summary ||
      r.text ||
      "",
  }));
}

// ── MCP (keyless) ────────────────────────────────────────────

async function mcpCall(toolName, args, key, timeoutMs) {
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  if (key) headers.Authorization = `Bearer ${key}`;
  let response;
  try {
    response = await fetch(EXA_MCP_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: toolName, arguments: args } }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new RetryableError(`Exa network error: ${err.message}`);
  }
  if (!response.ok) throw await httpError(response, key);

  const body = await response.text();
  const parsed = tryParseSse(body) || tryParseJson(body);
  if (!parsed) throw new Error("Exa MCP returned empty response");

  const errMsg = parsed.error
    ? `Exa error${parsed.error.code ? " " + parsed.error.code : ""}: ${parsed.error.message || "Unknown"}`
    : parsed.result?.isError
      ? parsed.result.content?.find((c) => c.type === "text")?.text?.trim() || "Exa MCP returned an error"
      : null;
  if (errMsg) {
    if (QUOTA_TEXT.test(errMsg)) {
      if (key) markFailure("exa", key, 429);
      throw new RetryableError(errMsg);
    }
    throw new Error(errMsg);
  }

  const text = parsed.result?.content?.find(
    (c) => c.type === "text" && typeof c.text === "string" && c.text.trim().length > 0
  )?.text;
  if (!text) throw new Error("Exa MCP returned empty content");
  return text;
}

/** Kept for compatibility: raw Exa MCP tool call (keyed or keyless). */
async function callExaMcp(toolName, args) {
  return withRotation((key, t) => mcpCall(toolName, args, key, t), { allowKeyless: true });
}

// ── Public API ───────────────────────────────────────────────

/**
 * Search Exa. Returns { items, via: "rest" | "mcp" }.
 * opts: query, numResults, site, recency, category, type, livecrawl, maxCharsPerResult
 */
async function exaSearch(opts) {
  const o = {
    ...opts,
    numResults: Math.min(Math.max(Number(opts.numResults) || 5, 1), 10),
    snippetChars: snippetLimit(opts.maxCharsPerResult),
  };
  return withRotation(
    async (key, t) => {
      if (key) return { items: restItems(await restPost("/search", restSearchBody(o), key, t)), via: "rest" };
      // keyless MCP: filters can only be passed as query hints
      const text = await mcpCall(
        "web_search_exa",
        { query: buildSearchQuery(o.query, o), numResults: o.numResults },
        null,
        t
      );
      return { items: parseExaResults(text), via: "mcp" };
    },
    { allowKeyless: true }
  );
}

/** Exa /answer (requires a key). Returns { answer, citations: items }. */
async function exaAnswer(query) {
  return withRotation(
    async (key, t) => {
      const data = await restPost("/answer", { query }, key, t);
      const answer = typeof data?.answer === "string" ? data.answer : JSON.stringify(data?.answer ?? "");
      return {
        answer,
        citations: (data?.citations || []).map((c) => ({ title: c.title, url: c.url, published: c.publishedDate || "" })),
      };
    },
    { allowKeyless: false }
  );
}

/**
 * Exa /contents for one URL (requires a key): clean page text, including PDFs
 * and JS-rendered pages. Returns { title, text }.
 */
async function exaContents(url) {
  return withRotation(
    async (key, t) => {
      const data = await restPost("/contents", { urls: [url], text: true }, key, t);
      const r = data?.results?.[0];
      if (!r?.text || !r.text.trim()) {
        const st = (data?.statuses || []).find((s) => s.id === url) || data?.statuses?.[0];
        const why = st?.error?.tag || st?.error?.httpStatusCode || st?.status || "no content";
        throw new Error(`Exa could not read the page (${why})`);
      }
      return { title: r.title || "", text: r.text.trim() };
    },
    { allowKeyless: false }
  );
}

// ── Agent (async research runs, requires a key) ──────────────────

const AGENT_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "ultra", "auto"];
const AGENT_TERMINAL = new Set(["completed", "failed", "cancelled"]);
// Run ids whose cost was already recorded: a terminal run polled or resumed
// any number of times is booked exactly once (process-local guard; the
// shared ledger dedupes across processes).
const _agentRecorded = new Set();
// Run ids a sibling call in THIS process is persisting right now: concurrent
// polls of the same run must not both update the session spend counter.
const _agentInFlight = new Set();

// Exa agent pricing (exa.ai docs, fetched 2026-11-29): fixed efforts are a
// flat per-request price; auto/ultra are metered with per-run caps.
// budget.maxCostDollars accepts $1–$100; maxDurationSeconds 300–10800 (ultra only).
const AGENT_FIXED_USD = { minimal: 0.012, low: 0.025, medium: 0.1, high: 0.5, xhigh: 1 };
const AGENT_DEFAULT_CAP_USD = { auto: 5, ultra: 20 };
const AGENT_COST_MIN_USD = 1;
const AGENT_COST_MAX_USD = 100;
const AGENT_DURATION_MIN_S = 300;
const AGENT_DURATION_MAX_S = 10800;
// Reservation window for agent runs: a run can work for hours, so it must
// not lap like a REST call's. Past the window the reaper books a PROVISIONAL
// estimate that stays reconcilable against the real cost — never final.
const AGENT_RES_TTL_MS =
  Number(process.env.WEB_ACCESS_AGENT_RES_TTL_MS) > 0
    ? Number(process.env.WEB_ACCESS_AGENT_RES_TTL_MS)
    : 60 * 60 * 1000;
const AGENT_RES_GRACE_MS = 5 * 60 * 1000; // settle window after an explicit duration cap

/**
 * Budget params are rejected up front; they are never silently patched over.
 * maxDurationSeconds is an ultra-only control (Exa docs: "works only with
 * effort: ultra") — the runtime enforces that, not just the schema.
 */
function validateAgentBudget(runBudget, effort) {
  if (runBudget == null) return;
  if (typeof runBudget !== "object" || Array.isArray(runBudget))
    throw new Error("budget must be an object (maxCostDollars / maxDurationSeconds)");
  const v = runBudget.maxCostDollars;
  if (v != null) {
    if (typeof v !== "number" || !Number.isFinite(v))
      throw new Error(
        `budget.maxCostDollars must be a number ($${AGENT_COST_MIN_USD}–$${AGENT_COST_MAX_USD}); got ${JSON.stringify(v)}`
      );
    if (v < AGENT_COST_MIN_USD || v > AGENT_COST_MAX_USD)
      throw new Error(
        `budget.maxCostDollars accepts $${AGENT_COST_MIN_USD} to $${AGENT_COST_MAX_USD} (Exa Agent API); got $${v}`
      );
  }
  const d = runBudget.maxDurationSeconds;
  if (d != null) {
    if (effort !== "ultra")
      throw new Error(
        `budget.maxDurationSeconds only applies to the ultra effort (got effort=${effort || "low"}); ` +
          `drop it or use effort "ultra"`
      );
    if (typeof d !== "number" || !Number.isInteger(d) || d < AGENT_DURATION_MIN_S || d > AGENT_DURATION_MAX_S)
      throw new Error(
        `budget.maxDurationSeconds accepts an integer ${AGENT_DURATION_MIN_S}–${AGENT_DURATION_MAX_S} (ultra only); got ${JSON.stringify(d)}`
      );
  }
}

/**
 * One effective budget number, shared by the wire request and the internal
 * reservation so the two can never drift apart (Exa docs 2026-11-29):
 * - user-provided maxCostDollars: clamped to the project's per-call cap.
 *   For fixed efforts the API treats it as the TOTAL run ceiling (the fixed
 *   request price is subtracted before enrichment calls are allowed), so the
 *   clamped value is also the right reservation.
 * - metered efforts without a user budget: the API's default cap, clamped to
 *   the project cap ($5 keeps us under auto's $5 and ultra's $20 defaults).
 * - fixed efforts without a user budget: a $1 protective floor as the wire
 *   cap (never below the fixed request price, which the API would reject),
 *   reserving the same $1 — enrichment is the only open-ended part.
 */
function effectiveAgentBudget(effort, runBudget) {
  const userMax = Number(runBudget?.maxCostDollars);
  const cap = budget.capPerCall("exa", 5); // PER_CALL_CAP.exa
  if (Number.isFinite(userMax) && userMax > 0) return Math.min(userMax, cap);
  if (AGENT_FIXED_USD[effort] !== undefined) return Math.max(1, AGENT_FIXED_USD[effort]);
  return Math.min(AGENT_DEFAULT_CAP_USD[effort] ?? 5, cap);
}

async function restGet(endpoint, key, timeoutMs) {
  let response;
  try {
    response = await fetch(`${EXA_API}${endpoint}`, {
      method: "GET",
      headers: { "x-api-key": key },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new RetryableError(`Exa network error: ${err.message}`);
  }
  if (!response.ok) throw await httpError(response, key);
  return await response.json();
}

function recordAgentCost(run) {
  const id = run?.id || run?.runId || run?.requestId;
  if (id && _agentRecorded.has(id)) return; // a terminal run is booked once, however often polled
  if (id && _agentInFlight.has(id)) return; // a sibling call is persisting it right now
  if (id) _agentInFlight.add(id);
  const cost = Number(run?.costDollars?.total ?? run?.costDollars);
  const hasCost = Number.isFinite(cost) && cost >= 0;
  // This process's link first, then the shared one. The local mapping is
  // deleted ONLY after the cost is accounted for — a stale local resId (the
  // shared association may have been pruned) must never close over an
  // unbooked cost.
  const local = id ? _agentReserved.get(id) : undefined;
  const link = local || (id ? budget.agentReservationFor("exa", id) : null);
  // Persist FIRST, mark second: a failed write keeps the run retryable on
  // the next status check, and the in-process dedupe stays open.
  let persisted = false;
  let applied = false;
  try {
    if (link?.resId) {
      const result = budget.settleAgent("exa", link.resId, hasCost ? cost : undefined, { estimated: hasCost });
      if (result === "applied") {
        persisted = true;
        applied = true; // this call changed the ledger
      } else if (result === "deduped") {
        persisted = true; // already accounted for (here or by a sibling) — done
      } else {
        // "missing": the reservation AND its ledger entry are gone (pruned
        // past retention / state wiped). An estimate booked on an older day
        // is out of reach, so book the actual under the deterministic
        // per-run key — a sibling process dedupes against that same key.
        if (hasCost) {
          applied = budget.recordAgentActual("exa", id, cost, { estimated: true });
        }
        persisted = true; // nothing more is recoverable for this run
      }
    } else if (hasCost) {
      applied = budget.recordAgentActual("exa", id, cost, { estimated: true });
      persisted = true;
    } else {
      persisted = true; // nothing to book: no cost reported, no association
    }
  } catch (err) {
    if (id) console.error(`[exa] could not persist the agent cost for run ${id}; the next status check will retry:`, err.message);
    if (id) _agentInFlight.delete(id);
    return; // keep the local mapping and the retry open; the run's result still reaches the caller
  }
  if (persisted) {
    if (hasCost && applied) {
      // only the call that actually applied books the session display; a
      // deduped sibling already saw the cost counted by its applier
      _spend.total = Math.round((_spend.total + cost) * 1e6) / 1e6;
      _spend.requests += 1;
    }
    if (id) {
      _agentRecorded.add(id); // marked only after the cost is accounted for
      _agentReserved.delete(id); // the local mapping dies with the success, not before
    }
  }
  if (id) _agentInFlight.delete(id);
}

async function exaAgentCreate({ query, effort = "low", systemPrompt, outputSchema, budget: runBudget, dataSources, previousRunId }) {
  validateAgentBudget(runBudget, effort); // parameter errors are rejected, not patched over
  const effective = effectiveAgentBudget(effort, runBudget);
  const durS = Number(runBudget?.maxDurationSeconds);
  // An explicit duration caps the run: reserve it plus a settle grace window.
  // Without one the run can go hours: reserve AGENT_RES_TTL_MS instead; past
  // it the reaper books a provisional estimate, never a final one.
  const ttlMs = Number.isFinite(durS) && durS > 0 ? durS * 1000 + AGENT_RES_GRACE_MS : AGENT_RES_TTL_MS;
  const resId = budget.reserve("exa", effective, { ttlMs });
  if (!resId) throw new Error("Could not reserve the agent budget");
  const body = { query };
  if (effort) body.effort = effort;
  if (systemPrompt) body.systemPrompt = systemPrompt;
  if (outputSchema) body.outputSchema = outputSchema;
  // the wire budget always carries the effective (capped) maxCostDollars —
  // a user-supplied value can never raise it above the project cap
  body.budget = { ...(runBudget || {}), maxCostDollars: effective };
  if (dataSources) body.dataSources = dataSources;
  if (previousRunId) body.previousRunId = previousRunId;
  let run;
  try {
    // ONE reservation for the whole logical request: the caller's owns the
    // create call AND the run's lifetime — no second reservation inside
    // restPost, and nothing settles until the run is terminal.
    // stopOnUncertain: Exa documents no idempotency key for /agent/runs, so
    // a create whose outcome is unknown (5xx / lost response) is never
    // re-sent under the next key — that would create a duplicate run.
    run = await withRotation(
      async (key, t) => restPost("/agent/runs", body, key, t, undefined, { reservation: resId, settleOnOk: false }),
      { allowKeyless: false, stopOnUncertain: true }
    );
  } catch (err) {
    if (err?.uncertain) {
      // A run MAY have been created upstream. Keep the reservation so the
      // budget stays held for the possible orphan run (the reaper books it
      // provisionally when it lapses); tell the caller to check before
      // re-sending, since no query can recover an unknown run id.
      throw new Error(
        `Exa create result unknown (${err.message}). The run may have been created but its id was lost; ` +
          `its $${effective} budget stays reserved to cover a possible orphan run. ` +
          `Check the Exa dashboard before re-sending this research — no automatic retry was made.`
      );
    }
    budget.release("exa", resId); // a definite rejection: nothing was created — release without booking
    throw err;
  }
  const id = run?.id || run?.runId || run?.requestId;
  if (!id) {
    // HTTP 200 with no run identifier: the remote state is UNKNOWN — the run
    // may exist. HOLD the reservation (the reaper books the estimate when it
    // lapses) and say so explicitly; a silent "ordinary failure" here would
    // release budget for a run that may keep spending.
    throw new Error(
      `Exa create returned HTTP 200 but no run id (body: ${JSON.stringify(run).slice(0, 200)}); ` +
        `the run may have been created. Its $${effective} budget stays reserved to cover a possible orphan run. ` +
        `Check the Exa dashboard before re-sending this research — no automatic retry was made.`
    );
  }
  _agentReserved.set(id, { resId, est: effective }); // the in-process link survives whatever happens next
  // Persist the runId ↔ reservation link with a bounded retry. The create
  // POST is already done — an association failure must never re-send it.
  let attached = null;
  for (let i = 0; i < 3; i++) {
    try {
      attached = budget.attachRun("exa", resId, id);
    } catch {
      attached = "failed"; // lock/write failure: the attempt did not persist
    }
    if (attached === "attached" || attached === "missing") break; // "failed": retry the same runId
    if (i < 2) await new Promise((r) => setTimeout(r, 100 * (i + 1)));
  }
  if (attached === "failed") {
    // three attempts, no persistence (the write never reached disk, or lock
    // contention ran out of retries). The remote run EXISTS, so this must
    // never look like a successful create: report the association recovery
    // problem explicitly. The reservation and the in-process mapping are
    // kept, and no create request is re-sent.
    throw new Error(
      `Exa run ${id} was created but its budget association could not be persisted after 3 attempts (state write did not reach disk or lock contention). ` +
        `The remote agent exists; the $${effective} reservation is kept and the in-process link survives, ` +
        `so this session can still resume via run_id ${id} — a restarted process needs the association rebuilt. ` +
        `No create request was re-sent.`
    );
  }
  if (attached === "missing") {
    // the reservation lapsed (reaped / settled) while the create was in flight:
    // the reaper already booked the estimate provisionally; the run's cost will
    // use the deterministic per-run fallback. Diagnostic only — the run is fine.
    console.error(`[exa] run ${id} created but its reservation no longer exists; cost will use the per-run fallback booking`);
  }
  return run;
}

async function exaAgentGet(runId) {
  const run = await withRotation(async (key, t) => restGet(`/agent/runs/${encodeURIComponent(runId)}`, key, t), {
    allowKeyless: false,
  });
  if (run && AGENT_TERMINAL.has(run.status)) recordAgentCost(run); // deduped by run id
  return run;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll a run until terminal or waitMs elapses. Unknown statuses wait it out (safer than misreporting). */
async function exaAgentWait(runId, { waitMs = 55000, pollMs = 4000 } = {}) {
  const deadline = Date.now() + waitMs;
  let run = null;
  for (;;) {
    run = await exaAgentGet(runId);
    if (AGENT_TERMINAL.has(run?.status)) {
      recordAgentCost(run);
      return run;
    }
    if (Date.now() >= deadline) return run;
    await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
}

function tryParseSse(body) {
  for (const line of body.split("\n").filter((l) => l.startsWith("data:"))) {
    const payload = line.slice(5).trim();
    if (!payload) continue;
    try {
      const c = JSON.parse(payload);
      if (c?.result || c?.error) return c;
    } catch {}
  }
  return null;
}

function tryParseJson(body) {
  try {
    const c = JSON.parse(body);
    if (c?.result || c?.error) return c;
  } catch {}
  return null;
}

module.exports = {
  exaSearch,
  exaAnswer,
  exaContents,
  exaSpend,
  callExaMcp,
  exaAgentCreate,
  exaAgentGet,
  exaAgentWait,
  EXA_CATEGORIES,
  EXA_TYPES,
  AGENT_EFFORTS,
  AGENT_TERMINAL,
  estimateExaCost,
  effectiveAgentBudget,
  validateAgentBudget,
};
