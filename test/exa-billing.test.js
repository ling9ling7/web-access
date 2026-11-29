/**
 * Exa billing: per-endpoint cost estimates, the 7-effort agent wire matrix,
 * reservation/wire consistency, and refusal when the budget can't be
 * reserved. All HTTP is mocked; nothing is charged.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { setup, ok, fail, exaOk, exaText, tavilyOk } = require("./helpers");

const ROOT = path.resolve(__dirname, "..");
const CREATE_URL = "https://api.exa.ai/agent/runs";
const exaClient = () => require(path.join(ROOT, "exa-client.js"));

let env;
test.afterEach(() => env?.cleanup());

function stateOf() {
  const f = path.join(path.dirname(env.cfgFile), "web-access-state.json");
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf-8")) : {};
}

function researchHandler() {
  return (call) =>
    call.url === CREATE_URL
      ? ok({ id: "r-wire", status: "queued" })
      : ok({ id: "r-wire", status: "queued" });
}

// ── 1. The seven efforts: wire budget & reservation (no user budget) ────

test("agent: every effort's wire maxCostDollars stays within the project cap and matches the reservation", async () => {
  for (const effort of ["minimal", "low", "medium", "high", "xhigh", "auto", "ultra"]) {
    env = setup({ exa: { keys: ["e-1"] } }, researchHandler());
    await env.tools.dispatchTool("web_research", { query: "q", effort, waitSeconds: 0.2 });
    const body = env.calls.find((c) => c.url === CREATE_URL).body;
    assert.ok(body.budget && Number.isFinite(body.budget.maxCostDollars), `${effort}: wire carries a budget`);
    assert.ok(body.budget.maxCostDollars > 0 && body.budget.maxCostDollars <= 5, `${effort}: wire cap within project cap`);
    const pending = Object.values(stateOf().reservations || {}).filter((r) => r.est === body.budget.maxCostDollars);
    assert.ok(pending.length >= 1, `${effort}: the reservation equals the wire budget (${body.budget.maxCostDollars})`);
  }
});

test("agent: metered efforts get the default cap; fixed efforts get a $1 protective floor", async () => {
  const expect = { minimal: 1, low: 1, medium: 1, high: 1, xhigh: 1, auto: 5, ultra: 5 };
  for (const [effort, maxCost] of Object.entries(expect)) {
    env = setup({ exa: { keys: ["e-1"] } }, researchHandler());
    await env.tools.dispatchTool("web_research", { query: "q", effort, waitSeconds: 0.2 });
    const body = env.calls.find((c) => c.url === CREATE_URL).body;
    assert.equal(body.budget.maxCostDollars, maxCost, `effort=${effort}`);
  }
});

test("agent: a user budget above the cap is clamped on the wire, identically in the reservation", async () => {
  env = setup({ exa: { keys: ["e-1"] } }, researchHandler());
  await env.tools.dispatchTool("web_research", { query: "q", effort: "ultra", budget: { maxCostDollars: 50 }, waitSeconds: 0.2 });
  const body = env.calls.find((c) => c.url === CREATE_URL).body;
  assert.equal(body.budget.maxCostDollars, 5, "the wire can never exceed the project cap");
  const pending = Object.values(stateOf().reservations || {}).filter((r) => r.est === 5);
  assert.ok(pending.length >= 1, "the reservation matches the clamped wire value");
});

test("agent: a user budget under the cap is sent as-is for all efforts", async () => {
  for (const effort of ["low", "auto", "ultra"]) {
    env = setup({ exa: { keys: ["e-1"] } }, researchHandler());
    await env.tools.dispatchTool("web_research", { query: "q", effort, budget: { maxCostDollars: 2 }, waitSeconds: 0.2 });
    const body = env.calls.find((c) => c.url === CREATE_URL).body;
    assert.equal(body.budget.maxCostDollars, 2, `effort=${effort}`);
  }
});

test("agent: a failed create releases its reservation and books nothing", async () => {
  env = setup({ exa: { keys: ["e-1"] } }, (call) =>
    call.url === CREATE_URL ? fail(400, "schema mismatch") : ok({ id: "r-wire", status: "queued" })
  );
  await assert.rejects(env.tools.dispatchTool("web_research", { query: "q" }), /Exa error 400/);
  const st = stateOf();
  assert.equal(Object.keys(st.reservations || {}).length, 0, "no pending reservation after the failure");
  assert.equal(st.spend.exa, 0, "no spend booked for a failed create");
});

// ── 2. REST endpoints: estimates by type / params, settled from the API ──

test("exa /search: the reservation follows the type price (lite/auto/deep)", async () => {
  const prices = [
    ["lite", 0.004],
    ["auto", 0.007],
    ["deep", 0.012],
  ];
  for (const [type, est] of prices) {
    env = setup({ exa: { keys: ["e-1"] } }, (call) => {
      const r = exaOk(exaText([{ title: "x", url: "https://x.example" }]));
      r.json = async () => ({ requestId: "r", results: [], costDollars: undefined }); // no reported cost → estimate booked
      return r;
    });
    await env.tools.dispatchTool("web_search", { query: "q", type, recency: "year" });
    const st = stateOf();
    assert.equal(st.spend.exa, est, `type=${type} booked at its estimate`);
    assert.equal(st.spend.exaEstimated, est, "and it is marked as an estimate, not an invoice");
  }
});

test("exa /search: numResults above 10 and summaries add to the estimate (unit checks)", () => {
  const { estimateExaCost } = exaClient();
  assert.equal(estimateExaCost("/search", { type: "auto", numResults: 5 }), 0.007, "within the 10-result base");
  assert.equal(estimateExaCost("/search", { type: "auto", numResults: 25 }), 0.022, "base + 15 extra results × $0.001");
  assert.equal(estimateExaCost("/search", { type: "deep", numResults: 10 }), 0.012, "deep base");
  assert.equal(estimateExaCost("/answer", {}), 0.005, "answer flat price");
});

test("exa /contents: the estimate counts only the content types the request asks for", () => {
  const { estimateExaCost } = exaClient();
  assert.equal(estimateExaCost("/contents", { urls: ["a"], text: true }), 0.001, "one page, text only");
  assert.equal(estimateExaCost("/contents", { urls: ["a"], text: true, highlights: true }), 0.002, "text + highlights");
  assert.equal(estimateExaCost("/contents", { urls: ["a", "b", "c"], text: true }), 0.003, "three pages, text only");
  assert.equal(
    estimateExaCost("/contents", { urls: ["a", "b"], text: true, highlights: { type: "text" }, summary: true }),
    0.006,
    "two pages × three requested types"
  );
  assert.equal(estimateExaCost("/contents", { urls: ["a"] }), 0, "no content type requested → nothing reserved");
  assert.equal(estimateExaCost("/contents", { urls: "nope", text: true }), 0.001, "invalid urls fall back to one page");
});

test("exa /search: a reported costDollars settles the real amount, not the estimate", async () => {
  env = setup({ exa: { keys: ["e-1"] } }, (call) => {
    const r = exaOk(exaText([{ title: "x", url: "https://x.example" }]));
    r.json = async () => ({ requestId: "r", results: [], costDollars: { total: 0.003 } });
    return r;
  });
  await env.tools.dispatchTool("web_search", { query: "q", type: "deep" }); // estimate 0.012, actual 0.003
  const st = stateOf();
  assert.equal(st.spend.exa, 0.003, "settled from the API-reported cost");
});

test("exa: a failed request releases the reservation and books nothing", async () => {
  env = setup({ exa: { keys: ["e-1"] }, tavily: { keys: ["tvly-A"] } }, (call) =>
    call.provider === "exa" ? fail(500, "boom") : tavilyOk([{ title: "t", url: "https://t.example", content: "c" }])
  );
  const out = await env.tools.dispatchTool("web_search", { query: "q", type: "lite" });
  assert.match(out, /Exa failed: Exa error 500/);
  const st = stateOf();
  assert.equal(Object.keys(st.reservations || {}).filter((k) => st.reservations[k].provider === "exa").length, 0);
  assert.equal(st.spend.exa, 0);
});

// ── 3. Budget gate: an un-reservable call never reaches the paid API ────

test("exa: when the reservation would exceed the daily budget, no HTTP request is sent", async () => {
  env = setup(
    { exa: { keys: ["e-1"], dailyBudgetUsd: 0.001 }, tavily: { keys: ["tvly-A"] } },
    (call) => {
      if (call.provider === "exa") throw new Error("exa must not be called when the budget can't be reserved");
      return tavilyOk([{ title: "t", url: "https://t.example", content: "c" }]);
    }
  );
  const out = await env.tools.dispatchTool("web_search", { query: "q", type: "lite" }); // lite est 0.004 > 0.001
  assert.match(out, /Exa failed/i, "the exa side degrades with a note");
  assert.equal(env.calls.filter((c) => c.provider === "exa").length, 0, "no Exa HTTP request went out");
});

test("exa: concurrent in-process reservations against the budget cannot over-commit", async () => {
  const b = require(path.join(ROOT, "budget.js"));
  env = setup({ exa: { keys: ["e-1"], dailyBudgetUsd: 1 }, tavily: {} }, (call) => ok({ results: [] }));
  let okCount = 0;
  for (let i = 0; i < 6; i++) {
    try {
      b.reserve("exa", 0.3);
      okCount++;
    } catch {}
  }
  assert.equal(okCount, 3, "3 × 0.3 fit under $1; 4 × 0.3 does not");
  assert.equal(b.reserved("exa"), 0.9, "the in-flight reservations are visible");
});

// ── 4. Agent lifecycle: one reservation per run, gate table, validation,
//    and reconcile-after-reap instead of double booking ─────────────────

test("agent: one create makes exactly one reservation, carrying the run id", async () => {
  env = setup({ exa: { keys: ["e-1"], dailyBudgetUsd: 1 }, tavily: {} }, researchHandler());
  await env.tools.dispatchTool("web_research", { query: "q", effort: "low", waitSeconds: 0.2 });
  const res = Object.values(stateOf().reservations || {}).filter((r) => r.provider === "exa");
  assert.equal(res.length, 1, "one logical create = one reservation (no double reserve)");
  assert.equal(res[0].est, 1, "the reservation is the effective wire budget");
  assert.equal(res[0].runId, "r-wire", "the run id is persisted on the reservation");
});

test("agent: the gate table — daily budget vs per-run budget", async () => {
  // $5 daily / $1 run → allowed
  env = setup({ exa: { keys: ["e-1"], dailyBudgetUsd: 5 }, tavily: {} }, researchHandler());
  await env.tools.dispatchTool("web_research", { query: "q", effort: "low", waitSeconds: 0.2 });
  assert.ok(Object.values(stateOf().reservations || {}).length >= 1, "the run reserved its $1");
  env.cleanup();

  // $0.99 daily / $1 run → refused before any HTTP
  let calls = 0;
  env = setup({ exa: { keys: ["e-1"], dailyBudgetUsd: 0.99 }, tavily: {} }, (c) => {
    calls++;
    return ok({ id: "r", status: "queued" });
  });
  await assert.rejects(
    env.tools.dispatchTool("web_research", { query: "q", effort: "low", waitSeconds: 0.2 }),
    /budget/i
  );
  assert.equal(calls, 0, "the refused create never reached the API");
  env.cleanup();

  // $2 daily / user budget $3 → refused (3 > 2, even after the cap clamp)
  calls = 0;
  env = setup({ exa: { keys: ["e-1"], dailyBudgetUsd: 2 }, tavily: {} }, (c) => {
    calls++;
    return ok({ id: "r", status: "queued" });
  });
  await assert.rejects(
    env.tools.dispatchTool("web_research", {
      query: "q",
      budget: { maxCostDollars: 3 },
      effort: "low",
      waitSeconds: 0.2,
    }),
    /budget/i
  );
  assert.equal(calls, 0, "an un-reservable run never reaches the paid API");
});

test("agent: maxCostDollars and maxDurationSeconds are validated at the boundary", async () => {
  for (const v of [0.5, 0.99, 0, 0.01, -1, 101, NaN, Infinity, "5", true]) {
    env = setup({ exa: { keys: ["e-1"] }, tavily: {} }, () => ok({ id: "r", status: "queued" }));
    await assert.rejects(
      env.tools.dispatchTool("web_research", {
        query: "q",
        budget: { maxCostDollars: v },
        effort: "low",
        waitSeconds: 0.2,
      }),
      /maxCostDollars/,
      `maxCostDollars=${JSON.stringify(v)} rejected up front`
    );
    assert.equal(env.calls.length, 0, `no HTTP for maxCostDollars=${JSON.stringify(v)}`);
    env.cleanup();
  }
  for (const v of [60, 10801, 300.5, "300"]) {
    env = setup({ exa: { keys: ["e-1"] }, tavily: {} }, () => ok({ id: "r", status: "queued" }));
    await assert.rejects(
      env.tools.dispatchTool("web_research", {
        query: "q",
        budget: { maxDurationSeconds: v },
        effort: "ultra",
        waitSeconds: 0.2,
      }),
      /maxDurationSeconds/,
      `maxDurationSeconds=${JSON.stringify(v)} rejected up front`
    );
    assert.equal(env.calls.length, 0);
    env.cleanup();
  }
  // official bounds pass: $1 exactly, $100 (clamped to the project cap on the wire)
  env = setup({ exa: { keys: ["e-1"] }, tavily: {} }, researchHandler());
  await env.tools.dispatchTool(
    "web_research",
    { query: "q", effort: "ultra", budget: { maxCostDollars: 1, maxDurationSeconds: 300 }, waitSeconds: 0.2 }
  );
  let body = env.calls.find((c) => c.url === CREATE_URL).body;
  assert.equal(body.budget.maxCostDollars, 1, "$1 is the official minimum, accepted");
  assert.equal(body.budget.maxDurationSeconds, 300, "a valid duration passes through");
  env.cleanup();
  env = setup({ exa: { keys: ["e-1"] }, tavily: {} }, researchHandler());
  await env.tools.dispatchTool(
    "web_research",
    { query: "q", effort: "ultra", budget: { maxCostDollars: 100 }, waitSeconds: 0.2 }
  );
  body = env.calls.find((c) => c.url === CREATE_URL).body;
  assert.equal(body.budget.maxCostDollars, 5, "the $100 official maximum is accepted, clamped to the project cap");
});

test("agent: a reaped reservation is reconciled with the actual cost, not booked twice", async () => {
  env = setup({ exa: { keys: ["e-1"], dailyBudgetUsd: 10 }, tavily: {} }, researchHandler());
  const b = require(path.join(ROOT, "budget.js"));
  const resId = b.reserve("exa", 1, { ttlMs: 150 });
  assert.ok(b.attachRun("exa", resId, "run-rc"), "the run id is attached to the reservation");
  await new Promise((r) => setTimeout(r, 300)); // outlive the 150ms window
  const id2 = b.reserve("exa", 0.1); // the next locked write runs the reaper
  let st = stateOf();
  assert.equal(st.spend.exa, 1, "the reaped agent reservation was booked at its estimate");
  assert.equal(st.spend.exaEstimated, 1, "and flagged as an estimate, not an invoice");
  assert.equal(st.agentLedger?.[resId]?.status, "reaped-estimated", "the reaped entry stays reconcilable");
  assert.equal(st.reservations?.[resId], undefined, "the pending record is gone");

  const link = b.agentReservationFor("exa", "run-rc");
  assert.equal(link.resId, resId, "the run id still resolves to its (reaped) reservation");
  assert.ok(b.settleAgent("exa", resId, 0.4, { estimated: true }), "the actual cost reconciles the estimate");
  st = stateOf();
  assert.equal(st.spend.exa, 0.4, "the estimate was CORRECTED to the actual, not added to it");
  assert.equal(st.spend.exaEstimated, 0.4, "the estimate subset tracks the corrected amount");
  assert.equal(st.agentLedger[resId].status, "reconciled");
  assert.equal(st.agentLedger[resId].actual, 0.4);
  assert.equal(b.settleAgent("exa", resId, 0.4, { estimated: true }), "deduped", "a duplicate settle is a no-op");
  st = stateOf();
  assert.equal(st.spend.exa, 0.4, "repeating the settle never moves the ledger");
});

test("agent: waiting on a finished run twice settles its cost exactly once", async () => {
  env = setup({ exa: { keys: ["e-1"] }, tavily: {} }, (call) => {
    if (call.url === CREATE_URL) return ok({ id: "r-dup", status: "queued" });
    return ok({ id: "r-dup", status: "completed", output: { text: "done" }, costDollars: { total: 0.42 } });
  });
  await env.tools.dispatchTool("web_research", { query: "q", waitSeconds: 0.2 });
  await env.tools.dispatchTool("web_research", { run_id: "r-dup", waitSeconds: 0.2 });
  const st = stateOf();
  assert.equal(st.spend.exa, 0.42, "one settled cost for the run, however often it is polled");
  assert.equal(st.spend.exaRequests, 1, "the terminal settle is the only booked request");
  assert.equal(Object.keys(st.reservations || {}).length, 0, "no pending reservation left");
  const led = Object.values(st.agentLedger || {});
  assert.equal(led.length, 1);
  assert.equal(led[0].status, "settled", "the ledger records one final settle");
});

test("exa /contents: a text-only fetch reserves exactly one content type", async () => {
  env = setup({ exa: { keys: ["e-1"] }, tavily: {} }, (call) =>
    call.url === "https://api.exa.ai/contents" ? ok({ results: [{ title: "T", text: "hello" }] }) : ok({})
  );
  const { exaContents } = exaClient();
  const out = await exaContents("https://a.example");
  assert.equal(out.text, "hello");
  const st = stateOf();
  assert.equal(st.spend.exa, 0.001, "one page × one requested type (text)");
  assert.equal(st.spend.exaEstimated, 0.001, "no costDollars reported → the estimate is booked");
});

// ── 5. Agent create POST: retry safety (Exa documents no idempotency key) ──

test("agent create: a network failure is an UNCERTAIN outcome — no auto-retry, budget held", async () => {
  env = setup({ exa: { keys: ["e-1", "e-2"] }, tavily: {} }, () => {
    throw new Error("socket hung up"); // the response was lost AFTER the POST went out
  });
  const { exaAgentCreate } = exaClient();
  await assert.rejects(exaAgentCreate({ query: "q", effort: "low" }), /result unknown/i);
  assert.equal(
    env.calls.filter((c) => c.url === CREATE_URL).length,
    1,
    "the uncertain POST was NOT re-sent under the second key (no duplicate run)"
  );
  assert.equal(
    Object.values(stateOf().reservations || {}).filter((r) => r.provider === "exa").length,
    1,
    "the budget stays reserved for the possible orphan run (not released)"
  );
  assert.equal(stateOf().spend.exa, 0, "nothing is booked until the run's fate is known");
});

test("agent create: a 5xx is an UNCERTAIN outcome — no auto-retry, budget held", async () => {
  env = setup({ exa: { keys: ["e-1", "e-2"] }, tavily: {} }, (call) =>
    call.auth === "e-1" ? fail(500, "server error") : ok({ id: "r-500", status: "queued" })
  );
  const { exaAgentCreate } = exaClient();
  await assert.rejects(exaAgentCreate({ query: "q", effort: "low" }), /result unknown/i);
  assert.equal(
    env.calls.filter((c) => c.url === CREATE_URL).length,
    1,
    "a 5xx create is NOT blindly retried under the next key"
  );
  assert.equal(
    Object.values(stateOf().reservations || {}).filter((r) => r.provider === "exa").length,
    1,
    "the reservation is held, not released"
  );
});

test("agent create: a definite 401 rejection still rotates to the next key (safe retry)", async () => {
  env = setup({ exa: { keys: ["e-1", "e-2"] }, tavily: {} }, (call) =>
    call.auth === "e-1" ? fail(401, "bad key") : ok({ id: "r-401", status: "queued" })
  );
  const { exaAgentCreate } = exaClient();
  const run = await exaAgentCreate({ query: "q", effort: "low" });
  assert.equal(run.id, "r-401", "the second key created the run");
  assert.equal(
    env.calls.filter((c) => c.url === CREATE_URL).length,
    2,
    "a 401 was rejected before any work started: rotating was safe"
  );
  const res = Object.values(stateOf().reservations || {}).filter((r) => r.provider === "exa");
  assert.equal(res.length, 1, "exactly one reservation, linked to the created run");
  assert.equal(res[0].runId, "r-401");
});

test("agent create: a definite 429 rejection still rotates to the next key (safe retry)", async () => {
  env = setup({ exa: { keys: ["e-1", "e-2"] }, tavily: {} }, (call) =>
    call.auth === "e-1" ? fail(429, "rate limited") : ok({ id: "r-429", status: "queued" })
  );
  const { exaAgentCreate } = exaClient();
  const run = await exaAgentCreate({ query: "q", effort: "low" });
  assert.equal(run.id, "r-429");
  assert.equal(
    env.calls.filter((c) => c.url === CREATE_URL).length,
    2,
    "a 429 means the concurrency limit was hit BEFORE a run started: safe to rotate"
  );
});

// ── 6. Settle-failure retry: a failed settle must not block the next poll ──

test("agent: a failed settle is retried on the next observe, not blocked by the in-process dedupe", async () => {
  env = setup({ exa: { keys: ["e-1"] }, tavily: {} }, (call) => {
    if (call.url === CREATE_URL) return ok({ id: "r4", status: "queued" });
    return ok({ id: "r4", status: "completed", costDollars: { total: 0.42 } });
  });
  const { exaAgentCreate, exaAgentGet } = exaClient();
  const b = require(path.join(ROOT, "budget.js"));
  await exaAgentCreate({ query: "q", effort: "low" }); // reserves + links run r4

  // deterministic fault injection: the FIRST settleAgent throws (state lock busy)
  const origSettle = b.settleAgent;
  let settleCalls = 0;
  b.settleAgent = (...args) => {
    settleCalls++;
    if (settleCalls === 1) throw new Error("state lock busy (injected)");
    return origSettle(...args);
  };
  await exaAgentGet("r4"); // terminal → recordAgentCost → the settle THROWS
  assert.equal(settleCalls, 1, "the failing settle was attempted");
  assert.equal(stateOf().spend.exa, 0, "the failed settle booked nothing — and must not close the dedupe");

  // the lock frees up: the next observe retries and succeeds
  b.settleAgent = origSettle;
  await exaAgentGet("r4");
  assert.equal(stateOf().spend.exa, 0.42, "the retried settle booked the actual cost exactly once");

  // further observes are pure dedupes
  await exaAgentGet("r4");
  assert.equal(stateOf().spend.exa, 0.42, "still booked exactly once");
});

test("agent: two concurrent in-process observes of a finished run book the cost once", async () => {
  env = setup({ exa: { keys: ["e-1"] }, tavily: {} }, (call) => {
    if (call.url === CREATE_URL) return ok({ id: "r-conc", status: "queued" });
    return ok({ id: "r-conc", status: "completed", costDollars: { total: 0.42 } });
  });
  const { exaAgentCreate, exaAgentGet } = exaClient();
  await exaAgentCreate({ query: "q", effort: "low" });
  await Promise.all([exaAgentGet("r-conc"), exaAgentGet("r-conc")]); // concurrent terminal observes
  assert.equal(stateOf().spend.exa, 0.42, "the shared ledger + in-flight guard book exactly once");
});

// ── 7. maxDurationSeconds is an ultra-only control (Exa docs) ───────

test("agent: maxDurationSeconds is accepted only with the ultra effort", async () => {
  const { exaAgentCreate } = exaClient();
  // ultra + a valid duration: allowed
  env = setup({ exa: { keys: ["e-1"] }, tavily: {} }, researchHandler());
  await exaAgentCreate({ query: "q", effort: "ultra", budget: { maxDurationSeconds: 1800 } });
  assert.equal(Object.values(stateOf().reservations || {}).filter((r) => r.provider === "exa").length, 1, "ultra keeps its duration");

  // every non-ultra effort rejects the duration up front, with no HTTP
  for (const effort of ["minimal", "low", "medium", "high", "xhigh", "auto"]) {
    env = setup({ exa: { keys: ["e-1"] }, tavily: {} }, researchHandler());
    await assert.rejects(
      exaAgentCreate({ query: "q", effort, budget: { maxDurationSeconds: 300 } }),
      /ultra/,
      `${effort}: the duration is rejected with a clear ultra-only error`
    );
    assert.equal(env.calls.length, 0, `${effort}: no HTTP request was sent`);
  }

  // ultra with an out-of-range or non-integer duration: rejected
  for (const d of [299, 10801, 300.5, "300"]) {
    env = setup({ exa: { keys: ["e-1"] }, tavily: {} }, researchHandler());
    await assert.rejects(
      exaAgentCreate({ query: "q", effort: "ultra", budget: { maxDurationSeconds: d } }),
      /maxDurationSeconds/
    );
    assert.equal(env.calls.length, 0);
  }
});

// ── 8. HTTP 200 then body failure: an uncertain outcome that holds budget ──

function ok200WithBrokenBody(kind) {
  return {
    ok: true,
    status: 200,
    headers: new Map(),
    text: async () => '{"id":',
    json: async () => {
      if (kind === "truncated") throw new SyntaxError("Unexpected end of JSON input");
      if (kind === "malformed") throw new SyntaxError("Unexpected token < in JSON at position 0");
      throw new Error("socket error while reading response body");
    },
  };
}

test("agent create: HTTP 200 + a truncated body is UNCERTAIN — no second POST, budget held", async () => {
  env = setup({ exa: { keys: ["e-1", "e-2"] }, tavily: {} }, (call) =>
    call.url === CREATE_URL ? ok200WithBrokenBody("truncated") : ok({})
  );
  const { exaAgentCreate } = exaClient();
  await assert.rejects(exaAgentCreate({ query: "q", effort: "low" }), /result unknown/i);
  assert.equal(env.calls.filter((c) => c.url === CREATE_URL).length, 1, "the uncertain POST was not re-sent under the second key");
  const res = Object.values(stateOf().reservations || {}).filter((r) => r.provider === "exa");
  assert.equal(res.length, 1, "the reservation is HELD, not released");
  assert.equal(res[0].runId, undefined, "no run id was invented from the broken body");
  assert.equal(stateOf().spend.exa, 0, "nothing is booked until the outcome is known");
});

test("agent create: HTTP 200 + a malformed JSON body is UNCERTAIN — budget held", async () => {
  env = setup({ exa: { keys: ["e-1", "e-2"] }, tavily: {} }, (call) =>
    call.url === CREATE_URL ? ok200WithBrokenBody("malformed") : ok({})
  );
  const { exaAgentCreate } = exaClient();
  await assert.rejects(exaAgentCreate({ query: "q", effort: "low" }), /result unknown/i);
  assert.equal(env.calls.filter((c) => c.url === CREATE_URL).length, 1, "no blind retry");
  assert.equal(Object.values(stateOf().reservations || {}).filter((r) => r.provider === "exa").length, 1, "budget held");
});

test("agent create: HTTP 200 + a body read error is UNCERTAIN — budget held", async () => {
  env = setup({ exa: { keys: ["e-1", "e-2"] }, tavily: {} }, (call) =>
    call.url === CREATE_URL ? ok200WithBrokenBody("read-error") : ok({})
  );
  const { exaAgentCreate } = exaClient();
  await assert.rejects(exaAgentCreate({ query: "q", effort: "low" }), /result unknown/i);
  assert.equal(env.calls.filter((c) => c.url === CREATE_URL).length, 1, "no blind retry");
  assert.equal(Object.values(stateOf().reservations || {}).filter((r) => r.provider === "exa").length, 1, "budget held");
});

test("agent create: HTTP 200 with a valid body but no run id is UNCERTAIN — budget held, no fake id", async () => {
  env = setup({ exa: { keys: ["e-1", "e-2"] }, tavily: {} }, (call) =>
    call.url === CREATE_URL ? ok({ status: "queued" }) : ok({})
  );
  const { exaAgentCreate } = exaClient();
  await assert.rejects(exaAgentCreate({ query: "q", effort: "low" }), /no run id/i);
  assert.equal(env.calls.filter((c) => c.url === CREATE_URL).length, 1, "no second POST");
  const res = Object.values(stateOf().reservations || {}).filter((r) => r.provider === "exa");
  assert.equal(res.length, 1, "the reservation stays pending (the reaper books the estimate when it lapses)");
  assert.equal(stateOf().spend.exa, 0, "nothing booked or released yet");
});

// ── 9. Stale local mapping after the shared association is pruned ──────

/** Drop the shared reservation + ledger for the env (simulates the >3-day retention prune). */
function pruneShared(env) {
  const f = path.join(path.dirname(env.cfgFile), "web-access-state.json");
  const st = JSON.parse(fs.readFileSync(f, "utf-8"));
  st.reservations = {};
  delete st.agentLedger;
  fs.writeFileSync(f, JSON.stringify(st));
}

