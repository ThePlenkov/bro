---
template: brotocol/spec@2
id: BRO-21
title: bro ship — end-to-end lifecycle harness
status: draft
area: ship
owns:
  - formulas/ship.pipeline.toml
  - formulas/contract.pipeline.toml
  - packages/cli/src/commands/ship.ts
  - packages/cli/src/commands/ship-args.ts
  - packages/cli/src/commands/ship-args.test.ts
  - packages/cli/src/commands/ship-intent.ts
  - packages/cli/src/commands/ship-intent.test.ts
  - packages/cli/src/commands/ship-intent-deps.ts
  - packages/cli/src/ship-engines.ts
  - packages/cli/src/ship-engines.test.ts
  - packages/cli/src/ship-drive.ts
  - packages/cli/src/ship-publish.ts
  - packages/cli/src/ship-publish.test.ts
  - packages/cli/src/commands/ship.test.ts
  - packages/cli/src/commands/ship-config.ts
  - packages/cli/src/commands/ship-store.ts
  - packages/pipeline/src/stages/evidence.ts
  - packages/pipeline/src/stages/evidence.test.ts
  - packages/pipeline/src/questions.ts
  - packages/pipeline/src/questions.test.ts
  - packages/pipeline/src/delegation.ts
  - packages/pipeline/src/delegation.test.ts
  - packages/pipeline/src/stages/accept-delegation.test.ts
  - packages/pipeline/src/stages/asked.ts
  - packages/pipeline/src/stages/interview.ts
  - packages/pipeline/src/stages/interview.test.ts
  - packages/pipeline/src/stages/spec-author.ts
  - packages/pipeline/src/stages/spec-author.test.ts
  - packages/pipeline/src/stages/incept.ts
  - packages/pipeline/src/stages/incept.test.ts
  - packages/pipeline/src/stages/spec-slices.ts
  - packages/pipeline/src/stages/spec-slices.test.ts
  - packages/pipeline/src/stages/triage.ts
  - packages/pipeline/src/stages/triage.test.ts
  - packages/cli/src/spec-engines.ts
  - packages/cli/src/spec-engines.test.ts
  - packages/cli/src/incept-workspace.ts
  - packages/cli/src/incept-workspace.test.ts
  - packages/cli/src/spec-io.ts
  - packages/pipeline/src/stages/fanout.ts
  - packages/pipeline/src/stages/fanout.test.ts
  - packages/pipeline/src/stages/work-order.ts
  - packages/pipeline/src/stages/work-order.test.ts
  - packages/pipeline/src/stages/push-guard.ts
  - packages/pipeline/src/stages/push-guard.test.ts
  - packages/pipeline/src/stages/bound-e2e.ts
  - packages/pipeline/src/stages/bound-e2e.test.ts
  - packages/cli/src/develop-workspace.ts
  - packages/cli/src/develop-workspace.test.ts
  - packages/pipeline/src/stages/compensation.ts
  - packages/pipeline/src/stages/compensation.test.ts
  - packages/pipeline/src/stages/regression.ts
  - packages/pipeline/src/stages/regression.test.ts
  - packages/cli/src/commands/ship-abandon.ts
  - packages/cli/src/commands/ship-abandon.test.ts
  - packages/cli/src/commands/ship-observe.ts
  - site/content/docs/reference/ship.md
  - site/content/docs/commands/ship.md
  - skills/ship/SKILL.md
  - skills/ship/agents/openai.yaml
  - commands/ship.md
  - scripts/skill-command.ts
  - scripts/skill-command.test.ts
beads:
  - bro-l42lx
aliases: []
---

# BRO-21 — bro ship — end-to-end lifecycle harness

## Problem

Taking an intent to proven, shipped code is still a chain of separate
commands that every session has to reassemble. The parts exist:
`bro spec`, the beads task facade, the pipeline runner (bro-7d5nb:
classify → route → intake → work → verify → review → accept → merge →
capture), `bro review act`, `bro review drive`, `bro merge`, and the
judge. Each piece covers one phase. Nothing owns the whole lifecycle
or the evidence that it finished. `bro merge` stops at MERGED and
treats the PR, not the intent, as the unit of work.

Claude Ship splits the post-PR half into Code Review, PR Steward and
Claude Approvals. bro already has those three as act threads, drive
and the act exit gate, plus policy specs and `REVIEW.md`. Two things
are still missing. Before the PR, nothing turns an underspecified
intent into a spec and a sliced backlog. After the merge, nothing
proves the change works on the default branch.

`bro ship` is that harness. It composes the existing primitives into a
single run with a journal, an interview contract, compensation for
every phase, and a proof bundle. It re-implements none of the
existing primitives.

## Design

### Placement

- **A ship run is a pipeline run.** Its item is the intent's epic
  bead, and it runs under the pipeline formula
  `formulas/ship.pipeline.toml`. Durability, park/wake, attempt
  budgets and the customer channel all come from `@broject/pipeline`
  (journal under `<git-common>/bro/pipeline/`). Ship adds new engine
  slots. It adds no new runner.
