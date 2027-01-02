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
not storage admin.** Compaction, backend-specific synchronization, JSONL import/export, SQL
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
type Provenance = { implementation:string; backend:string; latencyMs:number; detail?:string };
type Failure = { code:string; message:string; retryable:boolean; detail?:Record<string,string|number|boolean|null> };
type CommandResult<T> = { status:"ok"; value:T; actorAttestation?:ActorAttestation; provenance:Provenance } | { status:"error"; error:Failure; provenance:Provenance };
type QuerySource<T> = { provenance:Provenance; status:"ok"|"empty"|"error"|"timeout"; items:T[]; error?:Failure; nextCursor?:string };
type QueryResult<T> = { sources:QuerySource<T>[]; incomplete:boolean };
type ImplResult<T> = { status:"ok"; value:T; actorAttestation?:ActorAttestation } | { status:"error"; error:Failure };
```

At the implementation boundary, a command implementation returns
`ImplResult<T>` for the operation's documented `T`; a query implementation
returns `ImplResult<{items:T[],nextCursor?:string}>`. Implementations never see
other sources. The facade adds implementation/backend identity and latency,
performs the locked BRO-63 dispatch (fan-out, owner-targeted, or
owner-partitioned), converts transport failure to `timeout` or
`unavailable`, and constructs the `CommandResult`/`QueryResult` envelopes.

Provenance `detail` is short implementation-defined diagnostic text —
used, for example, to report omitted legacy metadata keys loudly instead
of dropping them silently. Failure `detail` carries structured scalar
facts keyed by contract-defined names, such as the verified `holder`
actor id on a lost verified claim. `actorAttestation` is
implementation-captured evidence defined in the task facade's attestation
section; it crosses the implementation boundary on the `ImplResult` ok
side and the facade copies it verbatim into the envelope and audit.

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
| { op:"list"; status?:TaskStatus[]; type?:TaskType[]; labels?:string[]; assignee?:string; limit:number } |
| { op:"dependencies"; id:ID; direction:"incoming" | "outgoing" | "both"; depth:number };
```

Create defaults are type `task`, priority `2`, status `open`, and no labels.
The `list` `type` filter is mandatory surface, not optional polish:
conformance vectors probe it with the filter absent (no type restriction),
a single type, and multiple types (union semantics — a task matching any
listed type is included), and an implementation omitting or misreading the
field fails conformance.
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
neighborhood; negative depth is `invalid`. `list` statuses and types are
unions and labels are conjunctive. `ready` returns non-deferred, unclosed
tasks with no unclosed transitive blocker:
unassigned tasks when `actor` is absent, otherwise tasks assigned to that actor.
`blocked` is derived dependency information, never a stored status.

Mutating commands return the updated `Task`; `delete` returns `{id}`. Query
`get`, `list`, and `ready` yield `Task` items; `dependencies` yields one
`{nodes:ID[], edges:TaskLink[]}` item. bd directly provides CRUD, lifecycle,
types, priorities, labels, comments, defer, dependency links,
duplicate/supersede links, and blocked computation. A bd implementation is a
mapping layer; no bd-only field may be required.

#### Task metadata and external references (v2)

`Task`, `NewTask`, and `TaskPatch` carry two optional extension fields with
different cardinality and trust properties.

```ts
type ExternalRef = { system:string; id:string; url?:string; label?:string };
type MetadataValue = string | number | boolean | null;
type Task = { /* v1 fields */ externalRefs?:ExternalRef[]; metadata?:Record<string,MetadataValue> };
type NewTask = { /* v1 fields */ externalRefs?:ExternalRef[]; metadata?:Record<string,MetadataValue> };
type TaskPatch = { /* v1 fields */ externalRefs?:ExternalRef[]|null; metadata?:Record<string,MetadataValue>|null };
```

`ExternalRef.system` is a lowercase namespaced identifier
(`<provider>[.<purpose>]`, e.g. `github.pr`, `linear.issue`); `id` is the
opaque foreign key. `url` is a pre-rendered link when the backend can compute
one, and renderers must prefer it over re-deriving a URL. Because `url` is
caller-controlled it is untrusted input: when present it must be an absolute
`http` or `https` URL, any other scheme fails `invalid.external_ref`, and
renderers must escape both `url` and `label` for their output context.
`externalRefs` is an unordered set deduplicated on `(system,id)`; duplicate
entries whose `url` or `label` conflict fail `invalid.external_ref` rather
than silently picking a winner. Maximum 16 refs per task, `system`/`id` each
at most 128 bytes UTF-8, `url` at most 2,048 bytes, `label` at most 256 bytes;
violations fail `invalid.external_ref` before mutation.

