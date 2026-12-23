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

export interface RootSlice extends Slice {
  root: string;
  firstLog: string | null; // day of the earliest response in this directory, of any month
}

export interface Snapshot extends Slice {
  version: 1; // of this file format
  month: string; // YYYY-MM, local time
  takenAt: string;
  ratesAsOf: string;
  priceOverrides?: Record<string, Partial<ModelPrice>>; // --prices, when it was used
  firstDay: string;
  lastDay: string;
  partial: boolean; // a directory with tokens this month has no logs from its start
  heaviestDay: { day: string } & Slice;
  models: Array<{ model: string } & Slice>;
  projects: Array<{ project: string } & Slice>;
  roots: RootSlice[]; // every root read, even if it had nothing
  days: Array<{ day: string; models: Array<{ model: string } & Slice> } & Slice>; // days with usage only
}

/** Calendar day in local time, the way the user remembers it. */
function localDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function currentMonth(): string {
  return localDay(new Date()).slice(0, 7);
}

/** Logs that begin after the month did: either new in that month, or its first days are gone. */
export function startsLate(month: string, r: RootSlice): boolean {
  return r.tokens.total > 0 && r.firstLog !== null && r.firstLog > `${month}-01`;
}

/** One month out of everything in the logs (`all`), or null if it has no usage. Months are local time. */
export function buildSnapshot(
  month: string,
  all: UsageRecord[],
  roots: string[],
  overrides: Record<string, Partial<ModelPrice>>,
): Snapshot | null {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const from = new Date(y, m - 1, 1);
  const to = new Date(y, m, 1);
  const records = all.filter((r) => r.ts >= from && r.ts < to);
  if (!records.length) return null;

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
  const group = (rs: UsageRecord[], key: (r: UsageRecord) => string): Map<string, UsageRecord[]> => {
    const groups = new Map<string, UsageRecord[]>();
    for (const r of rs) {
      const k = key(r);
      const g = groups.get(k);
      if (g) g.push(r);
      else groups.set(k, [r]);
    }
    return groups;
  };
  /** A breakdown, heaviest first. */
  const split = (rs: UsageRecord[], key: (r: UsageRecord) => string): Array<[string, Slice]> =>
    [...group(rs, key)].map(([k, g]): [string, Slice] => [k, slice(g)]).sort((a, b) => b[1].tokens.total - a[1].tokens.total);
  const byModel = (rs: UsageRecord[]) => split(rs, modelKey).map(([model, s]) => ({ model, ...s }));

  // A session belongs to one project, the same one the report picks for it.
  const whole = buildReport(records, overrides, Infinity);
  const projectOf = new Map(whole.topSessions.map((s) => [s.sessionId, s.project]));

  const days = [...group(records, (r) => localDay(r.ts))]
    .map(([day, rs]) => ({ day, ...slice(rs), models: byModel(rs) }))
    .sort((a, b) => (a.day < b.day ? -1 : 1));
  const { models: _, ...heaviestDay } = days.reduce((a, b) => (b.tokens.total > a.tokens.total ? b : a));

  const firstLog = new Map<string, Date>();
  for (const r of all) if (r.ts < (firstLog.get(r.root) ?? Infinity)) firstLog.set(r.root, r.ts);
  const byRoot = group(records, (r) => r.root);
  const rootSlices = roots.map((root) => {
    const first = firstLog.get(root);
    return { root, firstLog: first ? localDay(first) : null, ...slice(byRoot.get(root) ?? []) };
  });

  return {
    version: 1,
    month,
    takenAt: new Date().toISOString(),
    ratesAsOf: RATES_AS_OF,
    ...(Object.keys(overrides).length ? { priceOverrides: overrides } : {}),
    firstDay: localDay(whole.from),
    lastDay: localDay(whole.to),
    partial: rootSlices.some((r) => startsLate(month, r)),
    ...slice(records),
    heaviestDay,
    models: byModel(records),
    projects: split(records, (r) => projectOf.get(r.sessionId)!).map(([project, s]) => ({ project, ...s })),
    roots: rootSlices,
    days,
  };
}

/**
 * The same tokens as on file mean only logs from before the month are gone since.
 * The month is as complete as it was, so it keeps the earlier first-log dates.
 */
export function keepFirstLogs(s: Snapshot, old: Snapshot): void {
  for (const r of s.roots) {
    const was = old.roots.find((o) => o.root === r.root)?.firstLog;
    if (was && (!r.firstLog || was < r.firstLog)) r.firstLog = was;
  }
  s.partial = s.roots.some((r) => startsLate(s.month, r));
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
