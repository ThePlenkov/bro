---
template: brotocol/spec@2
id: BRO-67
title: Hook event slots
status: draft
area: facade-arch
owns:
  - specs/facade-arch/BRO-67-hooks-event-slots.spec.md
beads: []
aliases: []
---

## Problem

Internal lifecycle hooks must use the same slot machinery as every other
capability: no separate registry, no runtime discovery, and no numeric
priority soup. Hooks are nevertheless not ordinary fan-out queries. They can
veto an operation, rewrite an event payload, or merely observe it, and those
capabilities require distinct ordering, failure, and reentrancy rules. This
spec defines the event-slot contract, dispatch pipeline, setup-time ordering
algorithm, recursion boundary, and initial core event catalog.

The hook bus is bootstrap-core machinery, but hook implementations are
plugins. `bro setup` must resolve implementations and ordering into
`bro.lock`; runtime must read that ordered table only.

## Design

### Event slot contract

```ts
export interface EventSlotContract {
  shape: "event";
  id: string;
  semver: string;
  supportedModes: ("single" | "multi")[];
  phases: ("validate" | "transform" | "observe")[];
  maxReentrancyDepth: 0 | 1;
  timeoutMs: number;
}
```

`phases` is the closed set of phases the event supports. An implementation
binding declares a subset and supplies one handler per declared phase; it must
not declare a phase absent from the contract. A contract may declare only
`supportedModes: ["single"]` when fan-out is semantically invalid. Mode
selection remains operator config subject to `supportedModes`.

Payloads are JSON values only: objects, arrays, strings, numbers, booleans,
and null. They must not contain functions, class instances, binary objects,
streams, process references, or unbounded output. Canonical payload size is at
most 65,536 bytes; larger data must be represented by an artifact reference.
Canonical JSON means UTF-8 JSON without insignificant whitespace, with object
keys in lexicographic order by UTF-16 code unit and numbers serialized by
`JSON.stringify`.

### Invocation context and results

```ts
type JsonValue =
| string | number | boolean | null |
| JsonValue[] |
| { [key: string]: JsonValue };

interface HookContext {
  eventId: string;
  slotId: string;
  phase: "validate" | "transform" | "observe";
  depth: 0 | 1;
  emittedBy?: { pluginId: string; eventId: string }; // absent at depth 0
  occurredAt: string;                                // RFC 3339
  repoStateHash: string;        // deterministic hash of worktree state, owned by bootstrap-core
  payload: JsonValue;                                // deep-frozen
  emit?(event: { slotId: string; payload: JsonValue }): void;
}
```

`eventId` is a lowercase RFC 4122 version-4 UUID assigned by the bus when the
event is accepted. The bus must deep-freeze the payload and must not allow
mutation of envelope fields. Handlers express mutation only through transform
results. `emit` is the only event-emission capability and is present only for
transform and observe handlers. Validate handlers receive no `emit`.
`repoStateHash` is computed by bootstrap-core as the SHA-256 of the
canonical concatenation of the HEAD commit id and, for every dirty path in
UTF-8 byte order, `<path>\0<entry>\0` — content-sensitive for the encoded
parent-worktree object set, not just path-sensitive: editing an already-dirty
regular file changes the hash, so an attention cache can never reuse a
decision when encoded repository content differs. Hashing cost is bounded by
the dirty-file set, which is small in
agent worktrees; untracked files count as dirty. The path is the exact
NUL-framed porcelain path payload, including the trailing slash git emits
for an untracked embedded-repository directory. Entry encoding is
type-specific:

- regular file — the lowercase hex SHA-256 of the exact file bytes;
- tracked deletion — the literal ASCII marker `deleted`;
- symlink — the ASCII prefix `symlink:` followed by the lowercase hex
  SHA-256 of the exact link-target bytes, read without following the link;
- gitlink — the ASCII prefix `gitlink:` followed by the lowercase hex
  SHA-256 of the lowercase ASCII commit-oid bytes for the commit currently
  checked out at that nested repository boundary. An untracked embedded
  repository uses this same boundary encoding. The parent hashes the
  gitlink object identity, not recursive nested-worktree content: the entry
  changes when the nested checkout's commit oid changes.

A bare blob digest is always 64 lowercase hex characters. `deleted` is not
hex, and both typed prefixes contain the non-hex ASCII colon, so deletion,
blob, symlink, and gitlink entries cannot collide with one another. Dirty
entries outside these types fail loudly rather than inventing bytes. The
hash is deterministic per identical worktree state and exists so attention
caches (BRO-68) key decisions to repository reality rather than to time.