- **Each slice is a canonical pipeline item.** The `develop` stage fans
  slice beads out into child runs of the canonical bro-7d5nb formula,
  so per-slice semantics are inherited unchanged: route, intake, work,
  verify, review, accept, merge (act gate) and capture.
- **The requester is the run's customer.** Precedence is `--customer`,
  then `$BRO_CUSTOMER`, then the bd actor, the same rule as
  `bro pipeline run`. Only the customer, or a delegation the customer
  recorded, can answer questions or sign acceptance.
- **Agents never see stage names or verdicts** (bro-7d5nb invariant 1).
  A worker receives a work order containing the task, the spec
  requirements and the review policy, nothing more.

### The ship molecule

| # | Stage | Engine | Verdicts → next | Exists | New |
| --- | --- | --- | --- | --- | --- |
| 1 | `interview` | `interview` | `ready`→spec · `questions`→park · `declined`→close | customer channel, `bro pipeline answer`, intake park/wake | intent DoR check; question shape with a mandatory judge option (§Interview) |
| 2 | `spec` | `spec-author` | `drafted`→incept · `questions`→park · `failed`→retry | brotocol/spec@2, `bro spec lint`, `allocateKey` (lib only) | KEY-N allocation reachable from the CLI; drafting a spec from interview answers; the spec PR is slice 0 |
| 3 | `incept` | `incept` | `planned`→triage · `questions`→park | `TaskStore` create/dep, `spec:` links | slices the spec into beads carrying `spec: KEY-N#Rn`, the TaskSpec `Acceptance`/`DoR`/`DoD`/`Scenarios` sections intake and verify read, `blocks` edges and the `ship:<run>` label; idempotent on `(spec sha, slice key)` |
| 4 | `triage` | `triage` | `clear`→develop · `duplicate`/`conflict`→park(ask) · `superseded`→close · `abandon`→abandon | classify engine (judge `choice` over peers), `bd find-duplicates`, claim conflicts (runtime) | duplicates against the *open backlog*; a static conflict probe (slice `owns`/paths ∩ open PRs' files ∩ live claims); when the settled duplicate answers close every slice, the terminal verdict is `superseded`, never `clear` with zero slices; closures no duplicate-link settle accounts for are terminal `abandon`, never false `superseded` |
| 5 | `develop` | `fanout` | `landed`→evidence · `partial`→park(ask) · `abandon`→abandon | canonical formula and its engines; act gate; drive; `bro merge` pinned-merge semantics | fanout engine (children in dep order, under `limits.in_flight`); review-ahead work orders; push guards; a minimal bound `e2e` engine |
| 6 | `evidence` | `evidence` | `proven`→capture · `red`→park(ask) · `unverifiable`→park(ask) | act settle state, check history, `bro self dogfood` | post-merge default-branch checks; probe runner; proof bundle (§Evidence) |
| 7 | `capture` | `learn` | `captured`→end | `self learn capture`, merge-cycle retro | ship-level retro (rounds and questions per phase) |

Spec-PR lifecycle: the spec PR is slice 0, but it is not the merge
vehicle for the contract. The develop fanout seeds every implementation
slice with the exact spec-file bytes; verify commits that file into the
slice tree before cleanliness, guards, tests, and push are evaluated, so
the implementation PR carries the contract onto the default branch. The
evidence stage owns the lifecycle after the implementation merge is
proven: it verifies that the landed implementation PR contains the spec
path, then closes the still-open spec PR as superseded and journals that
outcome in the evidence payload. An already closed or merged spec PR is
idempotently accepted. A missing carrier, malformed spec/implementation
identity, or host without file-list/close capability is a loud evidence
failure, never a silently dangling PR.

Review-ahead: each slice work order includes the slice's spec
requirements (`KEY-N#Rn`) and the repo's review policy: the `REVIEW.md`
gate rules (including the `bro:sdd` block) and the policy specs'
conventions such as the scanner gates. Code is written against the
rules that will review it. Assembling the work order is new code.
The sources it reads already exist.

Push guards: `ship.prePush` (config, ordered commands, for example
`npm run check:sast`) runs in the slice worktree before every push.
A red guard opens a scoped fix round in that worktree. `--no-verify`
and skipping a guard are forbidden. These guards are gates, unlike
`guard` defs, which are nudges that never block.

Scoped fix re-entry: a red guard or acceptance command produces the
runner's scoped continuation (`fix_round` plus non-empty fix notes) in
the same already-admitted child run. That continuation is not a fresh
queue admission and it is not an admission bypass: the run creation
stamps its configured fix-verdict set into the journal, the mint is a
settled verdict in THAT set whose non-empty notes transition toward the
spawn stage, and a later `fix_round` plus notes row is proof only when
an earlier mint exists in the same journal. Admission is evaluated
when the spawn intent fires, not only when a wake pass begins: the
runner re-reads the ordered journal proof and admits exactly the
continuation whose round, target, and notes that mint chain proves, so
a wake that settles work and fails verify in the same drive re-enters
the fix round without a spurious first `admission-unavailable` park.
The waker restores the journaled verdict set, binds the spawn seam only
for that mint or one of its continuations, and the bound admission
callback re-checks the round and notes before the engine fires. A fresh
or capacity-queued spawn intent — or a bare tail edited into the same
`fix_round` shape with no mint behind it — has no such proof, binds no
seam, and still parks `admission-unavailable` fail-closed.

Watch and merge: the canonical `merge` stage is the act gate. Orphaned
PRs are adopted by `bro review drive`. A merge lands only as a
pinned-sha merge on the head the gate evaluated (bro-merge
non-negotiables).

### Trust model

A ship run is a local-first harness operating inside ONE trust domain:
the operator's own machine, credentials, and checkouts. There is no
privilege boundary between the verify commands a draft carries and the
operator's shell, because the `work` stage already executes an
autonomous agent with unrestricted shell access in the same worktree —
the worker can run arbitrary commands by design, so a denylist or
sandbox around verify commands would be security theater, not a
boundary. The intent author is the run's customer; the spec draft and
its verify text are produced by the operator's own judge/provider
inside the operator's own pipeline. Execution in the slice worktree is
therefore the intended trust domain **by design**, bounded by contract
rather than by command filtering:

1. **Prose is never guessed into a command.** Only the canonical
   backticked `test:` span or an explicit `Run:`/`Command:` line is
   executable; ambiguous multi-command verify prose carries nothing.
2. **Evidence honesty.** One verify command is carried into exactly
   one prose-only requirement row — never copied across rows it cannot
   prove. Unchecked rows stay malformed, not silently green.
3. **The committed-tree binding.** Verification starts on a clean tree
   at a proven revision and re-proves both before any push, so the
   evidence always describes the exact commit a push publishes.
4. **No new privileges.** Commands run argv-split with no shell
   unless the draft's own syntax requires `sh -c`, in the worktree the
   operator already owns, with the operator's own environment — the
   same execution contract the work stage's agent already has.
5. **Workspace provisioning is explicit.** A linked slice worktree does
   not inherit ignored dependency directories such as `node_modules`, and
   ship does not guess a package manager or mutate the worktree with an
   implicit install. The worker must provision dependencies the repo
   declares before finishing, or every executable acceptance command must
   be self-provisioning (for example `test -d node_modules || npm ci`
   before the test in an npm-lockfile repo). Dependency directories must
   stay ignored so the committed-tree check still proves a clean worktree;
   a missing dependency is an honest red verification, never a pass.
6. **Journal provenance is a correctness contract, not a privilege
   boundary.** The pipeline journal lives inside the same operator trust
   domain and is the state of record; writers with machine access are
   already inside that domain. Requiring an earlier mint therefore does
   not pretend to authenticate a hostile local writer — it prevents a
   malformed or hand-shaped tail row from being interpreted as a
   runner continuation, and keeps admission tied to the journal's own
   durable provenance chain.

An operator who does not trust the intent source does not have a
verification problem — they have a work-stage problem, and the answer
is the interview/acceptance gates where the customer reviews the spec
and its verify contract before incept, not command filtering at
execution time.

### Interview contract

Ship **must** ask the customer when:

1. **The intent fails DoR.** There is no observable outcome, no
   acceptance signal, or no scope boundary that the repo itself
   (specs, code, config) can supply.
2. **The spec has unresolved points.** The spec leaves an open
   question that can be neither spiked nor delegated to implementers.
3. **The spec needs sign-off.** The drafted spec is accepted before
   incept. This uses the accept gate on slice 0.
4. **Triage finds a duplicate or a conflict.** The choices are link
   and close, proceed, or serialize.
5. **A compensating action is destructive.** Examples are reverting
   merged code, closing beads another session filed, or abandoning a
   slice whose requirement stays in the spec.
6. **A budget is exhausted.** This covers `fixRounds`, `maxAttempts`,
   the evidence timeout, and `ship.maxSlices`.

Ship **must not** ask about:

- anything the repository answers;
- mechanics the CLI owns, such as merge method, branch names or
  worktrees;
- individual review threads, which the act loop owns.

Question shape (journaled; delivered through the existing customer
channel):

```text
{ id, stage, prompt, options: [{ id, label, consequence }], default?,
  judge: { offered: true } }
```

- **The judge option is always offered.** The core appends a
  `judge`/"let the judge decide" option to every question. The author
  of a question cannot omit it, and the schema rejects any question
  that lacks it.
- **Delegation is a requester-authorized `decide()` call.** The
  decide call is a `choice` over the other options plus the stage
  payload. It is an explicit invocation, so `judge.mode` (which gates
  ambient consumers) does not apply. The result is honored only at or
  above `judge.confidence`. If the judge is low-confidence, abstains,
  or is unconfigured, the question returns to the customer marked
  `judge-abstained` or `judge-unavailable`. It never falls back to a
  silent default.
- **Standing delegation.** `--delegate judge[=<stage>,…]` answers
  `judge` in advance for every question, or for the listed stages, and
  is recorded as a customer-signed delegation record. A delegated
  accept journals `accepted_by: <customer>` together with
  `decided_by: judge` and the model and confidence used. Workers
  cannot write delegation records, under the same trust and HMAC rules
  as `bro pipeline accept`.
- **Channels by mode.** In interactive mode the question is asked
  inline, through the host's native question tool when one exists. In
  orchestrated mode the run parks, the question is sent through the
  notify/mailbox or A2A emit, and the run wakes on
  `bro pipeline answer`.

### Failure and compensation

| Phase | Failure | Compensation |
| --- | --- | --- |
| interview | no answer | park indefinitely; never time out into a default |
| interview | `declined` | close with feedback; nothing was created |
| spec | lint red | retry with findings up to `maxAttempts`, then park and ask |
| spec | customer rejects | re-enter `spec` scoped by the notes |
| incept | partial create | re-run is idempotent on the content key; every created bead carries `ship:<run>` |
| triage | duplicate | ask: link and close the new bead · proceed · judge; if those answers close every slice, settle `superseded` → close; if every slice is closed without those duplicate-link settles accounting for the closures, settle `abandon` |
| triage | conflict | propose a `blocks` edge (serialize) or ask |
| triage | a settled write fails | park an explicit repair ask: retry the settled writes (re-applies the journaled decisions once the task store is repaired) · abandon the run (settles terminal `abandon`; the already-written edges/closes stay journaled and every still-open slice bead closes with the run) · judge |
| develop | slice parks or its child closes | only its dependents block, independent slices continue, and the run verdict becomes `partial`, which triggers an ask (wait · repair · rescope · abandon slice · judge). `repair` is offered before rescope and abandon whenever the repair seam is bound and the slice was not yet repaired this run: it re-derives the slice's TaskSpec sections (DoR/acceptance/DoD/scenarios) from the spec text through incept's own derivation, appends the absent ones onto the slice bead without rewriting its prose, journals the repair (slice, bead, appended headings), and starts the slice's next generation over the repaired bead — no manual edit, so a standing judge delegation never faces a repair-less ask it can only abandon. The enrichment is append-only-absent (a crash's re-fire converges), deterministic, and therefore offered at most once per slice per run; a spec that no longer carries the slice or a bead the store no longer knows fails loud, never a silent skip. Because a standing delegation settles whatever question is open the moment the run wakes, a slice question journaled by a pre-repair build is refreshed to the current option set BEFORE the settle — otherwise the delegation could abandon on the stale shape before any repair path was ever offered; a refreshed question is a new question, so a journaled handback marker drops with the old shape and the delegation owes the enriched options one fresh decision |
| develop | slice abandoned | close its bead with the reason, and amend the spec to drop the requirement or keep a deferred bead (spec-ahead needs an open bead) |
| push | guard red | scoped fix round in the same worktree |
| merge | gate stays red | fix rounds up to `fixRounds`, then drive adoption, then park and ask; the gate is never bypassed (no admin merge, no blind auto-merge arm) |
| evidence | default branch red | ship never reports shipped; file a `regression` bead (`ship:<run>`, P0) and ask: fix-forward (default) · revert PR through the same pipeline · judge; nothing is pushed to main directly |
| any | judge backend unreachable or timed out in any delegated settle or judge-backed seam | the runner journals a customer-wakeable `judge-unavailable` park — never an exit-1 crash with no journaled verdict; a fresh customer-channel record or newly appended delegation row resumes the stage once the backend recovers, `bro ship abandon` ends the run |
| any | stage attempt budget spent (`attempts-exhausted`) | park with the customer ask in the alert detail: a fresh exact `retry-more` answer record (MAC-verified whenever a channel key is configured) retries the stage with a fresh attempt budget, a newly appended valid delegation row hands the decision to the judge, `bro ship abandon` ends the run — never an operator-domain park the customer cannot recover |
| any | `bro ship abandon` | close the run's open beads and open PRs, keep the branches of unmerged PRs, leave the spec `draft` and report it |