`metadata` is a namespaced flat key-value map for small scalar facts (routing
provenance, drill-frame markers). Keys must be
namespaced `<ns>.<name>` with `ns` matching `[a-z][a-z0-9-]*`. Namespace
reservation is generic over implementation identity: the `bro.` namespace is
reserved for spec-owned keys, and each implementation owns exactly one
reserved namespace derived from its implementation id, never the id verbatim.
The derivation is `impl-` followed by the lowercase hexadecimal encoding of
the UTF-8 bytes of the implementation id. Hex encoding is injective, so
distinct implementation ids cannot collide, and its alphabet satisfies the
namespace grammar; for example `@broject/arena.agent` owns
`impl-4062726f6a6563742f6172656e612e6167656e74`. If the encoded namespace
leaves no room for `.` and a non-empty `<name>` within the key bound, that
implementation has no representable metadata keys; shortening the encoding or
substituting a hash is nonconformant. A caller write to `bro.`
or to an implementation-owned namespace fails `invalid.metadata_key` unless
the spec or that implementation's documented contract defines the key; no
contract shape names any specific backend's namespace. Values are scalars
only — no nested objects or arrays, so equality, indexing, and audit diffing
stay trivially defined — and must be RFC 8785-serializable data: non-finite
numbers and strings with lone surrogates fail `invalid.value`. At most 64 keys
per task, keys at most 128 bytes, string values at most 1,024 bytes;
violations fail `invalid.too_large` before mutation. Neither field
participates in `ready` semantics, cycle detection, or conformance of v1
operations; both are pass-through data with revision and audit treatment
identical to `labels`.

In `TaskPatch` both fields follow whole-value replacement: absent leaves the
field unchanged, `null` clears it entirely, and a present value replaces the
entire ref set or metadata map — partial maps are never merged key-wise. A
caller must therefore base a metadata patch on an unprojected read (`get` or
`list`), never on a `ready` projection. On `get` and `list`, absent-on-read
means empty, never unknown; `ready` is a projection surface with its own rule
below. An implementation that receives a documented input field it cannot
honor must fail `unsupported` before mutating; committing a mutation while
silently dropping a documented field is a conformance violation at any
contract version.

Failure codes: `invalid.external_ref`, `invalid.metadata_key`,
`invalid.value`, `invalid.too_large`. Migration/compat: the bd backend already
stores metadata JSON and an external-ref-like description convention; its
adapter maps conforming keys pass-through and must not fail a task whose
legacy rows carry out-of-shape metadata — instead it omits the offending keys
on read and reports the omission in provenance `detail`, since silent data
loss is worse than loud partial rendering. Legacy unnamespaced keys that
pre-facade renderers consumed (`pr`, `pull_request`, `github_pr`, `issue`,
`github_issue`) map losslessly onto typed refs: the pull-request keys become
`{system:"github.pr", id}` and the issue keys `{system:"github.issue", id}`;
values that cannot be classified are preserved losslessly in encoded form
rather than dropped: each value is stored under `bro.legacy-er-<hex>`, where
`<hex>` is the lowercase hexadecimal encoding of the UTF-8 bytes of its
original metadata key, and the scalar value is a string containing the RFC
8785 canonical JSON of the original value. The hex suffix is injective, so
distinct legacy keys cannot collide, and decoding the canonical JSON recovers
the original JSON type and structure despite the flat scalar map. Values that
are not RFC 8785-serializable or cannot fit the metadata bounds follow the
preceding omit-and-report rule rather than failing the task. v1
implementations that never implement these fields remain conformant for v1
vectors; v2 vectors probe the
fields through documented inputs and expect `unsupported` or correct
round-trip.

*Rationale: a single untyped JSON extensions bag was considered and rejected —
it gives up namespacing discipline, per-key size bounds, scalar-only audit
diffs, and dedup semantics, the exact properties that keep multi-backend
fan-out inspectable.*

#### Typed close result (v2)

The `close` op and the `Task` shape carry a typed close-result object while
the v1 resolution enum remains the machine-readable summary.

