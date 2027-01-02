---
template: brotocol/spec@2
id: BRO-76
title: bro workspace facade
status: draft
area: facade-arch
owns:
  - specs/facade-arch/BRO-76-workspace.spec.md
beads: []
aliases: []
---

## Problem

Parallel agents on one machine need isolated working copies: worktrees,
branches, and stacked branch topology are the unit of execution every
workflow runner, review driver, and fleet supervisor composes. Today that
surface is scattered across `bro work enter/leave/list/prune`,
`bro work groom`, `bro work stamp`, `bro review cleanup`, and
`bro flow stack`, each with its own raw git plumbing, its own opinions
about retention, and no mutual exclusion story beyond hope. Three tensions
define the design space:

1. **Machine-local, never a tracker.** Workspace state is a projection of
   what git already knows on this host. It must not become a database of
   record, must not sync anywhere, and must never implement distributed
   locking of its own — mutual exclusion belongs to `coordinate` (BRO-71),
   workspace merely honors it.
2. **Concurrency-safe for parallel agents.** Several workers enter, leave,
   prune, and restack against the same repository root concurrently. Every
   mutation must be serialized and fenced; a crashed worker's worktree must
   be reclaimable without guessing.
3. **Topology versus ordering.** `bro flow stack` today fuses two things:
   branch topology (parent/child edges over `stack/<name>/<n>-<slug>`
   branches in worktrees), which is genuinely workspace, and bead ordering
   (which bead maps to which stack position), which is workflow
   instantiation. The facade carries topology only; ordering composes
   through `workflow` (BRO-71).

The workspace facade is the contract those five command families migrate
onto. git worktrees are the first useful backend, one implementation, not
a requirement: a jj, bare-clone, or copy-based backend must be
implementable without emulating git's on-disk layout.

## Design

### Machine surface

Canonical invocation is `bro workspace <op> --json <payload>` per the
facade-first canon (decision 4). `bro work enter|leave|list|prune`,
`bro work groom`, `bro work stamp`, `bro review cleanup`, and
`bro flow stack` become compatibility aliases over these ops and retire
after one major cycle. Implementations consume the typed slot contract,
never CLI text. The BRO-71 envelope applies unchanged: `actor` on every
mutation, `idempotencyKey` on creation and non-naturally-idempotent
mutation, `Provenance` on every result, tagged-union fan-out on multi
queries, UTF-8 byte-order sorting wherever the contract orders rows.

### Slots

| slot | contract |
| --- | --- |
| `workspace.command` | `command` 1.0.0; modes `["single"]`; timeout 60,000 ms |
| `workspace.query` | `query` 1.0.0; modes `["single","multi"]`; merge `tagged-union`; timeout 10,000 ms; onError `fail-open-with-provenance` |

The long command timeout is deliberate: `enter` clones or creates a
worktree and `groom` fast-forwards; both are bounded by network-free local
git work in the common case but must not time out on a large fetch-free
checkout. `multi` query mode exists for hosts where several backends serve
distinct roots; per-source results are never merged across roots.

### Core types

```ts
type WorkspaceRoot = {
  id: ID;                    // opaque; stable per repository root on this host
  path: string;              // absolute path of the primary checkout
  defaultBranch: string;     // e.g. "main"; resolved at enter time, recorded
  backend: string;           // implementation identity, e.g. "git-worktree"
};

type Worktree = {
  id: ID;
  root: ID;
  path: string;              // absolute path of the worktree checkout
  branch: string;            // full branch name, e.g. "stack/feat/2-parser"
  head: string;              // commit-ish at last observation
  createdAt: string;
  owner?: Actor;             // creating actor; provenance, not a lock
  stack?: StackEdge;         // present iff branch participates in a stack
  state: "active" | "stale" | "orphaned";
};

type StackEdge = {
  stack: string;             // stack name, e.g. "feat"
  position: number;          // 1-based position in the chain
  branch: string;            // full branch name this edge represents; required so
                             // the top of the stack and same-worktree positions are
                             // identifiable without a separate Worktree record
  parentBranch?: string;     // absent at position 1 (base is defaultBranch)
  work?: { backend: string; id: ID };  // optional workflow/task provenance
};

type BuildStamp = {
  schema: "bro-76.buildStamp.v1";
  output: string;            // repo-relative path of the shared output
  outputHash: string;        // "<alg>:<hex>" digest of the output bytes the writer
                             // produced; binds attribution to verifiable content
  worktree: ID;
  branch: string;
  head: string;
  actor: Actor;
  at: string;
};
```

