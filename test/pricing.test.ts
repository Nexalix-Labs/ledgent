/**
 * Pricing catalogue checks.
 *
 * The rate table is the one place where a silent error turns into a wrong
 * dollar figure on every line of every report, so it gets checked against the
 * published numbers rather than against itself. DOC below is transcribed from
 * platform.claude.com/docs/en/about-claude/pricing (read 2026-12-23), including
 * the cache columns, which the docs publish independently of the base rate, so
 * comparing against them verifies the derived cache multipliers too.
 *
 * Run with `npm test`. Zero dependencies beyond tsx, already a devDependency.
 */
import { PRICES, FAST_PRICES, LONG_PRICES, RATES_AS_OF, priceKey, priceFor } from "../src/pricing.js";

let fail = 0;
let pass = 0;

// Cache rates are derived (input * 0.1 and friends), so compare at float precision.
const norm = (v: unknown): unknown =>
  typeof v === "number" ? Number(v.toFixed(10)) : Array.isArray(v) ? v.map(norm) : v;

function eq(name: string, got: unknown, want: unknown): void {
  if (JSON.stringify(norm(got)) === JSON.stringify(norm(want))) {
    pass++;
    return;
  }
  fail++;
  console.log(`FAIL ${name}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`);
}

// --- priceKey: model ids as they actually appear in ~/.claude/projects -------
eq("opus 5.6", priceKey("claude-opus-5-6"), "opus-5.6");
eq("sonnet 5.5", priceKey("claude-sonnet-5-5"), "sonnet-5.5");
eq("opus 5", priceKey("claude-opus-5"), "opus-5");
eq("opus 4.8", priceKey("claude-opus-4-8"), "opus-4.8");
eq("opus 4.8 with context suffix", priceKey("claude-opus-4-8[1m]"), "opus-4.8");
eq("sonnet 5", priceKey("claude-sonnet-5"), "sonnet-5");
eq("fable 5", priceKey("claude-fable-5"), "fable-5");
eq("mythos 5", priceKey("claude-mythos-5"), "mythos-5");
eq("dated id drops the release date", priceKey("claude-haiku-4-5-20251001"), "haiku-4.5");
eq("3.x id carries its version first", priceKey("claude-3-5-haiku-20241022"), "haiku-3.5");
eq("3.7 sonnet", priceKey("claude-3-7-sonnet-20250219"), "sonnet-3.7");
eq("opus 4.1", priceKey("claude-opus-4-1-20250805"), "opus-4.1");
eq("proxied id", priceKey("anthropic:claude@opus-4.8"), "opus-4.8");
eq("bare family alias", priceKey("opus"), "opus");
eq("fast flag", priceKey("claude-opus-5", true), "opus-5:fast");
eq("haiku 5.5 at the threshold", priceKey("claude-haiku-5-5", false, 100_000), "haiku-5.5");
eq("haiku 5.5 over the threshold", priceKey("claude-haiku-5-5", false, 100_001), "haiku-5.5:long");
eq("no other model is priced by prompt length", priceKey("claude-opus-5-6", false, 900_000), "opus-5.6");

// Third-party ids share these logs and must never inherit an Anthropic rate.
for (const m of ["runware:100@1", "google:4@3", "Qwen3.5-4B-Instruct", "bytedance:seedance@2.0", "deepseek-flash", "glm-5.3-flash", ""]) {
  eq(`third-party ${m || "<empty>"} has no key`, priceKey(m), "");
}

// --- idempotency ------------------------------------------------------------
// aggregate.ts groups rows by priceKey and then prices each group by feeding
// the key back into priceFor, so the key must be a fixed point.
const KEYS = [
  ...Object.keys(PRICES),
  ...Object.keys(FAST_PRICES).map((k) => k + ":fast"),
  ...Object.keys(LONG_PRICES).map((k) => k + ":long"),
];
for (const k of KEYS) {
  eq(`key ${k} is a fixed point`, priceKey(k), k);
  eq(
    `key ${k} round-trips to the same rate`,
    priceFor(k),
    priceFor(k.replace(/:.*/, ""), {}, k.endsWith(":fast"), undefined, k.endsWith(":long") ? 100_001 : 0),
  );
}

