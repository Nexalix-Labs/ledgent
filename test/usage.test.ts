/**
 * Reading usage out of session logs: one API response is billed once.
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
after(() => rmSync(TMP, { recursive: true, force: true }));

const { collect } = await import("../src/parse.js");

let n = 0;

/** One assistant line as Claude Code writes it: a fresh uuid on every line. */
function line(id: string | undefined, output: number, extra: Record<string, unknown> = {}) {
  return {
    type: "assistant",
    uuid: `uuid-${++n}`,
    sessionId: "s1",
    cwd: "/work/demo",
    timestamp: "2026-12-10T12:00:00.000Z",
    ...extra,
    message: {
      id,
      model: "claude-opus-5-5",
      usage: {
        input_tokens: 10,
        output_tokens: output,
        cache_read_input_tokens: 1000,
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
    const { records } = await collect({ root });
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
  const { records } = await collect({ root });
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
  const { records } = await collect({ root });
  assert.deepEqual(records.map((r) => r.output).sort((a, b) => a - b), [9, 11, 11]);
});
