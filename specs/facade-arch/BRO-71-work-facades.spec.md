---
template: brotocol/spec@2
id: BRO-71
title: Work facades
status: draft
area: facade-arch
owns:
  - specs/facade-arch/BRO-71-work-facades.spec.md
beads: []
aliases: []
---

## Problem

Agents must never touch trackers or work databases directly. Their daily work
surface — claiming and closing work, reading project shape, coordinating with
other workers, instantiating recurring workflows, remembering facts, and
inspecting provenance — must be stable facade contracts. bd is the first useful
backend for several of those contracts, but it is one implementation, not a
requirement. A Linear, GitHub Issues, file-backed, or corporate backend must be
implementable without importing bd, emulating its storage layout, or exposing
its administration commands.

This spec owns the six work facades identified by the beads inventory analysis:
`task`, `project`, `coordinate`, `workflow`, `memory`, and `audit`. Tracker
mirroring is owned by BRO-72. **Facades cover the agent-facing work surface,
not storage admin.** Compaction, Dolt synchronization, JSONL import/export, SQL
access, garbage collection, backup/restore, and backend worktree maintenance are
backend implementation details and must never become facade operations.

## Design

### Machine surface and common envelope

Each facade is a plugin and each capability below is a slot governed by
BRO-62/BRO-63. Setup selects implementations into `bro.lock`; runtime must not
rediscover or rebind them. Config legislates whether multi-capable query slots
run as `single` or `multi`. The canonical machine interface is
`bro <facade> <op> --json <payload>`; stdout is one JSON result envelope and
diagnostics go to stderr. Human command sugar is non-normative. Implementations
consume the typed slot contract, not CLI text.

Identifiers are opaque strings, timestamps RFC 3339, durations milliseconds.
Every mutating operation carries `actor`; creation and non-naturally-idempotent
mutations carry `idempotencyKey`. Reusing a key with identical canonical input
returns the original result; reusing it with different input fails with
`conflict.idempotency`.

```ts
type ID = string;
type Actor = { kind:"agent"|"human"|"system"; id:ID; host?:string; session?:string };
type Provenance = { implementation:string; backend:string; latencyMs:number };
type Failure = { code:string; message:string; retryable:boolean };
type CommandResult<T> = { status:"ok"; value:T; provenance:Provenance } | { status:"error"; error:Failure; provenance:Provenance };
type QuerySource<T> = { provenance:Provenance; status:"ok"|"empty"|"error"|"timeout"; items:T[]; error?:Failure; nextCursor?:string };
type QueryResult<T> = { sources:QuerySource<T>[]; incomplete:boolean };
type ImplResult<T> = { status:"ok"; value:T } | { status:"error"; error:Failure };
```

At the implementation boundary, a command implementation returns
`ImplResult<T>` for the operation's documented `T`; a query implementation
returns `ImplResult<{items:T[],nextCursor?:string}>`. Implementations never see
other sources. The facade adds implementation/backend identity and latency,
performs the locked BRO-63 dispatch (fan-out, owner-targeted, or
owner-partitioned), converts transport failure to `timeout` or
`unavailable`, and constructs the `CommandResult`/`QueryResult` envelopes.

`Failure.code` uses `not_found`, `invalid`, `conflict`, `unsupported`,
`unavailable`, `timeout`, a facade-owned refinement such as `conflict.revision`,
or a backend-prefixed extension. Multi-slot query
results use tagged union only: the facade must not merge, deduplicate, or rank
records across sources. Follow-up queries may pass per-source cursors as
`cursors: Record<string,string>` keyed by implementation id. Empty, error, and
timeout are distinct; a missing answer is never empty success, and `incomplete`
is true on error, timeout, or known partial page. Query `limit` always applies
per source before tagged-union fan-out, never as a cross-source merged limit.

### `task` facade

`task` is the agent's daily mutation and read surface for discrete work.

| slot | contract |
| --- | --- |
| `task.command` | `command` 1.0.0; modes `["single"]`; timeout 10,000 ms |
| `task.query` | `query` 1.0.0; modes `["single","multi"]`; merge `tagged-union`; timeout 5,000 ms; onError `fail-open-with-provenance` |