test("agent: a stale local mapping after the shared association is pruned falls back to the per-run key", async () => {
  env = setup({ exa: { keys: ["e-1"], dailyBudgetUsd: 10 }, tavily: {} }, (call) => {
    if (call.url === CREATE_URL) return ok({ id: "r-stale", status: "queued" });
    return ok({ id: "r-stale", status: "completed", costDollars: { total: 0.42 } });
  });
  const { exaAgentCreate, exaAgentGet } = exaClient();
  await exaAgentCreate({ query: "q", effort: "low" }); // the local map now holds r-stale → resId
  pruneShared(env); // reservation + ledger gone; the process stays alive
  await exaAgentGet("r-stale"); // terminal observed with the stale local mapping
  let st = stateOf();
  assert.equal(st.spend.exa, 0.42, "the actual cost was booked via the per-run key despite the stale local map");
  assert.equal(st.agentLedger["run:r-stale"]?.status, "settled", "the fallback left its dedupe marker");
  await exaAgentGet("r-stale"); // a second completion notice
  st = stateOf();
  assert.equal(st.spend.exa, 0.42, "the fallback booking is idempotent across notices");
});

test("agent: a cost-less terminal run with a pruned association books nothing, without error", async () => {
  env = setup({ exa: { keys: ["e-1"], dailyBudgetUsd: 10 }, tavily: {} }, (call) => {
    if (call.url === CREATE_URL) return ok({ id: "r-empty", status: "queued" });
    return ok({ id: "r-empty", status: "completed", output: { text: "done" } }); // no costDollars
  });
  const { exaAgentCreate, exaAgentGet } = exaClient();
  await exaAgentCreate({ query: "q", effort: "low" });
  pruneShared(env);
  await exaAgentGet("r-empty");
  assert.equal(stateOf().spend.exa, 0, "nothing to book: no cost and no association");
  await exaAgentGet("r-empty"); // still fine
  assert.equal(stateOf().spend.exa, 0);
});

