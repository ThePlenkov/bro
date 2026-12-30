---
template: brotocol/spec@2
id: BRO-70
title: Arena as a facade
status: draft
area: facade-arch
owns:
  - specs/facade-arch/BRO-70-arena-facade.spec.md
beads: []
aliases: []
---

## Problem

The arena is bro's existential instrument: without it, claims that bro
produces stronger results from weaker models, or lowers cost or time to
goal, are speculation. It is also the acid test of BRO-62: agent hosts must
be replaceable marketplace plugins behind one slot, while the measuring
instrument must not float with the plugin machinery being measured.

This spec owns arena execution: the `arena.agent` contract, frozen runner,
workspace isolation, repetitions, and verification-grounded scoring. BRO-20
owns the corpus, result schema, metric definitions, and reporting rules.
The arena extends BRO-20 without duplicating it. The sverka arena
experiment is the migration seed; imported measurements must map into
BRO-20 rather than fork it.

## Design

### Boundary and command surface

Every trial claimed as BRO-20 evidence must be exportable through the
existing `bro self dogfood benchmark run --record <file>` boundary. Arena
sidecars may carry richer detail keyed by `runId`, but never redefine
BRO-20 metrics. Adapter kind and arm are orthogonal: the `codex` or
`claude-code` adapter is not BRO-20's optional `native` arm, and `native`
never substitutes for the three arms required here.

The facade commands are `bro arena setup <experiment-config>` (resolve and
materialize only), `bro arena run <experimentId>` (execute incomplete
planned runs without duplicating completed attempts), `bro arena export
<experimentId> <jsonl>` (validate and emit rows plus sidecars), and
`bro arena abort <runId> --reason <text>`. Export is not reporting.

### Frozen experiment bundle

The control plane is the arena facade plugin in the operator's bro
environment; it resolves and materializes the experiment. The measurement
plane is the frozen runner in the bundle. It does not resolve plugins, read
project config, import the operator's current bro, or load the
plugin-under-test as instrument code. *Bet: this two-plane split is the
intended reading of “arena is a facade” plus “pinned/frozen runner”.*

The runner is a separate content-addressed artifact referenced by exact URL
and SHA-256 in the facade artifact and fetched through bootstrap-core's
verified fetch. *Bet: a separate runner artifact makes the instrument
lifecycle explicit.* `bro arena setup` writes
`~/.local/state/bro/arena/experiments/<id>/` unless another root is
supplied. The bundle has immutable inputs (manifest, runner, adapters,
corpus, verifiers, treatments) and append-only `runs/`. After the first run
starts, inputs never change and runs are never rewritten. Any input change
produces a new id: `arena-` plus the first sixteen lowercase hex characters
of the SHA-256 of the RFC 8785 canonical semantic manifest, excluding
timestamps and machine-local paths.

The manifest records schema version, seed, runner version/hash/path, corpus
identity/hash, agent environments, exact arm treatments, verifier
identity/hash or declared absence, model pins, adapter kinds, host/CI
image, process toolchain, network policy, environment class, timeout,
repetition count, randomization, retry rule, stop condition, and frozen
analysis plan (primary metric, grouping, exclusions, minimum valid runs).
It never contains secrets. Treatments are content-hashed filesystem images
copied into each run without network access or resolution. Before
invocation the control plane verifies the runner file-tree hash; the runner
verifies adapter, verifier, corpus, and treatment hashes. Mismatch fails
with `arena.integrity_mismatch`.

### `arena.agent` slot and adapter protocol

The facade declares one command slot:

```ts
export const arenaAgentSlot: CommandSlotContract = {
  id: "@broject/arena.agent",
  semver: "1.0.0",
  shape: "command",
  supportedModes: ["single"],
  timeoutMs: 21_600_000,
};
```

The ceiling is a hard upper bound; every experiment sets a shorter cell
timeout. *Bet: six hours is sufficient for v1 history-scale coding tasks.*
Exactly one host may execute a trial, so matrices use separate lockfiled
agent environments rather than multi-slot fan-out: setup resolves one
adapter implementation into each environment's `bro.lock`, and the manifest
assigns that environment to cells before execution. *Bet: separate
lockfiled environments are the correct v1 matrix mechanism.* Trust and
artifact verification remain BRO-63/BRO-66's.