```ts
type TaskType = "task"|"bug"|"feature"|"epic"|"chore";
type TaskStatus = "open"|"in_progress"|"deferred"|"closed";
type TaskLinkType = "blocks"|"parent"|"related"|"duplicate"|"supersedes";
type CloseResolution = "done"|"wontdo"|"duplicate"|"superseded";
type TaskLink = { from:ID; to:ID; type:TaskLinkType };
type Note = { id:ID; actor:Actor; at:string; body:string };
type Task = { id:ID; revision:string; title:string; body?:string; type:TaskType; priority:0|1|2|3|4; labels:string[]; status:TaskStatus; resolution?:CloseResolution; assignee?:Actor; deferUntil?:string; createdAt:string; updatedAt:string; links:TaskLink[]; notes:Note[] };
type NewTask = { title:string; body?:string; type?:TaskType; priority?:0|1|2|3|4; labels?:string[]; parent?:ID; deferUntil?:string };
type TaskPatch = { title?:string; body?:string|null; type?:TaskType; priority?:0|1|2|3|4; labels?:string[]; parent?:ID|null; deferUntil?:string|null };
type TaskCommandInput =
| { op:"create"; task:NewTask; actor:Actor; idempotencyKey:string } |
| { op:"update"; id:ID; patch:TaskPatch; baseRevision:string; actor:Actor } |
| { op:"claim" | "release" | "reopen" | "delete"; id:ID; actor:Actor } |
| { op:"close"; id:ID; resolution:CloseResolution; actor:Actor; idempotencyKey:string } |
| { op:"comment"; id:ID; body:string; actor:Actor; idempotencyKey:string } |
| { op:"link" | "unlink"; link:TaskLink; actor:Actor };
type TaskQueryInput =
| { op:"get"; id:ID } | { op:"ready"; actor?:string; limit:number } |
| { op:"list"; status?:TaskStatus[]; labels?:string[]; assignee?:string; limit:number } |
| { op:"dependencies"; id:ID; direction:"incoming" | "outgoing" | "both"; depth:number };
```

Create defaults are type `task`, priority `2`, status `open`, and no labels.
In `TaskPatch`, absent fields are unchanged, `null` clears nullable fields, and
`labels` replaces the entire label set. In a `Task`, `links` contains exactly
the edges touching that task. Link direction is explicit: `blocks` means `from` blocks `to`; `parent` means
`from` is parent of `to`; `duplicate` means `from` is a duplicate of `to`;
`supersedes` means `from` supersedes `to`; `related` is semantically undirected
but stored directed. A task has at most one parent (`invalid.parent`). `blocks`,
`parent`, and `supersedes` graphs must remain acyclic (`invalid.cycle`).

`update` compare-and-swaps on `baseRevision` (`conflict.revision`). `claim`
atomically assigns an open task, moves it to `in_progress`, is idempotent for
the same actor, and fails for another active assignee (`conflict.claimed`).
`release` succeeds only for the current assignee and returns the task to `open`.
Link, unlink, close, reopen, and delete are idempotent for the same end state;
changing a closed task's resolution requires reopen then close. `delete` makes
subsequent `get` return `not_found` but never erases audit. In `dependencies`,
`outgoing` follows edges `from` the id, `incoming` follows edges pointing to it,
`both` is their union, depth `1` is direct only, and depth `0` returns the empty
neighborhood; negative depth is `invalid`. `list` statuses are a union and labels are conjunctive. `ready`
returns non-deferred, unclosed tasks with no unclosed transitive blocker:
unassigned tasks when `actor` is absent, otherwise tasks assigned to that actor.
`blocked` is derived dependency information, never a stored status.

Mutating commands return the updated `Task`; `delete` returns `{id}`. Query
`get`, `list`, and `ready` yield `Task` items; `dependencies` yields one
`{nodes:ID[], edges:TaskLink[]}` item. bd directly provides CRUD, lifecycle,
types, priorities, labels, comments, defer, dependency links,
duplicate/supersede links, and blocked computation. A bd implementation is a
mapping layer; no bd-only field may be required.

### `project` facade

`project` is the read-mostly structural surface. It must not create, mutate,
or close tasks. The bd inventory also maps cluster-10 read intelligence here;
its boundary is visibly unresolved in Open points rather than silently absorbed.

| slot | contract |
| --- | --- |
| `project.query` | `query` 1.0.0; modes `["single","multi"]`; merge `tagged-union`; timeout 5,000 ms; onError `fail-open-with-provenance` |

```ts
type ProjectQueryInput = { op:"tree"; root?:ID; depth?:number } | { op:"rollup"; root:ID } | { op:"graph"; root?:ID; ids?:ID[] } | { op:"blocked"; root?:ID };
type Rollup = { total:number; closed:number; inProgress:number; blocked:number };
type ProjectNode = { taskId:ID; children:ProjectNode[]; rollup:Rollup };
type ProjectGraph = { nodes:ID[]; edges:TaskLink[]; cycles:ID[][] };
type BlockedAnalysis = { blocked:{ taskId:ID; blockedBy:ID[] }[]; actionable:ID[] };
```

`tree` follows parent links; `graph` includes hierarchy and dependency edges;
`rollup` counts each distinct descendant once even when multiple paths reach it.
Rollup dimensions are independent counts: `closed` and `inProgress` count stored
status, while `blocked` counts unclosed nodes with unclosed transitive blockers
and may overlap `inProgress`. `actionable` is the set of unclosed, non-deferred,
unblocked leaves. A backend that cannot compute an operation returns
`unsupported` rather than fabricating an approximation.

Omitting `tree.root` yields one `ProjectNode` item per parentless root; omitted
depth is unlimited. For `graph`, `root` and `ids` are mutually exclusive and
both absent means all visible tasks; omitted `blocked.root` also means all
visible tasks. `tree` yields `ProjectNode` items, `rollup` one `Rollup`, `graph`
one `ProjectGraph`, and `blocked` one `BlockedAnalysis`. bd provides epics/parents,
graph/dependency reads, rollup inputs, and blocked analysis. Its search and
intelligence features may improve root/id selection but are not required for
base conformance.

