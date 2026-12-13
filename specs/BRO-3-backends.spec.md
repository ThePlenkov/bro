---
template: brotocol/spec@2
id: BRO-3
title: Backends and persistence
status: active
area: backends
owns: []
beads: []
aliases:
  - bro-00t
  - bro-0fc
  - bro-y1b
  - bro-z2z7f
---

# Backends and persistence

## Problem

## Design

## Verify
<!-- markdownlint-disable -->


<!-- bro:migrated-content -->

<!-- Migrated source: specs/backends/bro-00t.md; preserved verbatim. -->

## bro-00t — Second connector (GitLab) to prove the Connector seam

### Problem — bro-00t — Second connector (GitLab) to prove the Connector seam

The connector model (Connector + FacadeMap + facade resolution) shipped
in #101-#107 with exactly one review-host implementation —
`@broject/github` over `gh`. An abstraction with one impl is a bet, not
proven flexibility: vendor assumptions can hide in the contract (`repo`
as `owner/name` — GitLab project paths nest), in facade semantics
(`mergeable`, `checks`, "reviewed SHAs"), or in helpers (`gh.ts` is the
only vendor shell). A second connector validates — or corrects — the
seam while it is still cheap to change.

### Design — bro-00t — Second connector (GitLab) to prove the Connector seam

`@broject/gitlab` — a review-host connector over the `glab` CLI,
mirroring `@broject/github` one-for-one. `glab api` (authenticated REST
passthrough, same role as `gh api`) reaches GitLab REST v4, so no
GraphQL schema is needed. The mapping:

- **repo**: `PrTarget.repo` stays a path string — GitLab's
  `group/sub/project` nests, so `resolveRepo` parses the origin remote's
  full path and positionals join with `/`. API endpoints URL-encode it
  (`projects/<enc>`).