Each adapter artifact contains `arena-adapter.json`:

```json
{
  "schemaVersion": 1,
  "kind": "codex",
  "launcher": "bin/arena-agent",
  "credentialEnv": ["HOST_SPECIFIC_TOKEN"],
  "remoteExecution": false
}
```

`kind` is lowercase `[a-z0-9][a-z0-9-]*`; `launcher` is artifact-relative;
`credentialEnv` names variables, never values; `remoteExecution` says
whether the workspace is local execution state or source material for a
remote workspace. The runner invokes `<launcher> run --input <input-dir>
--workspace <workspace-dir> --output <output-dir>` non-interactively.
*Bet: a filesystem-plus-subprocess binding keeps the frozen runner
language-independent and is sufficient for `arena.agent@1`.*

Before invocation the runner writes `input/run-spec.json`, `input/task/`,
canonical `workspace/`, and empty `output/`. The task package contains
`prompt.md` and `criteria.json`, byte-identical across arms in a block.
Run-spec schema `1` keys are `experimentId`, `runId`, `cellId`, `repeat`,
`arm`, `blindId`, `taskId`, `taskSha256`, `revision`,
`adapterEnvironment`, `adapterImplementation`, `adapterArtifactSha256`,
`adapterKind`, `model`, `timeoutMs`, `networkPolicy`, `environmentClass`,
`orderIndex`, `paths`, and `retry`. The adapter must never show the run
spec, arm label, or orchestrator metadata to the agent; the agent receives
only prompt, criteria, workspace, and host-appropriate instructions.

The adapter writes `output/result.json`, `output/events.jsonl`, and
`output/transcript/` when available. `result.json` schema `1` requires
schema version, `runId`, adapter identity/hash, requested/observed model,
nullable `sessionId`, wall timestamps, `elapsedMonoMs`, `terminalStatus`
(`completed`, `adapter_error`, `timeout`, `aborted`), `usage` (raw provider
object or `{ "unavailable": "<reason>" }`), `artifacts`, and `errors`.
Event rows carry `runId`, RFC 3339 `ts`, monotonic `monoMs`, `type`, and
`data`; session start/end and errors are mandatory, and host-exposed usage,
tool calls, process boundaries, and interventions are mandatory.

Exit status is infrastructure status only: exit `0` means a result file was
written; task failure is data. Nonzero exit, missing/malformed result, or
missing required evidence is `infrastructure_error` unless the result
proves completion. The runner enforces timeout from launcher spawn, kills
the process tree, and records `timeout`. Only adapter-completed runs enter
verification; timeout is scored `fail` without verification, while abort
and infrastructure errors are invalid noncompletions. The adapter creates
exactly one logical session, never hides retries/secondary agents, and
never calls orchestrator-bro. Predeclared resume may span processes only
when all invocations and linkage appear in the ledger. Unknown telemetry is
explicitly unknown, never zero. Secrets must be redacted; if redaction is
impossible, the adapter must fail rather than write them.

### Adapter kinds

The initial kinds are `devin-acp` (non-interactive Devin ACP with remote
session, ACP events, usage, versions when exposed, and remote workspace
identity), `claude-code` and `codex` (supported non-interactive surfaces
importing native JSONL/usage; Codex resume only when predeclared), and
`local` (pinned runtime executable plus model artifact id/hash). Reports
never pool different implementations under only a kind label. Remote
adapters must provision workspaces with equivalent revision, isolation,
and evidence semantics; otherwise the cell is unavailable.

### Workspace and arm isolation

Each run has an append-only root under `runs/`. Local workspaces are made
with `git clone --no-hardlinks`, checked out detached at the pinned full
SHA, and verified before agent start. They are never the operator's or
orchestrator's checkout. Object stores, caches, credential helpers, bro
state, and host state are never shared writable state.