### Evidence contract

A run reaches `end` only through `evidence: proven`. The proof bundle
(`<git-common>/bro/ship/<run>/evidence.json`, also linked from the
journal) records, for every slice:

- the PR link and merged sha;
- the final act gate snapshot, with the `exit_gate=`/`mergeable=`
  lines quoted verbatim and their timestamp;
- the verify rows (`{ac, verdict, proof{kind, ref}}`).

Post-merge proof:

- **Required checks are green on the default branch.** Every required
  check on the default branch must succeed on the first commit that
  contains each merged sha. That commit is the merge sha itself, or
  the queue or squash commit. Pending checks are waited on until
  `ship.evidence.timeoutMin`.
- **Tree-identical inheritance is content-addressed proof.** When a
  required check never reports on the landed sha, evidence compares the
  landed commit's git tree with the PR head's git tree. Identical trees
  mean byte-identical content, so a settled PR-head result is accepted
  with proof kind `tree-identical-inherit` naming the check, PR-head
  sha, landed sha, and tree sha: a pass is green evidence and a genuine
  failure is red evidence. Pending, cancelled, skipped, unknown, and
  missing PR-head rows are not proof and never inherit; different or
  unavailable trees keep the missing-check semantics below. A check
  that does report on the landed sha — even a failing one — is always
  the direct evidence and is never overridden by inheritance.
  Inheritance is scoped by the reporting app (bro-3ski8): a required
  check the ruleset pins to one integration inherits only a PR-head row
  that same app reported — a same-named row from any other app, or one
  the host cannot attribute, is never the pinned check's proof, because
  name-only matching could cross-inherit a foreign run for content the
  pinned check never evaluated. A context the ruleset does not pin
  accepts a report from any source, the host's own semantics, and keeps
  name-only matching.