- **threads** ⇐ MR discussions: only resolvable, non-system discussion
  notes count (individual notes are issue-style comments, not threads).
  `resolved` = all resolvable notes resolved; `outdated` = the first
  note's `position.head_sha` differing from the MR's
  `diff_refs.head_sha` (the REST `active` flag isn't reliably
  serialized — it's only the fallback when a sha is absent).
  resolve/unresolve = `PUT …/discussions/:id` with `resolved=`; reply =
  `POST …/discussions/:id/notes`.
- **checks** ⇐ jobs + bridges of the pipeline whose `sha` matches the
  MR head, `status` → bucket map — a stale-commit pipeline is not the
  current check state, so no match means `[]`. GitLab has no per-job
  required flag — pipeline success is a project-level merge gate, so
  `requiredOnly` returns all.
- **checkAnnotations** ⇐ `new Map()` — GitLab has no annotations
  endpoint; an absent key already means exactly that in the contract.
- **reviewedShas** ⇐ MR diff versions' `head_commit_sha` — the pushes
  that entered review.
- **mergeable** ⇐ `detailed_merge_status`: `conflict`→CONFLICTING,
  `checking|unchecked|broken_status`→UNKNOWN, everything else→MERGEABLE.
  The domain contract is "no merge conflicts" — CI pending, unresolved
  discussions and missing approvals are gated by their own signals.
  `mergeState`: `need_rebase`→BEHIND, else the status uppercased.
- **merge** ⇐ `PUT …/merge` with `sha` (the expectedHeadSha pin — a
  moved head answers 409) + `squash=true` for the squash method; a
  re-GET returns the authoritative post-merge state (auto-merge holds
  surface as non-MERGED). The endpoint has no merge-method param —
  merge-vs-rebase is project config (`merge_method` there), so
  non-squash `method`s land the project's way. No `admin` bypass
  param either — the flag is ignored.
- **updateBranch** ⇐ head-sha check, then `PUT …/rebase`. GitLab's only
  update mechanism rebases rather than merging base into head; the
  response is async-accepted, which is fine — the caller re-polls.
- **mergedPrs/mergedPrInfo/labels/prUpdatedAt** ⇐ direct REST.
- **labelPrs** ⇐ pooled `PUT …/merge_requests/:iid` with
  `add_labels`/`remove_labels` — the response already carries
  `updated_at`, so no re-query is needed.
- **scanMergedPrs** ⇐ pooled per-MR REST (GitLab has no aliased bulk
  query; the pool still overlaps the two calls per MR).
- **auth** ⇐ `glab auth status` (`--hostname` for non-gitlab.com hosts).
- **matchRemote** ⇐ `gitlab.com` + `*.gitlab.com` only — the same
  lookalike rule as github; self-hosted instances resolve via
  `connectors.reviews` config. All `glab` calls run `cwd=dir` with
  `GITLAB_HOST` pinned to the detected remote host (or the user's own
  `GITLAB_HOST` when the dir has no remote) — glab's in-repo detection
  would usually agree, but the pin makes configured self-hosted setups
  deterministic; `prLink`/`parsePrRef` bind the same host.

Seam verdicts (no core changes needed):

- `repo` survived as an opaque path — the doc comment's `owner/name`
  wording was the only GitHub-ism.
- Optional facade members degrade cleanly: `checkAnnotations` empty and
  `scanMergedPrs`/`labelPrs` absent-or-partial are already contractual.
- `pooled`/`chunks` duplicate per-vendor (~15 lines) — left per-package;
  a third connector would argue for core.
- `tasks` stays unprovided — absence is honest, beads remains default.

### Plan

- [ ] `packages/gitlab` — package scaffold + `glab.ts` shell helpers
- [ ] `reviews.ts` — full ReviewFacade over `glab api`
- [ ] `index.ts` — `gitlabConnector` (matchRemote/auth/reviews)
- [ ] `reviews.test.ts` — fake-glab harness mirroring the github suite
- [ ] `cli/plugins.ts` — register after github (registry order = fallback)
- [ ] publish.yml lockstep + publish-order lists, CONTRIBUTING.md layout,
      README `connectors` blurb
- [ ] `npm test` + typecheck green, PR

<!-- Migrated source: specs/backends/bro-0fc.md; preserved verbatim. -->

## bro-0fc — bd default vs opt-in for fresh repos

### Problem — bro-0fc — bd default vs opt-in for fresh repos

`bro debt collect` silently runs `bd init --stealth --skip-agents
--skip-hooks` in a repo missing `.beads`. For a tool courting adoption,
auto-mutating someone's repo without a word is a surprise — even a benign
one. The open question was whether `beads` belongs in the default
`stores` at all, or whether `jsonl` should be the default with beads
opt-in.

### Decision

**Beads stays a default store. The defect was silence, not the init.**

The auto-init is already non-invasive by construction: `bd init --stealth`
writes `.beads/` into `.git/info/exclude` — nothing lands in git, no
hooks, no `AGENTS.md` edits, nothing is pushed, and `rm -rf .beads`
reverses it. That is the same machine-local contract bro already applies
to `.agents/review-debt/` (auto-created + auto-excluded on first write)
and to the gitignored `bro.config.json`.

`jsonl`-by-default was rejected:

- **It starves the queue quietly.** The ledger is evidence; beads is the
  work queue (`bd ready -l debt`, drill frames, wtfs, retros, `bro next`,
  `bro loop`). A default-off projection fills the log while the queue
  stays empty until the user discovers a config key — a worse surprise
  than a local `.beads` dir.
- **It doesn't remove the dependency.** Task commands (`drill`, `next`,
  `loop`, `convoy`, `retrospect`, `wtf`) hard-require `bd` with no jsonl
  fallback — beads IS their store. Opt-in only defers the requirement to
  a later, less predictable failure.
- **Failure modes are already honest.** A missing `bd` fails the collect
  after evidence is written and names the opt-out; bd API drift degrades
  to jsonl-only with a warning (bro-y1b). `"stores": ["jsonl"]` remains
  the one-line opt-out.

### Design — bro-0fc — bd default vs opt-in for fresh repos

The init announces itself instead of running silently. `debt checkBeads`
(the auto-init path shared by `debt collect` and `debt sync`) prints one
stderr line when `initBeadsStealth()` actually initializes — matching the
message `bro setup --beads` already prints, plus the opt-out pointer.
`initBeadsStealth` stays silent itself: it returns a bool precisely so
each caller can announce in its own voice.

The init also only fires when there is something to queue. `debt collect`
skips the beads projection entirely on `--dry-run`, on `--list-only`
(read-only inspection), and when the ledger is empty — a clean sweep on a
fresh repo creates no `.beads`. Explicit `bro debt sync` still inits:
asking to sync is asking for the queue.

### Plan — bro-0fc — bd default vs opt-in for fresh repos