test("agent: a failed fallback write stays retryable; the next observe books the cost", async () => {
  env = setup({ exa: { keys: ["e-1"], dailyBudgetUsd: 10 }, tavily: {} }, (call) => {
    if (call.url === CREATE_URL) return ok({ id: "r-fb", status: "queued" });
    return ok({ id: "r-fb", status: "completed", costDollars: { total: 0.42 } });
  });
  const { exaAgentCreate, exaAgentGet } = exaClient();
  const b = require(path.join(ROOT, "budget.js"));
  await exaAgentCreate({ query: "q", effort: "low" });
  pruneShared(env);
  const origRecord = b.recordAgentActual;
  let recCalls = 0;
  b.recordAgentActual = (...a) => {
    recCalls++;
    if (recCalls === 1) throw new Error("state lock busy (injected)");
    return origRecord(...a);
  };
  await exaAgentGet("r-fb"); // the fallback throws → the local mapping and retry stay open
  assert.equal(stateOf().spend.exa, 0, "the failed fallback booked nothing and did not close the dedupe");
  b.recordAgentActual = origRecord;
  await exaAgentGet("r-fb"); // second observe: the stale local map still routes to the fallback
  assert.equal(stateOf().spend.exa, 0.42, "the retried fallback booked the actual exactly once");
  await exaAgentGet("r-fb");
  assert.equal(stateOf().spend.exa, 0.42, "subsequent notices dedupe");
});