Unknown is never green. A missing check or an unreachable host yields
`unverifiable`. The report uses PR
links and verbatim gate lines, the same claim gate that `act`
applies. When every requirement in the spec is covered by proven
slices, ship proposes `draft → active` as a spec edit in the evidence
report. It never makes that edit silently.

### CLI surface

```text
bro ship <target> [--from <stage>] [--delegate judge[=<stage>,…]]
                  [--customer <id>] [--interactive|--orchestrated]
                  [--dry-run] [--max-slices N] [--json]
bro ship status [<run>] [--json]
bro ship abandon <run> --reason <text>
```

- **`<target>` resolution:**
  - free text starts a new intent at `interview`;
  - a bead id starts at `interview`, and passes it if DoR holds;
  - `KEY-N` starts at `incept`;
  - a PR number or link takes the fast path, `develop`'s merge stage
    for that PR followed by `evidence`;
  - no target on a branch with unpushed commits pushes through the
    guards, opens the PR and takes the fast path. This is Claude
    `/ship` parity.
- **Mode.** The default is interactive when a TTY or host agent is
  present, otherwise orchestrated. Orchestrated runs are woken by the
  `bro review drive` tick's pipeline wake pass.
- **`--dry-run`** prints the resolved entry stage, the questions ship
  would ask, and a slice preview. It writes nothing.
