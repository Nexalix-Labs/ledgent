/**
 * `ledgent snapshot` and `ledgent history`, run as a user runs them: a separate
 * process with its own HOME, so nothing outside a temporary directory is read
 * or written.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const TMP = mkdtempSync(join(tmpdir(), "ledgent-snapshot-"));
after(() => rmSync(TMP, { recursive: true, force: true }));

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

/** A home directory with logs in it, and a way to run ledgent there. */
function home(name: string) {
  const dir = join(TMP, name);
  mkdirSync(dir, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, USERPROFILE: dir, NO_COLOR: "1", TZ: "UTC" };
  delete env.CLAUDE_CONFIG_DIR;
  return {
    dir,
    file: (month: string) => join(dir, ".ledgent", "snapshots", `${month}.json`),
    write(path: string, lines: unknown[]) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    },
    // execArgv carries the TypeScript loader this test itself runs under.
    run(args: string[], tz = "UTC") {
      const r = spawnSync(process.execPath, [...process.execArgv, CLI, ...args], { env: { ...env, TZ: tz }, encoding: "utf8" });
      return { code: r.status, out: r.stdout, err: r.stderr };
    },
  };
}

/** One response of exactly 1000 tokens: 100 fresh, 200 out, 700 cache read. */
function reply(id: string, timestamp: string, model = "claude-opus-5-6", session = "s1", cwd = "/work/demo") {
  return {
    type: "assistant",
    uuid: `line-${id}-${timestamp}`,
    sessionId: session,
    cwd,
    timestamp,
    message: { id, model, usage: { input_tokens: 100, output_tokens: 200, cache_read_input_tokens: 700, cache_creation_input_tokens: 0 } },
  };
}
const OPUS_COST = (100 * 4 + 200 * 20 + 700 * 0.2) / 1e6;

const LOG = ".claude/projects/demo/s1.jsonl";

test("a month runs from local midnight to local midnight", () => {
  const h = home("boundary");
  h.write(LOG, [
    reply("nov", "2026-11-30T14:59:59.999Z"), // Tokyo is UTC+9: still 30 November
    reply("dec-first", "2026-11-30T15:00:00.000Z"),
    reply("dec-last", "2026-12-31T14:59:59.999Z"),
    reply("jan", "2026-12-31T15:00:00.000Z"),
  ]);
  const snap = (month: string, tz: string) => {
    const r = h.run(["snapshot", "--month", month, "--json"], tz);
    assert.equal(r.code, 0, r.err);
    return JSON.parse(r.out);
  };
  const dec = snap("2026-12", "Asia/Tokyo");
  assert.deepEqual([dec.responses, dec.firstDay, dec.lastDay], [2, "2026-12-01", "2026-12-31"]);
  assert.equal(snap("2026-11", "Asia/Tokyo").responses, 1);

  rmSync(join(h.dir, ".ledgent"), { recursive: true });
  assert.equal(snap("2026-11", "UTC").responses, 2);
  assert.equal(snap("2026-12", "UTC").responses, 2);
});

test("a response logged across midnight belongs to one month only", () => {
  const h = home("straddle");
  const first = reply("msg", "2026-11-30T23:59:59.000Z");
  first.message.usage.output_tokens = 1; // still streaming
  h.write(LOG, [first, reply("msg", "2026-12-01T00:00:01.000Z"), reply("other", "2026-11-30T12:00:00.000Z")]);
  assert.equal(JSON.parse(h.run(["snapshot", "--month", "2026-11", "--json"]).out).responses, 1);
  assert.equal(JSON.parse(h.run(["snapshot", "--month", "2026-12", "--json"]).out).responses, 1);
});

