---
template: brotocol/spec@2
id: BRO-20
title: Paired workflow outcome benchmark
status: draft
area: benchmark
owns:
  - dogfood/benchmark/
  - packages/cli/schemas/benchmark/paired-results.schema.json
  - packages/providers/src/otel.ts
beads:
  - bro-l8c4f.9
aliases: []
---

## Problem

bro's orchestration hypothesis is an outcome claim, not a claim about the
number of commands in a demo. A benchmark must compare the same work, model,
starting revision, and CI under two execution modes:

- **bare**: the model works directly in the checkout with no bro orchestration;
- **bro**: the model is run through the bro orchestration and dogfood surfaces.

`native` is an optional third arm for current provider-native automation. It
must not be substituted for `bare`, and a result from either arm is not a
baseline for the other. The benchmark must publish the corpus, revisions,
measurement rows, and predeclared targets before making a performance or
economy claim.

This is measurement infrastructure. It does not make bro's advisory or
fail-open behavior a security guarantee, and it does not promise token or
cost savings before paired evidence exists.

## Design

### Corpus and trial protocol

The pinned corpus is `dogfood/benchmark/corpus.json`. It contains 11 tasks:
the smoke task and ten closed, merged history tasks drawn from bro's own
review-debt, reliability, and implementation history. Each history task pins
the parent revision, bead, merged PR, success criteria, required CI, models,
and targets. A corpus task is eligible only when its bead is closed, its PR is
merged, its `revision` is reachable, and the reference PR's intended outcome
is reproducible from that revision. Adding a task requires all of those fields
and a review of task selection; do not replace a difficult task with a
convenient one after seeing results.

One paired block is `(taskId, revision, model, CI image/toolchain, repeat)`.
The arena adapter creates fresh equivalent checkouts at the pinned revision,
then gives the same task statement and success criteria to the same model in
each arm. The task statement must not disclose the arm. CI commands, timeouts,
network policy, environment class, permissions, and stop condition are
identical. A run ends at the first green result satisfying the task's
criteria, a declared failure/timeout, or an explicit human abort. The operator
does not repair a run; an intervention is recorded and the run continues or
ends according to the predeclared protocol.

Run at least three repeats per `(task, model, arm)` for the first slice.
Randomize arm order within a block and use the same model/tool versions within
an execution batch. Do not pool model names, revisions, or CI environments
into one headline number. The benchmark report includes every raw row,
including failed and partial runs, rather than only successful runs.

The existing `bro self dogfood benchmark run --record <file>` command is the
collection boundary. It validates rows against the pinned corpus and appends
JSONL to `.evidence/benchmark/paired-results.jsonl`; it deliberately refuses
to execute a trial or emit fabricated values. The arena adapter is external
(the dependency tracked by `bro-7hf6e`) and supplies measured rows to this
boundary.

### Result contract

Each JSONL line conforms to
`packages/cli/schemas/benchmark/paired-results.schema.json`. Required
identity is `taskId`, pinned `revision`, `runId`, `variant`, `model`,
`startedAt`, `finishedAt`, and `repeat`. Required outcomes are:
`timeToGreenMs`, `wallMs`, `humanInterventions`, `controlPlaneCalls`,
`tokens{input,output,cacheRead,cacheWrite}`, `toolCalls`, `actRounds`,
`contextPeakTokens`, `duplicateWorkCount`, `abandonedWorkCount`,
`mergedFindingsWithoutFollowup`, `costUsd`, and `outcome`.

`costUsd: null` means unknown and must never be rewritten as zero. `pass`,
`fail`, and `partial` are all publishable outcomes. `notes` records a
protocol exception or attribution limitation, not a replacement for a
missing metric. Timestamps are RFC 3339 and all durations are elapsed
milliseconds from a monotonic clock; wall-clock timestamps are for joining
records only.

### Operational metric definitions and evidence

The arena writes a run ledger containing the run id, arm, task identity,
model/tool versions, checkout, process start/stop, intervention records,
commands and provider usage. It joins that ledger with the following sources.
A count is unknown when the source was unavailable; it is not silently zero.
The raw ledger may carry unknown values, but the current paired-results
schema has required numeric fields: a row with an unavailable required metric
is therefore ineligible for an aggregate until the collector resolves it (or
the schema is deliberately versioned to represent missingness). `notes` alone
must not make an unmeasured value look measured.

| Metric | Operational definition | Evidence source |
| --- | --- | --- |
| `timeToGreenMs` | elapsed time from the first model turn accepted by the arena to the first successful, criteria-complete CI result | arena monotonic timestamps plus CI command result; `git`/GitHub checks are corroboration, not a substitute for the local run |
| `humanInterventions` | count of operator actions that change prompts, files, process state, task routing, or retry/stop decisions; passive observation and scheduled harness setup do not count | append-only arena intervention ledger; operator action must carry `runId` and reason |
| `controlPlaneCalls` | count of orchestration/control operations, excluding model tool calls and CI child-process commands; a retry is another call | arena command ledger, bro command journal (`<git-common>/bro/hooks/perf/commands.jsonl`), and bro event journal where available |
| `tokens` | provider-reported input, output, cache-read, and cache-write token totals for the run; no estimate from character count | provider response usage, OTEL span/log attributes, or native JSONL usage; source and unknown fields are recorded in `notes` |
| `duplicateWorkCount` | distinct repeated work units after a prior attempt already produced the same patch, finding, or claimed bead; retries of an unfinished unit are not duplicates | git patch/tree identities, bead claim/transition ledger, and arena work-unit ids; the report lists the deduplication key |
| `abandonedWorkCount` | work units claimed or started but not completed, merged, or explicitly failed before the run ended | session/run ledger, bead claim records, process exit/timeout records, and worktree cleanup |
| `mergedFindingsWithoutFollowup` | review findings present at merge whose required follow-up is absent from the post-merge observation window | GitHub PR review threads/comments and check-runs, joined by PR/SHA; a finding counts only when the thread has no subsequent author or maintainer resolution |