`outputHash` is a detection seam, not a lock: because an output can be
overwritten between another worktree's build and its stamp write, readers
must compare the stamp's hash against the current output bytes and treat a
mismatch as unattributed/stale attribution — never trust actor or branch of
a stamp whose hash does not match the bytes on disk. Writers must hash the
exact bytes they produced, not re-hash the path at a later time.

```ts
type PruneCandidate = {
  worktree?: ID;             // present when the candidate is a worktree
  branch?: string;           // present when a branch retirement is proposed
  path: string;              // directory that would be removed
  action: "remove" | "skip";
  evidence: {
    kind: "merged" | "dead-owner" | "expired-age" | "orphaned" | "active" | "dirty" | "unmerged";
    detail: string;          // human-auditable citation: merged ref, owner
                             // session evidence, age versus staleAfterMs, etc.
  }[];                       // every contributing evidence row, never empty
  reason?: string;           // required when action is "skip"
};
```

`state` is derived, never stored as truth, and the predicates are
mutually exclusive by precedence — the first matching row wins:

1. `orphaned` — the directory exists but backend registration is gone.
2. `stale` — registered, and the backend can cite evidence that the
   branch is merged **or** that the owning session is dead. A dead-owner
   claim requires positive evidence (dead session plus no writes younger
   than `staleAfterMs` from the retention policy); absence of evidence
   is not death.
3. `active` — registered, branch unmerged, and no dead-owner evidence.

A registered worktree with an unmerged branch whose owner is dead is
therefore `stale`, never `active` — the overlap is resolved by the
precedence order, and backends must not classify it both ways. A backend
that cannot distinguish returns `unsupported` on the affected query
rather than fabricating states.

State is visibility, not a license to delete: mergedness says nothing
about uncommitted files or session liveness. No workspace operation may
remove a worktree directory or delete its branch while the checkout has
uncommitted changes or the owning session is alive, whatever the state
label says — destructive eligibility requires both a clean checkout and
dead-owner (or operator-explicit) evidence, cited per object. This is the
guard that keeps cleanup of a merged-but-dirty or merged-but-occupied
worktree from destroying live work.

### Command operations

```ts
type WorkspaceCommandInput =
  | { op:"enter"; root?:ID; name:string; baseRef?:string; stack?:{ stack:string; position:number }; actor:Actor; idempotencyKey:string }
  | { op:"leave"; worktree:ID; deleteBranch?:boolean; force?:boolean; actor:Actor }
  | { op:"prune"; root?:ID; dryRun:boolean; planToken?:string; actor:Actor; idempotencyKey:string }
  | { op:"groom"; root:ID; remote?:boolean; sweep?:boolean; actor:Actor; idempotencyKey:string }
  | { op:"cleanup.merged"; root:ID; remote?:boolean; dryRun:boolean; mergeEvidence?:MergeEvidence[]; actor:Actor; idempotencyKey:string }
  | { op:"stack.push"; worktree:ID; slug:string; actor:Actor; idempotencyKey:string }
  | { op:"stack.restack"; worktree:ID; actor:Actor }
  | { op:"stamp.record"; root:ID; output:string; actor:Actor; idempotencyKey:string }
  | { op:"stamp.clear"; root:ID; output:string; actor:Actor };

// Caller-composed merge evidence for cleanup.merged: the typed result of a
// review-facade read, passed in by the caller so the workspace implementation
// never polls PRs itself.
type MergeEvidence = {
  branch: string;            // local branch the evidence is about
  mergedHead: string;        // commit-ish the upstream PR merged (the evidenced head)
  source: string;            // provenance, e.g. "review:github-pr#123"
  at: string;                // when the evidence was observed
};
```

**`enter`** creates a worktree plus branch. `name` is the branch/worktree
slug; the implementation applies the configured branch namespace (flat
`work/<name>` or `stack/<stack>/<position>-<name>` when `stack` is given)
and nothing else — operators legislate namespaces in config, plugins never
invent them per-invocation. `baseRef` defaults to the root's current
default-branch head; when `stack.position > 1` the base is the parent
stack branch's head and omitting it is the norm. Enter is atomic with
respect to other workspace mutations (see Concurrency) and idempotent on
`idempotencyKey`: a retry returns the original `Worktree` without
duplicating branches or directories. Enter must fail with
`conflict.exists` when the computed branch or path is already taken by an
active worktree, never silently reuse it.