### `coordinate` facade

`coordinate` is the orchestration backbone for concurrent workers. State
mutations are commands; observers attach to the event slot. Event observers are
not the backend implementation and are never required for a mutation to commit.

| slot | contract |
| --- | --- |
| `coordinate.command` | `command` 2.0.0; modes `["single"]`; timeout 10,000 ms |
| `coordinate.events` | `event` 2.0.0; modes `["multi"]`; phases `["observe"]`; maxReentrancyDepth `0`; timeout 2,000 ms |

Coordinate contract major 2 is intentionally not backward-compatible with the
1.x pilot shape: lease generation, heartbeat, and state-mutation inputs require
idempotency keys, and the event shape distinguishes deletion. This spec declares
no coordinate `shimMajors`; setup must disable a 1.x implementation rather than
let missing primitives pass as conformance.

```ts
type GateKind = "human"|"timer"|"task"|"github_run"|"github_pr";
type GateStatus = "pending"|"satisfied"|"failed"|"cancelled";
type Gate = { id:ID; kind:GateKind; target:Record<string,unknown>; status:GateStatus; createdAt:string; detail?:Record<string,unknown> };
type ProcessLiveness = { kind:"process"; machine:string; host?:string; pid:number; start:string };
type Lease = { key:string; owner:Actor; token:string; acquiredAt:string; expiresAt:string; liveness?:ProcessLiveness };
type MergeLease = Lease & { lane:string };
type LeaseSpace = "default"|"merge";
type LeaseInspection =
  | (Lease & { space:"default"; state:"active"|"expired"|"released" })
  | (MergeLease & { space:"merge"; state:"active"|"expired"|"released" });
type LeasePage = { items:LeaseInspection[]; nextCursor?:string };
const LEGACY_NONEXPIRING_TTL_MS = 315_360_000_000;
type CoordinateEvent =
  | { type:"coordinate.gate_changed"|"coordinate.lease_changed"|"coordinate.merge_slot_changed"; at:string; actor:Actor; objectId:string; after:unknown }
  | { type:"coordinate.state_changed"; at:string; actor:Actor; objectId:string; dimension:string; key:string; after:unknown; deleted?:false }
  | { type:"coordinate.state_changed"; at:string; actor:Actor; objectId:string; dimension:string; key:string; deleted:true };
type CoordinateCommandInput =
  | { op:"capabilities" }
  | { op:"gate.create"; kind:GateKind; target:Record<string,unknown>; actor:Actor; idempotencyKey:string }
  | { op:"gate.check"; id:ID; actor:Actor }
  | { op:"gate.satisfy" | "gate.fail" | "gate.cancel"; id:ID; actor:Actor; reason?:string }
  | { op:"lease.acquire"; key:string; ttlMs:number; actor:Actor; deadOwnerRecovery?:true; idempotencyKey:string }
  | { op:"lease.heartbeat"; key:string; token:string; ttlMs:number; actor:Actor; idempotencyKey:string }
  | { op:"lease.release"; key:string; token:string; actor:Actor }
  | { op:"lease.get"; key:string; space?:LeaseSpace; actor:Actor }
  | { op:"lease.list"; space?:LeaseSpace; prefix?:string; includeInactive?:boolean; limit:number; cursor?:string; actor:Actor }
  | { op:"lease.reclaim"; key:string; space?:LeaseSpace; ttlMs:number; evidence:string; deadOwner?:true; deadOwnerRecovery?:true; actor:Actor; idempotencyKey:string }
  | { op:"merge.acquire"; lane:string; ttlMs:number; actor:Actor; deadOwnerRecovery?:true; idempotencyKey:string }
  | { op:"merge.heartbeat"; lane:string; token:string; ttlMs:number; actor:Actor; idempotencyKey:string }
  | { op:"merge.release"; lane:string; token:string; actor:Actor }
  | { op:"state.get"; dimension:string; key:string; actor:Actor }
  | { op:"state.create"; dimension:string; key:string; value:unknown; actor:Actor; idempotencyKey:string }
  | { op:"state.put"; dimension:string; key:string; value:unknown; baseRevision?:string; actor:Actor; idempotencyKey:string }
  | { op:"state.delete"; dimension:string; key:string; baseRevision?:string; actor:Actor; idempotencyKey:string };
```

