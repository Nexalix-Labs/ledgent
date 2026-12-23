/**
 * Reading usage out of session logs: one API response is billed once, at the
 * price of its model, its day and its prompt length.
 *
 * Every test writes its own logs into a temporary directory, and HOME points
 * there too, so the parse cache never touches the real ~/.ledgent.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

const TMP = mkdtempSync(join(tmpdir(), "ledgent-usage-"));
process.env.HOME = process.env.USERPROFILE = TMP;
process.env.NO_COLOR = "1"; // the assertions read plain text even in a terminal
after(() => rmSync(TMP, { recursive: true, force: true }));

const { collect } = await import("../src/parse.js");
const { buildReport } = await import("../src/aggregate.js");
const { renderReport } = await import("../src/render.js");

let n = 0;

/** One assistant line as Claude Code writes it: a fresh uuid on every line. */
function line(
  id: string | undefined,
  output: number,
  extra: Record<string, unknown> = {},
  model = "claude-opus-5-5",
  cacheRead = 1000,
) {
  return {
    type: "assistant",
    uuid: `uuid-${++n}`,
    sessionId: "s1",
    cwd: "/work/demo",
    timestamp: "2026-12-10T12:00:00.000Z",
    ...extra,
    message: {
      id,
      model,
      usage: {
        input_tokens: 10,
        output_tokens: output,
        cache_read_input_tokens: cacheRead,
        cache_creation_input_tokens: 100,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 100 },
      },
    },
  };
}

function logs(name: string, files: Record<string, unknown[]>): string {
  const root = join(TMP, name, "projects");
  for (const [file, lines] of Object.entries(files)) {
    const full = join(root, file);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  }
  return root;
}

test("a response written as several lines counts once, with its final output", async () => {
  const root = logs("one-file", {
    "p/s1.jsonl": [line("msg_a", 1), line("msg_a", 500), line("msg_a", 500), line("msg_b", 7)],
  });
  // The second pass reads the parse cache, which must agree with the parser.
  for (const pass of ["parsed", "cached"]) {
    const { records } = await collect({ roots: [root] });
    assert.deepEqual(records.map((r) => r.output).sort((a, b) => a - b), [7, 500], pass);
    assert.equal(records.reduce((s, r) => s + r.cacheRead, 0), 2000, pass);
  }
});

test("a response copied into another transcript counts once", async () => {
  const root = logs("two-files", {
    "p/s1.jsonl": [line("msg_a", 500)],
    "p/s2.jsonl": [line("msg_a", 20, { sessionId: "s2" }), line("msg_c", 3, { sessionId: "s2" })],
    "p/s1/subagents/agent-1.jsonl": [line("msg_a", 500)],
  });
  const { records } = await collect({ roots: [root] });
  assert.deepEqual(records.map((r) => r.output).sort((a, b) => a - b), [3, 500]);
});

test("without message.id the key is requestId, then the line's own uuid", async () => {
  const root = logs("no-id", {
    "p/s1.jsonl": [
      line(undefined, 5, { requestId: "req_1" }),
      line(undefined, 9, { requestId: "req_1" }),
      line(undefined, 11),
      line(undefined, 11),
    ],
  });
  const { records } = await collect({ roots: [root] });
  assert.deepEqual(records.map((r) => r.output).sort((a, b) => a - b), [9, 11, 11]);
});

/**
 * A side call as Claude Code keeps it in subagents/model-calls/calls.jsonl.record:
 * the reply names the response with zeroed usage, the next line has the real one.
 */
function sideCall(id: string | undefined, output: number) {
  const reply = `reply-${++n}`;
  const at = { sessionId: "s1", cwd: "/work/demo", timestamp: "2026-12-10T12:00:00.000Z" };
  const zero = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const usage = { ...zero, input_tokens: 2000, output_tokens: output };
  return [
    { type: "attachment", uuid: `sent-${n}`, ...at, attachment: { type: "model_call", source: "complete", sent: { model: "claude-opus-5-6" } } },
    { type: "assistant", uuid: reply, ...at, message: { id, model: "claude-opus-5-6", usage: zero } },
    { type: "attachment", uuid: `came-${n}`, parentUuid: reply, ...at, attachment: { type: "model_call", source: "complete", came: { requestId: `req-${n}`, usage } } },
  ];
}

test("side calls outside the transcripts count once, and only with a response id", async () => {
  const root = logs("side-calls", {
    "p/s1.jsonl": [line("msg_a", 500), line("msg_both", 70, {}, "claude-opus-5-6")],
    "p/s1/subagents/model-calls/calls.jsonl.record": [
      ...sideCall("msg_side", 40),
      ...sideCall("msg_both", 70), // also in the transcript above
      ...sideCall(undefined, 9000), // nothing to tell it apart by
    ],
  });
  for (const pass of ["parsed", "cached"]) {
    const { records } = await collect({ roots: [root] });
    assert.deepEqual(records.map((r) => [r.id, r.output]).sort(), [["msg_a", 500], ["msg_both", 70], ["msg_side", 40]], pass);
    const side = records.find((r) => r.id === "msg_side")!;
    assert.deepEqual([side.model, side.input, side.project], ["claude-opus-5-6", 2000, "/work/demo"], pass);
  }
});