// --- rates vs the published table -------------------------------------------
// [base input, 5m cache write, 1h cache write, cache hit, output] per 1M tokens.
const DOC: Record<string, [number, number, number, number, number]> = {
  "fable-5.2": [8, 10, 16, 0.2, 40],
  "mythos-5.2": [8, 10, 16, 0.2, 40],
  "fable-5.1": [10, 12.5, 20, 0.25, 50],
  "mythos-5.1": [10, 12.5, 20, 0.25, 50],
  "fable-5": [10, 12.5, 20, 1, 50],
  "mythos-5": [10, 12.5, 20, 1, 50],
  "opus-5.6": [4, 5, 8, 0.2, 20],
  "opus-5.5": [4, 5, 8, 0.2, 20],
  "opus-5": [5, 6.25, 10, 0.5, 25],
  "opus-4.8": [5, 6.25, 10, 0.5, 25],
  "opus-4.7": [5, 6.25, 10, 0.5, 25],
  "opus-4.6": [5, 6.25, 10, 0.5, 25],
  "opus-4.5": [5, 6.25, 10, 0.5, 25],
  "opus-4.1": [15, 18.75, 30, 1.5, 75],
  "opus-4": [15, 18.75, 30, 1.5, 75],
  "sonnet-5.6": [2, 2.5, 4, 0.1, 10],
  "sonnet-5.5": [2, 2.5, 4, 0.1, 10],
  "sonnet-5": [2, 2.5, 4, 0.2, 10],
  "sonnet-4.6": [3, 3.75, 6, 0.3, 15],
  "sonnet-4.5": [3, 3.75, 6, 0.3, 15],
  "sonnet-4": [3, 3.75, 6, 0.3, 15],
  "haiku-5.5": [0.1, 0.125, 0.2, 0.01, 0.5], // prompts up to 100,000 tokens
  "haiku-5.5:long": [0.5, 0.625, 1, 0.05, 2.5], // prompts over 100,000 tokens
  "haiku-4.5": [1, 1.25, 2, 0.1, 5],
};

const row = (m: string, isFast = false, when?: Date, prompt = 0) => {
  const p = priceFor(m, {}, isFast, when, prompt)!;
  return [p.input, p.cacheWrite5m, p.cacheWrite1h, p.cacheRead, p.output, p.estimated];
};
const published = [
  ...Object.keys(PRICES).filter((k) => !PRICES[k]!.estimated),
  ...Object.keys(LONG_PRICES).map((k) => k + ":long"),
];
eq("catalogue matches the published model list", published.sort(), Object.keys(DOC).sort());
for (const [k, want] of Object.entries(DOC)) eq(`${k} rates`, row(k), [...want, false]);
// Gone from the page since its retirement: kept at its last published rate, flagged.
eq("haiku 3.5 is an estimate now", row("claude-3-5-haiku-20241022"), [0.8, 1, 1.6, 0.08, 4, true]);

// --- prompt length: Haiku 5.5 only, cache tokens included ---------------------
eq("haiku 5.5 long prompt", row("claude-haiku-5-5", false, undefined, 100_001), [...DOC["haiku-5.5:long"]!, false]);
eq("haiku 5.5 short prompt", row("claude-haiku-5-5", false, undefined, 100_000), [...DOC["haiku-5.5"]!, false]);
eq("haiku 4.5 has one price", row("claude-haiku-4-5", false, undefined, 150_000), [...DOC["haiku-4.5"]!, false]);

// --- a rate that moved: each turn is billed at the price of its own day -------
// Release notes, 2026-10-07: Sonnet 5.5 cache reads went from $0.20 to $0.10.
const day = (s: string) => new Date(s);
eq("sonnet 5.5 before the cut", row("claude-sonnet-5-5", false, day("2026-10-06T23:59:59Z")), [2, 2.5, 4, 0.2, 10, false]);
eq("sonnet 5.5 after the cut", row("claude-sonnet-5-5", false, day("2026-10-07T00:00:00Z")), [2, 2.5, 4, 0.1, 10, false]);
eq("sonnet 5.6 never had the old price", row("claude-sonnet-5-6", false, day("2026-10-01T00:00:00Z"))[3], 0.1);