The runner sets run-local `HOME`, XDG state/config/cache dirs, and `TMPDIR`,
sets `TZ=UTC`, scrubs the environment, and passes only platform essentials
plus adapter-declared credential variables. `PATH` is constructed from the
manifested toolchain. In `bare`, `bro` must be absent from `PATH` and no
bro executable, config, hook, or bro-specific instruction is provisioned;
otherwise the cell is ineligible. `core-only` provisions exactly pinned
bootstrap-core. `plugin-under-test` provisions the same core plus the
declared pinned treatment. These differences are the treatment; prompts
remain byte-identical and do not name the arm.

Every non-bare treatment image contains `arena-treatment.json` (schema
version, arm, core/plugin artifact hashes, supported adapter kinds) and
`bin/arena-treatment`. Before the first model turn the runner invokes
`arena-treatment activate --workspace <path> --home <run-home> --host-kind
<kind> --output <dir>` without network or resolution. It may write only the
workspace, run-local home, and output dir, and must write
`<dir>/activation.json` with `filesWritten`, `env`, `integrations`, and
`diagnostics`; secrets are forbidden. The runner applies declared `env`
entries before adapter launch. Activation failure is an infrastructure
error before agent start. `bare` has the null treatment and
no activation. If the host cannot be integrated through declarative files,
environment, or session inputs already supported by its adapter, the cell
is unavailable; hidden launch wrapping is forbidden. *Bet: explicit pre-run
activation is enough to make the treatment visible without putting
orchestrator-bro in the measurement.*

Network policy is `offline`, `allowlist`, or `open`, with enforcement and
allowlist frozen in the manifest. Unenforceable policy makes the cell
ineligible. Filesystem isolation is repeatability isolation, not a security
sandbox, and does not weaken BRO-62 trust rules.

### Repetition protocol

A cell is `(taskId, revision, adapter implementation, model pin, host/CI
image, network policy, environment class, arm)`. A block groups the three
arms for the same tuple without `arm` plus one repeat index. The required
arms are exactly `bare`, `core-only`, and `plugin-under-test`.

`repetitionsPerCell` is frozen and at least three. Arm order within each
block is randomized from the experiment seed, recorded, and never changed
after inspection. Runs in a block are sequential unless parallel execution
with identical resources was frozen. Runner, adapter, verifier, model, and
toolchain versions are fixed within a batch; change creates a new batch and
manifest.

Every attempt writes `ledger.json` in its run root with schema version,
`runId`, `cellId`, `arm`, `repeat`, adapter environment, start/finish
timestamps, artifact references, and terminal class. Terminal class is one
of `completed`, `timeout`, `aborted`, `infrastructure_error`,
`interrupted_infrastructure_error`, or `verification_infrastructure_error`.
`completed` means the adapter completed and verification produced a valid
outcome or the task is judge-only.

All attempts are retained. Infrastructure errors are neither agent failures
nor valid completions. Once adapter start is ledgered, a runner crash with
no completion marker is `interrupted_infrastructure_error`, not a silent
rerun; only a planned run whose adapter never started may be started later.
Automatic retry is off by default. *Bet: hidden or automatic retries are
worse than missing data because they confound cost, time, and agency.* Any
retry policy must freeze maximum count, retryable classes, and cost
attribution; every retry is another ledger row. Adding repetitions after
seeing results requires a new disclosed manifest.

The v1 protocol is non-interventionist except explicit abort. Any operator
repair or mutation of prompt/files/process/routing is recorded as an
intervention and terminates the run as aborted; it is never valid
completion evidence. *Bet: strict non-intervention is cleaner for v1 than a
partially observable intervention control channel.*

Per-cell reporting exposes planned/completed/valid repetitions,
infrastructure errors, outcome counts, and dispersion for every numeric
metric: median, interquartile range, minimum, maximum, and variance or
standard deviation when a mean is shown. Cells are never pooled across
task, model, adapter implementation, host image, or arm. Per-plugin
ablation precedes full-bro claims: a claim about plugin `P` uses core plus
`P` and the minimal facade closure needed to invoke it, with no unrelated
plugins, compared with same-batch `bare` and `core-only`. *Bet: this
minimal facade closure is the smallest honest ablation unit.*

