---
template: brotocol/spec@2
id: BRO-77
title: bro comms facade
status: draft
area: facade-arch
owns:
  - specs/facade-arch/BRO-77-comms.spec.md
beads: []
aliases: []
---

## Problem

bro agents live in sessions that must be reachable: a watchdog wants to nudge a
worker, an orchestrator wants to redirect a stuck session, a hook wants to drop
a fact into the next context drain, an operator wants outbound events mirrored
to a webhook. Today those needs are met by `bro comms notify` (mailbox write),
`bro comms msg` (session-directed message), `bro comms bus` (local event
broker), and `bro comms sinks` (outbound webhook inspection/probe) — all
implemented as direct file, ledger, and socket access inside shared command
logic. None of them answers the question that makes comms dangerous: **who is
allowed to inject text into an agent's context?**

A mailbox write is not a message; it is a prompt injection with a delivery
guarantee. An agent that drains its mailbox into context is executing whatever
the writer placed there. Silent injection — content entering an agent's context
with no provenance, no tier check, no record — is the exact failure mode this
facade exists to prevent. The comms facade therefore treats every write as a
trust-tiered, provenance-tagged injection attempt: delivery is easy, admission
is the contract.

Two boundaries keep the facade small. The local event bus is machine-local
pub/sub only: federation, peer identity, and cross-machine envelopes belong to
`mesh` (BRO-80), never to comms. Outbound sinks are observe-phase
projections of the hook event plane (BRO-67), not a write path: a sink can
never mutate bro state.

## Design

### Facade shape

`comms` is a facade-plugin. Implementations fill its slots; setup resolves
them into `bro.lock`; runtime reads the lockfile only. The canonical machine
surface is `bro comms <op> --json` with the BRO-71 invocation envelope
(`op` discriminator, `actor`, `idempotencyKey` on mutations). Flat spellings
(`bro notify`, `bro msg`, `bro bus`, `bro sinks`) are compatibility shims that
retire after one major cycle per ratified decision 4.

| slot | contract |
| --- | --- |
| `comms.mailbox` | `command` 1.0.0; modes `["single"]`; timeout 5,000 ms |
| `comms.mailbox.query` | `query` 1.0.0; modes `["single","multi"]`; merge `tagged-union`; timeout 5,000 ms; onError `fail-open-with-provenance` |
| `comms.message` | `command` 1.0.0; modes `["single"]`; timeout 10,000 ms |
| `comms.bus` | `command` 1.0.0; modes `["single"]`; timeout 5,000 ms |
| `comms.sinks` | `query` 1.0.0; modes `["single","multi"]`; merge `tagged-union`; timeout 5,000 ms; onError `fail-open-with-provenance` |

The bus broker itself (`bro comms bus serve`) is a host listener over the
`comms.bus` slot, not a separate registration system: it projects the locked
implementation onto a local socket exactly as BRO-73 projects slots onto HTTP.
`publish`/`subscribe`/`status` are the slot operations; `serve` is adapter
plumbing.

### Mailbox — trust-tiered injection

```ts
type SessionRef = { host?: string; sid: string };
type MailPriority = "blocking" | "normal" | "low";
type MailItem = {
  id: ID;
  session: SessionRef;
  priority: MailPriority;
  body: string;
  writer: Actor;                 // authenticated writer identity
  writerTier: TrustTier;         // tier at write time, copied into the record
  at: string;
  drainedAt?: string;
  quarantined: boolean;          // true while admission-quarantined
  releasedBy?: Actor;            // who released the quarantine, when released
  releasedAt?: string;
};
type MailboxCommandInput =
  | { op: "write"; session: SessionRef; body: string; priority?: MailPriority; actor: Actor; idempotencyKey: string }
  | { op: "drain"; session: SessionRef; actor: Actor }
  | { op: "release"; id: ID; actor: Actor }
  | { op: "drop"; id: ID; actor: Actor; reason?: string };
type MailboxQueryInput =
  | { op: "list"; session: SessionRef };
```

The mailbox is a per-session injection queue. Draining is performed by the
owning session's hook machinery (the postTool probe in current deployments);
the writer and the drainer are different trust domains and the contract keeps
them so.

Admission law, enforced by the facade at write time against BRO-66 tiers:

- `blocking` priority may be written only by `core` or `verified` tier actors;
  blocking items bypass every attention mechanism (BRO-62 invariant 7) and
  therefore must never be forgeable by untrusted writers.
