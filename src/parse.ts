import { createReadStream, existsSync } from "node:fs";
import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { join } from "node:path";
import { deserialize, loadCache, saveCache, serialize, type FileEntry } from "./cache.js";
import type { UsageBuckets } from "./pricing.js";

/** Where a turn ran: the main thread, a plain `Agent`-tool dispatch, or a `Workflow` run (ultracode). */
export type Origin = "main" | "subagent" | "workflow";

export interface UsageRecord extends UsageBuckets {
  id: string; // the API response this usage belongs to: the dedup key
  root: string; // the log directory it was read from
  sessionId: string;
  project: string; // human path (cwd) when available, else encoded dir name
  model: string;
  ts: Date;
  isSidechain: boolean;
  fast: boolean; // usage.speed === "fast" — Opus fast mode bills at 2x
  effort?: string; // low | medium | high | xhigh | max — absent for models without extended thinking
  origin: Origin;
}

/**
 * Claude Code writes spawned agents to their own *.jsonl files rather than
 * inline in the main transcript, and Workflow runs nest one directory deeper
 * than a plain `Agent`-tool dispatch:
 *   <session>/subagents/agent-<id>.jsonl                        -> single Agent-tool call
 *   <session>/subagents/workflows/wf_<id>/agent-<id>.jsonl      -> Workflow run (ultracode)
 * This is a sharper signal than `isSidechain` (true for both cases) for
 * separating real multi-agent orchestration from an ordinary subagent dispatch.
 */
function originOf(file: string): Origin {
  const norm = file.replace(/\\/g, "/");
  if (norm.includes("/subagents/workflows/")) return "workflow";
  if (norm.includes("/subagents/")) return "subagent";
  return "main";
}

/** Default location of Claude Code session logs. Respects CLAUDE_CONFIG_DIR. */
export function defaultRoot(): string {
  const cfg = process.env.CLAUDE_CONFIG_DIR;
  return cfg ? join(cfg, "projects") : join(homedir(), ".claude", "projects");
}

/**
 * Every place Claude Code keeps logs on this machine: the default root plus the
 * sibling profiles (~/.claude-work and the like) people run through
 * CLAUDE_CONFIG_DIR.
 */
export async function allRoots(): Promise<string[]> {
  const home = homedir();
  const names = (await readdir(home)).filter((n) => n === ".claude" || n.startsWith(".claude-")).sort();
  const roots = [defaultRoot(), ...names.map((n) => join(home, n, "projects"))];
  return [...new Set(roots)].filter((r) => existsSync(r));
}

/**
 * Every log under root (recursive), skipping files untouched since `since`:
 * transcripts (*.jsonl) and the side calls Claude Code keeps next to them
 * (<session>/subagents/model-calls/calls.jsonl.record).
 */
async function listSessionFiles(root: string, since?: Date): Promise<string[]> {
  const out: string[] = [];
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return out; // missing / unreadable dir
  }
  for (const ent of entries) {
    const full = join(root, ent.name);
    if (ent.isDirectory()) {
      out.push(...(await listSessionFiles(full, since)));
      continue;
    }
    if (!ent.isFile() || !/\.jsonl(\.record)?$/.test(ent.name)) continue;
    if (since) {
      try {
        const s = await stat(full);
        if (s.mtimeMs < since.getTime()) continue; // whole file predates window
      } catch {
        continue;
      }
    }
    out.push(full);
  }
  return out;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Pull a UsageRecord out of one assistant event, or null if not billable. */
function toRecord(o: any, root: string, origin: Origin): UsageRecord | null {
  if (o?.type !== "assistant") return null;
  const msg = o.message;
  const usage = msg?.usage;
  if (!usage) return null;
  const model: string = msg.model ?? "";
  if (!model || model === "<synthetic>") return null;

  const cc = usage.cache_creation ?? {};
  // Prefer the 5m/1h split; fall back to lumping all cache-creation as 5m.
  let w5 = num(cc.ephemeral_5m_input_tokens);
  let w1 = num(cc.ephemeral_1h_input_tokens);
  if (w5 === 0 && w1 === 0) w5 = num(usage.cache_creation_input_tokens);

  const ts = o.timestamp ? new Date(o.timestamp) : new Date(NaN);

  return {
    // One response is logged as several lines, one per content block, each with
    // its own uuid and the same usage. Only message.id says they are one bill.
    id: msg.id ?? o.requestId ?? o.uuid ?? "",
    root,
    sessionId: o.sessionId ?? "unknown",
    project: typeof o.cwd === "string" && o.cwd ? o.cwd : "unknown",
    model,
    ts,
    isSidechain: o.isSidechain === true,
    fast: usage.speed === "fast",
    effort: typeof o.effort === "string" && o.effort ? o.effort : undefined,
    origin,
    input: num(usage.input_tokens),
    output: num(usage.output_tokens),
    cacheRead: num(usage.cache_read_input_tokens),
    cacheWrite5m: w5,
    cacheWrite1h: w1,
    webSearches: num(usage.server_tool_use?.web_search_requests),
    usOnly: usage.inference_geo === "us",
  };
}

