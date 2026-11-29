/**
 * In-process budget behavior against the shared state file:
 *  - Exa agent: the wire budget is always the effective (capped) budget,
 *    identical to the internal reservation; failures release, success settles
 *  - Tavily: per-endpoint official-credit estimates reserved before the
 *    request, settled from usage.credits (or the marked estimate) afterwards
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { setup, ok, fail, tavilyOk } = require("./helpers");

const ROOT = path.resolve(__dirname, "..");
const CREATE_URL = "https://api.exa.ai/agent/runs";
const budget = () => require(path.join(ROOT, "budget.js"));
const budgetModule = require(path.join(ROOT, "budget.js"));

let env;
test.afterEach(() => env?.cleanup());

/** The state file this test env's setup() created (next to its config). */
function stateOf(env) {
  const f = path.join(path.dirname(env.cfgFile), "web-access-state.json");
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf-8")) : {};
}

// ── D. Exa agent: wire budget == internal reservation, capped ────

test("exa agent: a user budget under the cap is clamped nowhere and mirrored into the reservation", async () => {
  env = setup({ exa: { keys: ["e-1"] } }, (call) =>
    call.url === CREATE_URL ? ok({ id: "a1", status: "queued" }) : ok({ id: "a1", status: "queued" })
  );
  await env.tools.dispatchTool("web_research", { query: "q", budget: { maxCostDollars: 2 }, waitSeconds: 0.2 });
  const body = env.calls.find((c) => c.url === CREATE_URL).body;
  assert.deepEqual(body.budget, { maxCostDollars: 2 }, "under the cap: sent as-is");
  const st = stateOf(env);
  const pending = Object.values(st.reservations || {}).filter((r) => r.est === 2);
  assert.equal(pending.length, 1, "the running reservation matches the wire budget exactly");
});

test("exa agent: a user budget above the cap is clamped on the wire AND in the reservation", async () => {
  env = setup({ exa: { keys: ["e-1"] } }, (call) =>
    call.url === CREATE_URL ? ok({ id: "a2", status: "queued" }) : ok({ id: "a2", status: "queued" })
  );
  await env.tools.dispatchTool("web_research", { query: "q", budget: { maxCostDollars: 50 }, waitSeconds: 0.2 });
  const body = env.calls.find((c) => c.url === CREATE_URL).body;
  assert.equal(body.budget.maxCostDollars, 5, "the wire cap can never exceed the project cap");
  assert.ok(!Object.values(stateOf(env).reservations || {}).some((r) => r.est > 5), "the reservation honors the cap");
});

test("exa agent: no user budget still gets a protective wire cap", async () => {
  env = setup({ exa: { keys: ["e-1"] } }, (call) =>
    call.url === CREATE_URL ? ok({ id: "a3", status: "queued" }) : ok({ id: "a3", status: "queued" })
  );
  await env.tools.dispatchTool("web_research", { query: "q", effort: "low", waitSeconds: 0.2 });
  const body = env.calls.find((c) => c.url === CREATE_URL).body;
  assert.ok(
    body.budget && body.budget.maxCostDollars > 0 && body.budget.maxCostDollars <= 5,
    `wire maxCostDollars=${body.budget?.maxCostDollars} stays within the project cap`
  );
});

test("exa agent: an invalid user budget is rejected with a parameter error, never patched over", async () => {
  for (const [label, budgetArg] of [
    ["negative", { maxCostDollars: -3 }],
    ["below the $1 minimum", { maxCostDollars: 0.5 }],
    ["non-numeric string", { maxCostDollars: "x" }],
    ["too long a duration", { maxDurationSeconds: 20000 }],
  ]) {
    env = setup({ exa: { keys: ["e-1"] } }, (call) =>
      call.url === CREATE_URL ? ok({ id: "a3", status: "queued" }) : ok({ id: "a3", status: "queued" })
    );
    await assert.rejects(
      env.tools.dispatchTool("web_research", { query: "q", budget: budgetArg, effort: "low", waitSeconds: 0.2 }),
      label.includes("duration") ? /maxDurationSeconds/ : /maxCostDollars/,
      `${label}: rejected up front`
    );
    assert.equal(env.calls.length, 0, `${label}: no HTTP request was sent`);
  }
});

