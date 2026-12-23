/**
 * Model pricing, USD per 1M tokens.
 *
 * Buckets map 1:1 to Anthropic usage fields, which are mutually exclusive:
 *   input       -> usage.input_tokens                 (fresh, uncached)
 *   output      -> usage.output_tokens
 *   cacheRead   -> usage.cache_read_input_tokens      (0.025x to 0.1x input)
 *   cacheWrite5m-> usage.cache_creation.ephemeral_5m  (1.25x input)
 *   cacheWrite1h-> usage.cache_creation.ephemeral_1h  (2.0x input)
 *
 * Numbers below are Anthropic's published rates, flagged `estimated` where the
 * page does not list the model. Another vendor's model has no price here at all.
 * Override any of it with a JSON file passed via `--prices <file>` (same shape,
 * partial allowed for models that have a built-in rate).
 */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  estimated?: boolean;
}

// Derive the cache rates from a base input+output pair. Writes cost the same
// multiple on every model; reads do not, so that multiple is an argument.
function tier(input: number, output: number, readRate = 0.1, estimated = false): ModelPrice {
  return {
    input,
    output,
    cacheRead: input * readRate,
    cacheWrite5m: input * 1.25,
    cacheWrite1h: input * 2.0,
    estimated,
  };
}

/**
 * Public Anthropic sticker prices per 1M tokens, keyed `family-version`
 * (source: platform.claude.com/docs/en/about-claude/pricing, read 2026-12-23).
 *
 * The version is part of the key because the rate moves within a family: Sonnet
 * 5 bills $2/$10 while Sonnet 4.6 bills $3/$15, and the retired Opus 4.1 is 3x
 * Opus 5. Collapsing to a bare `sonnet`/`opus` would misprice any log that mixes
 * generations, which every long-lived ~/.claude/projects does.
 *
 * Cache reads are 0.025x input on Fable/Mythos 5.1 and later, 0.05x on
 * Opus/Sonnet 5.5 and later, 0.1x on everything else.
 */
export const PRICES: Record<string, ModelPrice> = {
  "fable-5.2": tier(8, 40, 0.025),
  "fable-5.1": tier(10, 50, 0.025),
  "fable-5": tier(10, 50),
  "mythos-5.2": tier(8, 40, 0.025),
  "mythos-5.1": tier(10, 50, 0.025),
  "mythos-5": tier(10, 50),
  "opus-5.6": tier(4, 20, 0.05),
  "opus-5.5": tier(4, 20, 0.05),
  "opus-5": tier(5, 25),
  "opus-4.8": tier(5, 25),
  "opus-4.7": tier(5, 25),
  "opus-4.6": tier(5, 25),
  "opus-4.5": tier(5, 25),
  "opus-4.1": tier(15, 75),
  "opus-4": tier(15, 75),
  "sonnet-5.6": tier(2, 10, 0.05),
  "sonnet-5.5": tier(2, 10, 0.05),
  "sonnet-5": tier(2, 10),
  "sonnet-4.6": tier(3, 15),
  "sonnet-4.5": tier(3, 15),
  "sonnet-4": tier(3, 15),
  "haiku-5.5": tier(0.1, 0.5),
  "haiku-4.5": tier(1, 5),
  // Off the page since its retirement: the last published rate, read 2026-08-16.
  "haiku-3.5": tier(0.8, 4, 0.1, true),
};

/**
 * Fast mode (`usage.speed === "fast"`, what Claude Code's /fast toggles) is the
 * same model served at higher output speed for double the rate. A model that is
 * not here keeps its standard rate regardless of the flag.
 */
export const FAST_PRICES: Record<string, ModelPrice> = {
  "fable-5.2": tier(16, 80, 0.025),
  "mythos-5.2": tier(16, 80, 0.025),
  "opus-5.6": tier(8, 40, 0.05),
  "opus-5.5": tier(8, 40, 0.05),
  "opus-5": tier(10, 50),
  // Fast mode left this model, and the page, on 2026-11-30. Older logs keep it.
  "opus-4.8": tier(10, 50, 0.1, true),
};

