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
  assert.equal(estimateExaCost("/contents", { urls: ["https://a", "https://b"] }), 0.004, "2 pages × 2 content types");
  assert.equal(estimateExaCost("/contents", { urls: ["https://a"] }), 0.002, "1 page × 2 content types");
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