```ts
type CloseResult = {
  resolution?:CloseResolution;          // when present must agree with the op-level resolution
  reason?:string;                       // free-form human text, max 4,096 bytes UTF-8
  outcome?:"success"|"failure"|"abandoned"|"neutral";  // process outcome, orthogonal to resolution
  payload?:Record<string,MetadataValue>;               // scalar machine facts, same bounds as task metadata values
};
// close op becomes:
{ op:"close"; id:ID; resolution:CloseResolution; result?:CloseResult; actor:Actor; idempotencyKey:string }
// Task gains:
closedResult?:CloseResult;
```

`resolution` remains mandatory at the op level so v1 consumers never need to
parse `result`; inside `result` it is optional, and when present it must agree
with the op-level resolution (`invalid.close_result` on mismatch). `outcome`
is deliberately not folded into the resolution enum: `done`+`failure` (a ship
attempt that merged nothing) and `wontdo`+`neutral` (an abandoned drill frame)
are distinct real states, and resolution must stay a small closed set for
cross-backend portability. `reason` carries closeout text verbatim;
implementations must store it losslessly up to the stated bound or fail
`unsupported.close_result` — silent truncation is never permitted, and a
backend whose storage cannot hold the bound is unsupported, not lossy.
`payload` holds scalar machine facts (drill verdict, ship commit sha, abandon
cause code) under the metadata namespacing rules above. Close with an
identical `result` is idempotent for the same end state; changing any `result`
field requires reopen then close, exactly like resolution. `reopen` clears any
stored `closedResult`, and a close without `result` leaves `closedResult`
absent, so a stale result never reappears on a later closure. The close
mutation, the stored result, the audit event, and the idempotency record
commit atomically in one backend-critical section; an implementation that
cannot guarantee that atomicity must fail rather than commit a close without
its result. `audit` events for close must include the full `CloseResult` in
`details.after`.

Failure codes: `invalid.close_result`, `unsupported.close_result`,
`invalid.too_large`. Migration/compat: convoy free-form close reasons map to
`reason`; drill result text maps to `reason` plus `outcome`; ship/abandon
closeout maps to `reason` plus `payload`. v1 callers passing only `resolution`
are unaffected; an implementation receiving `result` it cannot store must fail
`unsupported.close_result` rather than close without it, because closing while
dropping the record is strictly worse than refusing.

*Rationale: reason-text-only and no-surface alternatives were considered and
rejected — the first drops machine-readable outcome and payload, the second
smuggles closeout into comments that audit cannot distinguish from
commentary.*

#### Ready-query filters and claim verification (v2)

`ready` gains typed filters and `claim` gains a typed verification level.

```ts
// ready op becomes:
{ op:"ready"; actor?:string; prefix?:string; labels?:string[]; type?:TaskType[];
  order?:"priority"|"created"|"updated"; includeMetadata?:string[];
  limit:number; cursor?:string }
// claim op becomes:
{ op:"claim"; id:ID; actor:Actor; verify?:"none"|"fresh-read" }
```

`prefix` filters task ids by byte-prefix and exists because rigs partition
work by id prefix across clones and stores; it is a filter, not a routing
directive, and carries no cross-store semantics. `labels` are conjunctive and
`type` is a union, matching `list` filter semantics exactly. `order` is a hint
for ready-queue selection: `priority` (priority ascending, then `createdAt`
ascending, then `id`) is the default and the only mandatory ordering;
implementations that cannot honor `created` or `updated` fail `unsupported`
rather than silently returning a different ordering, because an unrequested
order is wrong evidence and the shared conformance rule requires absent
optional behavior to fail rather than fabricate an approximation.
`includeMetadata` names metadata keys the caller wants echoed in the returned
tasks, bounding payload size on large boards. `ready` results are projections:
when `includeMetadata` is absent, omitted metadata means not-requested, which
is distinguishable from genuinely empty metadata because the absent-means-empty
guarantee holds on `get` and `list`; a metadata patch must never be based on a
`ready` projection.

`ready` pagination follows the common query contract: the singular `cursor`
is the per-source cursor within one source, and multi-source follow-ups pass
per-source cursors as `cursors` keyed by implementation id. Pagination is not
a snapshot: concurrent claim, close, or ordering changes may alter membership
between pages, and cursors must resume by the ordering key plus `id` tiebreak
rather than volatile row offsets. A malformed or foreign cursor fails
`invalid.cursor`.