test("a snapshot never shrinks", () => {
  const h = home("shrink");
  h.write(LOG, [reply("a", "2026-12-01T10:00:00.000Z"), reply("b", "2026-12-02T10:00:00.000Z")]);
  h.write(".claude/projects/demo/s2.jsonl", [reply("c", "2026-12-02T11:00:00.000Z", undefined, "s2")]);
  assert.equal(h.run(["snapshot", "--month", "2026-12"]).code, 0);
  const recorded = readFileSync(h.file("2026-12"), "utf8");
  assert.equal(JSON.parse(recorded).tokens.total, 3000);

  // Claude Code cleans up one transcript, then all of them.
  for (const gone of ["s2.jsonl", "s1.jsonl"]) {
    rmSync(join(h.dir, ".claude/projects/demo", gone));
    const r = h.run(["snapshot", "--month", "2026-12"]);
    assert.equal(r.code, 0);
    assert.match(r.err, /kept .*2026-12\.json: it holds 3,000 tokens/);
    assert.equal(readFileSync(h.file("2026-12"), "utf8"), recorded);
  }

  h.write(LOG, ["a", "b", "c", "d"].map((id) => reply(id, "2026-12-03T10:00:00.000Z")));
  assert.match(h.run(["snapshot", "--month", "2026-12"]).err, /saved/);
  assert.equal(JSON.parse(readFileSync(h.file("2026-12"), "utf8")).tokens.total, 4000);
  assert.deepEqual(readdirSync(join(h.dir, ".ledgent/snapshots")), ["2026-12.json"], "no temporary files left");
});

test("every profile is read by default, --root narrows it, a shared response counts once", () => {
  const h = home("roots");
  h.write(LOG, [reply("a", "2026-12-01T10:00:00.000Z"), reply("b", "2026-12-02T10:00:00.000Z")]);
  h.write(".claude-work/projects/other/s9.jsonl", [
    reply("b", "2026-12-02T10:00:00.000Z", undefined, "s9", "/work/other"),
    reply("g", "2026-12-02T12:00:00.000Z", "glm-5.3", "s9", "/work/other"),
  ]);
  const main = join(h.dir, ".claude/projects");
  const work = join(h.dir, ".claude-work/projects");

  const all = JSON.parse(h.run(["snapshot", "--month", "2026-12", "--json"]).out);
  assert.deepEqual(all, JSON.parse(readFileSync(h.file("2026-12"), "utf8")), "--json prints the file");
  assert.equal(all.version, 1);
  assert.deepEqual(all.tokens, { input: 300, output: 600, cacheRead: 2100, cacheWrite5m: 0, cacheWrite1h: 0, total: 3000 });
  assert.deepEqual([all.responses, all.sessions, all.unpricedTokens], [3, 2, 1000]);
  assert.ok(Math.abs(all.cost - 2 * OPUS_COST) < 1e-12);
  assert.deepEqual(all.models.map((m: any) => [m.model, m.responses, m.cost === null]), [["opus-5.6", 2, false], ["glm-5.3", 1, true]]);
  assert.deepEqual(all.projects.map((p: any) => [p.project, p.tokens.total]), [["/work/demo", 2000], ["/work/other", 1000]]);
  assert.deepEqual(all.roots.map((r: any) => [r.root, r.tokens.total, r.cost === null]), [[main, 2000, false], [work, 1000, true]]);
  assert.deepEqual([all.heaviestDay.day, all.heaviestDay.tokens.total], ["2026-12-02", 2000]);

  rmSync(join(h.dir, ".ledgent"), { recursive: true });
  const one = JSON.parse(h.run(["snapshot", "--month", "2026-12", "--json", "--root", work]).out);
  assert.deepEqual([one.responses, one.roots.length], [2, 1]);
  const both = JSON.parse(h.run(["snapshot", "--month", "2026-12", "--json", "--root", work, "--root", main]).out);
  assert.deepEqual([both.responses, both.roots.length], [3, 2]);

  // report keeps its own default: the main profile only.
  assert.equal(JSON.parse(h.run(["report", "--all", "--json"]).out).turns, 2);
});