```ts
type AttentionCandidate = {
  messageId: string;                 // stable per logical message, not per emission
  severity: "info" | "warn" | "urgent";  // emitter-declared, closed set (BRO-68)
  text: string;                      // canonical-size bounded
};

type ValidateResult =
| void |
| { decision: "allow"; attention?: AttentionCandidate[] } |
| { decision: "veto"; code: string; message: string; details?: JsonValue };

type TransformResult = void | { payload: JsonValue; attention?: AttentionCandidate[] };
type ObserveResult = void | { attention?: AttentionCandidate[] };
type HookHandler<R> = (context: HookContext) => R | Promise<R>;
```

Validate handlers must not mutate the payload or perform externally visible
side effects. Because v1 has no operating-system sandbox, the side-effect ban
is a conformance contract; immutable payload and no-emission are structural.
Observe results are ignored.

### Attention classification — the blocking/advisory boundary

Every attention candidate is classified by the **event type**, never by the
emitting plugin: the hook event catalog (below) declares
`attention: "blocking" | "advisory"` per catalog event as a required field.
Candidates produced while handling a blocking-class event are blocking;
all others are advisory. A plugin cannot elevate its own output to
blocking, and a plugin cannot demote a blocking-class event's candidates —
the class is catalog law, owned here, and consumed by BRO-68's attention
mechanisms: blocking candidates pass every attention mechanism
unconditionally, advisory candidates are ordered and capped.

Attention candidates are inputs to the attention system, not output to the
agent: what the agent finally sees is decided by BRO-68's mechanism
(static priority table in v1), and the shadow log records the decision
inputs `(eventType, repoStateHash, candidateIds)` per BRO-68.

### Dispatch pipeline

Phases execute in exactly this order when supported and filled: `validate`,
`transform`, `observe`. Handlers within a phase execute sequentially in the
locked order. There is no parallel dispatch in v1. With no active handler in
any phase, dispatch completes successfully with the original payload; this is
the zero-plugin safe-mode path, and it is a designed default, not a failure:
an empty phase means no operator chose to fill it, and the zero-plugin boot
invariant (BRO-62) requires the system to be fully operational in exactly
this state. Absence of a handler must never be conflated with failure of a
handler: a registered validate or transform handler that errors or times out
fails closed (the operation is refused) — fail-open is limited to observe,
as the failure section below specifies.

Validation runs against the original payload. The first veto stops validation,
skips transform and observe, and completes the event as `vetoed` with plugin
id, code, and message. For a pre-operation event, veto cancels the operation.
Post-operation events must not expose validate unless their catalog entry
defines a meaning for that late veto.

Transform handlers form a pipeline: each complete replacement becomes the next
handler's input. The bus must validate every replacement as a JSON value
within the size limit. For a core catalog event it must also validate against
the catalog payload contract before accepting the replacement. A missing
required field, wrong field type, or oversized payload is a transform failure.
Transformations must preserve entity identity fields (`session.id`,
`command.id`, `gate.id`, and `sessionId` when present); changing one is a
transform failure. The final payload is delivered to observe and returned as
the event result.
For a pre-operation event, the emitting core subsystem must use the final
transformed payload as the operation input, and transform failure prevents the
operation. For a post-operation event, transformation changes only the
downstream event representation; it never rewrites the completed fact. The
terminal event status is exactly one of `completed`, `vetoed`, or `failed`.

Observe runs only after the payload is final. Observe handlers cannot veto or
replace the payload and cannot change the event outcome. Audit, telemetry,
mirroring, and other side effects belong here.

### Ordering at setup time

Ordering law lives in operator config. Plugin manifests may state implemented
slots and phases, but must not declare `before`, `after`, priority,
exclusivity, or self-positioning facts for hooks. Config may use aliases as
defined by BRO-65; setup expands them, and the locked table contains qualified
plugin and slot ids.

```ts
export default defineConfig({
  slots: {
    "@broject/event.command.pre": {
      mode: "multi",
      active: [
        "@broject/alpha-hooks",
        "@broject/beta-hooks",
        "@broject/gamma-hooks"
      ],
      order: {
        transform: {
          before: { "@broject/beta-hooks": ["@broject/alpha-hooks"] },
          after: { "@broject/gamma-hooks": ["@broject/beta-hooks"] }
        }
      }
    }
  }
});
```

`before[X] = [Y...]` means X executes before every Y and normalizes to edge
`X -> Y`. `after[X] = [Y...]` means X executes after every Y and normalizes
to edge `Y -> X`. Every plugin named in `order` must be in `active`;
otherwise setup fails with `hook.order_unknown_plugin`. If a named binding
does not implement `transform`, setup fails with
`hook.order_phase_not_implemented`; dead hints are never ignored silently. An
`order` key other than `transform` fails setup with `hook.order_unknown_phase`.