`capabilities` returns `{gateKinds:GateKind[], maxStateBytes:number}`. Human,
timer, and task gates are mandatory. GitHub gate kinds are optional; unsupported
creation fails with `unsupported` and must never be emulated as a human gate.
Targets are fixed: timer `{notBefore:RFC3339}`, task `{taskId:string}`, human
`{}`, GitHub run `{repo:string,runId:string}`, GitHub PR `{repo:string,pr:number}`.
Created gates begin `pending`; `gate.check` reevaluates derived gates. Manual
satisfy/fail applies only to human gates. Terminal gate states are immutable.
The `GateKind` union is closed for v1. External federation waits are not a
hidden sixth gate kind: the ratified composition is coordinate state, with
`mesh.external` reserved for BRO-80's authenticated external-lifecycle facts
at opaque key `<rig>/<id>`. The watcher or owning composition interprets that
state and enforces its own bound; coordinate stores facts and emits state
events, while mesh never acquires gate semantics through the back door. The
reservation is enforceable, not advisory: a public `state.create`, `state.put`,
or `state.delete` naming `mesh.external` fails before dispatch with
`conflict.reserved_dimension`.
Only the locked in-process external-wait composition identity declared by
BRO-80 may write that dimension through the coordinate facade runtime, and
only after validating an authenticated mesh lifecycle fact. Actor fields,
dimension/key knowledge, or caller-supplied provenance are not authorization
proof. Adding an external `GateKind` later requires a revision of this spec,
not a transport-local invention.

Leases are mutual exclusion with fencing tokens encoded as decimal integers
that strictly increase per key, including across release, expiry, and reclaim.
Acquire succeeds only when no active lease exists. `ttlMs` is a positive safe
integer; zero, negative, non-integer, and non-finite values fail `invalid.ttl`.
A value whose resulting expiry cannot be represented as an RFC 3339 timestamp
also fails `invalid.ttl` before mutation. Coordinate 2.x intentionally has no
non-expiring lease class. A composition preserving legacy non-expiring behavior
must use `LEGACY_NONEXPIRING_TTL_MS` (315,360,000,000 ms — ten 365-day years),
heartbeat it, and document the bounded expiry rather than hiding the
approximation in an arbitrary literal. Heartbeat is renewal rather than
additive extension: the resulting expiry is the later of the current expiry and
invocation time plus `ttlMs`, so a heartbeat never shortens a lease. Heartbeat
succeeds only while the generation is active; after expiry it fails
`conflict.expired` and never revives the generation, while a released generation
fails `conflict.inactive`. Owner mismatch fails `conflict.owner`; token or
generation mismatch fails `conflict.token`. Release of the latest generation
succeeds for the matching owner/token whether the lease is active or expired,
and records the released state. Release is then idempotent for the same owner
and token while that generation remains latest: the retry returns success and
emits no second event. Once a successor generation exists, the stale token
fails `conflict.token`. Acquire and reclaim create a lease generation, so they
carry `idempotencyKey`: exact replay returns the original generation without
advancing the fencing token, and key reuse with different canonical input
follows the common `conflict.idempotency` rule. A caller retrying an unknown
outcome must reuse the key; choosing a fresh key is a new acquisition attempt,
never a replay. A replayed acquire or reclaim result is historical evidence
only: before acting on it after an unknown outcome, the caller must use
`lease.get` and confirm that the same fencing token is still the latest active
generation. Heartbeat also carries `idempotencyKey` because renewal is
time-dependent; exact replay returns the original lease without extending
expiry again, while a later intentional renewal uses a fresh key.

`ProcessLiveness` is implementation-captured evidence, never caller-supplied
process identity. `machine` is an opaque, non-secret machine/boot discriminator
meaningful to the verifier, `host` is optional human diagnostic text, `pid` the
process, and `start` an opaque process-instance discriminator on that machine.
The machine/start encoding is implementation/platform-owned; a producer and
verifier using different encodings have no verifiable evidence, never evidence
of death. Acquire and reclaim may request recovery metadata with
`deadOwnerRecovery:true`. The implementation must then capture a non-empty
machine/start pair and positive safe-integer pid while creating the generation
and bind them to the live process invoking that operation before committing. If
the invocation boundary cannot establish that process or capture a valid tuple,
the operation fails `unsupported.liveness_binding` and creates no generation.
Without the request an implementation may omit `liveness`; when present, it is
still constrained to the same invoking-process capture. The backend stores and
reports the captured object verbatim but treats it as evidence metadata, never
as standing proof. The latest generation record for a key is part of fencing
state and remains inspectable after release or expiry until replaced; storage
compaction may not revoke fencing monotonicity or make that latest generation
invisible.

`lease.get` and `lease.list` are authoritative reads from the same locked
command implementation, not derived projections. In space `merge` the lease key
and `lane` field are the same lane string. For `lease.get`, absent `space`
defaults to `default`; `lease.get` returns the latest generation, including an
inactive one, or `not_found` when no generation exists. For `lease.list`,
absent `space` means both spaces rather than the default space, enumerated in
`(space,key)` byte order. `prefix` filters keys, `includeInactive` adds expired
and released generations to the default active-only result, and `cursor` is an
opaque continuation. A non-positive or non-integer `limit` fails
`invalid.limit`; a malformed or foreign cursor fails `invalid.cursor`. An
implementation may cap a page below `limit`, but every short page that is not
the end of enumeration must carry a continuation cursor; silent truncation is
invalid. Pagination is not a snapshot: concurrent generation changes may alter
membership or state between pages, and cursors must resume by key order rather
than volatile row offsets. Results carry owner, fencing token, timestamps,
liveness when present, and state `active`, `expired`, or `released`. State is
evaluated at the read instant; an `active` answer is evidence for
diagnostics and recovery decisions, never a continuing ownership guarantee.
Both operations are side-effect-free reads; they carry the ordinary command
implementation/backend/latency provenance and therefore need no idempotency key.
`actor` remains provenance, not authentication. Coordinate inspection
intentionally exposes operational owner, fencing, and process metadata inside
the trusted local facade boundary; it is not a multi-tenant authorization
model. A deployment that crosses a trust boundary must place an authorizing
adapter in front of the slot rather than weakening the local contract.