/** Price a set of log lines the way `ledgent report` does. */
async function reportOf(name: string, lines: unknown[]) {
  const { records } = await collect({ roots: [logs(name, { "p/s1.jsonl": lines })] });
  return buildReport(records);
}

const near = (got: number, want: number) => assert.ok(Math.abs(got - want) < 1e-12, `${got} != ${want}`);

test("a model with no known price counts its tokens and adds no dollars", async () => {
  const claude = [line("msg_a", 500)];
  const rep = await reportOf("unpriced", [...claude, line("msg_g", 40, {}, "glm-5.3")]);
  const alone = await reportOf("priced-only", claude);
  assert.equal(rep.totalCost, alone.totalCost);
  assert.equal(rep.unpricedTokens, 10 + 40 + 1000 + 100);
  assert.equal(rep.totalOutput, 540);
  const glm = rep.byModel.find((m) => m.model === "glm-5.3")!;
  assert.deepEqual([glm.cost, glm.turns, glm.output], [null, 1, 40]);
  assert.match(renderReport(rep), /\+ 1k tokens on models with no known price/);
  assert.match(renderReport(rep), /glm-5\.3 +unknown/);
  // The unpriced turn must not dilute the per-turn averages either.
  const perTurn = /main .*\$\S+ +100% +(\$\S+)/;
  assert.equal(renderReport(rep).match(perTurn)![1], renderReport(alone).match(perTurn)![1]);
});

test("Haiku 5.5 is billed by prompt length, cached tokens included", async () => {
  const rep = await reportOf("long", [
    line("msg_short", 100, {}, "claude-haiku-5-5", 99_890), // 10 + 100 + 99,890 = 100,000
    line("msg_long", 100, {}, "claude-haiku-5-5", 99_891),
  ]);
  const cost = Object.fromEntries(rep.byModel.map((m) => [m.model, m.cost!]));
  near(cost["haiku-5.5"]!, (10 * 0.1 + 100 * 0.5 + 99_890 * 0.01 + 100 * 0.2) / 1e6);
  near(cost["haiku-5.5:long"]!, (10 * 0.5 + 100 * 2.5 + 99_891 * 0.05 + 100 * 1) / 1e6);
});

/** The same line with extra usage fields. */
function withUsage(l: ReturnType<typeof line>, usage: Record<string, unknown>) {
  return { ...l, message: { ...l.message, usage: { ...l.message.usage, ...usage } } };
}

test("US-only inference costs 1.1x on every token", async () => {
  const [plain, us] = await Promise.all([
    reportOf("geo-global", [withUsage(line("msg_a", 500), { inference_geo: "global" })]),
    reportOf("geo-us", [withUsage(line("msg_a", 500), { inference_geo: "us" })]),
  ]);
  for (const b of plain.buckets) near(us.buckets.find((x) => x.key === b.key)!.cost, b.cost * 1.1);
  near(us.totalCost, plain.totalCost * 1.1);
  assert.match(renderReport(us), /US-only inference ×1\.1 on 1 turn/);
  assert.doesNotMatch(renderReport(plain), /US-only/);
});

test("web searches cost $10 per 1,000 on top of the tokens", async () => {
  const search = { server_tool_use: { web_search_requests: 3, web_fetch_requests: 9 } };
  const plain = await reportOf("no-search", [line("msg_a", 500)]);
  const rep = await reportOf("search", [
    withUsage(line("msg_a", 500), search),
    withUsage(line("msg_us", 0, {}, "claude-opus-5-5", 0), { ...search, inference_geo: "us", input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: {} }),
  ]);
  near(rep.totalCost, plain.totalCost + 0.03 + 0.03); // the US multiplier is on tokens only
  assert.equal(rep.webSearches, 6);
  assert.match(renderReport(rep), /web search +\$0\.060/);
  assert.doesNotMatch(renderReport(plain), /web search/);
});

test("a turn is billed at the price of its own day", async () => {
  const at = (id: string, timestamp: string) => line(id, 100, { timestamp }, "claude-sonnet-5-5", 1_000_000);
  const before = await reportOf("before", [at("msg_1", "2026-10-06T23:59:59.000Z")]);
  const later = await reportOf("later", [at("msg_2", "2026-10-07T00:00:00.000Z")]);
  near(before.buckets.find((b) => b.key === "cacheRead")!.cost, 0.2);
  near(later.buckets.find((b) => b.key === "cacheRead")!.cost, 0.1);
  assert.match(renderReport(before), /sonnet-5\.5 before 2026-10-07: \$2\/\$10\/\$0\.2/);
  assert.doesNotMatch(renderReport(later), /before 2026-10-07/);
});