Setup constructs one directed graph per event slot for the transform phase.
Vertices are active bindings implementing transform. The `active` array does
not create graph edges; it is the deterministic tie-break key. The sort is:

1. Start with all zero-indegree vertices ordered by first appearance in
   `active`.
2. Repeatedly remove the earliest frontier vertex and append it to the result.
3. Add newly zero-indegree vertices and keep the whole frontier sorted by
   `active` position.
4. If vertices remain when the frontier empties, fail setup with
   `hook.order_cycle`, listing remaining plugin ids and one concrete cycle
   extracted from the remaining subgraph.
5. Write the transform order plus validate/observe orders into `bro.lock`.
   Validate and observe orders are `active` filtered to bindings implementing
   the respective phase.

Validate and observe do not consume before/after hints in v1. Runtime never
sorts, repairs ordering, reads hints, or re-expands aliases.

### Reentrancy and emitted events

A handler may request emission only through `emit`. The bus must never invoke
the emitted event synchronously inside the calling handler. When a depth-0
handler emits, the bus appends the event to a FIFO queue with depth 1 and
causal provenance naming the emitting handler and parent event. When a
depth-1 handler emits, the request is rejected without enqueueing because the
child would have depth 2. The rejection is journaled as
`hook.reentrancy_depth_exceeded` with plugin id, parent event id, and target
slot id; it does not retroactively fail the parent event.

Depth 0 means emitted by core or a host adapter outside hook execution. Depth
1 means emitted by a hook while handling a depth-0 event. Hook emission creates
a signal event only; it never itself executes a command, gate action, or other
facade operation. A queued child is an independent occurrence: its veto,
transform result, or failure never mutates the parent event or operation.
Causality is audit provenance, not dataflow.

`maxReentrancyDepth` is slot admission control: `0` accepts only depth-0
events; `1` accepts depth 0 and depth 1. An event whose depth exceeds the
slot's cap is not dispatched and is journaled as `hook.event_depth_rejected`.
An emission targeting a slot absent from the locked slot table is rejected as
`hook.event_unknown_slot`. An emission over the payload size limit is rejected
as `hook.payload_too_large`; an emission to a core catalog slot that violates
that slot's payload contract is rejected as `hook.payload_invalid`. Admission
checks run in the order unknown slot, depth, size, then core payload contract;
only the first rejection is reported. The queue must drain in FIFO order after
the current dispatch completes and before control returns to the emitting core
subsystem. Depth 2 never exists in a conforming runtime.

The bus must not expose direct hook references, synchronous dispatch, or any
nested-dispatch bypass. Recursion protection is structural, not a convention.

### Timeout, failure, and provenance

`timeoutMs` applies to each individual handler invocation. A thrown exception,
rejected promise, malformed result, or timeout is a hook failure. Failure
policy is phase-specific:

- validate failure or timeout is a veto with code `hook.validate_error`;
- transform failure or timeout aborts the event as `hook.transform_error`;
  observe is skipped and no partial transform is used;
- observe failure or timeout is journaled as `hook.observe_error`, does not
  change the event outcome, and does not prevent remaining observe handlers.

The local event journal must record every invoked handler outcome with event
id, slot id, phase, plugin id, depth, start/finish timestamps, duration,
outcome, and error or veto code. Each event occurrence record must carry the
SHA-256 of the canonical original payload. An event that completes with a final
payload also carries the final payload hash; vetoed and aborted events omit it.
Locked handlers skipped because of a veto or transform abort must be recorded
as `skipped` with the triggering event id and reason; fan-out must never
disappear silently. For every accepted transform
the journal must record SHA-256 of the canonical input and replacement
payload. Validate and transform failure must never become silent success.
Fail-open behavior is limited to observe.

### Event catalog v1

The core catalog uses the `@broject` namespace required for everything
shipping in bro itself. Each id is both event name and canonical slot id.

| slot id | phases | depth cap | attention | payload contract | veto effect |
| --- | --- | ---: | --- | --- | --- |
| `@broject/event.session.start` | validate, transform, observe | 0 | blocking | `{ session: { id, host }, invocation: { argv, cwd, repoPath? }, extensions? }` | session initialization is refused |
| `@broject/event.session.end` | observe | 0 | advisory | `{ session: { id }, reason: "completed" \|"failed" \|"aborted", exitCode?, extensions? }` | none |
| `@broject/event.command.pre` | validate, transform, observe | 0 | blocking | `{ command: { id, name, argv, cwd }, sessionId?, extensions? }` | command is not executed |
| `@broject/event.command.post` | transform, observe | 0 | advisory | `{ command: { id, name, argv, cwd }, sessionId?, result: { exitCode, durationMs }, error?: { code, message }, extensions? }` | none |
| `@broject/event.gate.pre` | validate, transform, observe | 0 | blocking | `{ gate: { id, kind, action, target? }, sessionId?, extensions? }` | gate action is not attempted |
| `@broject/event.gate.post` | observe | 0 | advisory | `{ gate: { id, kind, action, target? }, sessionId?, result: { decision: "pass" \|"fail" \|"blocked", reasons: string[] }, durationMs, extensions? }` | none |