- **Exit codes:** `0` proven · `1` parked, red, or abandoned ·
  `2` usage.
- **Answers and resume** reuse `bro pipeline answer` and
  `bro pipeline wake`. Ship adds no second channel.
- **Config section `ship`:** `prePush`, `maxSlices`,
  `evidence.timeoutMin`, `delegate.{provider, model, timeoutSec}` — the
  spec-author turn's optional pooled-provider pin and synchronous wait
  budget; absent provider/model pins it follows `fleet.routing`'s
  default lane, and absent `timeoutSec` the delegate turn keeps its
  120-second default. A delegate `--wait` turn is served by
  an `acp` provider or by an `api` provider whose resolved model exposes
  the registry's chat surface.
- **Agent surfaces.** The thin skill is `skills/ship/` (policy only).
  `scripts/gen-plugins.ts` generates the plugin command `ship`
  (`/bro:ship`). The namespace avoids a clash with Claude Code's
  built-in `/ship`. In interactive mode, the interview's options map
  onto the host's question tool.

## Requirements

- **R1** — A ship run is a `@broject/pipeline` run under
  `formulas/ship.pipeline.toml`. Slices are child runs of the
  canonical formula. Ship adds engines and no second runner or
  journal.
- **R2** — Every question carries the `judge` option, appended by the
  core. A question without it fails schema validation.
- **R3** — A judge delegation is honored only at or above
  `judge.confidence`. Abstention, low confidence and an unconfigured
  judge return the question to the customer. Every delegated answer
  journals `decided_by`, the model and the confidence.
- **R4** — Ship asks exactly in the six cases of §Interview and never
  about repo-answerable facts or CLI-owned mechanics.