/**
 * Haiku 5.5 charges more for the whole request once its prompt (fresh input,
 * cache reads and cache writes together) is over 100,000 tokens. No other model
 * is priced by prompt length.
 */
export const LONG_PRICES: Record<string, ModelPrice> = {
  "haiku-5.5": tier(0.5, 2.5),
};
const LONG_PROMPT = 100_000;

/** Rates that moved. A turn is billed at the price of its own day (UTC). */
export const PAST_PRICES: Array<{ model: string; before: string; price: ModelPrice }> = [
  // Cache reads cut from 0.1x to 0.05x, platform.claude.com release notes.
  { model: "sonnet-5.5", before: "2026-10-07", price: tier(2, 10) },
];

/** US-only inference (`usage.inference_geo === "us"`) costs 1.1x on every token. */
export const US_ONLY = 1.1;

/** $10 per 1,000 web searches, on top of the tokens they bring in. */
const WEB_SEARCH = 10 / 1000;

/** When the built-in rates were last sourced. Prices are data with a date, not
 *  eternal constants — they have already changed more than once. Shown in output. */
export const RATES_AS_OF = "2026-12-23";

const ZERO: ModelPrice = tier(0, 0);
const FAST_SUFFIX = ":fast";
const LONG_SUFFIX = ":long";
const FAMILIES = ["opus", "sonnet", "haiku", "fable", "mythos"];

/**
 * Split a model id into family + dotted version. Version digits follow the
 * family in modern ids (claude-sonnet-4-5-20250929) and precede it in the 3.x
 * era (claude-3-5-haiku-20241022); an 8-digit run is a release date, not a
 * version. Also parses the keys this module emits, keeping priceKey idempotent.
 */
function split(model: string): { family: string; version: string } | null {
  const parts = model
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((p) => p && !/^\d{8}$/.test(p));
  const at = parts.findIndex((p) => FAMILIES.includes(p));
  if (at < 0) return null;
  const digits: string[] = [];
  for (let i = at + 1; i < parts.length && /^\d+$/.test(parts[i]!); i++) digits.push(parts[i]!);
  if (!digits.length) {
    for (let i = at - 1; i >= 0 && /^\d+$/.test(parts[i]!); i--) digits.unshift(parts[i]!);
  }
  return { family: parts[at]!, version: digits.join(".") };
}