`verify:"fresh-read"` is the verification hook: the implementation must
perform the claim as one atomic compare-and-claim against the most
authoritative source it has — for a replicated backend, the remote or primary,
not the local replica — inside a single authoritative critical section. A
replica-local read followed by a replica-local claim does not satisfy the
hook, because two replicas can both observe an unclaimed task and both claim;
only an atomic conditional mutation on the authoritative store establishes the
winner. When the implementation has no verification capability at all it fails
`unsupported.verification`; when it has the capability but the authoritative
source is temporarily unreachable it fails `unavailable` or `timeout` instead,
so transient outage is never misclassified as permanent incapability.
`verify:"none"` (the default when absent) is the v1 behavior and makes the
degradation explicit at the call site instead of ambient. A claim lost to a
verified concurrent holder fails `conflict.claimed` as today, and the failure
`detail` must carry the verified holder actor id under the key `holder` when
known, since ready-queue consumers use it for conflict notes. This hook is
deliberately minimal — a verification *level*, not a callback or lease
integration — because lease-based claim hardening is a coordinate composition
question, not a task-contract one.

Failure codes: `unsupported.verification`, `unavailable`, `invalid.cursor`,
`conflict.claimed` (unchanged, enriched detail). Migration/compat: ready-queue
prefix scoping maps directly; legacy dependent-count tie-breaks and
newest-first selection do not map to any `ready` ordering and remain
documented caller-side ranking work in the consuming command's migration, not
contract gaps. Remote claim verification maps to `verify:"fresh-read"`; the
bd adapter implements it as an atomic compare-and-claim against the primary
when replication is configured and `unsupported.verification` otherwise.
v1 `ready` inputs remain valid; cursor pagination is additive.

*Rationale: filters-only and verification-only arms were considered and
rejected — verification without filters leaves ready-queue consumers unable to
scope work, and filters without verification leave double-claim races
invisible at the contract level.*

#### Actor attestation (v2)

`Actor` stays caller-shaped for portability, and implementations add a typed
captured attestation on request, mirroring the `ProcessLiveness` precedent in
coordinate 2.x.

```ts
type ActorAttestation = {
  capturedBy:string;      // implementation id that captured the evidence
  evidence:{
    envUser?:string;      // OS/environment user at invocation time
    gitIdentity?:{ name:string; email:string };  // resolved git author identity
    invocationChain?:string[];  // ordered opaque process/host discriminators, backend-encoded
  };
};
// Every mutating op gains an optional input flag:
attest?:true
```

The attestation travels on the `actorAttestation` field of the common
`ImplResult`/`CommandResult` ok sides — implementation-added, never
caller-supplied.

When `attest:true` is present, the implementation must capture the evidence at
invocation time and bind it to the mutation record before committing; if it
cannot capture some evidence field it omits that field — every evidence field
including `invocationChain` is optional — but if it cannot capture *any*
evidence at all it fails `unsupported.attestation` rather than committing
unattested. The implementation returns the attestation on the `ImplResult` ok
side; the facade copies it verbatim into the command envelope and into audit
`details`, so `audit.query` consumers can distinguish asserted actor from
captured environment without trusting either absolutely. Caller-supplied
attestation input is rejected with `invalid.attestation` — the shape exists in
results and audit, never in caller input. `invocationChain` encoding is
implementation/platform-owned with the same rule as liveness: mismatched
encodings are absence of evidence, never evidence of impersonation or its
absence. This is deliberately evidence, not authentication: the local facade
boundary stays trusted, and a deployment crossing a trust boundary must place
an authorizing adapter in front of the slot, exactly as coordinate inspection
already specifies.

Failure codes: `unsupported.attestation`, `invalid.attestation`.
Migration/compat: adapters that today reconstruct env/git/user chains move
that logic behind `attest` and stop smuggling reconstructed identity into the
asserted `Actor.id`; v1 callers and implementations are unaffected since the
flag is opt-in and additive.