Enter is crash-recoverable, not just retry-safe: the implementation must
persist the enter intent (idempotency key, computed branch, path, base
ref) in the backend metadata area **before** creating the branch or
worktree. If the process dies mid-enter, a retry with the same key reads
that intent and either adopts the partially created resources once they
verify against the intent (branch points at the intended base, directory
matches the intended path) or rolls them back and re-creates them
atomically. A leftover resource that does not match any recorded intent
is treated as foreign — reported as `conflict.exists`, never silently
adopted. Returns the created `Worktree`.

**`leave`** removes the worktree registration and directory. Leave must
never destroy uncommitted work: when the checkout is dirty it fails
`conflict.dirty` with the dirty-path evidence unless the caller passes
`force: true` — an explicit, per-invocation operator choice that is
recorded in the result's provenance. By default the branch is kept;
`deleteBranch: true` removes it only when the branch is merged or fully
contained in its stack parent — otherwise `conflict.unmerged`. Missing
directories never fail the op (leave is idempotent toward the end state).
Returns `{id, removed:true}`.

**`prune`** applies the locked retention policy (below) across the root,
or every visible root when `root` is absent. `dryRun: true` is mandatory
surface — it returns the exact same plan shape with zero mutations, and
the plan must list every candidate as a `PruneCandidate` with its
evidence rows (merged ref, dead owner, expired age) so a human or hook
can audit before committing. The plan carries a `planToken` binding it
to the backend revision it was computed from (a digest over the sorted
candidate set and the evidence inputs). A mutating prune that is handed
a `planToken` must re-derive the plan under the root lease before
mutating anything and fail `conflict.plan` when the re-derived candidate
set differs — the operator-approved plan is the only plan that may be
applied; a prune without a token is a deliberate fresh review, never a
bypass. Returns `{plan: PruneCandidate[], planToken: string, applied: boolean}`.
Prune never removes a dirty worktree — dirty candidates are listed as
`action:"skip"` with evidence kind `dirty` regardless of state — never
touches an `active` worktree and never deletes a branch with unmerged
commits; those are listed as skipped with the reason, not dropped
silently.

**`groom`** is the repo reset ritual on the primary checkout: verify the
checkout is clean (fail `conflict.dirty` otherwise — never auto-stash),
checkout the default branch, fast-forward pull (never merge, never rebase
user commits), then run the equivalent of `prune` plus merged-branch
retirement. `remote: true` additionally prunes remote-tracking refs;
`sweep: true` opts into deleting merged local branches that have no
worktree. Both flags are explicit operator choices per invocation; neither
is a default. Returns the per-step report `{steps: {name, status, detail}[]}`
with every step tagged — a partial groom is loud, never silent success.

**`cleanup.merged`** is the narrow verb `bro review cleanup` migrates to:
delete local branches whose upstream PR is merged and remove stale
temporary directories under the root's scratch area. Merge evidence comes
from the backend's own refs (e.g. a branch fully contained in the default
branch) or from the caller through the typed `mergeEvidence` input —
callers compose a review-facade read and pass the resulting
`MergeEvidence[]` rows in, so the workspace implementation never grows
its own PR polling machinery. Caller-supplied evidence is matched by
exact branch name; evidence for branches outside the root is rejected.
Deletion is pinned to the evidenced head: a branch is deleted only when
its local tip equals, or is an ancestor of, the evidenced `mergedHead`
(or, for backend-native evidence, the default branch) — squash-merge
evidence plus later local commits means the tip does not match, and the
branch is preserved with reason `conflict.unmerged`, never force-deleted.
When no merge evidence is available for a branch, the branch is skipped
with reason `evidence.unavailable`, never assumed merged. Returns
`{branches: {branch, action, reason}[], paths: {path, action, reason}[]}`.

**`stack.push`** creates the next position in the stack of the given
worktree: new branch `<stack>/<n+1>-<slug>` based on the current branch
head, either in the same worktree (branch switch is forbidden — the
current worktree keeps its branch) or in a sibling worktree per the
configured stack layout. Returns the new `Worktree` or, for same-worktree
layout, the updated `StackEdge` set. **`stack.restack`** rebases each
descendant branch onto its parent's current head in position order,
stopping loud at the first conflict with `conflict.rebase` naming the
branch and position — never continuing past a conflict, never
force-rewriting a branch another active worktree has checked out. Both
ops carry topology only; mapping beads to positions is workflow's
composition, recorded — when known — in `StackEdge.work` as provenance.