`lease.reclaim` uses the same space dimension. It creates a new generation only
when the latest generation is expired, or when it is active, `deadOwner:true`
is present, and process death is independently verified. Verification must
compare the stored machine, pid, and start discriminator against the execution
environment; a caller assertion is never sufficient. If the process is live the
operation fails `conflict.active`. If the lease lacks usable liveness metadata,
the machine is foreign or unverifiable, or the backend cannot perform the check,
it fails `unsupported.dead_owner_reclaim` rather than guessing. Without
verified death an unexpired lease fails `conflict.active`. A never-existing key
fails `not_found`; a released generation is already acquirable and reclaim fails
`conflict.inactive`. Successful reclaim records `evidence`, strictly advances
the fencing token, and never steals an unexpired live owner. Merge lanes use
the same fencing rules in the `merge` key space; exactly one active holder per
lane is guaranteed and queue ordering is not part of coordinate 2.x.

State revisions are opaque generation strings. An implementation must never
reuse a revision for one `(dimension,key)` across write, delete, or recreate
while it accepts conditional writes. `state.create` is atomic create-if-absent:
it succeeds only when the row is absent, fails `conflict.exists` when a live row
exists, and treats a deleted row as absent even when the backend retains a
hidden tombstone for revision uniqueness or audit. It carries `idempotencyKey`;
exact replay returns the original result, and reused keys with different input
follow the common `conflict.idempotency` rule. The implementation must perform
the absence check and write in one backend-critical section. `state.create` and
`state.put` store JSON up to the advertised maximum, which must be at least
64 KiB. Before sizing or mutation the implementation must validate that the
input is RFC 8785-serializable JSON data: non-finite numbers,
undefined/function/symbol values, cyclic object graphs, and lone surrogates in
strings or object keys fail `invalid.value`. The bound is the UTF-8 byte length
of the RFC 8785 canonical JSON value; an oversized value fails
`invalid.too_large` before mutation. `state.put` with `baseRevision`
compare-and-swaps a live row (`conflict.revision`, or `not_found` when absent);
without it the write is an unconditional upsert.

`state.delete` removes a live row. With `baseRevision` it compare-and-deletes:
stale revision fails `conflict.revision` and an absent row fails `not_found`.
Without `baseRevision` it is end-state idempotent, so deleting an absent row
returns success but emits no event because nothing changed. That unconditional
form is last-write-wins authority: a late retry can delete a successor row, so
convergence-sensitive consumers must use the revision guard. JSON `null` is a
valid stored value, not a facade tombstone; only `state.delete` deletes. A
backend-internal tombstone is invisible through `state.get`, does not block
`state.create`, and never erases audit. `state.put` and `state.delete` follow
the same durable idempotency-key replay rule as `state.create`; after an unknown
outcome the caller reuses the key rather than depending on a stale revision or
an unconditional retry.

Conditional state writes, fencing, release idempotence, dead-owner verification,
and create-if-absent atomicity are implementation responsibilities inside the
single locked `coordinate.command` implementation. Durable idempotency-key
replay is likewise implementation-owned because only the implementation can make
replay atomic with the backend mutation. The facade runtime owns locked
dispatch, timeout conversion, provenance, and envelope construction; it must not
emulate these primitives by read-then-write, invoke another implementation for
inspection, or retry after a timeout. Because these operations extend the
existing command slot, this revision adds no slot, cross-slot pairing rule, or
BRO-63 `projections` key.

Coordinate 2.x does not provide a multi-command transaction or a distributed
transaction. Each command commits atomically by itself, but a crash or timeout
between commands can commit a prefix of a composition and leaves the outcome of
the timed-out command unknown. Lease and fencing state is authoritative;
coordinate state rows derived from it are diagnostics or projections. Consumers
composing leases with projections, or composing multiple state keys, must make
every write idempotent or revision/fencing checked, treat lease inspection rather
than projection state as ownership truth, inspect authoritative state before
retrying an unknown outcome, and reconcile or retry release/delete work until
the projection converges. Bounded TTLs bound owner-loss convergence; they do not
make projection writes transactional.

