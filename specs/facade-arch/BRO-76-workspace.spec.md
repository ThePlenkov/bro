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
`bro flow stack` become permanent compatibility aliases over these ops per
BRO-4. Flat leaf aliases register with `aliasOf` pointing at the canonical
spelling; grouped-path compatibility shims are mappings, not flat-plugin
spellings, so `flatDeprecated` cannot attach to them. No spelling carries
`flatDeprecated` unless BRO-4 retires that individual flat leaf spelling by
per-name decision, never a bulk retirement. Implementations consume the typed
slot contract, never CLI text. The BRO-71 envelope applies unchanged: `actor` on every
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
  outputHash: string;        // "sha256:<64 lowercase hex>" digest of the output bytes the writer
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
exact bytes they produced, not re-hash the path at a later time. In schema
v1 the only accepted digest spelling is `sha256:` followed by 64 lowercase
hex characters.

### Ref-safe names, positions, and templates

`WorkspaceName` is a portable single ref/path component: ASCII letters,
digits, `_`, `-`, and interior `.` only; one to 64 bytes; first and last
character alphanumeric; no `..` sequence; and no case-insensitive `.lock`
suffix. This alphabet deliberately excludes separators, whitespace,
control characters, and ref glob/metacharacters because the value is
interpolated into branch names and checkout paths. `StackPosition` is an
integer in `[1,999]`; zero, negative, fractional, and overflowing positions
are invalid. The facade validates these inputs before rendering any
template or invoking the backend and fails with `invalid.name` or
`invalid.position` as appropriate.

Setup validates every `branchNamespace` template before writing it to the
lockfile: only the documented `{name}`, `{slug}`, `{stack}`, and
`{position}` substitutions may appear (`{name}` and `{slug}` are aliases
for the operation-supplied leaf component); literal separators must be
`/`; and the template must not be absolute or contain `.`/`..` segments.
At runtime the facade revalidates the fully rendered branch and path before
mutation: every substituted component must satisfy the grammar above, the
rendered branch must satisfy the backend's ref grammar, and the rendered
checkout path must normalize inside the root's worktree area. A violation
fails `invalid.ref` or `invalid.path` with zero backend mutation. Existing
legacy branches outside this grammar may be reported in topology, but no
mutation may use them as a template input that creates a new ref or path.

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
type WorkspaceName = string;   // constrained by the ref-safe grammar
type StackPosition = number;   // constrained positive integer

type WorkspaceCommandInput =
  | { op:"enter"; root?:ID; name:WorkspaceName; baseRef?:string; stack?:{ stack:WorkspaceName; position:StackPosition }; actor:Actor; idempotencyKey:string }
  | { op:"leave"; worktree:ID; deleteBranch?:boolean; force?:boolean; actor:Actor }
  | { op:"prune"; root?:ID; dryRun:boolean; planToken?:string; actor:Actor; idempotencyKey:string }
  | { op:"groom"; root:ID; remote?:boolean; sweep?:boolean; actor:Actor; idempotencyKey:string }
  | { op:"cleanup.merged"; root:ID; remote?:boolean; dryRun:boolean; mergeEvidence?:MergeEvidence[]; actor:Actor; idempotencyKey:string }
  | { op:"stack.push"; worktree:ID; slug:WorkspaceName; actor:Actor; idempotencyKey:string }
  | { op:"stack.restack"; worktree:ID; actor:Actor; idempotencyKey:string }
  | { op:"stamp.record"; root:ID; worktree:ID; output:string; outputHash:string; actor:Actor; idempotencyKey:string }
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