The v1 classification rule: validate-capable events are blocking-class —
their handlers can stop the agent's work, so their candidates are exactly
the messages the attention system must never lose; post/observe-only events
are advisory. New catalog events declare their class explicitly; the rule
above is the default reasoning, not a derivable mechanical test.

Scalar fields are strings unless numeric type is explicit; `exitCode` is an
integer and `durationMs` is a non-negative number. `argv` and `reasons` are
string arrays. Optional fields marked `?` are absent rather than null when
unknown. `extensions` is an object whose keys are fully qualified plugin ids
(`@<namespace>/<name>`) and whose values are JSON values. `host` is the fully
qualified host adapter id. `cwd` and `repoPath` are absolute paths.
`command.name` is the canonical bro command name and `command.argv` contains
the arguments after it; session `invocation.argv` is the full process argument
vector. `command.id` correlates its pre/post pair and is unique within the
session; `gate.id` does the same for gate events. Core may add fields in a
minor contract revision only when old payloads remain valid; removal or type
change is major.

All v1 core entries have depth cap 0 because they are lifecycle facts about
core-controlled sessions, commands, and gates; hooks must not forge them as
depth-1 children. Depth-1 admission exists for extension event slots whose
facades deliberately define hook-emitted signals. Post events omit validate
because a completed fact cannot be vetoed. Additional lifecycle events require
a versioned catalog amendment naming slot id, phases, depth cap, payload,
veto effect, and emitting core subsystem.

### Explicit bets

- Validate/transform fail closed and observe fails open; the sources do not
  fix per-phase error policy.
- Ordering hints use the `order.transform` config shape, and `active` order is
  the topological tie-break rather than a hard edge source.
- `maxReentrancyDepth` means admission control over causal queued-event depth.
- Core lifecycle facts have depth cap 0; depth-1 is for extension signals.
- Validate has no `emit`; transform and observe may emit queued signals.
- Entity identity fields are immutable across transform; operation arguments
  and extension data are the intended mutable surface.
- The v1 payload ceiling is 64 KiB of canonical JSON.
- Sequential dispatch is required because deterministic transformation and
  audit reconstruction matter more than hook latency.

## Open points

1. **Active-list ordering semantics.** The vision requires ordering from the
   config active list plus before/after hints, but does not say whether active
   order is a hard constraint or the deterministic tie-break used here. If it
   is hard, before/after hints need a different conflict model.
2. **Reentrancy semantics.** The vision combines queued emission, a hard depth
   cap of 1, and per-slot `maxReentrancyDepth: 0 | 1` without defining causal
   versus stack depth or whether a child may affect its parent. This spec
   chooses causal depth and independent child events; the parent architecture
   should confirm that interpretation.
3. **Payload-schema carriage.** `EventSlotContract` has no schema or validator
   field, so the generic bus cannot know how to validate extension-event
   payloads. This spec requires catalog validation only for the hard-coded core
   catalog and JSON/size validation elsewhere; whether schema references belong
   in the contract, facade registration, or BRO-63's binding metadata must be
   decided before schema validation for third-party event slots is
   implementable.

## Verify

- `bro spec lint` accepts this document.
- Repeated setup runs produce byte-identical locked hook phase tables for the
  same config and plugin set.
- A transform ordering cycle fails setup with `hook.order_cycle`; unknown or
  non-transform hint targets fail with their named diagnostics.
- Runtime executes validate, transform, then observe, and a transform
  replacement is visible only to later transform handlers and observe.
- A pre-operation command executes with the final transformed payload unless
  vetoed; a post-operation transform cannot rewrite the completed fact.
- A hook emission to a depth-1-capable test slot is queued with causal
  provenance and never synchronously invokes another hook.
- A depth-1 emission request is rejected and journaled as
  `hook.reentrancy_depth_exceeded`; no depth-2 event exists.
- Validate failure vetoes, transform failure aborts without partial payload,
  and observe failure is journaled while remaining observe handlers run.
- Journal rows contain the required outcome provenance, and every accepted
  transform has input/output canonical payload hashes.