test("the days add up to the month, each split by model", () => {
  const h = home("days");
  h.write(LOG, [
    reply("a", "2026-12-01T10:00:00.000Z"),
    reply("b", "2026-12-01T11:00:00.000Z", "claude-sonnet-5-6"),
    reply("c", "2026-12-03T23:30:00.000Z"), // already the 4th in Tokyo
    reply("g", "2026-12-03T10:00:00.000Z", "glm-5.3"),
  ]);
  const snap = JSON.parse(h.run(["snapshot", "--month", "2026-12", "--json"], "Asia/Tokyo").out);
  assert.deepEqual(snap.days.map((d: any) => [d.day, d.responses]), [["2026-12-01", 2], ["2026-12-03", 1], ["2026-12-04", 1]]);
  assert.deepEqual(snap.days[0].models.map((m: any) => m.model).sort(), ["opus-5.6", "sonnet-5.6"]);
  assert.equal(snap.days[1].cost, null, "a day on a model with no known price has no known cost");

  const sum = (rows: any[], pick: (r: any) => number) => rows.reduce((s, r) => s + pick(r), 0);
  for (const rows of [snap.days, snap.days.flatMap((d: any) => d.models)]) {
    for (const kind of Object.keys(snap.tokens)) assert.equal(sum(rows, (r) => r.tokens[kind]), snap.tokens[kind], kind);
    assert.equal(sum(rows, (r) => r.responses), snap.responses);
    assert.equal(sum(rows, (r) => r.unpricedTokens), snap.unpricedTokens);
    assert.ok(Math.abs(sum(rows, (r) => r.cost ?? 0) - snap.cost) < 1e-12);
  }
});

test("a month whose logs start late is marked, per log directory", () => {
  const h = home("partial");
  const old = reply("old", "2026-10-05T10:00:00.000Z");
  h.write(LOG, [reply("a", "2026-11-26T10:00:00.000Z"), reply("b", "2026-12-02T10:00:00.000Z")]);
  // This profile goes back further, which says nothing about the other one.
  h.write(".claude-work/projects/p/s2.jsonl", [old, reply("c", "2026-11-10T10:00:00.000Z")]);
  // And this one starts late too, but spent nothing in November.
  h.write(".claude-new/projects/p/s3.jsonl", [reply("d", "2026-12-05T10:00:00.000Z")]);

  const nov = JSON.parse(h.run(["snapshot", "--month", "2026-11", "--json"]).out);
  assert.equal(nov.partial, true);
  assert.deepEqual(
    Object.fromEntries(nov.roots.map((r: any) => [r.root.slice(h.dir.length + 1), r.firstLog])),
    { ".claude/projects": "2026-11-26", ".claude-new/projects": "2026-12-05", ".claude-work/projects": "2026-10-05" },
  );
  const shown = h.run(["snapshot", "--month", "2026-11"]).out;
  assert.match(shown, /incomplete +\.claude logs from 2026-11-26\n/);
  assert.doesNotMatch(shown, /claude-new|claude-work/);

  h.write(".claude-new/projects/p/s3.jsonl", [old]);
  assert.equal(JSON.parse(h.run(["snapshot", "--month", "2026-12", "--json"]).out).partial, false);
  const { out } = h.run(["history"]);
  assert.match(out, /2026-11\* /);
  assert.match(out, /2026-12 /);
  assert.match(out, /\* 2026-11 is incomplete: \.claude logs from 2026-11-26\n/);
  assert.deepEqual(JSON.parse(h.run(["history", "--json"]).out).map((r: any) => r.partial), [true, false]);
});

test("a complete month stays complete when only the logs before it are deleted", () => {
  const h = home("complete");
  h.write(LOG, [reply("nov", "2026-11-20T10:00:00.000Z")]);
  h.write(".claude/projects/demo/s2.jsonl", [reply("dec", "2026-12-03T10:00:00.000Z")]);
  const snap = () => JSON.parse(h.run(["snapshot", "--month", "2026-12", "--json"]).out);
  assert.equal(snap().partial, false);
  rmSync(join(h.dir, LOG));
  const again = snap();
  assert.deepEqual([again.partial, again.roots[0].firstLog], [false, "2026-11-20"]);
});

