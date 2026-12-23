# ledgent

> **every token accounted for**

[![npm](https://img.shields.io/npm/v/@nexalix/ledgent?color=0098EA&label=npm)](https://www.npmjs.com/package/@nexalix/ledgent)
[![license](https://img.shields.io/badge/license-Apache--2.0-blue)](./LICENSE)
[![node](https://img.shields.io/node/v/@nexalix/ledgent?color=00C896)](https://nodejs.org)
[![runtime deps](https://img.shields.io/badge/runtime%20deps-0-00C896)](./package.json)

![ledgent report on made-up sample data](https://raw.githubusercontent.com/Nexalix-Labs/ledgent/main/docs/report.png)

An honest, local cost report for AI coding agents. `ledgent` reads the session
logs Claude Code already writes to your disk and turns invisible token spend into
a legible number — **zero API calls, zero network, your data stays on your machine.**

The headline it surfaces is usually uncomfortable: on real agent workloads the
large majority of spend is **context upkeep — re-reading and re-writing cached
context — not generation.** `ledgent` shows you exactly where it goes.

> **Reports from 0.2.2 and earlier overstated spend.** They counted every log line
> of a response instead of the response, which came to about twice the real tokens,
> and they priced newer models at older, higher rates. Throw those numbers away and
> run the report again.

## Install

```sh
# npm (global)
npm install -g @nexalix/ledgent

# or a self-contained, self-updating install (no npm)
curl -fsSL https://raw.githubusercontent.com/Nexalix-Labs/ledgent/main/install.sh | sh   # macOS / Linux
irm https://raw.githubusercontent.com/Nexalix-Labs/ledgent/main/install.ps1 | iex        # Windows
```

Requires Node.js ≥ 18. Or run without installing: `npx @nexalix/ledgent report`.
Tested on macOS, Linux, and Windows.

> **Windows PowerShell** may block `npx`/`npm` with *"running scripts is disabled
> on this system"* — that's PowerShell's execution policy, not ledgent (it blocks
> every npm tool). Run it from `cmd.exe`, use `npx.cmd @nexalix/ledgent report`,
> or enable scripts once: `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.

## Usage

```sh
ledgent report                 # full report, last 30 days
ledgent report --brief         # five-line summary (great for a screenshot)
ledgent report --json          # machine-readable
ledgent report --all           # ignore the window, scan everything
ledgent report --days 7        # a different window
ledgent report --project foo   # only sessions whose path contains "foo"
ledgent report --redact        # replace project names with project-a/b/c
ledgent report --prices px.json  # override model prices (new models, your discount)
ledgent report --root <dir>    # another log directory, repeatable
ledgent snapshot               # record this month before its logs are deleted
ledgent snapshot --month 2026-11
ledgent history                # every recorded month, one line each
ledgent update                 # check GitHub & install the latest (asks first)
ledgent --version
```

## Monthly snapshots

Claude Code deletes transcripts after 30 days unless you raise
[`cleanupPeriodDays`](https://code.claude.com/docs/en/settings-reference#cleanupperioddays),
and the spend they documented goes with them. `ledgent snapshot` writes one month
to `~/.ledgent/snapshots/YYYY-MM.json`: tokens by kind, responses, sessions and
cost, broken down by model, project, log directory and day. Each day is split by
model too, so it can be repriced long after its logs are gone. Days and months
start at local midnight; a day without usage is not listed.

Run it as often as you like. A snapshot is only replaced by one with at least as
many tokens: once logs start disappearing, the recorded month stays as it was and
the command says so.

A month is marked incomplete when a log directory with tokens in it has no logs
from its first day. `snapshot` and `history` then print where those logs begin,
for example `.claude logs from 2026-11-26`. That is a fact about the logs, not
proof of a loss: a profile created that day looks the same.

Without `--root` it reads `~/.claude/projects` and every sibling profile
(`~/.claude-*/projects`), counting a response that appears in several of them
once. `report` still reads the main profile only. Both `snapshot` and `history`
take `--json`.

## What it measures

Every billable response is priced across **five distinct buckets** at
published per-model rates and the buckets are guaranteed to reconcile to the
total:

| bucket | rate | what it is |
|---|---|---|
| fresh input | 1× | new, uncached input tokens |
| cache read | 0.025× to 0.1× | re-read of cached context; the multiple depends on the model |
| cache write 5m | 1.25× | 5-minute cache creation |
| cache write 1h | 2× | 1-hour cache creation |
| output | — | generated tokens |

Web searches (`usage.server_tool_use`) are billed per search, $10 per 1,000, and
get their own row when there are any. Side calls that Claude Code logs outside the
transcripts, such as those made by plugins, are counted when the log has their
usage and response id. Its WebFetch and recap calls are logged without usage, so
no local report can see them.

From that it derives the **context-upkeep %** (cache read + cache write over
total), a per-model and per-project ranking, a `×N` cost-per-turn spread between
your priciest and cheapest model, single-project concentration, and an annual
run-rate forecast.

> **Dollar figures are API-equivalent** — what the tokens would cost at API rates.
> If you run agents on a subscription you did not literally pay them; the number
> is what the same work costs a la carte, which is the honest basis for comparison.

Prices are the published sticker rates, catalogued **per model version** because
the rate moves within a family: Sonnet 5 bills $2/$10 while Sonnet 4.6 bills
$3/$15, and the retired Opus 4.1 is 3× Opus 5. Four things change the rate of a
single turn:

- **Fast mode** (`usage.speed`, what Claude Code's `/fast` toggles) is the same
  model served faster at 2×, reported on its own row such as `opus-5.6:fast`.
- **Prompt length**, on Haiku 5.5 only: past 100,000 prompt tokens, cached ones
  included, the whole request costs 5×. Those turns are on `haiku-5.5:long`.
- **US-only inference** (`usage.inference_geo`) costs 1.1× on every token. The
  footer says how many turns ran that way.
- **The date**: when a published rate moves, older turns keep the price of their
  own day. Sonnet 5.5 cache reads were $0.20 until 2026-10-07 and $0.10 since.

A Claude model that is not on the price page falls back to the nearest version of
its family and is flagged `~est`. Another vendor's model that ran through Claude
Code has no price here: its tokens are counted, its cost reads `unknown` (`null`
in `--json`) and stays out of every dollar figure. `--prices` corrects either,
keyed exactly as the report names the model:

```json
{ "opus-5.6": { "output": 18 },
  "glm-5.3": { "input": 1, "output": 3, "cacheRead": 0.2, "cacheWrite5m": 1, "cacheWrite1h": 1 } }
```

A model with no built-in rate needs all five numbers, in USD per 1M tokens.

## ledgent vs ccusage

[ccusage](https://github.com/ryoppippi/ccusage) is excellent at **how much** — your
Claude Code spend, per day and per model. ledgent asks **why**: it splits the same
tokens into cost buckets, so you can see that most of the bill is context upkeep
(cache reads and writes), not generation, and **what's next**, projecting the
annual run-rate at API prices. Same logs, different question; use both.

## Updates & network

**ledgent makes zero network calls by default.** The report is fully offline —
it never phones home, never checks for updates, and sends nothing.

The only command that touches the network is `ledgent update`, and only when you
run it: it checks GitHub Releases, shows the target version and a release-notes
link, asks for confirmation, verifies the download (sha256 — plus an ed25519
signature when one is configured) and atomically swaps the binary with a `.bak`
rollback. Major-version jumps are never applied without your say-so.

If you *want* hands-off updates on a self-contained install, opt in with
`ledgent update --auto on` (turn off with `--auto off`, or set
`LEDGENT_NO_UPDATE=1`). npm installs update through npm as usual.

### Network calls

| command | network |
|---|---|
| `ledgent report` (and everything except `update`) | **none** |
| `ledgent update` | one HTTPS GET to `api.github.com` + the release download |
| background auto-update | only if you opted in with `--auto on` |

No telemetry, ever. Session contents never leave your machine.

## Development

```sh
npm install
npm run dev -- report      # run from source (tsx)
npm test                   # rates vs the published table, dedup, snapshots
npm run verify             # build + test — the release gate
npm run build              # tsc → dist (npm bin)
npm run bundle             # esbuild → dist/ledgent.mjs (single-file OTA artifact)
npx tsc --noEmit           # typecheck
```

Zero runtime dependencies. Built spec-driven against a fixed design (`ledgent
report` renders to a dark, JetBrains-Mono, 80-column terminal spec — eight
colors, box-drawing callouts, saturated color reserved for meaning).

`npm test` checks the rate catalogue against the numbers published on
[Anthropic's pricing page](https://platform.claude.com/docs/en/about-claude/pricing),
cache columns included, so the derived cache multipliers are verified against an
independent source rather than restated. Prices are data with a date: when they
move, update `PRICES` and `RATES_AS_OF` in `src/pricing.ts` together, keep the old
rate in `PAST_PRICES`, and the test tells you whether the table still agrees with
the page.

## License

[Apache-2.0](./LICENSE) · a Nexalix project · built in public.