type LeaveResult = {
  id: ID;
  removed: true;
  forced: boolean;           // whether the operator-only dirty-checkout override was used
};
```

**`enter`** creates a worktree plus branch. `name` is the branch/worktree
slug; the implementation applies the configured branch namespace (flat
`work/{name}` or `stack/{stack}/{position}-{name}` when `stack` is given)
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
`force: true`. That override is operator-only: before any filesystem
mutation the facade runtime must authenticate the invoker as a local human
operator and bind that identity to `actor` (`actor.kind` must be `human`).
An agent, system actor, unauthenticated human claim, or operator identity
that cannot be bound to the invoking OS principal fails
`invalid.authorization` with zero mutations. By default the branch is
kept; `deleteBranch: true` removes it only when the branch is merged or
fully contained in its stack parent — otherwise `conflict.unmerged`.
Missing directories never fail the op (leave is idempotent toward the end
state). Returns `LeaveResult`; `forced` is `true` exactly when this
authenticated override destroyed a dirty checkout, so the destructive
choice is visible in the typed result carried by the common envelope.

**`prune`** applies the locked retention policy (below) across the root,
or every visible root when `root` is absent. `dryRun: true` is mandatory
surface — it returns the exact same plan shape with zero mutations, and
the plan must list every candidate as a `PruneCandidate` with its
evidence rows (merged ref, dead owner, expired age) so a human or hook
can audit before committing. The plan carries an opaque `planToken`
binding the root scope, the backend revision, the locked retention-policy
digest, and the canonical complete plan: candidate identity, path, branch,
action, reason, and every evidence row in canonical order.

Every mutating prune (`dryRun: false`) freezes exactly one plan under the
root lease before its first mutation. When a `planToken` is supplied, that
frozen plan must be the reviewed plan: the implementation re-reads the
backend revision and re-derives the validation plan before mutating
anything. If the token is unknown, the revision or policy digest differs,
or any canonical plan row differs, it fails `conflict.plan` with zero
mutations. When validation matches, it applies exactly the reviewed rows —
never a freshly substituted, expanded, or reordered candidate set. When no
token is supplied, the invocation is a deliberate operator-directed fresh
apply rather than a reviewed apply; the implementation derives the plan
only after acquiring the lease, freezes that plan, and applies exactly it
without a second candidate recalculation. In both forms the returned
`planToken` identifies the plan actually frozen. Re-running with the same
idempotency key returns the original result under the common replay rule.
Returns `{plan: PruneCandidate[], planToken: string, applied: boolean}`.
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
with reason `evidence.unavailable`, never assumed merged.

Temporary-directory deletion is fail-closed. Before recursively removing a
scratch path the implementation must establish all of the following, and
must skip the path when any proof is unavailable:

1. **Filesystem boundary.** The canonical candidate is strictly inside the
   canonical locked scratch directory and on the same device/mount as that
   root; recursive traversal must not cross a mount point. Traversal uses
   file-descriptor-relative opens or an equivalent race-resistant
   mechanism; if a platform backend cannot prevent symlink or
   parent-directory substitution, it skips rather than falling back to
   string-only path checks. The scratch root itself is never deleted.
2. **Ownership.** Backend-written ownership metadata binds the directory to
   this workspace root and to a creating actor plus process or session. An
   unowned or foreign directory is never adopted for deletion.
3. **Liveness and age.** There is positive evidence that the owning process
   or session is dead and that no write inside the directory is younger
   than `scratchAfterMs`. Absence of liveness evidence is not death.
4. **Open use.** There is positive platform evidence that no live process
   has the directory, or any file beneath it, open or as a current working
   directory. If the platform cannot prove this, the path is skipped with
   `evidence.unavailable`; it is never treated as unused by default.

Every skipped or removed path row carries the evidence citations used for
that decision. Returns
`{branches: {branch, action, reason}[], paths: {path, action, reason, evidence:string[]}[]}`.

**`stack.push`** creates the next position in the stack of the given
worktree: a new branch rendered from the locked stack template (for example
`stack/{stack}/{position}-{slug}`) based on the current branch head,
either in the same worktree (branch switch is forbidden — the current
worktree keeps its branch) or in a sibling worktree per the configured
stack layout. If the next position is outside `[1,999]` or the rendered
ref/path violates the grammar above, the op fails before mutation. Returns
the new `Worktree` or, for same-worktree layout, the updated `StackEdge`
set. **`stack.restack`** rebases each descendant branch onto its parent's
current head in position order, stopping loud at the first conflict with
`conflict.rebase` naming the branch and position — never continuing past a
conflict, never force-rewriting a branch another active worktree has
checked out.

Restack is non-naturally-idempotent and crash-recoverable. Before the
first rewrite the implementation must persist the restack intent —
idempotency key, canonical input, worktree, ordered position plan, and the
pre-rebase head of every affected branch — in backend metadata. A retry
with the same key and identical canonical input resumes exactly that
recorded plan when no terminal outcome exists, or returns the stored
terminal outcome once one exists; it never derives a different partial
mutation plan. Reusing the key with different input fails
`conflict.idempotency` per the common envelope. Both ops carry topology
only; mapping tasks to positions is workflow's composition, recorded —
when known — in `StackEdge.work` as provenance.

**`stamp.record`** writes the attribution stamp for a shared output path
(build artifacts, generated files any worktree may overwrite). `worktree`
identifies the source checkout: it must be registered beneath the supplied
`root`, otherwise the op fails `invalid.worktree`. The implementation
derives `branch` and `head` from that worktree's registered branch and
current backend state; callers never supply either value.

`output` must be a normalized repository-relative path using `/`
separators. Before constructing the sibling stamp path or performing any
stamp I/O, the implementation rejects — with `invalid.path` — absolute
POSIX paths, Windows drive or UNC paths, empty or `.`/`..` segments,
trailing separators, backslashes, NUL or control characters, strings
containing non-Unicode-scalar values, bytes invalid for the host
filesystem, and any path whose symlink resolution escapes the workspace
root. Resolution of the output parent and stamp destination must use
file-descriptor-relative traversal or an equivalent race-resistant
mechanism; when that cannot be enforced, the backend fails `unsupported`
rather than falling back to string-only checks. Stamp files must never be
written or removed outside the root.

`outputHash` is the producer-computed digest of the exact output bytes the
actor produced. It must use the schema-v1 `sha256:<64 lowercase hex>`
spelling; any other spelling fails `invalid.hash`. Before writing, the
implementation hashes the current output bytes and fails
`conflict.output_changed` with zero stamp mutation when they do not match
the supplied hash. The stamp is then written atomically (for example by
temporary-file rename) as a `bro-76.buildStamp.v1` JSON record at a
deterministic sibling location of the output. It is attribution evidence,
not a lock: nothing may gate writes on it, readers must treat a missing
stamp as "unattributed" (never as an error), and a stamp whose hash does
not match the current output bytes is stale attribution — evidence of an
overwrite race, not of authorship. **`stamp.clear`** removes it under the
same path rules. `stamp.read` is a query op (below).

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
locking — no lease tables in any work store, no lock records in any tracker, no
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
    work: string;        // e.g. "work/{name}"
    stack: string;       // e.g. "stack/{stack}/{position}-{slug}"
  };
  staleAfterMs: number;  // worktree with dead owner + no writes older than this is stale
  scratchDir: string;    // canonical absolute scratch directory resolved at setup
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

Setup resolves `scratchDir` to a canonical absolute path dedicated to
workspace scratch data. It must reject the filesystem root, the primary
checkout root, any ancestor of the primary checkout root, and any path
whose canonical resolution cannot be verified. The backend writes an
ownership marker in that directory at setup or first use; cleanup may
enumerate only children of this marked directory and must never treat the
directory itself as a deletion candidate.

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
      a token-reviewed real prune mutates exactly that set, and any changed
      candidate or evidence row fails before mutation. A no-token fresh
      apply freezes one plan under the lease and never recalculates it
      mid-mutation.
- [ ] `groom` on a dirty checkout fails `conflict.dirty` with zero
      mutations performed.
- [ ] `leave --force` from an agent, system, or unauthenticated actor fails
      before filesystem mutation; an authenticated operator force returns
      `forced:true`.
- [ ] `cleanup.merged` never deletes a branch lacking merge evidence;
      skipped branches carry `evidence.unavailable`. A scratch directory
      with a live owner, unknown owner, open use, or unprovable filesystem
      boundary is skipped rather than removed.
- [ ] `stack.restack` halts at the first conflict naming branch and
      position; earlier positions remain rebased, later ones untouched. A
      same-key retry after crash or timeout resumes the recorded plan and
      never derives a different one.
- [ ] `stamp.record` rejects traversal, absolute, and invalid-byte output
      paths before stamp I/O; a hash mismatch fails without writing, and
      branch/head are derived from the supplied worktree.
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
- Whether prune of a worktree whose branch is an active stack parent must
  cascade-warn through `stack.topology` gaps, or simply refuse while any
  descendant position exists (bet: refuse; cascade deletion is a
  deliberate separate op if ever needed).