After a durable state change, the facade emits `coordinate.gate_changed`,
`coordinate.lease_changed`, `coordinate.merge_slot_changed`, or
`coordinate.state_changed` with actor, object key/id, and after-state. State
events additionally carry the `dimension` and `key` of the changed row in both
write and deletion variants, so row identity never depends on parsing
`objectId`. A state deletion event carries `deleted:true` and omits `after`; a
stored JSON null uses `after:null` and no `deleted` flag, so the two are never
conflated. Observer failure does not roll back the mutation; it is surfaced in
diagnostics and audit. Delivery is at-most-once in coordinate 2.x and ordered
per key only when the backend provides ordering.

Command results are typed by operation: `capabilities` returns its advertised
object; all gate operations return `Gate`; lease acquire/heartbeat return
`Lease`; `lease.reclaim` and `lease.get` return `LeaseInspection`; `lease.list`
returns `LeasePage`; merge acquire/heartbeat return `MergeLease`; lease release
returns `{key,released:true}` and merge release `{lane,released:true}`; `state.get`
returns `{value,revision}` or `not_found`; `state.create` and `state.put` return
`{revision}`; `state.delete` returns `{key,deleted:true}`. bd directly provides
gates (including GitHub-oriented types), heartbeat/leases, dead-worker reclaim,
merge slots, and state dimensions. This is the strongest bd mapping and a
primary dogfood target.

### `workflow` facade

`workflow` instantiates and tracks parameterized DAGs of work. A bd formula is
one template encoding, not the contract and never a requirement.

| slot | contract |
| --- | --- |
| `workflow.command` | `command` 1.0.0; modes `["single"]`; timeout 30,000 ms |

```ts
type VarType = "string"|"number"|"boolean";
type WorkflowTemplate = { format:"bro.workflow/v1"; name:string; variables:Record<string,{type:VarType; required:boolean; default?:string|number|boolean}>; nodes:WorkflowNode[] };
type WorkflowNode = { key:string; title:string; body?:string; type?:TaskType; priority?:0|1|2|3|4; labels?:string[]; dependsOn:string[] };
type WorkRef = { backend:string; id:ID; kind:"task"|"external" };
type WorkflowInstance = { id:ID; templateName:string; templateHash:string; variables:Record<string,string|number|boolean>; status:"running"|"complete"|"cancelled"; nodes:{key:string; work?:WorkRef; state:"pending"|"created"|"closed"|"cancelled"}[] };
type WorkflowCommandInput =
| { op:"instantiate"; template?:WorkflowTemplate; templateRef?:string; variables:Record<string,unknown>; actor:Actor; idempotencyKey:string } |
| { op:"status"; instance:ID; actor:Actor } |
| { op:"cancel"; instance:ID; actor:Actor; reason?:string };
```

Exactly one of `template` or `templateRef` is present. Inline templates use the
normalized format; references are backend-local and non-portable. String fields
interpolate `{{variable}}` after defaults; `\{{` emits a literal marker,
replacement is single-pass, booleans/numbers use JSON spelling. Missing required
variables, unknown input variables, variable type mismatch, unknown dependencies,
and cycles fail with `invalid`. `templateHash` is lowercase hex SHA-256 of the
RFC 8785 canonical JSON template before interpolation.

Instantiation creates the initial frontier — dependency-free nodes — in input
order. The backing work store must record the dependency edge for every
template edge. A pending node is created when every dependency is closed;
closure unlocks dependents regardless of close resolution because workflow
tracks scheduling, not goal success. Deletion is not closure. Every `status` or
`cancel` invocation must first reconcile closed dependencies and create any
newly eligible nodes; backends may also progress eagerly, but no background
runner is required by the contract. Retrying the same idempotency key and
canonical input returns the same instance without duplicate nodes. `cancel`
commits a terminal cancellation preventing all still-pending nodes from being
created; it neither deletes nor rewrites already-created work. `status` reports
recorded node states after reconciliation and does not judge goal achievement.

A `WorkRef` is portable only as provenance. If the same implementation also
fills the active task slots, referenced work must be visible through
`task.query`; this spec does not claim cross-backend visibility when workflow
and task slots are filled by different implementations.

All three workflow commands return the current `WorkflowInstance`. bd provides
formulas, cooking/prototypes, pouring/wisp molecules, bonding, distillation,
squashing, and variables. Those capabilities can implement the contract richly,
but conformance must not parse or require bd formula files.

### `memory` facade

`memory` is durable recall and small key-value state. The resolution is fixed:
`memory.write` is a single slot — one configured write store — and
`memory.query` is multi-capable fan-out across several sources with provenance.
The facade must not silently add the write backend to query fan-out. Setup
must warn when the write implementation is inactive for query; that is visible
operator configuration, not a gap to hide.

| slot | contract |
| --- | --- |
| `memory.write` | `command` 1.0.0; modes `["single"]`; timeout 5,000 ms |
| `memory.query` | `query` 1.0.0; modes `["single","multi"]`; merge `tagged-union`; timeout 5,000 ms; onError `fail-open-with-provenance` |