*Rationale: mandatory attestation and no-attestation arms were considered and
rejected — the first breaks every lightweight backend and all v1 conformance
vectors, the second accepts caller-asserted actor as the permanent ceiling of
identity honesty inside the facade boundary.*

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
type GateKind = "human"|"timer"|"task"|"ci_run"|"review_pr";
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
timer, and task gates are mandatory. External host gate kinds (`ci_run`,
`review_pr`) are optional and host-neutral: `ci_run` watches a continuous-
integration run on any change-host, `review_pr` a review/change request;
unsupported creation fails with `unsupported` and must never be emulated as a
human gate.
Targets are fixed: timer `{notBefore:RFC3339}`, task `{taskId:string}`, human
`{}`, ci run `{repo:string,runId:string}`, review request `{repo:string,pr:number}`.
In both external targets `repo` is a canonically host-qualified reference
spelled `<host>/<repo-path>`: `<host>` is the lowercase URI authority of the
change host with userinfo removed (including a non-default port, excluding the
scheme) and `<repo-path>` is the canonical repository path on that host,
without leading or trailing slashes. Implementations must not infer or
default the host from the local environment; a `repo` value outside this form
fails `invalid`. Created gates begin `pending`; `gate.check` reevaluates
derived gates. Manual satisfy/fail applies only to human gates. Terminal gate states are immutable.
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
| `workflow.query` | `query` 1.0.0; modes `["single","multi"]`; merge `tagged-union`; timeout 5,000 ms; onError `fail-open-with-provenance` |

```ts
type VarType = "string"|"number"|"boolean";
type WorkflowTemplate = { format:"bro.workflow/v1"|"bro.workflow/v2"; name:string; variables:Record<string,{type:VarType; required:boolean; default?:string|number|boolean}>; nodes:WorkflowNode[] };
type WorkflowNode = { key:string; title:string; body?:string; type?:TaskType; priority?:0|1|2|3|4; labels?:string[]; dependsOn:string[]; stepType?:StepType; inputs?:StepInput[]; produces?:string[] };
type WorkRef = { backend:string; id:ID; kind:"task"|"external" };
type WorkflowInstance = { id:ID; templateName:string; templateHash:string; variables:Record<string,string|number|boolean>; status:"running"|"complete"|"cancelled"; nodes:InstanceNode[] };
type WorkflowCommandInput =
| { op:"instantiate"; template?:WorkflowTemplate; templateRef?:string; variables:Record<string,unknown>; actor:Actor; idempotencyKey:string } |
| { op:"status"; instance:ID; actor:Actor } |
| { op:"cancel"; instance:ID; actor:Actor; reason?:string; idempotencyKey:string } |
| { op:"step.claim"; instance:ID; node:string; actor:Actor } |
| { op:"step.done"; instance:ID; node:string; actor:Actor; idempotencyKey:string } |
| { op:"step.fail"; instance:ID; node:string; reason?:string; actor:Actor; idempotencyKey:string };
```

Exactly one of `template` or `templateRef` is present. Inline templates use the
normalized format; references are backend-local and non-portable.
`bro.workflow/v2` is the current normalized format. `bro.workflow/v1` is
accepted only for dependency-only templates: `stepType`, `inputs`, or
`produces` in a v1 template fails `invalid`; a template using any step field
must declare v2. A dependency-only document can be relabelled v2 without
semantic change. String fields interpolate `{{variable}}` after defaults;
`\{{` emits a literal marker, replacement is single-pass, booleans/numbers
use JSON spelling. Missing required variables, unknown input variables,
variable type mismatch, unknown dependencies, and cycles fail with `invalid`. `templateHash` is lowercase hex SHA-256 of the
RFC 8785 canonical JSON template before interpolation.

Instantiation records every template node in input order and starts the
instance `running`. It materializes the initial frontier — dependency-free
nodes — in input order: materialization creates backing work, sets
`state:"created"`, initializes `stepState:"pending"`, and leaves
unmaterialized nodes `state:"pending"` with no `work`. The backing work store
must record the dependency edge for every template edge. A pending node is
materialized when every `dependsOn` dependency is closed; closure unlocks
dependents regardless of close resolution because workflow tracks scheduling,
not goal success. Deletion is not closure. Every `status` or step command
invocation must first reconcile. For a running instance reconciliation
refreshes closure state of created nodes from backing work, materializes newly
eligible pending nodes in input order, promotes ready steps under the rule
below, and applies instance completion. Once an instance is terminal,
reconciliation is limited to already-created nodes: it refreshes closure and
step promotion but never materializes pending nodes. When reconciliation
observes backing work closed without a terminal step transition, it moves the
node to `state:"closed"` but leaves `stepState` unchanged as evidence that no
step completion was recorded.
`cancel` refreshes closure state for already-created nodes but never
materializes additional nodes; cancellation must not create work as a side
effect. Backends may also progress eagerly, but no background runner is
required by the contract. Retrying the same idempotency key and canonical
input returns the same instance without duplicate nodes. A running instance
becomes `complete` when every node is terminal (`closed` or `cancelled`);
completion means no unfinished workflow node remains, never goal success.
Workflow instances have no separate `closed` status: `complete` is the
terminal closed state reached by reconciliation, while `cancelled` is the
terminal scheduling-stop state. `cancel` is valid only for a `running`
instance: invoking it on a terminal (`complete` or `cancelled`) instance fails
`invalid.instance_state`, except durable replay — the same `idempotencyKey`
with canonically identical input returns the original cancellation result
unchanged, so a lost response never turns a successful cancellation into a
failure on retry — a completed instance is never rewritten to
`cancelled`, since terminal status is immutable in both directions. For a
running instance, `cancel` commits terminal cancellation of
scheduling in one backend-critical section: it sets instance status
`cancelled`, moves only unmaterialized pending nodes to `cancelled`, prevents
them from being materialized, and leaves already-created nodes and backing
work unchanged. Already-created work is not cancelled by workflow. Created
nodes may continue through the step machine, and their backing work remains
owned by its work surface, where it may be finished, closed, or abandoned.
Node transitions may therefore still proceed in a cancelled instance;
terminal immutability applies to the instance status, not to already-created
work. Later closure may be reflected in node state during `status`
reconciliation, but never materializes more nodes or changes the terminal
`cancelled` instance status. `status` reports recorded node states after
reconciliation and does not judge goal achievement.