- [ ] debt `beads.ts`: announce on `initBeadsStealth() === true`
- [ ] cli `debt.ts`: collect skips the projection on `--list-only` and
      empty ledgers — no init without something to queue
- [ ] debt `beads.test.ts`: announce on init, once; silent when `.beads`
      exists; no init + no announce under `autoInit: false`
- [ ] README + docs: record the decision — beads default, init announced,
      opt-out is `"stores": ["jsonl"]`
- [ ] skills/debt: policy bullet notes the announce

<!-- Migrated source: specs/backends/bro-y1b.md; preserved verbatim. -->

## bro-y1b — bd compatibility check + graceful degradation

### Problem — bro-y1b — bd compatibility check + graceful degradation

`bd` (beads) is the default task store, but beads is pre-1.0 and moves
fast (Dolt-backed). A bd release can rename a subcommand, drop a flag, or
change a `--json` payload shape — and bro finds out as a mid-command
crash: `bd returned malformed JSON`, `unknown flag`, or a wrong-shaped
result surfacing as a `TypeError` deep in `debt collect`. The ledger's
jsonl evidence is already durable at that point; the failure is the
*projection* dying, yet it exits the whole run at 1.

### Design — bro-y1b — bd compatibility check + graceful degradation

#### Contract probe — `probeBdCompat(dir)` in `@broject/core`

Version numbers can't pin a pre-1.0 contract, so the probe verifies what
bro actually calls:

- `bd --version` — presence (`missing` on ENOENT) + parsed version.
- `bd list --json -n 1` / `bd ready --json -n 1` — the read-path
  contract every TaskStore consumer builds on. Exit 0 ⇒ output must be a
  JSON array of rows with a string `id`; anything else is drift.
  `no beads database` on stderr ⇒ store absent, not drift (shape probes
  are inconclusive without a store). Usage-class errors (`unknown
  command`, `unknown flag`, `flag provided but not defined`) ⇒ drift.
- `bd info --json` (store reachable) — `schema_version` newer than the
  schema this bro knows ⇒ drift.

Result: `{ ok, missing, version?, problems[], store, storeErr? }`.

#### Drift classification — `BdCompatError` + `isBdCompatError(err)`

`BdCompatError` marks "this bd can't speak the contract" — thrown by the
probe gate and by TaskStore shape validation. `isBdCompatError` also
matches raw spawn failures whose stderr/message carries usage-drift
patterns (`unknown command|flag`, `flag provided but not defined`,
`malformed JSON`), so drift on write paths (`create`, `update --claim`,
`init --stealth`) classifies too.

#### TaskStore shape validation

`taskStore()` readers (`list`, `ready`, `get`, `children`, `deps`) and
`create` validate the parsed payload is the row/array shape the contract
declares — a well-formed-JSON-but-wrong-shape response is drift, not a
`TypeError` downstream.

#### Gates

- `checkBeads` (core + debt): after the presence probe, drift ⇒
  `BdCompatError`. Task commands (`drill`, `next`, `loop`, `debt sync`)
  still fail on drift — beads *is* their store; there is no fallback —
  but they fail fast with a named cause instead of crashing mid-run.
- `bro doctor`: new `bd-compat` check in the bd group. `ok` when the
  contract verifies (detail notes when the store probe was inconclusive);
  `fail` when drift is found and `beads` is an active store, `warn`
  otherwise.

#### Graceful degrade — `bro debt collect`

A `syncDebtToBeads` failure that classifies as compat/drift warns and
continues: the ledger stays jsonl-only (already durable), collect exits
0, and the hint says fix bd or opt out with `"stores": ["jsonl"]`.
Non-compat sync failures keep today's behavior (`debt sync FAILED`, exit
1, retry hint) — a transient or store-level failure is not drift.

### Plan — bro-y1b — bd compatibility check + graceful degradation

- [ ] core `bd.ts`: `BdCompatError`, `isBdCompatError`, `probeBdCompat`;
      `checkBeads` gains the compat gate
- [ ] core `tasks.ts`: row/array shape validation → `BdCompatError`
- [ ] debt `beads.ts`: `checkBeads` uses the probe (auto-init ordering
      preserved: init before the store-dependent probes when needed)