/**
 * A side call (made by a plugin, say) is logged as two lines: the reply, with the
 * response id and zeroed usage, then its `came` line with the real usage. Joined
 * here into the assistant line a transcript would have had. A call with no reply
 * line has no response id, so it could not be told apart from a logged response,
 * and is left out. Calls that log no usage at all (WebFetch, recap) stay unseen.
 */
function joinSideCall(o: any, replies: Map<string, any>): any {
  if (o?.type === "assistant") {
    replies.set(o.uuid, o.message);
    return null;
  }
  const usage = o?.attachment?.came?.usage;
  const reply = usage && replies.get(o.parentUuid);
  return reply?.id ? { ...o, type: "assistant", message: { ...reply, usage } } : null;
}

export interface ParseResult {
  records: UsageRecord[];
  filesScanned: number;
  linesRead: number;
  parseErrors: number;
}

/**
 * Keep one record per response. Copies differ only while a response is still
 * streaming (the first lines may hold a placeholder), so the largest output is
 * the final count.
 */
function keepFinal(into: Map<string, UsageRecord>, rec: UsageRecord): void {
  const prev = into.get(rec.id);
  if (!prev || rec.output > prev.output) into.set(rec.id, rec);
}

/** Parse one JSONL file into its billable records (no window/project filtering). */
async function parseFile(file: string, root: string): Promise<{ records: UsageRecord[]; lines: number; errors: number }> {
  const byId = new Map<string, UsageRecord>();
  const origin = originOf(file);
  const replies = file.endsWith(".record") ? new Map<string, any>() : null;
  let lines = 0;
  let errors = 0;
  const rl = createInterface({
    input: createReadStream(file, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (!line) continue;
    lines++;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      errors++;
      continue;
    }
    const rec = toRecord(replies ? joinSideCall(o, replies) : o, root, origin);
    if (rec) keepFinal(byId, rec);
  }
  return { records: [...byId.values()], lines, errors };
}

/**
 * Scan session logs and return billable usage records, using an incremental
 * per-file cache (keyed by path, validated by mtime+size) so repeat runs are
 * fast. `since` (inclusive) and `until` (exclusive) bound by timestamp; `since`
 * also skips whole files by mtime up front.
 */
export async function collect(opts: {
  roots: string[];
  since?: Date;
  until?: Date;
  projectFilter?: string;
}): Promise<ParseResult> {
  const files: Array<{ file: string; root: string }> = [];
  for (const root of opts.roots) {
    for (const file of await listSessionFiles(root, opts.since)) files.push({ file, root });
  }
  const cache = loadCache();
  const nextFiles: Record<string, FileEntry> = { ...cache.files };
  let dirty = false;

  // Responses repeat across files too: a resumed session copies its history.
  const byId = new Map<string, UsageRecord>();
  let linesRead = 0;
  let parseErrors = 0;

  for (const { file, root } of files) {
    let st;
    try {
      st = await stat(file);
    } catch {
      continue;
    }
    const hit = cache.files[file];
    let fileRecs: UsageRecord[];
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      fileRecs = hit.records.map((r) => deserialize(r, root));
    } else {
      const parsed = await parseFile(file, root);
      fileRecs = parsed.records;
      linesRead += parsed.lines;
      parseErrors += parsed.errors;
      nextFiles[file] = { mtimeMs: st.mtimeMs, size: st.size, records: fileRecs.map(serialize) };
      dirty = true;
    }
    for (const rec of fileRecs) keepFinal(byId, rec);
  }

  const records = [...byId.values()].filter(
    (rec) =>
      (!opts.since || rec.ts.getTime() >= opts.since.getTime()) &&
      (!opts.until || rec.ts.getTime() < opts.until.getTime()) &&
      (!opts.projectFilter || rec.project.toLowerCase().includes(opts.projectFilter.toLowerCase())),
  );

  if (dirty) saveCache(nextFiles);
  return { records, filesScanned: files.length, linesRead, parseErrors };
}
