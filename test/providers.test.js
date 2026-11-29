const test = require("node:test");
const assert = require("node:assert/strict");
const { setup, fail, exaOk, exaText, tavilyOk } = require("./helpers");

const EXA_ONE = exaText([{ title: "Exa Result", url: "https://exa.example/a" }]);
const TAV_ONE = [{ title: "Tavily Result", url: "https://tav.example/a", content: "tav" }];

function defaultHandler(call) {
  return call.provider === "exa" ? exaOk(EXA_ONE) : tavilyOk(TAV_ONE);
}

function tavilyCalls(env) {
  return env.calls.filter((c) => c.provider === "tavily");
}

let env;
test.afterEach(() => env?.cleanup());

// ── Fixed 4 + 4 behavior ─────────────────────────────────────

test("always 4 + 4: Exa section and Tavily section, each capped at 4", async () => {
  const mk = (n, p) => Array.from({ length: n }, (_, i) => ({ title: `${p}${i}`, url: `https://${p}.example/${i}` }));
  env = setup({ tavily: { keys: ["tvly-A"] } }, (call) =>
    call.provider === "exa"
      ? exaOk(exaText([{ title: "Shared", url: "https://shared.example/x" }, ...mk(6, "e")]))
      : tavilyOk([{ title: "Shared", url: "https://shared.example/x", content: "c" }, ...mk(6, "t").map((r) => ({ ...r, content: "c" }))])
  );
  const out = await env.tools.dispatchTool("web_search", { query: "q" });
  const exaSection = out.split("## Exa")[1].split("## Tavily")[0];
  const tavSection = out.split("## Tavily")[1];
  assert.equal((exaSection.match(/^### /gm) || []).length, 4);
  assert.equal((tavSection.match(/^### /gm) || []).length, 4);
  assert.equal((out.match(/### \[Shared\]/g) || []).length, 2, "shared URL appears in both sections (no cross-dedupe)");
  assert.doesNotMatch(exaSection, /e4/);
  assert.doesNotMatch(tavSection, /\[t4\]/);
});

test("always requests 4 results per provider", async () => {
  env = setup({ exa: { keys: ["e-1"] }, tavily: { keys: ["tvly-A"] } }, defaultHandler);
  await env.tools.dispatchTool("web_search", { query: "q" });
  assert.equal(env.calls.find((c) => c.provider === "exa").body.numResults, 4);
  assert.equal(env.calls.find((c) => c.provider === "tavily").body.max_results, 4);
});

test("one side failing still returns the other side with a note", async () => {
  env = setup({ tavily: { keys: ["tvly-A"] }, exa: { keylessFallback: false, keys: ["e-1"] } }, (call) =>
    call.provider === "exa" ? fail(401, "bad key") : tavilyOk(TAV_ONE)
  );
  const out = await env.tools.dispatchTool("web_search", { query: "q" });
  assert.match(out, /Tavily Result/);
  assert.match(out, /Exa failed: /);
  assert.doesNotMatch(out, /## Exa/);
  assert.deepEqual(env.calls.map((c) => c.provider), ["exa", "tavily"]);
});

test("without Tavily key: never calls Tavily, Exa only with a skip note", async () => {
  env = setup({}, defaultHandler);
  const out = await env.tools.dispatchTool("web_search", { query: "q", recency: "week" });
  assert.deepEqual(env.calls.map((c) => c.provider), ["exa"]);
  assert.match(out, /Tavily skipped \(no API key configured\)/);
  assert.doesNotMatch(out, /Tavily failed/);
});

// ── Tavily key rotation ──────────────────────────────────────

test("tavily: round-robin across requests", async () => {
  env = setup({ tavily: { keys: ["tvly-A", "tvly-B", "tvly-C"] } }, defaultHandler);
  for (let i = 0; i < 4; i++) await env.tools.dispatchTool("web_search", { query: `q${i}` });
  assert.deepEqual(tavilyCalls(env).map((c) => c.auth), ["tvly-A", "tvly-B", "tvly-C", "tvly-A"]);
});

test("tavily: quota error rotates and puts key on cooldown", async () => {
  env = setup({ tavily: { keys: ["tvly-A", "tvly-B"] } }, (call) =>
    call.auth === "tvly-A" ? fail(432, "plan limit") : tavilyOk(TAV_ONE)
  );
  await env.tools.dispatchTool("web_search", { query: "q1" });
  await env.tools.dispatchTool("web_search", { query: "q2" });
  await env.tools.dispatchTool("web_search", { query: "q3" });
  // A is tried once, then skipped while cooling (Exa keyless calls interleave, filtered out)
  assert.deepEqual(tavilyCalls(env).map((c) => c.auth), ["tvly-A", "tvly-B", "tvly-B", "tvly-B"]);

  const status = await env.tools.dispatchTool("web_access_status", {});
  assert.match(status, /cooling \(HTTP 432/);
  assert.doesNotMatch(status, /tvly-A\b/, "full keys must not be shown");
});

test("tavily: non-key error (400) degrades to Exa with a note, without rotating", async () => {
  env = setup({ tavily: { keys: ["tvly-A", "tvly-B"] } }, (call) =>
    call.provider === "tavily" ? fail(400, "bad request") : exaOk(EXA_ONE)
  );
  const out = await env.tools.dispatchTool("web_search", { query: "q" });
  assert.match(out, /Exa Result/);
  assert.match(out, /Tavily failed: Tavily error 400/);
  assert.equal(tavilyCalls(env).length, 1);
});

test("tavily: env TAVILY_API_KEYS is honored", async () => {
  env = setup({}, defaultHandler);
  process.env.TAVILY_API_KEYS = "tvly-ENV1, tvly-ENV2";
  await env.tools.dispatchTool("web_search", { query: "q" });
  assert.equal(env.calls.find((c) => c.provider === "tavily").auth, "tvly-ENV1");
});

// ── Plugin settings (env from .mcp.json user_config substitution) ──

test("plugin env: keys from EXA_API_KEYS / TAVILY_API_KEYS take precedence", async () => {
  env = setup({ tavily: { keys: ["tvly-FILE"] }, exa: { keys: ["e-file"] } }, defaultHandler);
  process.env.TAVILY_API_KEYS = "tvly-P1,tvly-P2";
  process.env.EXA_API_KEYS = "e-p1, e-p2";
  await env.tools.dispatchTool("web_search", { query: "q" });
  assert.equal(env.calls.find((c) => c.provider === "tavily").auth, "tvly-P1");
  assert.equal(env.calls.find((c) => c.provider === "exa").auth, "e-p1");
  const status = await env.tools.dispatchTool("web_access_status", {});
  assert.match(status, /2 key\(s\) from env \/ plugin settings/);
});

test("plugin env: unset options (literal placeholders / empty) are ignored", async () => {
  env = setup({ tavily: { keys: ["tvly-FILE"] } }, defaultHandler);
  process.env.TAVILY_API_KEYS = "${user_config.tavily_api_keys}";
  process.env.EXA_API_KEYS = "";
  process.env.WEB_SEARCH_PROVIDER = "${user_config.search_provider}";
  await env.tools.dispatchTool("web_search", { query: "q" });
  assert.equal(env.calls.find((c) => c.provider === "tavily").auth, "tvly-FILE", "falls back to config file");
  assert.equal(env.calls.find((c) => c.provider === "exa").auth, null, "Exa keyless");
});

// ── Exa: keyless support ─────────────────────────────────────

test("exa: works keyless when no keys configured", async () => {
  env = setup({}, defaultHandler);
  const out = await env.tools.dispatchTool("web_search", { query: "q" });
  assert.match(out, /Exa Result/);
  assert.equal(env.calls[0].auth, null);
});

test("exa: round-robin, then keyless fallback when all keys rejected", async () => {
  env = setup({ exa: { keys: ["e-1", "e-2"] } }, (call) => (call.auth ? fail(429, "rate") : exaOk(EXA_ONE)));
  const out = await env.tools.dispatchTool("web_search", { query: "q" });
  assert.match(out, /Exa Result/);
  assert.deepEqual(env.calls.map((c) => c.auth), ["e-1", "e-2", null]);

  // both keys now cooling → next request goes straight to keyless
  await env.tools.dispatchTool("web_search", { query: "q2" });
  assert.deepEqual(env.calls.slice(3).map((c) => c.auth), [null]);
});

test("exa: keylessFallback=false surfaces the error", async () => {
  env = setup({ exa: { keys: ["e-1"], keylessFallback: false } }, () => fail(429, "rate"));
  await assert.rejects(env.tools.dispatchTool("web_search", { query: "q" }), /429/);
  assert.equal(env.calls.length, 1);
});

test("exa REST: keys use api.exa.ai with x-api-key; out of credits (402) rotates", async () => {
  env = setup({ exa: { keys: ["e-1", "e-2"] } }, (call) =>
    call.auth === "e-1" ? fail(402, '{"error":"no credits","tag":"NO_MORE_CREDITS"}') : exaOk(EXA_ONE)
  );
  const out = await env.tools.dispatchTool("web_search", { query: "q" });
  assert.match(out, /Exa Result/);
  assert.deepEqual(env.calls.map((c) => [c.auth, c.rest]), [["e-1", true], ["e-2", true]]);
});

test("exa keyless MCP: quota message inside a 200 body is surfaced", async () => {
  env = setup({}, () => ({
    ok: true,
    status: 200,
    text: async () =>
      `data: ${JSON.stringify({ result: { isError: true, content: [{ type: "text", text: "Rate limit exceeded" }] } })}`,
  }));
  await assert.rejects(env.tools.dispatchTool("web_search", { query: "q" }), /Rate limit exceeded/);
  assert.equal(env.calls[0].rest, false);
});

test("exa: non-retryable error does not burn through keys", async () => {
  env = setup({ exa: { keys: ["e-1", "e-2"] } }, () => fail(400, "bad"));
  await assert.rejects(env.tools.dispatchTool("web_search", { query: "q" }), /Exa error 400/);
  assert.equal(env.calls.length, 1);
});

test("exa: overall deadline caps total wait", async () => {
  env = setup({ exa: { keys: ["e-1", "e-2", "e-3"], timeoutMs: 1500 } }, (call) =>
    new Promise((_, reject) => call.signal.addEventListener("abort", () => reject(call.signal.reason)))
  );
  const t0 = Date.now();
  await assert.rejects(env.tools.dispatchTool("web_search", { query: "q" }));
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0}ms`);
});

// ── Cache ────────────────────────────────────────────────────

test("cache: identical search served from memory; fresh bypasses", async () => {
  env = setup({}, defaultHandler);
  await env.tools.dispatchTool("web_search", { query: "same" });
  await env.tools.dispatchTool("web_search", { query: "same " }); // whitespace-insensitive
  assert.equal(env.calls.length, 1);
  await env.tools.dispatchTool("web_search", { query: "same", fresh: true });
  assert.equal(env.calls.length, 2);
});

test("cache: disabled with cacheTtlSeconds=0, errors never cached", async () => {
  env = setup({ cacheTtlSeconds: 0 }, defaultHandler);
  await env.tools.dispatchTool("web_search", { query: "q" });
  await env.tools.dispatchTool("web_search", { query: "q" });
  assert.equal(env.calls.length, 2);
});

// ── Budget: pre-occupy, per-call cap, cross-process lock ─────

test("budget: concurrent in-process reservations can't exceed the daily budget", () => {
  env = setup({ exa: { dailyBudgetUsd: 1, keys: ["e-1"] } }, () => ok({}));
  const budget = require("../budget.js");
  let okCount = 0;
  for (let i = 0; i < 4; i++) {
    try {
      budget.reserve("exa", 0.3);
      okCount++;
    } catch {}
  }
  assert.equal(okCount, 3, "only 3×0.3 fits under a $1 budget; the 4th projects 1.2");
  assert.ok(budget.reserved("exa") > 0, "in-flight reservation is held");
  for (let i = 0; i < 3; i++) budget.settle("exa", 0.3);
  assert.equal(budget.reserved("exa"), 0, "reservations are released on settle");
});

test("budget: per-call cost cap clamps an expensive research run", () => {
  const budget = require("../budget.js");
  assert.equal(budget.capPerCall("exa", 50), 5, "clamped to the per-call cap");
  assert.equal(budget.capPerCall("exa", 0.5), 0.5, "under the cap stays as-is");
});

test("state file: concurrent cross-process increments are not lost (lock)", async () => {
  const { spawn } = require("node:child_process");
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-xp-"));
  const stateFile = path.join(dir, "state.json");
  fs.writeFileSync(
    stateFile,
    JSON.stringify({ spend: { date: new Date().toISOString().slice(0, 10), exa: 0, tavily: 0 }, version: 1 })
  );
  const keyHealth = path.resolve(__dirname, "..", "key-health.js");
  const childFile = path.join(dir, "incr.js");
  fs.writeFileSync(
    childFile,
    `const kh = require(process.argv[2]);
for (let i = 0; i < Number(process.argv[3]); i++) kh.updateStateFile((d) => { d.spend = d.spend || {}; d.spend.exa = (d.spend.exa || 0) + 1; });`
  );
  const NCHILD = 5;
  const NINC = 10;
  await Promise.all(
    Array.from({ length: NCHILD }, () =>
      new Promise((resolve, reject) => {
        const p = spawn(process.execPath, [childFile, keyHealth, String(NINC)], {
          env: { ...process.env, WEB_ACCESS_STATE_FILE: stateFile, WEB_ACCESS_CONFIG: stateFile },
          stdio: "ignore",
        });
        p.on("error", reject);
        p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`child exited ${code}`))));
      })
    )
  );
  const final = JSON.parse(fs.readFileSync(stateFile, "utf-8")).spend.exa;
  assert.equal(final, NCHILD * NINC, `all ${NCHILD}×${NINC} cross-process increments must be recorded, got ${final}`);
  fs.rmSync(dir, { recursive: true, force: true });
});