**`stamp.record`** writes the attribution stamp for a shared output path
(build artifacts, generated files any worktree may overwrite). `output`
must be a normalized repository-relative path: the implementation rejects
absolute paths, `..` segments, empty segments, and any path whose
symlink resolution escapes the workspace root, before any stamp I/O —
stamp files must never be written or removed outside the root. The stamp
is a `bro-76.buildStamp.v1` JSON record written at a deterministic
sibling location of the output, including the `outputHash` of the bytes
the actor produced. It is attribution evidence, not a lock: nothing may
gate writes on it, readers must treat a missing stamp as "unattributed"
(never as an error), and a stamp whose hash does not match the current
output bytes is stale attribution — evidence of an overwrite race, not
of authorship. **`stamp.clear`** removes it under the same path rules.
`stamp.read` is a query op (below).

### Query operations

```ts
type WorkspaceQueryInput =
  | { op:"list"; root?:ID; state?:Worktree["state"][] }
  | { op:"get"; worktree:ID }
  | { op:"stack.topology"; root:ID; stack?:string }
  | { op:"stamp.read"; root:ID; output:string }
  | { op:"plan.prune"; root:ID };
```

`list` yields `Worktree` items sorted by UTF-8 byte order of `path`.
`stack.topology` yields one `{stack, edges: StackEdge[], gaps: number[]}`
item per stack (all stacks when `stack` is absent); `gaps` lists missing
positions so a rebase-onto-void is impossible to hide. `stamp.read`
yields zero or one `BuildStamp` item — zero is empty, not error.
`plan.prune` is the read-only twin of `prune --dry-run` for callers that
must not mutate at all. Every query answer carries provenance; a backend
timeout is `timeout`, never an empty list.

### Concurrency: workspace honors, coordinate owns

Workspace implementations must never implement distributed or tracker-backed
locking — no lease tables in bd, no lock records in any tracker, no
cross-machine claims. The ordering rule is:

1. When `coordinate.command` (BRO-71) is filled in `bro.lock`, every
   mutating workspace op on a root first takes lease key
   `workspace/<rootId>` with a TTL covering the slot timeout, heartbeats
   for operations exceeding half the TTL, and releases on completion.
   Fencing tokens must strictly increase; a stale-token completion is a
   `conflict.fencing` failure, not a silent retry. Reclaim after a crashed
   worker follows coordinate's evidence rule — workspace supplies the
   evidence string (worktree id, operation, last heartbeat), never the
   decision.

   The lease orchestration is **facade-runtime composition, never
   implementation behavior**: BRO-62 forbids implementations from
   depending on other facades, so the workspace slot implementation never
   calls `coordinate` itself. The facade runtime (the machine surface
   that resolves slots from `bro.lock`) wraps every mutating workspace
   invocation in the acquire/heartbeat/release lifecycle when a
   coordinate implementation is locked, and passes the fencing token in
   the invocation context; the implementation's only duty is to thread
   the token through to completion reporting. Setup validates the pairing
   — a lockfile projecting workspace slots with coordinate active but no
   lease-capable runtime is a setup error, not a runtime discovery.
2. When no coordinate implementation is active (minimal install), the
   backend falls back to a machine-local OS lock file inside the root's
   backend metadata area (for git, the common git dir). This is a
   same-host mutual exclusion primitive only; it must not be exposed in
   the facade contract, must not persist beyond the operation, and must
   never be used to justify skipping the coordinate lease when one is
   available.
3. Read ops never take leases. Stamp records carry actor identity so
   conflicting attributions are auditable after the fact instead of
   locked beforehand.

### Retention policy is legislation, resolved at setup

Retention — maximum age for stale worktrees, whether merged branches are
swept, scratch-directory lifetimes, branch namespace templates — is
operator config, never plugin decision. `bro setup` validates the config
against the facade-declared schema and writes the resolved policy into the
lockfile projection at key `"bro-76.retentionPolicy"` with schema
`"bro-76.retentionPolicy.v1"`:

```ts
interface RetentionPolicyProjection {
  schema: "bro-76.retentionPolicy.v1";
  branchNamespace: {
    work: string;        // e.g. "work/<name>"
    stack: string;       // e.g. "stack/<stack>/<position>-<slug>"
  };
  staleAfterMs: number;  // worktree with dead owner + no writes older than this is stale
  scratchAfterMs: number;
  sweepMergedBranches: boolean;   // default for prune; groom -sweep overrides per-invocation
  protectedBranches: string[];    // exact names + the root default branch; never pruned
}
```

Runtime reads this projection verbatim; an implementation that
re-derives policy from config files or environment at runtime violates
invariant 2 of BRO-62. Rows in `protectedBranches` are sorted by UTF-8
byte order; the default branch is always implicitly protected even when
absent. An inherited or hand-written projection input is never law —
setup regenerates this key from current config and contracts.