A `WorkRef` is portable only as provenance. If the same implementation also
fills the active task slots, referenced work must be visible through
`task.query`; this spec does not claim cross-backend visibility when workflow
and task slots are filled by different implementations.

All workflow commands return the current `WorkflowInstance`; `list-instances`
yields instance items through the query slot. bd provides
formulas, cooking/prototypes, pouring/wisp molecules, bonding, distillation,
squashing, and variables. Those capabilities can implement the contract richly,
but conformance must not parse or require bd formula files.

#### Workflow step model (v2) — typed steps, artifact inputs, instance queries

Ratified owner principle: **no contract shape may require a specific backend.**
The step model below is bro-owned facade vocabulary — step types, inputs, and
step state are generic workflow concepts, not molecule-shaped, and never named
after any backend. bd/Beads is never part of core: its formulas and molecules
are the first implementation's mapping of this model, documented as such in
the compat note, and a backend that cannot implement convoy-class semantics
fails `unsupported` honestly — that is a property of the backend, not of the
contract.

```ts
// StepType is an open, namespaced extension point. Built-in step types are the
// TaskType values. Domains extend the vocabulary through plugin-declared types
// spelled `<plugin-ns>:<name>`, where the namespace is the declaring plugin's
// marketplace namespace (BRO-65); plugins declare the step types they own at
// setup time, and no step-type prefix is reserved for any backend.
type StepType = TaskType | `${string}:${string}`;
type StepInput = { fromNode:string; artifact:string; required:boolean };
// Instance nodes carry step state — instance state, never template state:
type InstanceNode = { key:string; work?:WorkRef;
  state:"pending"|"created"|"closed"|"cancelled";
  stepState?:"pending"|"ready"|"claimed"|"done"|"failed"; claimedBy?:Actor };
```

`WorkflowNode` carries `stepType`, `inputs`, and `produces` (shown in the type
block above), `WorkflowInstance.nodes` are `InstanceNode`s, and
`WorkflowCommandInput` carries the `step.claim`/`step.done`/`step.fail`
operations.

`produces` declares the artifact names a node can emit; `inputs` declares
artifact edges consuming them. Validation is static at instantiation:
`fromNode` must name a node in the same template and `artifact` must appear in
that node's `produces`, otherwise `invalid.input`. The required-input graph
must be acyclic: a node listing itself as its own `fromNode`, or any cycle of
required input edges (A requiring an artifact of B while B requires one of A,
directly or transitively), deadlocks promotion by construction and is
rejected at instantiation with `invalid.input`. Optional input edges do not
participate in cycle rejection because they never block. A required input is present
when its statically validated producing node has reached step state `done`. A
materialized node in `state:"created"` and step state `pending` is promoted to
`ready` during reconciliation exactly when every `dependsOn` dependency is
closed and every required input is present; optional inputs never block. Promotion is
automatic reconciliation, never a caller mutation. Step-type namespaces must be declared
by an active plugin in the locked setup; an undeclared namespace fails
`invalid.step_type` at instantiation. Task-typed nodes need no declaration.