- `normal` and `low` may be written by any tier, but items written by
  `untrusted` or `distilled` tier writers are stored **quarantined**
  (`quarantined: true`): they are visible in `list` with the quarantine flag,
  are never returned by `drain`, and become drainable only after an explicit
  `release`. Release is an operator or owning-session act per BRO-66: the
  actor must be `actor.kind:"human"` or the owning session's own actor; any
  other actor fails `trust.tier_denied` and the item stays quarantined.
  Release records `releasedBy`/`releasedAt`, is idempotent for an already
  released item, and never applies to a drained or dropped item
  (`conflict.state`). This mirrors the distilled-artifact quarantine of
  BRO-62 invariant 4.
- Every drained item carries `writer` and `writerTier` into the drain output.
  The draining hook must render provenance alongside the body. An item without
  provenance is a contract violation in the implementation, never a
  "system message" to be laundered into context.

`write` returns the stored `MailItem`; `drain` returns the items drained
and marks them `drainedAt` atomically — a second drain never re-delivers;
`drop` removes an undrained item and is idempotent. `list` is a query, never
a mutation: it yields the session's `MailItem` rows including quarantined
ones, sorted by UTF-8 byte order of `id`, so an operator can always see what
is being held back before deciding on release. Mailbox retention after
drain is backend business, never facade surface.

### Session-directed messages

```ts
type MessageTarget =
  | { kind: "session"; session: SessionRef }
  | { kind: "orchestrator" };
type MessageCommandInput =
  | { op: "send"; target: MessageTarget; body: string; wait?: boolean; timeoutMs?: number; actor: Actor; idempotencyKey: string }
  | { op: "status"; id: ID; actor: Actor };
type MessageRecord = {
  id: ID; target: MessageTarget; body: string; writer: Actor;
  state: "queued" | "delivered" | "answered" | "expired" | "failed";
  answer?: string; at: string;
};
```

`msg` is a directed, optionally synchronous turn at another session — the
current ledger-resolved `<host>:<sid>` targeting is one backend's resolution
mechanism, not the contract. Target resolution consumes the session facade
(gap spec); comms never reads the session ledger directly. `send` with
`wait: true` blocks up to `timeoutMs` for an `answered` state and returns the
final `MessageRecord`; the default is fire-and-record. Delivery onto the
target's context happens through the mailbox admission path above: a message
is a mailbox write with a reply channel, so identical trust-tier and
quarantine rules apply. There is no back door that bypasses mailbox admission
— an implementation that delivers into context without a `MailItem` record
violates the contract.

### Local event bus

```ts
type BusCommandInput =
  | { op: "publish"; topic: string; payload: unknown; actor: Actor; idempotencyKey: string }
  | { op: "subscribe"; topic: string; since?: string; limit: number }
  | { op: "status" };
type BusEvent = {
  id: ID; topic: string; payload: unknown;
  publisher: Actor; at: string;
};
```

The bus is machine-local, topic-keyed, at-most-once pub/sub with a bounded
retained log. Topics are opaque strings sorted by UTF-8 byte order wherever
the contract enumerates them. `subscribe` is a read of the retained log since
a cursor, not a streaming registration — streaming is the host adapter's
transport concern. Delivery provenance (`publisher`) is mandatory on every
event; anonymous publication is rejected with `invalid.provenance`.

The bus is not a federation plane. Cross-machine transport, peer identity,
and request envelopes belong to `mesh`. A bus implementation whose broker
accepts non-loopback connections violates the contract; if a mesh binding
wishes to mirror bus topics outward, that is a mesh implementation composing
the bus slot through the facade interface, never bus configuration.

### Outbound sinks

```ts
type SinkDecl = {
  name: string;                  // unique, UTF-8 sorted in projections
  kind: "webhook";               // v1
  target: string;                // URL; never echoed with credentials
  topics: string[];              // hook event or bus topics projected
  enabled: boolean;
};
type SinkQueryInput =
  | { op: "list" }
  | { op: "test"; name: string; actor: Actor };
```

