/**
 * Monthly snapshots: the record that outlives the logs.
 *
 * Claude Code deletes old transcripts (after 30 days by default), and the spend
 * they documented goes with them. A snapshot keeps one month's totals in
 * ~/.ledgent/snapshots/YYYY-MM.json. Because the logs behind it only ever
 * disappear, a snapshot is never replaced by a smaller one.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildReport, modelKey } from "./aggregate.js";
import type { UsageRecord } from "./parse.js";
import { RATES_AS_OF, type ModelPrice } from "./pricing.js";

const DIR = join(homedir(), ".ledgent", "snapshots");

/** One measured set of responses. Every breakdown in the file has this shape. */
export interface Slice {
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite5m: number;
    cacheWrite1h: number;
    total: number;
  };
  responses: number;
  sessions: number;
  webSearches: number;
  /** USD over the tokens whose price is known; null when none of them is. */
  cost: number | null;
  /** Tokens on models with no known price: in `tokens`, not in `cost`. */
  unpricedTokens: number;
  /** Part of the cost uses a rate that is not on the published price page. */
  estimated: boolean;
}

export interface Snapshot extends Slice {
  version: 1; // of this file format
  month: string; // YYYY-MM, local time
  takenAt: string;
  ratesAsOf: string;
  priceOverrides?: Record<string, Partial<ModelPrice>>; // --prices, when it was used
  firstDay: string;
  lastDay: string;
  heaviestDay: { day: string } & Slice;
  models: Array<{ model: string } & Slice>;
  projects: Array<{ project: string } & Slice>;
  roots: Array<{ root: string } & Slice>; // every root read, even if it had nothing
}

/** Calendar day in local time, the way the user remembers it. */
function localDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function currentMonth(): string {
  return localDay(new Date()).slice(0, 7);
}

/** [first moment of the month, first moment of the next one), local time. */
export function monthRange(month: string): { since: Date; until: Date } {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return { since: new Date(y, m - 1, 1), until: new Date(y, m, 1) };
}

export function buildSnapshot(
  month: string,
  records: UsageRecord[],
  roots: string[],
  overrides: Record<string, Partial<ModelPrice>>,
): Snapshot {
  const slice = (rs: UsageRecord[]): Slice => {
    const rep = buildReport(rs, overrides); // the same formula the report prints
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, total: 0 };
    for (const b of rep.buckets) {
      if (b.key === "webSearch") continue; // billed per search, not in tokens
      tokens[b.key] = b.tokens;
      tokens.total += b.tokens;
    }
    return {
      tokens,
      responses: rep.turns,
      sessions: rep.sessions,
      webSearches: rep.webSearches,
      cost: tokens.total > 0 && rep.unpricedTokens === tokens.total ? null : rep.totalCost,
      unpricedTokens: rep.unpricedTokens,
      estimated: rep.usedEstimatedPrice,
    };
  };
  const split = (key: (r: UsageRecord) => string): Array<[string, Slice]> => {
    const groups = new Map<string, UsageRecord[]>();
    for (const r of records) {
      const k = key(r);
      const g = groups.get(k);
      if (g) g.push(r);
      else groups.set(k, [r]);
    }
    return [...groups].map(([k, rs]): [string, Slice] => [k, slice(rs)]).sort((a, b) => b[1].tokens.total - a[1].tokens.total);
  };

  // A session belongs to one project, the same one the report picks for it.
  const whole = buildReport(records, overrides, Infinity);
  const projectOf = new Map(whole.topSessions.map((s) => [s.sessionId, s.project]));
  const [heaviest, heaviestSlice] = split((r) => localDay(r.ts))[0]!;
  const byRoot = new Map(split((r) => r.root));

  return {
    version: 1,
    month,
    takenAt: new Date().toISOString(),
    ratesAsOf: RATES_AS_OF,
    ...(Object.keys(overrides).length ? { priceOverrides: overrides } : {}),
    firstDay: localDay(whole.from),
    lastDay: localDay(whole.to),
    ...slice(records),
    heaviestDay: { day: heaviest, ...heaviestSlice },
    models: split(modelKey).map(([model, s]) => ({ model, ...s })),
    projects: split((r) => projectOf.get(r.sessionId)!).map(([project, s]) => ({ project, ...s })),
    roots: roots.map((root) => ({ root, ...(byRoot.get(root) ?? slice([])) })),
  };
}

export function snapshotFile(month: string): string {
  return join(DIR, `${month}.json`);
}

/** The recorded month, or null if there is none. A damaged file throws: it must not be overwritten. */
export function readSnapshot(month: string): Snapshot | null {
  let raw: string;
  try {
    raw = readFileSync(snapshotFile(month), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  try {
    return JSON.parse(raw) as Snapshot;
  } catch (e) {
    throw new Error(`${snapshotFile(month)} is not valid JSON (${(e as Error).message}); move it away to record the month again`);
  }
}

/** Atomic, like saveCache, but a failure is reported: this file is the point of the command. */
export function writeSnapshot(s: Snapshot): void {
  mkdirSync(DIR, { recursive: true });
  const tmp = join(DIR, `.${s.month}-${randomUUID()}.tmp`);
  writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n", { flag: "wx" });
  renameSync(tmp, snapshotFile(s.month));
}

/** Every recorded month, oldest first. */
export function listSnapshots(): Snapshot[] {
  let names: string[];
  try {
    names = readdirSync(DIR);
  } catch {
    return []; // nothing recorded yet
  }
  return names
    .filter((n) => /^\d{4}-\d{2}\.json$/.test(n))
    .sort()
    .map((n) => readSnapshot(n.slice(0, 7))!);
}