### Verification-grounded scoring

Deterministic verification is primary wherever possible. The pinned task
verifier runs after agent termination in a separate copy of the final
workspace under the same frozen image, network policy, environment class,
and timeout class. The runner invokes `verify --revision <sha> --criteria
<criteria.json> --workspace <path> --output <dir>`; it writes
`<dir>/verdict.json` containing verifier identity/hash, timestamps, and
checks `{ id, status, required, detail }` with status `pass`, `fail`, or
`skip`. A valid verdict has at least one required check and no skipped
required check.

Outcomes are exact: `pass` means all required checks pass; `partial` means
at least one required check passes and at least one fails; `fail` means a
valid verifier ran and no required check passes. Verifier execution
failure, missing/malformed verdict, or skipped required checks are
`verification_infrastructure_error`, never agent failure. *Bet: unweighted
required checks are sufficient for v1; richer weighting is secondary
analysis.*

Agent self-report never establishes success. When a deterministic verifier
exists, neither an LLM judge nor a human reader may override it. LLM
judging is only for otherwise unverifiable dimensions: inputs use blind
ids, omit arm/adapter/repeat/orchestrator metadata and raw paths, pass
through a pinned blinding filter that scrubs arm-identifying strings, and
randomize artifact order within a block. Judge model, prompt, rubric,
settings, parser, and blinding-filter hash are frozen. For a judge-only
task the parser must emit `pass`, `partial`, or `fail` plus rubric scores;
this is a valid judged outcome, never a verification-grounded or objective
success claim. Tasks without deterministic verification carry
`verificationMode: "judge"`. *Bet: categorical judge outcomes are required
in v1 so judged cells can join the same repetition matrix.*

## Verify

- `bro spec lint` accepts this document and the facade-arch index remains
  valid.
- `@broject/arena.agent` is command-shaped, single-mode, semvered, with no
  runtime fan-out or rebinding.
- Experiment materialization freezes all inputs; mutation after first run
  creates a new experiment id, and hash mismatch refuses measurement.
- Runs in a block share no writable home, cache, state, object store, or
  checkout; prompts are byte-identical and do not disclose the arm.
- Every block contains `bare`, `core-only`, and `plugin-under-test` in
  recorded randomized order, with at least three planned repetitions per
  cell.
- Deterministic scoring does not consult agent self-report; verifier and
  adapter infrastructure failures are visibly distinct from agent failure.
- Missing telemetry remains unknown, never zero, success, or task failure.
- BRO-20 evidence enters through the existing paired-results boundary, with
  raw rows and sidecars joined by `runId`.

## Open points

1. **BRO-20 arm encoding.** The current paired-results schema constrains
   `variant` to `bare`, `bro`, and `native`, while this spec requires
   machine-readable `bare`, `core-only`, and `plugin-under-test`. Mapping
   both bro arms to `bro` hides the required comparison. BRO-20's schema
   must be versioned or extended before arena rows can fully conform.
2. **Multiple agent-environment resolution.** BRO-62 specifies setup into
   `bro.lock` but not the resolver/profile API for materializing several
   mutually exclusive single-slot bindings in one experiment. This spec
   requires those environments; the setup API boundary belongs to BRO-63.
3. **Statistical decision rule.** The sources require repetitions,
   variance, and honesty but do not name the confirmatory estimator,
   effect-size threshold, hypothesis test, or multiplicity correction for
   the eventual existential claim. This spec only requires the analysis
   plan to be frozen.
4. **Treatment activation semantics.** BRO-20 says the bro arm is run
   through bro orchestration, but the sources do not define whether
   declarative file/environment/session-input activation is sufficient for
   every host or whether measured bro may wrap agent launch. This spec
   forbids hidden wrappers; if wrapping is required, the activation
   contract needs a cross-spec revision.
5. **Per-plugin ablation unit.** The sources do not define whether
   “plugin” means facade, implementation, or the minimal closure needed to
   make an implementation invocable. This spec bets on the minimal facade
   closure, but attribution semantics need a cross-spec decision.
