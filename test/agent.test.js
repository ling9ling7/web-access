const test = require("node:test");
const assert = require("node:assert/strict");
const { setup, ok, fail } = require("./helpers");

const CREATE_URL = "https://api.exa.ai/agent/runs";

let env;
test.afterEach(() => env?.cleanup());

test("web_research: create, poll to completed, format text + structured + sources + cost", async () => {
  let polls = 0;
  env = setup({ exa: { keys: ["e-1"] } }, (call) => {
    if (call.url === CREATE_URL) return ok({ id: "agent_run_1", status: "queued" });
    polls++;
    if (polls < 2) return ok({ id: "agent_run_1", status: "running" });
    return ok({
      id: "agent_run_1",
      status: "completed",
      output: {
        text: "42 is the answer",
        structured: { n: 42 },
        grounding: [{ url: "https://src.example", title: "S" }],
      },
      costDollars: { total: 0.05 },
    });
  });
  const out = await env.tools.dispatchTool("web_research", { query: "q", waitSeconds: 1 });
  assert.match(out, /42 is the answer/);
  assert.match(out, /"n": 42/);
  assert.match(out, /\[S\]\(https:\/\/src\.example\)/);
  assert.match(out, /cost: \$0\.0500/);
  assert.match(out, /`agent_run_1`/);
  assert.equal(env.calls[0].body.query, "q");
  assert.equal(env.calls[0].body.effort, "low", "default effort");
});

test("web_research: timeout returns run_id with resume instructions", async () => {
  env = setup({ exa: { keys: ["e-1"] } }, (call) =>
    call.url === CREATE_URL ? ok({ id: "agent_run_9", status: "queued" }) : ok({ id: "agent_run_9", status: "running" })
  );
  const out = await env.tools.dispatchTool("web_research", { query: "q", waitSeconds: 0.5 });
  assert.match(out, /still running/);
  assert.match(out, /run_id: `agent_run_9`/);
});

test("web_research: resume by run_id collects without creating", async () => {
  env = setup({ exa: { keys: ["e-1"] } }, () =>
    ok({ id: "agent_run_7", status: "completed", output: { text: "done" }, costDollars: { total: 0.01 } })
  );
  const out = await env.tools.dispatchTool("web_research", { run_id: "agent_run_7", waitSeconds: 1 });
  assert.match(out, /done/);
  assert.ok(
    env.calls.every((c) => c.url !== CREATE_URL),
    "no create call on resume"
  );
});

test("web_research: failed run surfaces the reason", async () => {
  env = setup({ exa: { keys: ["e-1"] } }, () => ok({ id: "agent_run_x", status: "failed", error: { message: "boom" } }));
  await assert.rejects(env.tools.dispatchTool("web_research", { run_id: "agent_run_x" }), /failed.*boom/);
});

test("web_research: requires an Exa key (no keyless agent)", async () => {
  env = setup({}, () => ok({}));
  await assert.rejects(env.tools.dispatchTool("web_research", { query: "q" }), /requires an API key/);
  assert.equal(env.calls.length, 0);
});

test("web_research: query or run_id is required", async () => {
  env = setup({ exa: { keys: ["e-1"] } }, () => ok({}));
  await assert.rejects(env.tools.dispatchTool("web_research", {}), /required/);
  assert.equal(env.calls.length, 0);
});

test("web_research: effort/schema/budget/prompts/dataSources/previousRunId pass through", async () => {
  env = setup({ exa: { keys: ["e-1"] } }, (call) =>
    call.url === CREATE_URL ? ok({ id: "r1", status: "queued" }) : ok({ id: "r1", status: "completed", output: { text: "t" } })
  );
  await env.tools.dispatchTool("web_research", {
    query: "q",
    effort: "high",
    systemPrompt: "sp",
    outputSchema: { type: "object" },
    budget: { maxCostDollars: 2 },
    dataSources: [{ provider: "x" }],
    previousRunId: "agent_old",
    waitSeconds: 1,
  });
  const b = env.calls[0].body;
  assert.equal(b.effort, "high");
  assert.equal(b.systemPrompt, "sp");
  assert.deepEqual(b.outputSchema, { type: "object" });
  assert.deepEqual(b.budget, { maxCostDollars: 2 });
  assert.deepEqual(b.dataSources, [{ provider: "x" }]);
  assert.equal(b.previousRunId, "agent_old");
});

test("web_research: resuming a completed run twice records cost once", async () => {
  env = setup({ exa: { keys: ["e-1"] } }, () =>
    ok({ id: "r1", status: "completed", output: { text: "t" }, costDollars: { total: 0.05 } })
  );
  await env.tools.dispatchTool("web_research", { run_id: "r1" });
  await env.tools.dispatchTool("web_research", { run_id: "r1" });
  const status = await env.tools.dispatchTool("web_access_status", {});
  assert.match(status, /spend this session: \$0\.0500 over 1 request/);
});

test("web_research: Exa object-shaped errors surface their message, not [object Object]", async () => {
  env = setup({ exa: { keys: ["e-1"] } }, () =>
    fail(
      400,
      JSON.stringify({
        statusCode: 400,
        error: { type: "INVALID_REQUEST", code: "INVALID_REQUEST", message: "Request body does not match Agent run schema." },
      })
    )
  );
  const err = await env.tools.dispatchTool("web_research", { query: "q" }).then(
    () => null,
    (e) => e
  );
  assert.ok(err, "expected rejection");
  assert.match(err.message, /Request body does not match/);
  assert.doesNotMatch(err.message, /\[object Object\]/);
  assert.equal(env.calls.length, 1, "400 fails fast without rotation");
});