```ts
type MemoryScope = "global"|"project"|"local"|"session";
type MemoryKind = "note"|"kv"|"episode"|"lesson";
type MemoryRecord = { id:ID; revision:string; key?:string; kind:MemoryKind; content:string; tags:string[]; scope:MemoryScope; createdAt:string; updatedAt:string; forgottenAt?:string };
type MemoryWriteInput =
| { op:"remember"; key?:string; kind:"note" | "kv" | "episode"; content:string; tags?:string[]; scope:MemoryScope; baseRevision?:string; actor:Actor; idempotencyKey:string } |
| { op:"forget"; id:ID; actor:Actor; reason?:string };
type MemoryQueryInput =
| { op:"get"; id:ID; includeForgotten?:boolean } | { op:"get-key"; key:string; scope?:MemoryScope; includeForgotten?:boolean } |
| { op:"recall"; text:string; match?:"substring" | "semantic"; kinds?:MemoryKind[]; tags?:string[]; scope?:MemoryScope; includeForgotten?:boolean; limit:number };
```

`remember` is upsert when `key` is present and create otherwise; `kv` requires
`key`. Keys are unique within `(scope,key)`, not globally. `baseRevision` is
valid only for an existing keyed record and then compare-and-swaps
(`conflict.revision`, or `not_found` when the key is absent); without it the
upsert is unconditional last-write-wins. `get-key` without `scope` returns all
matching scopes. `forget` creates a tombstone, is idempotent for the same `id`,
and returns `not_found` for an unknown id. Tombstones are excluded unless
`includeForgotten` is true; deletion never erases audit. Default recall is
case-insensitive substring matching over `key`, `content`, and `tags`, ordered
by `updatedAt` descending then `id` ascending. Tag filters are conjunctive and
kind filters are a union. `semantic` is optional, may use backend ranking, must
be deterministic for identical input, and unsupported providers return
`unsupported`. Multi-source duplicates remain separately tagged records. Scope
means `global` across projects, `project` for the current canonical repository,
`local` for this machine/clone, and `session` potentially expiring with the
session.

bro's lessons and drill machinery are explicitly split rather than duplicated:
lessons are instructional artifacts and drill frames are process state, not the
memory write store. A lessons store may fill `memory.query` as a read-only
provider returning `kind:"lesson"`, but `memory.write` must never write lesson
or drill state. Drill remains outside this facade.

`remember` and `forget` return the written or tombstoned `MemoryRecord`; all
query operations yield `MemoryRecord` items. bd provides
remember/recall/forget/memories and a kv store. Hindsight or another semantic
store can be an additional query provider without becoming the write store.

### `audit` facade

`audit` is the provenance and history read surface. It is query-only; this spec
does not create a storage-administration or log-management API.

| slot | contract |
| --- | --- |
| `audit.query` | `query` 1.0.0; modes `["single","multi"]`; merge `tagged-union`; timeout 5,000 ms; onError `fail-open-with-provenance` |

```ts
type AuditObjectKind = "task"|"gate"|"lease"|"merge_slot"|"state"|"workflow"|"memory";
type AuditEvent = { id:ID; at:string; sequence?:number; actor:Actor; action:string; object:{kind:AuditObjectKind; id:ID}; details:{before?:unknown; after?:unknown; reason?:string; [key:string]:unknown}; nativeEventId?:string };
type AuditQueryInput =
| { op:"tail"; since?:string; until?:string; actions?:string[]; objectKind?:AuditObjectKind; objectId?:ID; limit:number } |
| { op:"history" | "provenance"; objectKind:AuditObjectKind; objectId:ID; limit:number };
```

Every implementation filling a mutating work slot must record enough normalized
audit information to reconstruct actor, action, object, time, and resulting
transition for each successful mutation it performs. When it also fills
`audit.query`, it must expose those records. It must not claim coverage outside
its backend. Setup must warn when an active mutating implementation has no
corresponding active audit provider; absence is visible configuration, not empty
history. Events are append-only and must not be rewritten or deleted through
this facade. Ordering is guaranteed only within one source; cross-source
correlation uses timestamps and object ids, never an invented total order.
`action` must be `<facade>.<op>` for facade-mediated mutations. `tail` treats
`since` as inclusive and `until` as exclusive. Within each source, returned
array order is authoritative backend/journal order. `history` returns the object
event sequence; `provenance` returns that sequence with backend/native identity
details.

All audit query operations yield `AuditEvent` items. bd provides an events
journal, provenance log, audit JSONL, and per-issue history. A non-bd backend
can satisfy the contract with its own append-only JSONL journal; it needs
neither Dolt nor bd's journal format.

### Replaceability conformance

Conformance is slot-contract level and backend-neutral. It must run in a
temporary directory without the bd binary, a Dolt database, tracker network
access, or inspection of backend-private files. The harness invokes the typed
slot API and compares semantic results, not output formatting. Audit vectors
use an implementation that fills both the exercised mutating slot and
`audit.query`; they must not inspect private journal files. Coordinate
capabilities are discovered through `capabilities`; other optional behavior is
probed only through documented inputs and must fail `unsupported` when absent.
Passing one facade's tests never substitutes for another's.

