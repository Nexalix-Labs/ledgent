/**
 * The Ledgent Terminal report — rendered to the design spec.
 *
 * Sections in order: wordmark → header stat → hero → THE BURN → BY MODEL →
 * BY PROJECT → FORECAST → footer. 80-column discipline, the eight-token palette,
 * saturated color reserved for accent / success / danger.
 */
import type { Bucketed, Report } from "./aggregate.js";
import type { Insights } from "./insights.js";
import { deriveInsights } from "./insights.js";
import { renderCallout } from "./callout.js";
import { PAST_PRICES, RATES_AS_OF, US_ONLY } from "./pricing.js";
import { startsLate, type Slice, type Snapshot } from "./snapshot.js";
import {
  accent,
  bar,
  bold,
  danger,
  fg,
  money,
  muted,
  pad,
  subtle,
  success,
  tokens,
  visibleWidth,
} from "./theme.js";

const IND = "  "; // body indent
const W = 60; // content width (within the 80-col budget)

/** Section header: `TITLE ───────────  note`. */
function head(title: string, note: string): string {
  const left = accent(bold(title));
  const right = subtle(note);
  const fill = Math.max(1, W - visibleWidth(left) - visibleWidth(right) - 2);
  return IND + left + " " + subtle("─".repeat(fill)) + " " + right;
}

/** Right-align a colored cell to width w (measured on visible glyphs). */
const r = (s: string, w: number) => pad(s, w, true);
const l = (s: string, w: number) => pad(s, w);

function wordmark(): string[] {
  const mark =
    IND +
    subtle("·") + " " + subtle("·") + " " + accent("●") + " " +
    bold(fg("ledgent")) + "   " + subtle("every token accounted for");
  return [mark];
}

function headerStat(rep: Report): string[] {
  const dot = subtle(" · ");
  const line =
    IND +
    accent(bold(money(rep.totalCost))) + dot +
    fg(rep.sessions.toLocaleString("en-US")) + " " + muted("sessions") + dot +
    fg(rep.turns.toLocaleString("en-US")) + " " + muted("turns") + dot +
    fg(String(rep.projects)) + " " + muted("projects");
  return [IND + muted(`LAST ${rep.windowDays} DAYS`), line, ...unpricedNote(rep.unpricedTokens)];
}

/** The total leaves these tokens out, so the reader has to see how many there are. */
function unpricedNote(n: number): string[] {
  if (!n) return [];
  return [IND + danger(`+ ${tokens(n)} tokens`) + muted(" on models with no known price, not in dollars")];
}

function heroLine(ins: Insights): string {
  const big = accent(bold(`${ins.hero.upkeepPct.toFixed(0)}%`));
  return IND + big + " " + muted("of your spend is context upkeep, not intelligence");
}

function heroSplit(rep: Report, ins: Insights): string {
  const get = (k: string) => rep.buckets.find((b) => b.key === k);
  const cr = get("cacheRead");
  const cw = (get("cacheWrite1h")?.cost ?? 0) + (get("cacheWrite5m")?.cost ?? 0);
  const out = get("output");
  const seg = (label: string, cost: number, pct: number) =>
    muted(label + " ") + fg(money(cost)) + " " + subtle(`(${pct.toFixed(0)}%)`);
  return (
    IND +
    seg("cache read", cr?.cost ?? 0, ins.hero.cacheReadPct) +
    subtle(" + ") +
    seg("cache write", cw, ins.hero.cacheWritePct) +
    subtle(" vs ") +
    seg("output", out?.cost ?? 0, ins.hero.outputPct)
  );
}

function burn(rep: Report): string[] {
  // Bars scaled relative to the largest bucket so the top bar reads full-ish
  // (~12/16), matching the design — proportional-to-total would leave even the
  // top bucket under half and the small ones invisible.
  const maxCost = Math.max(1, ...rep.buckets.map((b) => b.cost));
  const rows = rep.buckets.filter((b) => b.key !== "webSearch" || b.cost > 0).map((b) => {
    const frac = (b.cost / maxCost) * 0.75;
    return (
      IND +
      l(muted(b.label), 15) + "  " +
      r(fg(money(b.cost)), 8) + "  " +
      r(muted(`${b.pct.toFixed(0)}%`), 4) + "  " +
      bar(frac, 16)
    );
  });
  return [head("THE BURN", "cost by bucket"), ...rows];
}