`type` and `stepType` are different axes. `type` remains the closed
backing-work classification used when a step materializes task-shaped work;
it never encodes plugin step semantics. `stepType` is the authoritative
workflow step type. When `stepType` is absent, the step type is `type` when
present and `task` otherwise. When `stepType` is a built-in `TaskType`, an
absent `type` defaults to the same value and a present `type` must agree with
it (`invalid.step_type` on mismatch). When `stepType` is plugin-namespaced,
an absent `type` defaults to `task`, and a present `type` classifies the
backing work without affecting step-type validation or dispatch. Custom step
types are therefore expressed in `stepType` only, without opening the closed
`TaskType` union.

Step state is a small machine on materialized instance nodes: `pending`
(materialized but not yet eligible), `ready` (eligible and unclaimed),
`claimed` (held by `claimedBy`), `done`, `failed`. Step commands are valid
only while the instance node is `state:"created"`; closure or cancellation
freezes `stepState` as evidence, and a new step transition on such a node
fails `invalid` except for the terminal end-state idempotence below.
`step.claim` atomically moves a `ready` node to `claimed` for the actor, is
idempotent for the same actor, and fails `conflict.claimed` for another
holder. `step.done` and `step.fail` are terminal scheduling transitions,
valid only from `claimed` by
the claiming actor (`conflict.owner` otherwise), and idempotent for the same
end state. In the same backend-critical section they close the node's backing
work, move the instance node to `state:"closed"`, and record step state
`done` or `failed`; `failed` is unsuccessful closure evidence, not deletion
or reopening. The backing-work closure uses the typed close contract exactly:
resolution is `done` in both cases, and the `CloseResult` carries
`outcome:"success"` for `step.done` versus `outcome:"failure"` for
`step.fail` with the step command's `reason` copied verbatim into
`CloseResult.reason` when present. This is the ratified orthogonality in use:
`done`+`failure` is a real state, and workflow never invents a success
judgment the backing work did not earn. An implementation whose task backend
cannot store the typed result fails `unsupported.close_result` rather than
closing without it. An implementation that cannot commit those transitions
atomically fails `unsupported` rather than leaving the node terminal in one
dimension and live in another. Reconciliation after the transition applies
the instance completion rule above, so closing the final nonterminal node of
a running instance makes that instance `complete`; `complete` still carries
no success judgment because failed or otherwise unsuccessful closure counts
as closure. Instance `cancel` follows the pending-only rule above and never
moves already-created nodes to `cancelled`. Step state is scheduling evidence,
not goal judgment, mirroring the instance-state rule.

Instance listing is a query, so the workflow facade gains a `workflow.query`
slot (`query` 1.0.0; modes `["single","multi"]`; merge `tagged-union`; timeout
5,000 ms; onError `fail-open-with-provenance`), reflected in the slot table
above.

```ts
type WorkflowQueryInput =
| { op:"list-instances"; templateRef?:string; status?:("running"|"complete"|"cancelled")[];
    limit:number; cursor?:string };
```

`list-instances` yields `WorkflowInstance` items; `status` is a union filter,
`templateRef` restricts to one template lineage, and cursor pagination follows
the common per-source rules. All step command operations return the current
`WorkflowInstance` after reconciliation.

*Compat note — the reference implementation mapping:* in the bd backend,
formula pouring maps to `instantiate` with the existing variable machinery,
molecule roots map to instances, custom molecule step types map to
plugin-declared `<plugin-ns>:<name>` step types owned by the convoy domain
plugin, dependency inputs map to `StepInput` artifact edges, and bonding,
distillation, and squashing remain backend-internal enrichment behind the same
contract. Conformance must not parse or require bd formula files, and a
non-bd backend conforms by implementing the step model directly or by failing
`unsupported` on the operations it cannot honor.

*Rationale: the rejected arms were a convoy-specific domain slot family
composing `task` (clean separation, but fragments the facade family and
blocks on an unspecified composition envelope) and a molecule redesign onto
coordinate primitives (purest neutrality, but the largest migration risk and
a crash-window reconstruction problem). The ratified arm keeps the step model
tool-neutral by construction: the vocabulary is bro-owned and the first
backend mapping is one implementation detail.*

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
temporary directory without any incumbent backend's binary or database,
tracker network access, or inspection of backend-private files. The harness invokes the typed
slot API and compares semantic results, not output formatting. Audit vectors
use an implementation that fills both the exercised mutating slot and
`audit.query`; they must not inspect private journal files. Coordinate
capabilities are discovered through `capabilities`; other optional behavior is
probed only through documented inputs and must fail `unsupported` when absent.
Passing one facade's tests never substitutes for another's.