// --- fast mode, from its own table on the same page ---------------------------
const FAST_DOC: Record<string, [number, number]> = {
  "fable-5.2": [16, 80],
  "mythos-5.2": [16, 80],
  "opus-5.6": [8, 40],
  "opus-5.5": [8, 40],
  "opus-5": [10, 50],
};
const fast = (m: string) => priceFor(m, {}, true)!;
eq(
  "fast catalogue matches the published list",
  Object.keys(FAST_PRICES).filter((k) => !FAST_PRICES[k]!.estimated).sort(),
  Object.keys(FAST_DOC).sort(),
);
for (const [k, want] of Object.entries(FAST_DOC)) eq(`${k} fast rates`, [fast(k).input, fast(k).output], want);
// "Prompt caching multipliers apply on top of fast mode prices."
eq("opus 5 fast cache follows the doubled base", fast("claude-opus-5").cacheRead, 1);
eq("opus 5.6 fast cache keeps its 0.05x", fast("claude-opus-5-6").cacheRead, 0.4);
eq("fable 5.2 fast cache keeps its 0.025x", fast("claude-fable-5-2").cacheRead, 0.4);
// Removed 2026-11-30, but turns logged before that were billed at the premium.
eq("opus 4.8 fast is an estimate now", [fast("claude-opus-4-8").input, fast("claude-opus-4-8").output, fast("claude-opus-4-8").estimated], [10, 50, true]);
// Fast mode does not exist on these; the flag must not invent a premium.
eq("sonnet fast bills standard", [fast("claude-sonnet-5").input, fast("claude-sonnet-5").estimated], [2, false]);
eq("opus 4.6 predates fast mode", fast("claude-opus-4-6").input, 5);
eq("opus 4.7 has no fast tier", fast("claude-opus-4-7").input, 5);

// --- fallbacks, every one flagged estimated ---------------------------------
const est = (m: string, f = false) => [priceFor(m, {}, f)?.input, priceFor(m, {}, f)?.estimated];
eq("bare opus takes the newest", est("opus"), [4, true]);
eq("bare sonnet takes the newest", est("sonnet"), [2, true]);
eq("bare fable takes the newest", est("fable"), [8, true]);
eq("uncatalogued newer model takes the nearest older", est("claude-opus-6"), [4, true]);
eq("uncatalogued newer model keeps its fast premium", est("claude-opus-6", true), [8, true]);
eq("pre-catalogue sonnet takes the oldest", est("claude-3-7-sonnet-20250219"), [3, true]);
// Another vendor's model: the price is unknown, which is neither $0 nor Claude's.
for (const m of ["Qwen3.5-4B-Instruct", "deepseek-flash", "glm-5.3"]) eq(`${m} has no price`, priceFor(m), null);

// --- --prices overrides, keyed as the report prints them --------------------
eq("override by key", priceFor("claude-sonnet-5", { "sonnet-5": { input: 99 } })?.input, 99);
eq("override by fast key", priceFor("claude-opus-5", { "opus-5:fast": { output: 7 } }, true)?.output, 7);
eq("override leaves other rates alone", priceFor("claude-sonnet-5", { "sonnet-5": { input: 99 } })?.output, 10);
const glm = { input: 1, output: 3, cacheRead: 0.2, cacheWrite5m: 1, cacheWrite1h: 1 };
eq("override prices another vendor's model by its raw id", priceFor("glm-5.3", { "glm-5.3": glm }), { ...glm, estimated: false });

eq("RATES_AS_OF is stamped", RATES_AS_OF, "2026-12-23");

console.log(
  fail === 0
    ? `pricing: ${pass} checks passed (${Object.keys(DOC).length} published rows)`
    : `pricing: ${fail} of ${fail + pass} checks FAILED`,
);
process.exit(fail === 0 ? 0 : 1);