### Trust tiers and forbidden territory

Workspace mutations write the filesystem and rewrite branches. Rules:

- `untrusted` implementations may fill workspace slots only for
  human-in-the-loop use; they are never marked `mcp.agentSafe` and never
  projected into agent-reachable surfaces (BRO-73). The enforcement point
  is setup: `bro setup` refuses to write a lockfile projection that
  exposes an untrusted workspace implementation to agent-reachable
  surfaces, and the runtime rejects a hand-edited projection that does
  (quarantined per BRO-66). `distilled`
  implementations are quarantined until human review per BRO-66.
- The facade must never: touch any tracker (task/ bead/ issue writes are
  workflow or task facade composition); create or merge pull requests
  (review facade); implement its own lease ledger (coordinate); resolve
  backends at runtime; fabricate merge evidence; or treat output stamps
  as locks.
- Fail loud with provenance: every partial groom, every skipped prune
  candidate, every restack conflict names the object, the step, the
  implementation, and the evidence. Silent degradation — including
  skipping a dirty checkout without listing it — is a defect.
- Cost honesty: no claim that worktree reuse is "cheaper" than fresh
  clones until arena numbers exist (BRO-62 invariant 8).

### Migration contract

The facade is shaped so the five legacy surfaces map op-for-op:
`bro work enter|leave|list|prune` → the same-named ops;
`bro work groom` → `groom`; `bro review cleanup` → `cleanup.merged`;
`bro work stamp read|record` → `stamp.read` / `stamp.record`;
`bro flow stack push|list|sync` → `stack.push` / `stack.topology` /
`stack.restack`. `bro flow stack publish|merge` do not map — they create
and merge PRs, which is review-facade composition; the migration layer
must wire them as composition over workspace plus review, and this spec
deliberately defines no workspace op for them. Bead-to-position ordering
in legacy `stack` migrates to workflow instantiation that records
`StackEdge.work` provenance.

## Verify

- [ ] `bro workspace enter --json` twice with the same idempotency key
      yields one worktree, one branch, one directory.
- [ ] Two parallel `enter` ops on one root never interleave branch
      creation; the loser sees `conflict.exists` or a fenced ordering.
- [ ] `prune --dry-run` and `plan.prune` return identical candidate lists;
      a real prune mutates exactly that set.
- [ ] `groom` on a dirty checkout fails `conflict.dirty` with zero
      mutations performed.
- [ ] `cleanup.merged` never deletes a branch lacking merge evidence;
      skipped branches carry `evidence.unavailable`.
- [ ] `stack.restack` halts at the first conflict naming branch and
      position; earlier positions remain rebased, later ones untouched.
- [ ] Deleting a stamp file never fails any workspace operation.
- [ ] With coordinate active, lease keys `workspace/<rootId>` appear in
      coordinate state during a mutation and are released after; with a
      crashed worker, reclaim requires evidence and never steals an
      unexpired lease.
- [ ] Runtime mutates no config: editing `bro.config.ts` retention values
      without `bro setup` changes nothing until the next lockfile build.
- [ ] A non-git backend (in-memory or copy-based) passes conformance for
      every op without git-on-disk layout assumptions.
- [ ] `bro work enter`, `bro review cleanup`, `bro flow stack push` run
      as alias shims over the facade with identical results.

## Open points

- Whether `enter` should optionally compose `workflow` to auto-record
  `StackEdge.work` from a bead id passed by the caller, or whether that
  composition always lives in the caller (bet: caller — workspace stays
  tracker-blind, the edge records provenance only).
- Exact lease TTL derivation relative to the 60 s slot timeout, and
  whether heartbeat cadence belongs in the facade contract or the
  backend's slot contract extension.
- Whether `stack.push` same-worktree layout (branch chains without extra
  worktrees) is v1 or deferred; the git-worktree backend naturally
  implements one-worktree-per-position.
- Multi-root `multi` query fan-out: real need or speculative generality —
  decide after the first non-git backend exists.
- Interaction with session resume (BRO session facade): who owns the
  "re-enter existing worktree" decision — session reconstructing intent,
  or workspace idempotent enter with the original idempotency key.
- Scratch/temp-directory area location: backend metadata area versus a
  configured root sibling — currently implicit in legacy cleanup.
- Whether prune of a worktree whose branch is an active stack parent must
  cascade-warn through `stack.topology` gaps, or simply refuse while any
  descendant position exists (bet: refuse; cascade deletion is a
  deliberate separate op if ever needed).