/** Numeric compare of dotted versions, so 4.10 ranks above 4.9. */
function vcmp(a: string, b: string): number {
  const x = a.split(".");
  const y = b.split(".");
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = Number(x[i] ?? 0) - Number(y[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/**
 * Collapse a raw model id to a pricing key of `family-version`, plus `:fast`
 * for fast mode or `:long` for a prompt past the model's length threshold.
 *   claude-opus-4-8[1m]      -> opus-4.8
 *   claude-sonnet-5          -> sonnet-5
 *   claude-3-5-haiku-2024... -> haiku-3.5
 *   claude-opus-5 (fast)     -> opus-5:fast
 *   claude-haiku-5-5 (150k)  -> haiku-5.5:long
 *   runware:100@1            -> "" (not an Anthropic model)
 *   <synthetic>              -> "" (never billed)
 * Idempotent: the report groups rows by this key and then prices each group by
 * feeding the key straight back in, so priceKey(priceKey(x)) === priceKey(x).
 */
export function priceKey(model: string, fast = false, prompt = 0): string {
  const p = split(model);
  if (!p) return "";
  const raw = model.toLowerCase();
  const key = p.family + (p.version ? "-" + p.version : "");
  if (fast || raw.endsWith(FAST_SUFFIX)) return key + FAST_SUFFIX;
  const long = raw.endsWith(LONG_SUFFIX) || (prompt > LONG_PROMPT && lookup(LONG_PRICES, key, false) !== null);
  return key + (long ? LONG_SUFFIX : "");
}

/**
 * Rate for a `family-version` key from one table: exact match, else the nearest
 * catalogued version of that family. A bare family alias (the logs do carry a
 * plain `opus`) reads as the newest; an uncatalogued version takes the nearest
 * older one. Approximations are flagged `estimated`.
 *
 * `clampOldest` decides what happens below the oldest entry. The standard table
 * clamps: a pre-catalogue Sonnet is still a Sonnet. The premium tables must not:
 * a model older than the first one with a premium never had it, so it falls
 * through to its standard rate instead of inheriting the surcharge.
 */
function lookup(
  table: Record<string, ModelPrice>,
  key: string,
  clampOldest = true,
): ModelPrice | null {
  const exact = table[key];
  if (exact) return exact;
  const dash = key.indexOf("-");
  const family = dash < 0 ? key : key.slice(0, dash);
  const version = dash < 0 ? "" : key.slice(dash + 1);
  const sibs = Object.keys(table)
    .filter((k) => k.startsWith(family + "-"))
    .sort((a, b) => vcmp(a.slice(family.length + 1), b.slice(family.length + 1)));
  if (!sibs.length) return null;
  const older = [...sibs].reverse().find((k) => vcmp(k.slice(family.length + 1), version) <= 0);
  const pick = version ? (older ?? (clampOldest ? sibs[0] : undefined)) : sibs[sibs.length - 1];
  if (!pick) return null;
  return { ...table[pick]!, estimated: true };
}

/**
 * Rate for one turn: `when` picks the price of its day, `prompt` (all input
 * tokens, cached or not) the length tier. null means the price is unknown, as
 * for another vendor's model that ran through Claude Code: charging nothing or
 * charging Claude's rate would both be wrong.
 * (<synthetic> is filtered out upstream in parse.ts and never reaches here.)
 */
export function priceFor(
  model: string,
  overrides: Record<string, Partial<ModelPrice>> = {},
  fast = false,
  when?: Date,
  prompt = 0,
): ModelPrice | null {
  const key = priceKey(model, fast, prompt);
  const [plain, mode] = key.split(":") as [string, string?];
  const premium = mode === "fast" ? FAST_PRICES : mode === "long" ? LONG_PRICES : null;
  const past = PAST_PRICES.find((p) => p.model === key && when && when.getTime() < Date.parse(p.before));
  // No premium tier means standard rate, not a doubled one.
  const base = (premium && lookup(premium, plain, false)) ?? past?.price ?? lookup(PRICES, plain);
  const ov = overrides[key || model];
  return ov ? { ...(base ?? ZERO), ...ov } : base;
}

export interface UsageBuckets {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  webSearches: number;
  usOnly: boolean;
}

/** The priced components of one record: five kinds of tokens and web searches. */
export interface CostParts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  webSearch: number;
}

/** What a record on a model with no known price adds to the total. */
export const NO_COST: CostParts = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, webSearch: 0 };

/** Per-bucket USD for one usage record. Summing these IS the record's total cost. */
export function costParts(u: UsageBuckets, p: ModelPrice): CostParts {
  const perToken = (u.usOnly ? US_ONLY : 1) / 1_000_000;
  return {
    input: u.input * p.input * perToken,
    output: u.output * p.output * perToken,
    cacheRead: u.cacheRead * p.cacheRead * perToken,
    cacheWrite5m: u.cacheWrite5m * p.cacheWrite5m * perToken,
    cacheWrite1h: u.cacheWrite1h * p.cacheWrite1h * perToken,
    webSearch: u.webSearches * WEB_SEARCH,
  };
}

/** Cost in USD for one usage record under a given price. */
export function costOf(u: UsageBuckets, p: ModelPrice): number {
  const c = costParts(u, p);
  return c.input + c.output + c.cacheRead + c.cacheWrite5m + c.cacheWrite1h + c.webSearch;
}