function models(rep: Report, ins: Insights): string[] {
  const nameW = Math.max(9, ...rep.byModel.map((m) => m.model.length));
  const header =
    IND +
    l(subtle("model"), nameW) + "  " +
    r(subtle("spend"), 9) + "  " +
    r(subtle("share"), 6) + "   " +
    subtle("$ / 1k turns");
  const rows = rep.byModel.map((m) => {
    if (m.cost === null) return IND + l(fg(m.model), nameW) + "  " + r(muted("unknown"), 9);
    const perK = m.turns > 0 ? (m.cost / m.turns) * 1000 : 0;
    const perKCell =
      m.turns > 0 && m.cost > 0 ? muted(`$${Math.round(perK).toLocaleString("en-US")}`) : subtle("—");
    const flag = m.estimated ? " " + danger("~est") : "";
    const share = rep.totalCost ? (m.cost / rep.totalCost) * 100 : 0;
    return (
      IND +
      l(fg(m.model), nameW) + "  " +
      r(fg(money(m.cost)), 9) + "  " +
      r(muted(`${share.toFixed(0)}%`), 6) + "   " +
      perKCell + flag
    );
  });
  const out = [head("BY MODEL", "where intelligence is billed"), header, ...rows];
  if (ins.modelSpread) {
    const s = ins.modelSpread;
    out.push(
      IND + subtle("↳ ") +
        success(`×${s.factor.toFixed(0)} cost-per-turn spread`) +
        muted(` between ${s.hi} and ${s.lo}`),
    );
  }
  return out;
}

/** Dollars per 1000 turns, over the turns whose price is known. */
function perThousand(b: Bucketed): number {
  return b.cost > 0 ? (b.cost / (b.turns - b.unpricedTurns)) * 1000 : 0;
}

function effortTable(rep: Report): string[] {
  const header =
    IND +
    l(subtle("effort"), 9) + "  " +
    r(subtle("spend"), 9) + "  " +
    r(subtle("share"), 6) + "   " +
    subtle("$ / 1k turns");
  const rows = rep.byEffort.map((e) => {
    const perK = perThousand(e);
    const perKCell =
      perK > 0 ? muted(`$${Math.round(perK).toLocaleString("en-US")}`) : subtle("—");
    const share = rep.totalCost ? (e.cost / rep.totalCost) * 100 : 0;
    return (
      IND +
      l(fg(e.effort), 9) + "  " +
      r(fg(money(e.cost)), 9) + "  " +
      r(muted(`${share.toFixed(0)}%`), 6) + "   " +
      perKCell
    );
  });
  const out = [head("BY EFFORT", "reasoning depth vs spend"), header, ...rows];

  // Cheapest vs priciest tier by $/1k turns — same spread framing as BY MODEL,
  // answering "does low actually cost less than max" straight from the data.
  const priced = rep.byEffort
    .map((e) => ({ effort: e.effort, perK: perThousand(e) }))
    .filter((e) => e.perK > 0);
  if (priced.length >= 2) {
    const hi = priced.reduce((a, b) => (b.perK > a.perK ? b : a));
    const lo = priced.reduce((a, b) => (b.perK < a.perK ? b : a));
    if (lo.perK > 0) {
      out.push(
        IND + subtle("↳ ") +
          success(`×${(hi.perK / lo.perK).toFixed(1)} cost-per-turn spread`) +
          muted(` between ${hi.effort} and ${lo.effort}`),
      );
    }
  }
  return out;
}

function orchestration(rep: Report): string[] {
  const header =
    IND +
    l(subtle("kind"), 9) + "  " +
    r(subtle("spend"), 9) + "  " +
    r(subtle("share"), 6) + "   " +
    subtle("$ / 1k turns");
  const rows = rep.byOrigin.map((o) => {
    const perK = perThousand(o);
    const perKCell =
      perK > 0 ? muted(`$${Math.round(perK).toLocaleString("en-US")}`) : subtle("—");
    const share = rep.totalCost ? (o.cost / rep.totalCost) * 100 : 0;
    return (
      IND +
      l(fg(o.origin), 9) + "  " +
      r(fg(money(o.cost)), 9) + "  " +
      r(muted(`${share.toFixed(0)}%`), 6) + "   " +
      perKCell
    );
  });
  const out = [head("ORCHESTRATION", "main vs subagent vs workflow"), header, ...rows];

  // "workflow" = a Workflow-tool run (ultracode). isSidechain alone can't tell
  // this apart from a single Agent-tool dispatch, so this splits by where
  // Claude Code actually wrote the transcript file — see origin in parse.ts.
  const wf = rep.byOrigin.find((o) => o.origin === "workflow");
  if (wf && wf.cost > 0) {
    const share = rep.totalCost ? (wf.cost / rep.totalCost) * 100 : 0;
    out.push(
      IND + subtle("↳ ") +
        muted("workflow = Workflow-tool runs (ultracode): ") +
        accent(money(wf.cost)) + muted(` (${share.toFixed(0)}% of spend)`),
    );
  }
  return out;
}