- **R5** — Incept is idempotent. Every slice bead carries
  `spec: KEY-N#Rn`, the `ship:<run>` label and `blocks` edges, and
  `bro spec check` reports `link` for each. The bead body is a
  definition-of-ready-complete TaskSpec: its `## Acceptance` rows map
  the cited requirement rows (plus the slice's own AC when present),
  `## DoR` carries the outcome and the spec's owns/scope boundary, and
  `## DoD`/`## Scenarios` are present so the canonical intake facade
  judges the bead rather than an unresolvable spec reference. A re-run
  that finds the content-key bead appends any missing sections through
  the TaskSpec write path without rewriting existing prose.
- **R6** — Triage checks for duplicates against the open backlog and
  for conflicts against open PRs and live claims before develop
  starts. `clear` always carries at least one live slice; when the
  settled duplicate-link writes account for every closure, triage
  settles terminal `superseded` instead. Closures those writes do not
  account for are not foreign-work evidence: if they leave no live
  slice, triage settles terminal `abandon`. An empty incept slice list
  is malformed input and fails loud.
- **R7** — Each slice work order includes the spec requirements and
  the review policy. The child run is seeded with its ship lineage
  (parent run and intent epic); classify excludes that lineage — the
  parent epic and the run's `ship:<run>` beads — from duplicate peers.
  `ship.prePush` runs before every push, and a red guard opens a fix
  round. Guard bypass is never permitted.
- **R8** — Merges land only through the act gate on the evaluated head
  sha. No ship path bypasses or arms a blind merge.
- **R9** — `end` requires `evidence: proven`. Unknown evidence is
  `unverifiable`, never green, and red post-merge evidence opens a
  regression bead and asks.
- **R10** — Every failure in §Failure and compensation has a
  journaled verdict and transition. No phase drops work silently.
- **R11** — The `<target>` forms, `--dry-run` and the exit codes match
  §CLI surface, and `--dry-run` writes nothing.
- **R12** — Each slice adds the paths it creates to this spec's `owns`
  in the same diff.

### Slices (ordered; each independently mergeable)

1. **S1 — ship a PR: evidence fast path.** Adds `bro ship <PR>`,
   `bro ship status`, the `evidence` engine and the proof bundle,
   composing `bro merge`. AC: a fake host with green post-merge checks
   yields `proven`; red checks yield `red` and exit 1. A landed missing
   check with no usable tree-identical PR-head proof keeps the
   missing-check wait and then yields `unverifiable`; when the trees are
   identical, an inherited PR-head pass yields `proven`, an inherited
   genuine failure yields `red`, and either settled row carries the
   `tree-identical-inherit` provenance naming check, PR-head sha,
   landed sha, and tree sha. A direct landed row is never overridden by
   inheritance, even when the inherited row is greener. The bundle
   quotes verbatim gate lines (R8, R9, R11).
2. **S2 — question contract and judge delegation.** Adds the question
   schema, core-appended `judge` options, decide-backed answers and
   delegation records on the customer channel. AC: the schema rejects
   a question without `judge`; low confidence re-asks; a delegated
   accept journals `decided_by` (R2, R3).
3. **S3 — interview and spec author.** Adds the `interview` DoR
   engine, CLI KEY-N allocation (`allocateKey`) and the `spec-author`
   stage, which opens the spec PR as slice 0. AC: an ambiguous intent
   parks with questions; a clear one drafts a spec that passes
   `bro spec lint` (R4).
4. **S4 — incept.** Adds spec → slice beads through `TaskStore`. AC:
   re-running creates no duplicates; `bro spec check` reports `link`
   per slice; the dep edges match the slice order (R5).
5. **S5 — triage.** Reuses classify for duplicates and adds the static
   conflict probe. AC: a seeded duplicate parks with the link/proceed
   choices; overlapping paths produce a proposed `blocks` edge (R6).
6. **S6 — develop.** Adds the `fanout` engine, review-ahead work
   orders, `ship.prePush` and a minimal bound `e2e` engine (AC rows
   with test commands — the backticked span after `test:` in the AC
   row; anything else is `unverifiable`). AC:
   independent slices proceed when one parks; a red guard produces a
   fix round, never a push (R7, R10).
7. **S7 — orchestrated mode and compensation.** Adds drive-tick wake
   for ship runs, `bro ship abandon` and the regression/revert asks.
   AC: abandon closes only `ship:<run>` work and keeps unmerged
   branches (R10).
8. **S8 — agent surfaces.** Adds `skills/ship/`, the generated
   `/bro:ship` command and the site docs. AC: `check:plugins` is
   green; the skill carries policy only.

## Verify

- `bro spec lint` reports no finding on this file.
- Each slice's AC runs as unit or e2e tests against fake hosts and
  stores. The tests cover the requirement anchors that the slice
  cites.
- Dogfood: one bro bead is shipped from free text to `proven` with
  `--delegate judge`, and the proof bundle is attached to the epic.

## Changelog

- 2026-12-03 — Drafted (bro-l42lx).
- 2026-12-03 — S1 landed: `bro ship <PR>` (merge → evidence fast path), `bro ship status`, the `evidence` engine and the proof bundle.
- 2026-12-03 — S2 landed: the question schema with the core-appended `judge` option, confidence-gated `decide()` delegation, customer-signed delegation records (`bro pipeline delegate`), and delegated accept journaling `decided_by`.
- 2026-12-04 — R5 repaired: incept writes requirement-derived acceptance rows, outcome/scope DoR, DoD and scenarios onto slice beads so the canonical intake TaskSpec read path can accept them (bro-l42lx.9).
- 2026-12-03 — S3 landed: the `interview` DoR engine (outcome/acceptance/scope; asks only what neither the intent nor the repo supplies — R4), `bro spec key` (CLI KEY-N allocation over `allocateKey`), and the `spec-author` stage that drafts `brotocol/spec@2`, gates it on `bro spec lint` and opens the spec PR as slice 0.
- 2026-12-03 — S4 landed: the `incept` engine slices the spec (its ordered `Slices` list, else one slice per requirement) into `task` beads through the `TaskStore` facade — each carries `spec: KEY-N#Rn`, the `ship:<run>` label and `blocks` edges in slice order, is idempotent on the hashed `(spec sha, slice key)` content label, and asks the `ship.maxSlices` budget question when the plan exceeds it.
- 2026-12-03 — S5 landed: the `triage` engine checks each incepted slice before develop (R6) — duplicates against the open backlog through classify's dedup (`judgeDuplicate` over `backlogPeers`, the run's own beads excluded) park with link-and-close / proceed / judge, and a static conflict probe (slice paths ∩ open PRs' files ∩ live claims) proposes a `blocks` edge to serialize behind the holder's bead, or asks recheck / proceed when the holder names no bead; only answered decisions write.
- 2026-12-03 — S6 landed: the `fanout` engine drives each triaged slice as a child run (derived id over run, slice and rescope generation) in dependency order, one at a time; a parked or dropped child blocks only its in-run dependents and asks wait / rescope / abandon slice / judge (`partial`), a moving child (pending or capacity-parked) re-drives on resume, a foreign blocker gates until its bead closes. Each child is seeded with a review-ahead work order (task, `KEY-N#Rn` requirement text, the `REVIEW.md` `bro:sdd` gate and policy, the push guards) — no stage names, no verdicts; work carries it to the fleet spawn as `workOrder`. `ship.prePush` (ordered commands; `--no-verify` refused in config and at run time) runs in the slice worktree in the bound `e2e` engine: the first red guard is `failed` with the guard as the scoped fix round and no push; AC rows run their `test:` command, any other row is `unverifiable`; `bro pipeline run` binds it in place of the throwing seam. Bead close and spec amend on an abandoned slice stay with S7's compensation.
- 2026-12-03 — S7 landed: orchestrated ship runs park and wake through the `bro review drive` tick's pipeline wake pass — `evidence` joins the answer-park engines and `bro pipeline run`'s production map binds it (the landed PR's merge commit, read as `bro ship` reads it). A red default branch never reports shipped: it files one P0 `regression` bead (`ship:<run>`, idempotent on the hashed (run, sha)) and asks fix-forward (default) / revert / judge; `revert` files a P0 revert bead shipped through the same pipeline — nothing is pushed to main. `bro ship abandon <run> --reason <text>` closes only the run's open `ship:<run>` beads (label re-checked per row) and open PRs (closed without deleting the branch), reports merged PRs as kept, leaves the spec `draft`, writes `abandon.json` and journals a terminal `ship-abandoned` alert on the run and every fanout child so no wake resumes it (R10). An abandoned slice closes its bead with the answer as the reason and keeps a deferred bead for its requirements (spec-ahead); the spec is not amended behind the customer.
- 2026-12-03 — S8 landed: the thin `ship` skill (`skills/ship/`, policy only — only exit 0 is shipped, claims quote the proof bundle, the act gate is never bypassed, questions and delegation stay the customer's), the plugin command `/bro:ship` that `scripts/gen-plugins.ts` derives from the skill body into `commands/ship.md` (namespaced: Claude Code owns the bare `/ship`; drift fails `check:plugins`), the `ship` registry entry's skill link, and the site docs (`commands/ship` guide, the skills table, the `/bro` dispatch row).
- 2026-12-04 — Production wiring (bro-l42lx.2, bro-vzatz): the dogfood found S1–S8 unreachable from the CLI. `formulas/ship.pipeline.toml` is the ship molecule (R1; evidence's `fix-forward`/`revert` answers close the run) and `formulas/contract.pipeline.toml` the canonical bro-7d5nb child formula. `bro ship <target>` accepts the full §CLI surface (`--from`, `--delegate`, `--customer`, `--interactive|--orchestrated`, `--max-slices`, `--dry-run`, `--json`); free text and a known bead mint a run at interview, `KEY-N` at incept, a PR keeps the fast path, and `--delegate` records the customer's standing delegation on the run channel before the first stage. The production `EngineMap` binds interview (the judge reads each DoR element), spec-author (one pooled `delegate --wait` turn drafts; publish refuses loudly — no review host exposes PR create yet), incept, triage (open PRs + files from the host, live claims from the ledger, paths from the spec's `owns`) and fanout (`drive` starts or resumes the slice's child contract run), and bound-e2e's `push` seam pushes the verified worktree through its hooks.
- 2026-12-04 — Production blockers fixed (bro-hzrc3, bro-lvyta, bro-l42lx.3): the run's creation ctx is journaled as a seed envelope on its first row and replayed before settled payloads, so a wake carries ship's intent/mode with no resolver ctx; `delegate --wait` serves an `api` provider through its declared chat surface while keeping ACP pooled turns, and `ship.delegate.{provider,model}` pins spec-author's draft turn; the review facade gained idempotent-by-head PR creation, GitHub implements it through `gh pr create`, and spec-author publish pushes the exact linted spec file from a private worktree before creating or finding the `ship/<key>-spec` PR.
- 2026-12-05 — Round-10 blockers fixed (bro-l42lx.13/.10): fanout seeds each child with its ship lineage (parent run + intent epic), classify excludes that lineage and same-run `ship:<run>` beads from duplicate peers, triage settles terminal `superseded` when link-and-close answers close every slice, and fanout journals a terminal abandon rather than throwing if malformed input still hands it zero slices.
- 2026-12-05 — Round-11 review repaired: `superseded` requires duplicate-link settles to account for every closure; unaccounted closure leaving no live slices is terminal `abandon`, an empty incept slice list is rejected, and lineage/label exclusions refill bounded peer scans instead of letting same-run rows consume the candidate pages.
- 2026-12-05 — Round-12 review repaired: the spec gains §Trust model — verify execution in the slice worktree is the intended trust domain by design (the work stage's agent already holds unrestricted shell there), bounded by contract instead of command filtering. The contract hardened: one verify command carries into exactly one prose-only requirement row, never across rows it cannot prove; ambiguous multi-command verify prose carries nothing; bound-e2e re-proves the committed revision and the clean tree after verification and before any push, so drift is `failed` evidence, never a push of unproven content; the production command seam is budget-bounded (a hung check is a red exit naming the kill, never an indefinite block); apostrophes in verify commands escape as POSIX shell words; compact shell operators (`a&&b`) still wrap in `sh -c`; pipeline-provenance respawns recompose the current bead and every pipeline-composed prompt carries the committed-tree completion contract.
- 2026-12-05 — Round-14 frontier repaired (bro-l42lx.23): scoped fix re-entry is specified as continuation of the already-admitted run, never fresh queue admission and never a go-marker bypass; the generic waker binds the spawn seam only on journaled scoped-fix proof and re-checks round plus notes before invoking the engine, while fresh or capacity-queued spawn intents remain fail-closed. Workspace provisioning is explicit: linked worktrees do not inherit ignored dependency directories, ship does not guess a package manager, and the worker or acceptance command must provision declared dependencies while keeping those directories ignored.
- 2026-12-05 — Round-15 review hardening: scoped-fix verdict sets are durable journal state restored on wake, custom sets no longer fall back to the defaults, and a `fix_round` plus notes tail admits only with an earlier minted fix verdict in the same journal; the trust model states explicitly that this provenance chain is a correctness contract inside the operator trust domain, not a privilege boundary.
- 2026-12-05 — Round-15 frontier repaired (bro-7ppcu, bro-blzlc): the standing delegation is the customer's authority grant for the WHOLE ship run, so the fanout drive derives a child-scoped delegation record onto each child run's channel before the child starts or resumes — same `delegate`/`stages` verbatim (stage names are the child formula's to interpret), same customer signer, re-signed for the child run id under the channel key; inheritance never overrides a delegation row written directly to the child channel, and an invalid or revoked parent row inherits nothing. PR creation is owned by verify-push, not review or accept: review is complexity-gated (a cheap slice skips it yet still needs its PR) and accept emits the PR as evidence — it cannot create the object it presents. The bound-e2e `publish` seam opens the implementation PR through the review host's idempotent-by-head `createPr` (the spec-author publish seam) in the same invocation as the push, and verify journals its identity as `draft_pr` — review/accept/merge resolve one object, and a host without PR creation fails loud rather than parking the run objectless.
- 2026-12-05 — Round-20 ordering repair: the scoped-fix admission proof is evaluated at side-effect time against the ordered journal, closing the same-drive race in which a wake settled work, minted `verify.failed`, and then probed admission before any resolver could see the new mint. Continuation admission requires the derived round, spawn target, and exact notes to match the mint chain.
- 2026-12-05 — Round-10 frontier repaired (bro-l42lx.12): the fanout ask gains a journaled `repair` option, offered before rescope and abandon whenever the repair seam is bound — a legacy slice bead (written before the round-9 incept DoR contract) whose child closed at `intake:declined` is enriched through incept's own section derivation and restarted at the next generation, so a wake after an incept-contract fix repairs instead of abandoning; repair is append-only-absent, journaled with the appended headings, and bounded to once per slice per run.