| facade | mandatory non-bd vectors |
| --- | --- |
| `task` | create/get/defaults; stale revision; same-actor and double-actor claim; release; close/reopen; idempotent retry; link direction; cycle rejection; ready exclusion; comments; delete making `get` miss; tagged multi-source provenance |
| `project` | fixed two-level tree, diamond dependency, blocked leaf; exact rollup counts; descendant deduplication; legacy cycle reporting; blocked/actionable partition |
| `coordinate` | truthful capabilities; one winner in competing acquire; lease acquire/reclaim idempotent replay; wrong-token heartbeat; wrong-owner release; release retry convergence; TTL validation; heartbeat non-revival after expiry; generation-time liveness capture and binding; reclaim before/after expiry; verifiably dead and unverifiable dead-owner reclaim; merge exclusion; merge-acquire idempotent replay and fencing stability; heartbeat idempotent replay; lease get/list across spaces with pagination, inactive generations, fencing token, and liveness metadata; compare-create winner/loser and idempotent replay; state mutation idempotent replay; state CAS; RFC 8785 input validation and state size bound; deletion events carrying dimension and key; delete versus stored JSON null; stale delete; revision non-reuse across delete/recreate; reserved-dimension public-write rejection; timer/human gates; terminal immutability; event names and payloads including deletion events |
| `workflow` | interpolation and escaping; validation failures; initial frontier; progressive diamond creation; dependency edges; exact idempotent retry; pending-only cancellation; instance status |
| `memory` | exactly one write store; key upsert and CAS; substring recall; two-provider tagged fan-out with forced timeout; tombstone; read-only lesson provider; timeout distinct from empty |
| `audit` | scripted mutations visible in tail/history/provenance; source ordering; actor/object/action/transition fidelity; deletion preserving prior events; no failed mutation in transition history; multi-source provenance |

### Explicit bets

- Canonical machine CLI `bro <facade> <op> --json` is sufficient; human sugar can evolve.
- `blocked` is derived dependency state rather than a stored task status.
- A single-parent hierarchy is sufficient for v1; graph reads remain available for non-tree relations.
- Lessons may be read-only memory query providers while drill remains separate.
- Backend-scoped audit duties plus setup warnings are sufficient for v1; no universal cross-backend audit log is invented.
- Lazy reconciliation on workflow `status`/`cancel` is sufficient for v1; no background-runner slot is invented.
- At-most-once coordination observer events are acceptable in coordinate 2.x because durable state is primary and observer failure is audit-visible.
- A named ten-year TTL is a more honest legacy non-expiring approximation than a token non-expiring lease class that would still need recovery policy.
- Verifiably dead-owner reclaim is sufficient for cross-process recovery in coordinate 2.x; no tokenless administrator override or revocable recovery-credential lifecycle is invented.
- Authoritative lease introspection plus explicit convergence/idempotency duties is sufficient for coordinate 2.x; coordinate does not pretend that separate commands are a distributed transaction.

## Verify

- `bro spec lint` accepts this document and the facade-architecture index remains valid.
- Every slot carries shape, semver, modes, timeout, and query merge/error policy.
- Each facade conformance suite passes without bd, Dolt, or tracker network access.
- Multi-source output preserves empty, error, timeout, and result provenance distinctly.
- No facade operation exposes storage administration, SQL, compaction, import/export, synchronization, backup/restore, or backend worktree control.

## Open points

1. **Cross-facade work references — direction ratified, mechanics open.** The
   facade-level composition arm is chosen: a facade may compose another facade
   through the typed contract and locked slots. Implementations remain
   forbidden from depending on or invoking another facade or implementation.
   The composing facade or facade runtime uses lockfile state for slot
   selection and routing, while typed invocation inputs, results, and
   plain-data evidence may cross the facade boundary as contract data. It must
   declare the composition in its owning spec, preserve actor, idempotency,
   and provenance across the boundary, propagate timeout/cancellation
   explicitly, and surface dependency unavailability or partial results
   rather than falling back to direct backend access. Config-visible pairing
   may still be setup validation in a facade spec, but it is not the
   composition mechanism; portable work-reference redirection is not the v1
   mechanism. The remaining open work is the exact shared
   invocation/cancellation/provenance envelope, not which arm to choose.
2. **Provider-originated coordination events.** The v1 slot taxonomy has observer
   event hooks but no subscription/stream shape by which a backend can originate
   asynchronous events. This spec therefore guarantees events only for
   facade-mediated mutations and checks; timer expiry or external GitHub state
   changes may remain unobserved until `gate.check`. The slot architecture must
   either accept polling-derived events for v1 or add a provider-event contract.
3. **Project versus intelligence boundary.** The bd analysis maps cluster-10
   reads (search/query language, lint, stale, duplicate finding) to `project`,
   while its own notes describe `project` as tree/rollup/graph/blocked analysis.
   This spec implements the explicit structural note and does not invent an
   intelligence contract. The facade family must decide whether those reads are
   mandatory `project` operations, optional capabilities, or a separate
   intelligence/search facade before conformance can cover them.