function projects(rep: Report, ins: Insights, topN: number, redact: boolean): string[] {
  const shown = rep.byProject.slice(0, topN);
  const rows = shown.map((p) => {
    const mark = ins.concentration && p.project === ins.concentration.project ? " " + danger("▲") : "";
    const name = redact ? aliasOf(rep, p.project) : clip(shortProject(p.project), 20);
    return (
      IND +
      l(fg(name), 20) + "  " +
      r(fg(money(p.cost)), 9) + "  " +
      r(muted(`${p.pct.toFixed(0)}%`), 5) +
      mark
    );
  });
  const rest = rep.byProject.length - shown.length;
  if (rest > 0) rows.push(IND + subtle(`+${rest} more`));
  const out = [head("BY PROJECT", `top ${shown.length} of ${rep.byProject.length}`), ...rows];
  if (ins.concentration) {
    out.push(
      IND + danger("▲ ") +
        muted(`${ins.concentration.pct.toFixed(0)}% of spend concentrated in a single project`),
    );
  }
  return out;
}

function shortProject(p: string): string {
  if (p === "unknown") return p;
  const parts = p.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

/** Truncate a raw (uncolored) string to w visible columns with an ellipsis. */
function clip(s: string, w: number): string {
  return s.length <= w ? s : s.slice(0, w - 1) + "…";
}

function forecast(ins: Insights): string[] {
  return renderCallout(ins.forecast)
    .split("\n")
    .map((line) => IND + line);
}

function footer(): string[] {
  const left = success("●") + " " + subtle("ledgent · every token accounted for");
  const right = subtle("github.com/Nexalix-Labs/ledgent");
  const rule = subtle("─".repeat(W));
  return [IND + rule, IND + left + "  " + right];
}

/** Auditable, dated rate note — the exact per-model rates the numbers used. */
function ratesLines(rep: Report): string[] {
  const usd = (n: number) => `$${Number(n.toFixed(4))}`;
  const parts = rep.byModel
    .filter((m) => rep.rates[m.model])
    .map((m) => {
      const rt = rep.rates[m.model]!;
      return `${m.model} ${usd(rt.input)}/${usd(rt.output)}/${usd(rt.cacheRead)}${rt.estimated ? "~" : ""}`;
    });
  // Version-keyed names made this list long enough to overrun W, so wrap it
  // here instead of letting the terminal break a rate mid-token. Width is
  // measured on the raw text — subtle() adds escapes that occupy no columns.
  const rows: string[] = [];
  for (const part of parts) {
    const last = rows[rows.length - 1];
    if (last !== undefined && last.length + 3 + part.length <= W) {
      rows[rows.length - 1] = `${last} · ${part}`;
    } else {
      rows.push(part);
    }
  }
  const past = PAST_PRICES.filter((p) => rep.rates[p.model] && rep.from.getTime() < Date.parse(p.before)).map(
    ({ model, before, price: p }) => `${model} before ${before}: ${usd(p.input)}/${usd(p.output)}/${usd(p.cacheRead)}`,
  );
  const long = Object.keys(rep.rates).some((k) => k.endsWith(":long"));
  const us = rep.usOnlyTurns;
  return [
    IND + subtle(`rates as of ${RATES_AS_OF}, USD per 1M tokens: input/output/cache read`),
    ...[...rows, ...past].map((r) => IND + subtle(r)),
    IND + subtle("cache write 5m ×1.25 of input · 1h ×2" + (long ? " · :long = prompt over 100k tokens" : "")),
    ...(us ? [IND + subtle(`US-only inference ×${US_ONLY} on ${us.toLocaleString("en-US")} turn${us === 1 ? "" : "s"}`)] : []),
  ];
}

/** Stable redaction alias for a project, by its rank in the report. */
function aliasOf(rep: Report, project: string): string {
  const i = rep.byProject.findIndex((p) => p.project === project);
  if (i < 0) return "project-x";
  return "project-" + (i < 26 ? String.fromCharCode(97 + i) : String(i + 1));
}

function estNote(rep: Report): string[] {
  if (!rep.usedEstimatedPrice) return [];
  return [IND + danger("~est") + subtle(" = not on the published price page; override with --prices <file.json>")];
}

/** Full report — the P1 view. */
export function renderReport(rep: Report, topN = 5, redact = false): string {
  const ins = deriveInsights(rep);
  const blocks: string[][] = [
    wordmark(),
    headerStat(rep),
    [heroLine(ins), heroSplit(rep, ins)],
    burn(rep),
    models(rep, ins),
    effortTable(rep),
    orchestration(rep),
    projects(rep, ins, topN, redact),
    forecast(ins),
    footer(),
    ratesLines(rep),
    estNote(rep),
  ];
  return "\n" + blocks.filter((b) => b.length).map((b) => b.join("\n")).join("\n\n") + "\n";
}

/** Compact brief — the P2 view. Five labelled rows, figures identical to the full report. */
export function renderBrief(rep: Report, redact = false): string {
  const ins = deriveInsights(rep);
  const top = rep.byProject[0];
  const topModel = rep.byModel[0];
  const label = (s: string) => l(muted(s), 13);
  const rows = [
    label("last " + rep.windowDays + " days") + accent(bold(money(rep.totalCost))) + " " + subtle("total"),
    ...unpricedNote(rep.unpricedTokens).map((s) => s.slice(IND.length)),
    label("insight") + accent(bold(`${ins.hero.upkeepPct.toFixed(0)}%`)) + " " + fg("context upkeep,") + " " + muted("not intelligence"),
    topModel
      ? label("top model") + fg(topModel.model) + " " + (topModel.cost === null ? muted("unknown") : fg(money(topModel.cost)) + " " + subtle(`(${((topModel.cost / rep.totalCost) * 100).toFixed(0)}%)`))
      : "",
    top
      ? label("top project") + fg(redact ? aliasOf(rep, top.project) : shortProject(top.project)) + " " + fg(money(top.cost)) + " " + subtle(`(${top.pct.toFixed(0)}%)`) + (ins.concentration ? " " + danger("▲") : "")
      : "",
    label("forecast") + danger(`~${money(ins.forecastAnnual)}/yr`) + " " + subtle("API-equiv"),
  ].filter(Boolean);
  return "\n" + wordmark()[0] + "\n\n" + rows.map((x) => IND + x).join("\n") + "\n";
}

const costCell = (s: Slice) => (s.cost === null ? muted("unknown") : fg(money(s.cost)));

/** The fact, not a verdict: a directory whose logs start late may simply be new. */
function lateLogs(s: Snapshot): string[] {
  const name = (root: string) => root.replace(/[\\/]projects[\\/]?$/, "").split(/[\\/]/).pop();
  return s.roots.filter((r) => startsLate(s.month, r)).map((r) => `${name(r.root)} logs from ${r.firstLog}`);
}

/** What `ledgent snapshot` recorded: the month at a glance. */
export function renderSnapshot(s: Snapshot): string {
  const label = (t: string) => l(muted(t), 14);
  const model = s.models[0]!;
  const project = s.projects[0]!;
  const rows = [
    ...lateLogs(s).map((t, i) => label(i ? "" : "incomplete") + danger(t)),
    label("tokens") + accent(bold(tokens(s.tokens.total))),
    label("cost") + costCell(s) + " " + subtle("API-equiv"),
    ...unpricedNote(s.unpricedTokens).map((t) => t.slice(IND.length)),
    label("responses") + fg(s.responses.toLocaleString("en-US")) + " " + muted(`in ${s.sessions.toLocaleString("en-US")} sessions`),
    label("top model") + fg(model.model) + " " + muted(tokens(model.tokens.total)) + " " + costCell(model),
    label("top project") + fg(shortProject(project.project)) + " " + muted(tokens(project.tokens.total)) + " " + costCell(project),
    label("heaviest day") + fg(s.heaviestDay.day) + " " + muted(tokens(s.heaviestDay.tokens.total)) + " " + costCell(s.heaviestDay),
  ];
  const title = head(`SNAPSHOT ${s.month}`, `${s.firstDay} to ${s.lastDay}`);
  return "\n" + [title, ...rows.map((x) => IND + x)].join("\n") + "\n";
}

/** Every recorded month, one line each. */
export function renderHistory(all: Snapshot[]): string {
  const row = (month: string, tok: string, cost: string, responses: string, model: string) =>
    IND + l(month, 9) + r(tok, 9) + "  " + r(cost, 10) + "  " + r(responses, 11) + "   " + model;
  const rows = all.map((s) =>
    row(
      fg(s.month) + (s.partial ? danger("*") : ""),
      fg(tokens(s.tokens.total)),
      costCell(s) + (s.cost !== null && s.unpricedTokens ? danger("+") : " "),
      muted(s.responses.toLocaleString("en-US")),
      fg(s.models[0]!.model),
    ),
  );
  const out = [
    head("HISTORY", "recorded months"),
    row(subtle("month"), subtle("tokens"), subtle("cost") + " ", subtle("responses"), subtle("top model")),
    ...rows,
  ];
  if (all.some((s) => s.cost !== null && s.unpricedTokens)) {
    out.push(IND + danger("+") + subtle(" = plus tokens on models with no known price, not in dollars"));
  }
  for (const s of all) {
    for (const t of lateLogs(s)) out.push(IND + danger("*") + subtle(` ${s.month} is incomplete: ${t}`));
  }
  return "\n" + out.join("\n") + "\n";
}