`toolCalls`, `actRounds`, and `contextPeakTokens` use the same run boundary.
For bro, `conductor.turn` OTEL events and the local journal are the primary
instrumentation seams. `packages/providers/src/otel.ts` emits opt-in,
fire-and-forget OTLP/HTTP events and carries session, agent, bead, provider,
model, repository, worktree, branch, and cwd identity dimensions. The
collector must retain raw events keyed by `runId` (with
`BRO_SESSION_ID`/`BRO_BEAD_ID` as join aids), not infer a run by proximity.
The `conductor.turn` event counts provider turns and usage only when the
provider supplies those fields.

For the bare and native arms, the arena owns the same ledger schema. Native
provider output is imported rather than pretending that bro's journal covered
it. GitHub API data is used only for PR review/merge follow-up and check
corroboration; it is not a proxy for model tokens or local elapsed time.

### Native baseline

In 2026, “native automation” means the provider's supported non-bro execution
surface, configured directly and captured by the arena:

- Claude Code scheduled tasks / Monitor background scripts, including their
  documented PR-maintenance mode, where the task can be run on the pinned
  checkout; and
- `codex exec --json` in noninteractive mode, using its documented schema and
  resume behavior where a retry is part of the predeclared protocol.

The native arm uses the provider's own scheduler, prompt, session/resume,
tool permissions, and JSONL telemetry. It does not call `bro`, use a bro skill,
or receive bro's routing, claim, gate, or analyst prompts. If a provider
feature cannot run hermetically or cannot expose the required usage and
intervention evidence, mark that native cell unavailable; do not silently
downgrade it to a manual run. “Bare” remains the direct-agent control arm
when native automation is unavailable.

### What exists and what is missing

Already present:

1. `dogfood/matrix.md` documents the bro client/provider scenarios and their
   hermetic coverage.
2. `packages/cli/src/commands/dogfood.ts` provisions scenarios, records run
   state, and validates the corpus and paired-result rows.
3. The pinned corpus, targets, and draft-07 JSONL schema are committed under
   `dogfood/benchmark/` and `packages/cli/schemas/benchmark/`.
4. The bro command journal and provider OTEL/journal events provide local
   control-plane and provider-turn evidence.

Missing and intentionally left to implementation:

1. An arena adapter that runs bare, bro, and (where available) native trials
   with identical checkout, model, CI, timeout, and intervention controls.
2. A stable run-ledger schema and collector that joins arena, journal/OTEL,
   provider-native JSONL, git, and GitHub evidence by explicit run/task/PR
   identities.
3. Usage normalization across provider event formats and a report tool that
   preserves unknowns and publishes raw plus aggregate results.
4. Review-follow-up extraction from GitHub's review threads/check-runs and a
   predeclared post-merge observation window.

The minimal implementation is therefore: (a) define the arena ledger and
collector adapter, (b) run one history task type in bare and bro arms for
three repeats on one pinned model, (c) validate and publish rows through the
existing `--record` seam, and (d) manually inspect the raw joins before
automating aggregation. Native is added only after its evidence adapter is
working. Do not build a new telemetry plane, scheduler, dashboard, or
benchmark executor as part of this slice.

### Statistical honesty and reporting

Targets in `corpus.json` are frozen before the first trial. Report paired
within-block deltas (bro minus bare; native minus bare when present), medians,
interquartile ranges, and per-task/per-model tables. A headline aggregate
must identify its weighting and must not hide failures. With fewer than three
valid repeats, report a pilot, not an estimate. With the initial three-repeat
slice, show raw points and uncertainty; do not claim generalization.

The report names model and provider versions, agent configuration, host/CI
image, network policy, corpus revision, arena version, missing data, and
protocol deviations. Known confounds include model/provider drift, scheduler
queueing, cache warmth, host load, task difficulty and selection bias, PR
review latency, and learning or contamination from repeated history tasks.
Mitigations are pinned revisions and configs, randomized arm order, fresh
checkouts, identical CI, a fixed observation window, separate batches when
versions change, and publishing all exclusions with reasons. A result is not
evidence of savings if cost or token attribution is missing.

## Verify

- `bro spec lint` accepts this KEY-N document and the native specs directory
  index remains valid.
- Corpus tasks, revisions, model/config pins, CI expectations, and targets
  are published before any paired result.
- The JSONL schema rejects an unpinned task, missing required metric, unknown
  cost represented as zero, or a row without an explicit arm and repeat.
- The first slice produces at least three raw bare/bro pairs for one task
  type, with failed and partial runs retained.
- A report can trace every metric to an arena ledger row, OTEL/journal event,
  provider-native record, git evidence, or GitHub API response; unsupported
  metrics are visibly unknown.
- No claim of speed, token, cost, intervention, or quality improvement is
  published without the corresponding bare baseline and paired results.
