import type { UsageRecord } from "./parse.js";
import { costParts, NO_COST, priceFor, priceKey, type ModelPrice } from "./pricing.js";

export interface Bucketed {
  cost: number;
  turns: number;
  unpricedTurns: number; // turns whose cost is unknown, so a per-turn average must skip them
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface SessionRow extends Bucketed {
  sessionId: string;
  project: string;
  model: string; // dominant model
  start: Date;
  end: Date;
}

/** One priced component of the total — THE BURN row. */
export type BucketKey = "cacheRead" | "cacheWrite1h" | "output" | "cacheWrite5m" | "input" | "webSearch";
export interface BucketSlice {
  key: BucketKey;
  label: string;
  cost: number;
  tokens: number; // 0 for web searches, which are billed per search
  pct: number; // share of total cost
}

export interface ProjectRow {
  project: string;
  cost: number;
  turns: number;
  pct: number;
}

export interface Report {
  from: Date;
  to: Date;
  windowDays: number;
  totalCost: number;
  turns: number;
  sessions: number;
  projects: number;
  totalInput: number;
  totalOutput: number;
  totalCacheRead: number;
  totalCacheWrite: number;
  webSearches: number;
  /** Turns billed at the US-only rate. */
  usOnlyTurns: number;
  /** Cost split across the priced buckets, sorted by cost desc. Sums to totalCost. */
  buckets: BucketSlice[];
  /** Tokens on models with no known price. Counted above, absent from every dollar figure. */
  unpricedTokens: number;
  /** Share of total cost that is cache read + cache write — the "context upkeep" number. */
  contextUpkeepPct: number;
  /** cost is null when the model's price is unknown. */
  byModel: Array<{ model: string; estimated: boolean; cost: number | null } & Omit<Bucketed, "cost">>;
  /** Effective per-model rates used (reflects --prices), so the numbers can be audited. */
  rates: Record<string, { input: number; output: number; cacheRead: number; estimated: boolean }>;
  /** Reasoning-effort tiers (low/medium/high/xhigh/max); "n/a" = model has no effort field. */
  byEffort: Array<{ effort: string } & Bucketed>;
  /** main thread vs plain Agent-tool dispatch vs Workflow run (ultracode). */
  byOrigin: Array<{ origin: string } & Bucketed>;
  byProject: ProjectRow[];
  topSessions: SessionRow[];
  mainCost: number;
  subagentCost: number;
  usedEstimatedPrice: boolean;
}

function empty(): Bucketed {
  return { cost: 0, turns: 0, unpricedTurns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

function add(b: Bucketed, r: UsageRecord, cost: number, priced: boolean): void {
  b.cost += cost;
  b.turns += 1;
  if (!priced) b.unpricedTurns += 1;
  b.input += r.input;
  b.output += r.output;
  b.cacheRead += r.cacheRead;
  b.cacheWrite += r.cacheWrite5m + r.cacheWrite1h;
}

/** Everything the model had to read for this turn, cached or not. */
function promptTokens(r: UsageRecord): number {
  return r.input + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h;
}

/**
 * The model row a turn belongs to. Fast turns and long prompts group separately
 * (the key carries ":fast" or ":long"): folding them in would print one rate for
 * a row billed at two.
 */
export function modelKey(r: UsageRecord): string {
  return priceKey(r.model, r.fast, promptTokens(r)) || r.model;
}

const BUCKET_LABEL: Record<BucketKey, string> = {
  cacheRead: "cache read",
  cacheWrite1h: "cache write 1h",
  output: "output",
  cacheWrite5m: "cache write 5m",
  input: "fresh input",
  webSearch: "web search",
};

export function buildReport(
  records: UsageRecord[],
  overrides: Record<string, Partial<ModelPrice>> = {},
  topN = 10,
): Report {
  const byModel = new Map<string, Bucketed>();
  const byEffort = new Map<string, Bucketed>();
  const byOrigin = new Map<string, Bucketed>();
  const bySession = new Map<string, SessionRow>();
  const sessionModelTokens = new Map<string, Map<string, number>>();
  const sessionProjectTurns = new Map<string, Map<string, number>>();
  // Per-bucket dollars and tokens — accumulated from the single cost formula.
  const bCost: Record<BucketKey, number> = { cacheRead: 0, cacheWrite1h: 0, output: 0, cacheWrite5m: 0, input: 0, webSearch: 0 };
  const bTok: Record<BucketKey, number> = { cacheRead: 0, cacheWrite1h: 0, output: 0, cacheWrite5m: 0, input: 0, webSearch: 0 };
  let totalCost = 0;
  let mainCost = 0;
  let subagentCost = 0;
  let usedEstimatedPrice = false;
  let unpricedTokens = 0;
  let webSearches = 0;
  let usOnlyTurns = 0;
  let from = Infinity;
  let to = -Infinity;

  for (const r of records) {
    const price = priceFor(r.model, overrides, r.fast, r.ts, promptTokens(r));
    if (price?.estimated) usedEstimatedPrice = true;
    if (!price) unpricedTokens += promptTokens(r) + r.output;
    const parts = price ? costParts(r, price) : NO_COST;
    const cost =
      parts.input + parts.output + parts.cacheRead + parts.cacheWrite5m + parts.cacheWrite1h + parts.webSearch;
    webSearches += r.webSearches;
    if (r.usOnly) usOnlyTurns += 1;
    totalCost += cost;
    if (r.isSidechain) subagentCost += cost;
    else mainCost += cost;

    bCost.input += parts.input;
    bCost.output += parts.output;
    bCost.cacheRead += parts.cacheRead;
    bCost.cacheWrite5m += parts.cacheWrite5m;
    bCost.cacheWrite1h += parts.cacheWrite1h;
    bCost.webSearch += parts.webSearch;
    bTok.input += r.input;
    bTok.output += r.output;
    bTok.cacheRead += r.cacheRead;
    bTok.cacheWrite5m += r.cacheWrite5m;
    bTok.cacheWrite1h += r.cacheWrite1h;

    const t = r.ts.getTime();
    if (Number.isFinite(t)) {
      if (t < from) from = t;
      if (t > to) to = t;
    }

    const mk = modelKey(r);
    let mb = byModel.get(mk);
    if (!mb) byModel.set(mk, (mb = empty()));
    add(mb, r, cost, price !== null);

    const ek = r.effort ?? "n/a";
    let eb = byEffort.get(ek);
    if (!eb) byEffort.set(ek, (eb = empty()));
    add(eb, r, cost, price !== null);

    let ob = byOrigin.get(r.origin);
    if (!ob) byOrigin.set(r.origin, (ob = empty()));
    add(ob, r, cost, price !== null);

    let sr = bySession.get(r.sessionId);
    if (!sr) {
      bySession.set(
        r.sessionId,
        (sr = {
          sessionId: r.sessionId,
          project: r.project,
          model: mk,
          start: r.ts,
          end: r.ts,
          ...empty(),
        }),
      );
    }
    add(sr, r, cost, price !== null);
    if (Number.isFinite(t)) {
      if (t < sr.start.getTime()) sr.start = r.ts;
      if (t > sr.end.getTime()) sr.end = r.ts;
    }
    // Track dominant model (by output tokens) and project (by turns) per session.
    let smt = sessionModelTokens.get(r.sessionId);
    if (!smt) sessionModelTokens.set(r.sessionId, (smt = new Map()));
    smt.set(mk, (smt.get(mk) ?? 0) + r.output);

    let spt = sessionProjectTurns.get(r.sessionId);
    if (!spt) sessionProjectTurns.set(r.sessionId, (spt = new Map()));
    spt.set(r.project, (spt.get(r.project) ?? 0) + 1);
  }

  // Resolve each session's dominant model + project, then roll cost up by project.
  const projectAgg = new Map<string, { cost: number; turns: number }>();
  for (const [sid, sr] of bySession) {
    const smt = sessionModelTokens.get(sid);
    if (smt) {
      let best = sr.model;
      let bestTok = -1;
      for (const [m, tok] of smt) if (tok > bestTok) ((bestTok = tok), (best = m));
      sr.model = best;
    }
    const spt = sessionProjectTurns.get(sid);
    if (spt) {
      let best = sr.project;
      let bestN = -1;
      for (const [p, n] of spt) if (n > bestN) ((bestN = n), (best = p));
      sr.project = best;
    }
    const pa = projectAgg.get(sr.project) ?? { cost: 0, turns: 0 };
    pa.cost += sr.cost;
    pa.turns += sr.turns;
    projectAgg.set(sr.project, pa);
  }

  const modelRows = [...byModel.entries()]
    .map(([model, b]) => {
      const p = priceFor(model, overrides);
      return { model, estimated: p?.estimated === true, ...b, cost: p ? b.cost : null };
    })
    .sort((a, b) => (b.cost ?? -1) - (a.cost ?? -1));

  // Fixed rank (not cost-desc) so the table reads as a progression, low -> max,
  // making the per-tier cost climb legible at a glance. "n/a" (no effort field
  // on the model/turn) sorts last.
  const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];
  const effortRows = [...byEffort.entries()]
    .map(([effort, b]) => ({ effort, ...b }))
    .sort((a, b) => {
      const ai = EFFORT_ORDER.indexOf(a.effort);
      const bi = EFFORT_ORDER.indexOf(b.effort);
      return (ai < 0 ? EFFORT_ORDER.length : ai) - (bi < 0 ? EFFORT_ORDER.length : bi);
    });

  const ORIGIN_ORDER = ["main", "subagent", "workflow"];
  const originRows = [...byOrigin.entries()]
    .map(([origin, b]) => ({ origin, ...b }))
    .sort((a, b) => ORIGIN_ORDER.indexOf(a.origin) - ORIGIN_ORDER.indexOf(b.origin));

  const rates: Report["rates"] = {};
  for (const m of modelRows) {
    const p = priceFor(m.model, overrides);
    if (p) rates[m.model] = { input: p.input, output: p.output, cacheRead: p.cacheRead, estimated: p.estimated === true };
  }

  const byProject: ProjectRow[] = [...projectAgg.entries()]
    .map(([project, v]) => ({ project, cost: v.cost, turns: v.turns, pct: totalCost ? (v.cost / totalCost) * 100 : 0 }))
    .sort((a, b) => b.cost - a.cost);

  const topSessions = [...bySession.values()].sort((a, b) => b.cost - a.cost).slice(0, topN);

  const buckets: BucketSlice[] = (Object.keys(bCost) as BucketKey[])
    .map((key) => ({
      key,
      label: BUCKET_LABEL[key],
      cost: bCost[key],
      tokens: bTok[key],
      pct: totalCost ? (bCost[key] / totalCost) * 100 : 0,
    }))
    .sort((a, b) => b.cost - a.cost);

  // Mandatory reconciliation (Principle II): the buckets MUST sum to the
  // total, or a mispricing would ship silently — the exact class of bug that
  // once inflated the headline 3×. Tolerance absorbs float non-associativity.
  const bucketSum = buckets.reduce((a, b) => a + b.cost, 0);
  if (Math.abs(bucketSum - totalCost) > 1e-6 * Math.max(1, totalCost)) {
    throw new Error(`bucket reconciliation failed: buckets ${bucketSum} != total ${totalCost}`);
  }

  const cacheCost = bCost.cacheRead + bCost.cacheWrite5m + bCost.cacheWrite1h;
  const contextUpkeepPct = totalCost ? (cacheCost / totalCost) * 100 : 0;

  const fromMs = Number.isFinite(from) ? from : Date.now();
  const toMs = Number.isFinite(to) ? to : Date.now();
  const windowDays = Math.max(1, Math.round((toMs - fromMs) / 86400000));

  return {
    from: new Date(fromMs),
    to: new Date(toMs),
    windowDays,
    totalCost,
    turns: modelRows.reduce((s, m) => s + m.turns, 0),
    sessions: bySession.size,
    projects: projectAgg.size,
    totalInput: bTok.input,
    totalOutput: bTok.output,
    totalCacheRead: bTok.cacheRead,
    totalCacheWrite: bTok.cacheWrite5m + bTok.cacheWrite1h,
    webSearches,
    usOnlyTurns,
    buckets,
    unpricedTokens,
    contextUpkeepPct,
    byModel: modelRows,
    rates,
    byEffort: effortRows,
    byOrigin: originRows,
    byProject,
    topSessions,
    mainCost,
    subagentCost,
    usedEstimatedPrice,
  };
}