Sinks are observe-phase projections: hook events and bus events flow outward
to webhooks, never inward. Config legislates the sink set (BRO-62 invariant
3); plugins may declare offered sink kinds as facts but may not enable
themselves. `list` yields `SinkDecl` items per source implementation with
secrets redacted (a target URL is rendered with userinfo stripped). `test`
sends a probe event marked `probe: true` with full provenance and returns the
transport outcome; it is the only write-like operation and mutates nothing in
bro. Sink delivery failure is reported in diagnostics and audit, never
retried into a blocking state, and never rolled back into the event plane.

### Lockfile projection

Setup writes the comms resolution at key `"bro-77.comms"` with schema
`"bro-77.comms.v1"`:

```ts
interface CommsProjection {
  schema: "bro-77.comms.v1";
  mailbox: { implementation: string; queryImplementations: string[]; quarantineTiers: TrustTier[] };
  message: { implementation: string; maxTimeoutMs: number };
  bus: { implementation: string; bind: "loopback"; retainedLogBytes: number };
  sinks: { implementations: string[]; declared: SinkDecl[] };
}
```

Keys within the projection are fixed; `declared` is unique by `name` and
sorted in UTF-8 byte order. `quarantineTiers` defaults to
`["untrusted","distilled"]` and may only be widened, never narrowed, by
project config — tightening admission is always legitimate, loosening it is
operator-law only at global trust level. Runtime verifies the implementation
hashes against the lockfile before accepting any mailbox write path; a
mismatch refuses service loudly rather than writing unverified injections.

### Forbidden

- Any write path into an agent's context that does not produce a
  provenance-tagged `MailItem` — no direct inbox-file appends in shared
  logic, no hook mutating another session's context files.
- Runtime discovery or rebinding of mailbox/bus/sink implementations.
- Bus brokers binding non-loopback interfaces; federation semantics of any
  kind inside comms.
- Sinks that mutate bro state, reply into events, or carry credentials in
  `list` output or audit records.
- Implementations requiring a specific session-ledger or file layout; bd,
  files, and sockets are backend details.
- Silent downgrade of quarantined items, including "helpful" draining with a
  warning. Quarantine release is an explicit act with an actor.

## Verify

- [ ] `bro comms notify --json` round-trips through `comms.mailbox` and the
  drained output carries `writer` + `writerTier` for every item.
- [ ] A write from an `untrusted` tier actor lands quarantined: present in
  `list` with `quarantined: true`, absent from `drain`, drainable after an
  explicit `release` by a human or owning-session actor only; release by any
  other actor fails `trust.tier_denied` and changes nothing.
- [ ] `blocking` priority from a non-`core`/`verified` writer fails with
  `invalid.priority` and writes nothing.
- [ ] `bro comms msg --wait` resolves targets through the session facade;
  comms integration tests can substitute a stub session backend without
  touching ledger files.
- [ ] Bus `publish` without publisher provenance fails with
  `invalid.provenance`; `subscribe` returns events in UTF-8 topic order with
  cursors.
- [ ] The bus broker refuses a non-loopback bind at startup with a loud
  error; no config key can widen it.
- [ ] `bro comms sinks list` redacts credentials from targets; `test` probes
  carry `probe: true` and full provenance.
- [ ] The lockfile key `bro-77.comms` validates against schema
  `bro-77.comms.v1`; a hand-edited implementation hash fails runtime
  verification and refuses mailbox writes.
- [ ] Flat spellings (`bro notify`, `bro msg`, `bro bus`, `bro sinks`) emit a
  deprecation diagnostic on stderr while producing identical stdout.
- [ ] CI boots core with zero comms plugins green; every comms command then
  fails with `unavailable` and provenance, never with a crash.

## Open points

- Whether mailbox writes need end-to-end authenticity (signed items) beyond
  tier admission once mesh-delivered messages exist — v1 trusts the local
  writer identity; cross-machine admission is a mesh composition question.
- Drain rendering format inside the hook (how provenance is inlined into
  context without burning tokens) — belongs to BRO-67 hook contract detail,
  but comms must not pre-empt it.
- Whether `msg --wait` is a long-poll against the session backend or a
  gate wait through `coordinate`; bet: coordinate gate, since waiting is
  already owned there.
- Retention and compaction policy for mailboxes and the bus retained log —
  backend administration, deliberately unspecified here, but a backend that
  drops undrained items silently violates the spirit of fail-loud.
- Sink kinds beyond `webhook` (OTLP, NATS) — deferred until the hooks event
  plane stabilizes; the `kind` union is deliberately closed in v1.