// ── 10. attachRun: association persistence is checked, retried, reported ─

test("agent: an attachRun lock failure is retried — one create, association lands", async () => {
  env = setup({ exa: { keys: ["e-1"] }, tavily: {} }, researchHandler());
  const { exaAgentCreate } = exaClient();
  const b = require(path.join(ROOT, "budget.js"));
  const origAttach = b.attachRun;
  let attachCalls = 0;
  b.attachRun = (...a) => {
    attachCalls++;
    if (attachCalls === 1) throw new Error("state lock busy (injected)");
    return origAttach(...a);
  };
  const run = await exaAgentCreate({ query: "q", effort: "low" });
  assert.equal(run.id, "r-wire", "the create itself succeeded exactly once");
  assert.equal(attachCalls, 2, "the association write was retried for the same runId");
  const res = Object.values(stateOf().reservations || {}).filter((r) => r.provider === "exa");
  assert.equal(res.length, 1, "exactly one reservation");
  assert.equal(res[0].runId, "r-wire", "the association finally persisted");
  assert.equal(env.calls.filter((c) => c.url === CREATE_URL).length, 1, "the create POST was sent exactly once");
});

test("agent: three 'failed' attachRun returns end in the association-recovery error, never a silent success", async () => {
  env = setup({ exa: { keys: ["e-1"] }, tavily: {} }, (call) => {
    if (call.url === CREATE_URL) return ok({ id: "r-wire", status: "queued" });
    return ok({ id: "r-wire", status: "completed", costDollars: { total: 0.42 } });
  });
  const { exaAgentCreate, exaAgentGet } = exaClient();
  const b = require(path.join(ROOT, "budget.js"));
  let attachCalls = 0;
  b.attachRun = () => {
    attachCalls++;
    return "failed"; // the write never reaches disk, no exception
  };
  await assert.rejects(exaAgentCreate({ query: "q", effort: "low" }), /could not be persisted/, "exhausted 'failed' retries must not look like success");
  assert.equal(attachCalls, 3, "exactly three persistence attempts");
  assert.equal(env.calls.filter((c) => c.url === CREATE_URL).length, 1, "the create POST was sent exactly once");
  const res = Object.values(stateOf().reservations || {}).filter((r) => r.provider === "exa");
  assert.equal(res.length, 1, "the original reservation is still pending");
  assert.equal(stateOf().spend.exa, 0, "nothing was released or booked");
  // the in-process mapping survived the failure: a terminal observe still
  // routes through it and settles from the original reservation
  await exaAgentGet("r-wire");
  assert.equal(stateOf().spend.exa, 0.42, "the kept _agentReserved mapping settled the cost from the original reservation");
});