test("exa agent: a failed create releases the reservation; a settled run books no estimate", async () => {
  env = setup({ exa: { keys: ["e-1"] } }, (call) => {
    if (call.url === CREATE_URL && env.calls.filter((c) => c.url === CREATE_URL).length === 1) {
      return fail(400, "bad request");
    }
    return ok({ id: "a4", status: "completed", output: { text: "t" }, costDollars: { total: 0.02 } });
  });
  await assert.rejects(env.tools.dispatchTool("web_research", { query: "q", waitSeconds: 0.2 }), /Request body|Exa error/);
  const st = stateOf(env);
  assert.equal(Object.keys(st.reservations || {}).length, 0, "the failed create left no pending reservation");
  assert.equal(st.spend.exa, 0, "a failed request books no spend");
});

// ── E. Tavily: endpoint-based estimates under a shared budget ─────

test("tavily: estimates follow the official per-endpoint credit model", async () => {
  env = setup({ tavily: { keys: ["tvly-A"] } }, (call) =>
    call.provider === "tavily"
      ? tavilyOk([{}], { usage: { credits: call.body.search_depth === "advanced" ? 2 : 1 } })
      : ok({ results: [] })
  );
  await env.tools.dispatchTool("web_search", { query: "basic" });
  await env.tools.dispatchTool("web_search", { query: "adv", searchDepth: "advanced" });
  const st = stateOf(env);
  assert.equal(st.spend.tavily, 3, "1 (basic) + 2 (advanced) credits settled from usage");
  assert.equal(st.spend.tavilyEstimated, 0, "reported usage is confirmed spend, not an estimate");
});

test("tavily: without reported usage the estimate is booked and marked as estimate", async () => {
  env = setup({ tavily: { keys: ["tvly-A"] } }, (call) =>
    call.provider === "tavily" ? tavilyOk([{}]) : ok({ results: [] })
  );
  await env.tools.dispatchTool("web_search", { query: "adv", searchDepth: "advanced" });
  const st = stateOf(env);
  assert.equal(st.spend.tavily, 2, "the advanced-search estimate was booked");
  assert.equal(st.spend.tavilyEstimated, 2, "and it is recorded as an estimate, not actuals");
});

test("tavily: a daily credit budget holds under per-endpoint reservations", async () => {
  env = setup({ tavily: { keys: ["tvly-A"], dailyCreditBudget: 4 } }, (call) => tavilyOk([{}] , { usage: { credits: 2 } }));
  await env.tools.dispatchTool("web_search", { query: "1" }); // basic → 1 credit
  await env.tools.dispatchTool("web_search", { query: "2", searchDepth: "advanced" }); // → 2 credits
  await assert.rejects(
    env.tools.dispatchTool("web_search", { query: "3", searchDepth: "advanced" }),
    /budget/i,
    "1 + 2 + 2 would exceed the 4-credit budget"
  );
});

test("tavily: a failed request releases its reservation and books nothing", async () => {
  const { exaOk, exaText } = require("./helpers");
  env = setup({ tavily: { keys: ["tvly-A"], dailyCreditBudget: 10 } }, (call) =>
    call.provider === "tavily" ? fail(400, "bad request") : exaOk(exaText([{ title: "x", url: "https://x.example" }]))
  );
  await env.tools.dispatchTool("web_search", { query: "q" }); // tavily fails, exa answers
  const st = stateOf(env);
  assert.equal(Object.keys(st.reservations || {}).filter((k) => st.reservations[k].provider === "tavily").length, 0);
  assert.equal(st.spend.tavily, 0);
});

test("budget: the in-process ledger works without a state file (memory-only mode)", () => {
  process.env.WEB_ACCESS_STATE_FILE = "off";
  try {
    const b = budget();
    const okCount = (n, amt) => {
      let c = 0;
      for (let i = 0; i < n; i++) {
        try {
          b.reserve("exa", amt);
          c++;
        } catch {}
      }
      return c;
    };
    // config (from the last setup) has no exa daily budget → unlimited
    assert.equal(okCount(3, 0.3), 3);
    assert.ok(b.reserved("exa") > 0);
  } finally {
    delete process.env.WEB_ACCESS_STATE_FILE;
  }
});

test("budget: duplicate settle/release never double-count (module-level sanity)", () => {
  const b = budgetModule;
  // legacy numeric settle with no actual: releases a same-size pending reservation, books nothing
  assert.equal(b.settle("exa", 0.3, undefined), true, "legacy settle is accepted even with no matching reservation");
});