test("--prices sets the price of another vendor's model, and the file says so", () => {
  const h = home("prices");
  h.write(LOG, [reply("g", "2026-12-02T12:00:00.000Z", "glm-5.3")]);
  const rates = { input: 1, output: 3, cacheRead: 0.1, cacheWrite5m: 1, cacheWrite1h: 1 };
  writeFileSync(join(h.dir, "px.json"), JSON.stringify({ "glm-5.3": rates }));
  const snap = JSON.parse(h.run(["snapshot", "--month", "2026-12", "--json", "--prices", join(h.dir, "px.json")]).out);
  assert.ok(Math.abs(snap.cost - (100 + 600 + 70) / 1e6) < 1e-12);
  assert.deepEqual([snap.unpricedTokens, snap.priceOverrides], [0, { "glm-5.3": rates }]);

  writeFileSync(join(h.dir, "px.json"), JSON.stringify({ "glm-5.3": { input: 1, output: 3 } }));
  const r = h.run(["report", "--all", "--json", "--prices", join(h.dir, "px.json")]);
  assert.match(r.err, /needs cacheRead, cacheWrite5m, cacheWrite1h/);
  assert.equal(JSON.parse(r.out).byModel[0].cost, null);
});

test("history lists the recorded months", () => {
  const h = home("history");
  assert.match(h.run(["history"]).out, /No months recorded yet/);
  assert.deepEqual(JSON.parse(h.run(["history", "--json"]).out), []);

  h.write(LOG, [
    reply("a", "2026-12-01T10:00:00.000Z"),
    reply("b", "2026-11-02T10:00:00.000Z"),
    reply("g1", "2026-11-02T10:00:00.000Z", "glm-5.3"),
    reply("g2", "2026-11-02T10:00:00.000Z", "glm-5.3"),
  ]);
  for (const m of ["2026-12", "2026-11"]) assert.equal(h.run(["snapshot", "--month", m]).code, 0);
  const rows = JSON.parse(h.run(["history", "--json"]).out);
  assert.deepEqual(
    rows.map((r: any) => [r.month, r.tokens, r.responses, r.topModel, r.unpricedTokens]),
    [["2026-11", 3000, 3, "glm-5.3", 2000], ["2026-12", 1000, 1, "opus-5.6", 0]],
  );
  const { out, code } = h.run(["history"]);
  assert.equal(code, 0);
  assert.match(out, /2026-11\* +3k +\$0\.005\+ +3 +glm-5\.3/);
  assert.match(out, /2026-12 +1k +\$0\.005 +1 +opus-5\.6/);
});

test("nothing to record writes nothing, a bad month and a damaged file are errors", () => {
  const h = home("edges");
  h.write(LOG, [reply("a", "2026-12-01T10:00:00.000Z")]);
  const empty = h.run(["snapshot", "--month", "2025-01"]);
  assert.equal(empty.code, 0);
  assert.match(empty.err, /no billable usage in 2025-01/);
  assert.ok(!existsSync(h.file("2025-01")));

  for (const bad of ["2026-13", "2026-1", "december", "../../x"]) assert.equal(h.run(["snapshot", "--month", bad]).code, 2, bad);

  assert.equal(h.run(["snapshot", "--month", "2026-12"]).code, 0);
  writeFileSync(h.file("2026-12"), "{ half a file");
  const damaged = h.run(["snapshot", "--month", "2026-12"]);
  assert.equal(damaged.code, 1);
  assert.match(damaged.err, /not valid JSON/);
  assert.equal(readFileSync(h.file("2026-12"), "utf8"), "{ half a file");
});