test("agent: failed/failed/attached lands the association on the third attempt", async () => {
  env = setup({ exa: { keys: ["e-1"] }, tavily: {} }, researchHandler());
  const { exaAgentCreate } = exaClient();
  const b = require(path.join(ROOT, "budget.js"));
  const origAttach = b.attachRun;
  let attachCalls = 0;
  b.attachRun = (...a) => {
    attachCalls++;
    if (attachCalls < 3) return "failed";
    return origAttach(...a);
  };
  const run = await exaAgentCreate({ query: "q", effort: "low" }); // returns normally on the third attempt
  assert.equal(run.id, "r-wire", "the agent info is returned once the association lands");
  assert.equal(attachCalls, 3, "failed, failed, attached");
  assert.equal(env.calls.filter((c) => c.url === CREATE_URL).length, 1, "one remote create only");
  const res = Object.values(stateOf().reservations || {}).filter((r) => r.provider === "exa");
  assert.equal(res.length, 1, "the budget was reserved exactly once");
  assert.equal(res[0].runId, "r-wire", "the association finally persisted");
});

test("agent: a first-attempt 'attached' skips all retries", async () => {
  env = setup({ exa: { keys: ["e-1"] }, tavily: {} }, researchHandler());
  const { exaAgentCreate } = exaClient();
  const b = require(path.join(ROOT, "budget.js"));
  let attachCalls = 0;
  b.attachRun = () => {
    attachCalls++;
    return "attached";
  };
  const run = await exaAgentCreate({ query: "q", effort: "low" });
  assert.equal(run.id, "r-wire", "the run is returned normally");
  assert.equal(attachCalls, 1, "no redundant retries after success");
});