| facade | mandatory backend-neutral vectors |
| --- | --- |
| `task` | create/get/defaults; stale revision; same-actor and double-actor claim; release; close/reopen; idempotent retry; link direction; cycle rejection; ready exclusion; comments; delete making `get` miss; tagged multi-source provenance; external-ref dedup, scheme, and size validation; metadata namespacing, scalar, and size validation; close-result agreement, lossless reason, reopen clearing, and atomicity; ready filter/order/projection semantics; verified-claim conflict detail; attestation capture and caller-input rejection |
| `project` | fixed two-level tree, diamond dependency, blocked leaf; exact rollup counts; descendant deduplication; legacy cycle reporting; blocked/actionable partition |
| `coordinate` | truthful capabilities; one winner in competing acquire; lease acquire/reclaim idempotent replay; wrong-token heartbeat; wrong-owner release; release retry convergence; TTL validation; heartbeat non-revival after expiry; generation-time liveness capture and binding; reclaim before/after expiry; verifiably dead and unverifiable dead-owner reclaim; merge exclusion; merge-acquire idempotent replay and fencing stability; heartbeat idempotent replay; lease get/list across spaces with pagination, inactive generations, fencing token, and liveness metadata; compare-create winner/loser and idempotent replay; state mutation idempotent replay; state CAS; RFC 8785 input validation and state size bound; deletion events carrying dimension and key; delete versus stored JSON null; stale delete; revision non-reuse across delete/recreate; reserved-dimension public-write rejection; timer/human gates; terminal immutability; event names and payloads including deletion events |
| `workflow` | interpolation and escaping; validation failures; initial frontier; progressive diamond creation; dependency edges; exact idempotent retry; pending-only cancellation; instance status; undeclared step-type rejection; unknown input node/artifact rejection; required-input readiness blocking; step claim/done/fail transitions and ownership; list-instances filters and pagination |
| `memory` | exactly one write store; key upsert and CAS; substring recall; two-provider tagged fan-out with forced timeout; tombstone; read-only lesson provider; timeout distinct from empty |
| `audit` | scripted mutations visible in tail/history/provenance; source ordering; actor/object/action/transition fidelity; deletion preserving prior events; no failed mutation in transition history; multi-source provenance |

### Explicit bets

- Canonical machine CLI `bro <facade> <op> --json` is sufficient; human sugar can evolve.
- `blocked` is derived dependency state rather than a stored task status.
- A single-parent hierarchy is sufficient for v1; graph reads remain available for non-tree relations.
- Lessons may be read-only memory query providers while drill remains separate.
- Backend-scoped audit duties plus setup warnings are sufficient for v1; no universal cross-backend audit log is invented.
- Lazy reconciliation on workflow `status` and step commands, plus non-creating closure refresh on `cancel`, is sufficient for v1; no background-runner slot is invented.
- At-most-once coordination observer events are acceptable in coordinate 2.x because durable state is primary and observer failure is audit-visible.
- A named ten-year TTL is a more honest legacy non-expiring approximation than a token non-expiring lease class that would still need recovery policy.
- Verifiably dead-owner reclaim is sufficient for cross-process recovery in coordinate 2.x; no tokenless administrator override or revocable recovery-credential lifecycle is invented.
- Authoritative lease introspection plus explicit convergence/idempotency duties is sufficient for coordinate 2.x; coordinate does not pretend that separate commands are a distributed transaction.

## Verify

- `bro spec lint` accepts this document and the facade-architecture index remains valid.
- Every slot carries shape, semver, modes, timeout, and query merge/error policy.
- Each facade conformance suite passes without any specific backend binary, database, or tracker network access.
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
   facade-mediated mutations and checks; timer expiry or external host state
   changes may remain unobserved until `gate.check`. The slot architecture must
   either accept polling-derived events for v1 or add a provider-event contract.
3. **Project versus intelligence boundary.** The bd analysis maps cluster-10
   reads (search/query language, lint, stale, duplicate finding) to `project`,
   while its own notes describe `project` as tree/rollup/graph/blocked analysis.
   This spec implements the explicit structural note and does not invent an
   intelligence contract. The facade family must decide whether those reads are
   mandatory `project` operations, optional capabilities, or a separate
   intelligence/search facade before conformance can cover them.