- [ ] cli `doctor.ts`: `bd-compat` check
- [ ] cli `debt.ts`: collect degrades on `isBdCompatError`
- [ ] tests: compat probe + doctor shims + taskStore shape violations

<!-- Migrated source: specs/backends/bro-z2z7f.md; preserved verbatim. -->

<!-- Migrated source metadata: parent: backends -->

## bro-z2z7f — task projection: beads materialize as tracker issues at PR time

### Problem — bro-z2z7f — task projection: beads materialize as tracker issues at PR time

Bead activity is invisible outside `bd`: 1170 beads churn internally
while GitHub Projects / milestones / issues views show nothing. An
operator cannot tell what the rig is doing without CLI access, and
external collaborators see PRs with no linked intent. Meanwhile bro's
own architecture rule says beads is a *backend*, not the domain model —
so the outward face must be a projection through the connector seam,
not bd leaking upward.

### Design — bro-z2z7f — task projection: beads materialize as tracker issues at PR time

Projection, not sync. Beads stays the source of truth; the tracker is
a read-facing materialization. Syncing 1:1 would export internal churn
(fix rounds, debt nits) and make the board useless — the projection
policy decides which beads are board-worthy.

#### `mirror` — optional TaskStore capability

```ts
publish?(dir: string, task: TaskRow): TaskRef | undefined
```

Per-connector: GitHub → issue (+ `BRO_TRAILER` provenance, labels,
milestone); GitLab → issue/epic; Jira → REST item. Absent capability =
no projection; the loop does not depend on it.

#### Trigger — the PR-armed chokepoint

`pushItem → findPr` is the single point where a loop PR becomes real —
the same pass as `bro-c650l` (bro-managed label). One stamp does all:

1. `publish` the bead → issue number (idempotent via `external-ref`
   stored back on the bead — a second PR for the same bead references
   the same issue, no dupes)
2. Edit PR body: `Fixes #N` — auto-close fires only when the PR's
   base is the default branch at merge time. Stack members still
   close under bro-driven merges — the cascade retargets each layer
   onto the trunk before it lands (`mergeChainPerLayer`, `gh stack
   merge`); a member merged while still targeting a non-default base
   leaves the item open (known gap — close it via the connector)
3. Apply `bro-managed` label
4. Project/milestone assignment per policy

Deterministic orchestrator-side stamping; nothing is delegated to the
worker's prompt.

#### Epic → milestone

Claiming a child of an epic materializes the epic as a *milestone*;
each child issue joins it. `/milestones` then shows epic progress bars
for free — the natural GitHub-native rendering of "epic with N tasks".

#### Projection policy — formula, not hardcode

Which beads mirror is a configurable rule (formula), evaluated at the
chokepoint:

- spec-linked beads, epics, features → issue
- internal debt, housekeeping → no projection (or a sink label)
- policy per-repo via `bro.config` connector config — GitLab/Jira
  substitute their own `publish` under the same rule

### Existing blocks

`BRO_TRAILER` + `ensureGithubId` (doctors.ts) already materialize a
bead into an issue on demand; `createGithubTaskStore` proves the full
issue↔bead round-trip; `CLOSERS` is already backend-parameterized.
Assembly over existing mechanisms — no greenfield.

### Acceptance

- A loop-created PR for a spec-linked bead lands with `Fixes #N`,
  `bro-managed` label, and the issue carrying `BRO_TRAILER`
- Re-push of the same bead references the same issue
- Epic children materialize their epic as a milestone
- A connector without `publish` (e.g. beads-only rig) runs unchanged
- `gh pr list -l bro-managed` and the issues view show rig activity

<!-- Migrated source: specs/backends/spec.md; preserved verbatim. -->

<!-- Migrated source metadata: parent: project -->

## backends — connector/facade seam + task stores + sync

### Scope

The Connector contract: optional capabilities (`tasks`, `reviews`,
`specs` facades + hook probes) a system may implement — GitHub provides
only `reviews`, beads only `tasks`. Beads task store, GitHub/GitLab
review hosts; `bro sync` — the `refs/bro/data` gitref store, CAS push,
tree-union JSONL merge.

### Owns

```text
packages/core/src/connectors.ts      registry, FacadeMap, resolution
packages/core/src/tasks.ts           TaskStore contract + beads store
packages/core/src/dataref.ts         plumbing-only ref writes
packages/github/ packages/gitlab/
packages/cli/src/commands/sync.ts
```
