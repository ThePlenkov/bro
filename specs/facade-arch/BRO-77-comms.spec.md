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
(`bro notify`, `bro msg`, `bro bus`, `bro sinks`) are permanent aliases
over these ops per BRO-4 — every existing script,
hook, and skill keeps working. Alias registration uses `aliasOf` pointing at
the canonical grouped spelling; no spelling carries `flatDeprecated` unless
BRO-4 retires that individual flat leaf spelling by per-name decision, never
a bulk retirement.

| slot | contract |
| --- | --- |
| `comms.mailbox` | `command` 1.0.0; modes `["single"]`; timeout 5,000 ms |
| `comms.mailbox.query` | `query` 1.0.0; modes `["single","multi"]`; merge `tagged-union`; timeout 5,000 ms; onError `fail-open-with-provenance` |
| `comms.message` | `command` 1.0.0; modes `["single"]`; timeout 10,000 ms |
| `comms.bus` | `command` 1.0.0; modes `["single"]`; timeout 5,000 ms |
| `comms.sinks` | `query` 1.0.0; modes `["single","multi"]`; merge `tagged-union`; timeout 5,000 ms; onError `fail-open-with-provenance` |
| `comms.sinks.probe` | `command` 1.0.0; modes `["single"]`; timeout 10,000 ms |

Every comms slot is command- or query-shaped, so per BRO-66 an `untrusted`
implementation is the minimum fillable tier; a `distilled` implementation
may never fill any comms slot until human review lifts its quarantine.
Because mailbox and message content lands inside agent context, operator
config may raise the minimum tier for `comms.mailbox`, `comms.message`, and
`comms.bus` above `untrusted` — tightening is always legitimate, loosening
below the BRO-66 floor never is. The BRO-66 tier gate is the enforcement
point: setup applies it while resolving these slots, before any
implementation code executes. An unapproved `distilled` artifact follows
the BRO-66 quarantine path rather than failing setup: the artifact is
recorded quarantined with `trust.distilled_quarantined`, and the slot is
left empty or filled by the next eligible implementation. A slot whose
resolved implementation sits below the operator-legislated minimum tier,
or is otherwise forbidden for the slot, fails setup with
`trust.tier_denied` rather than degrading to a weaker implementation.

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
// `{ broadcast: true }` is facade-surface input only; the facade expands it
// via the session facade and the implementation always sees a concrete SessionRef.
type MailboxTarget = SessionRef | { broadcast: true };
type MailboxCommandInput =
  | { op: "write"; session: MailboxTarget; body: string; priority?: MailPriority; actor: Actor; idempotencyKey: string }
  | { op: "drain"; session: SessionRef; actor: Actor }
  | { op: "release"; id: ID; actor: Actor }
  | { op: "drop"; id: ID; actor: Actor; reason?: string };
type MailboxQueryInput =
  | { op: "list"; session: SessionRef; actor: Actor };
```

The mailbox is a per-session injection queue. Draining is performed by the
owning session's hook machinery (the postTool probe in current deployments);
the writer and the drainer are different trust domains and the contract keeps
them so.

Identity and authorization law, enforced by the facade on every operation:

- The `actor` on every mailbox operation is the authenticated principal
  context established by the invoking host under the BRO-71 invocation
  envelope, never a self-asserted caller claim. The implementation derives
  `writer` and `writerTier` from that context — the writer's tier is
  assigned by the host's authenticated principal-to-tier mapping, which is
  BRO-66's origin tier for plugin-originated actors and the operator-tier
  fact for human and system actors. An input whose only identity evidence
  is a caller-supplied field is rejected `invalid.provenance`; `writerTier`
  in the stored record is always server-derived, copied at write time, and
  never re-read from the caller.
- `drain` and `list` are ownership-bound: only the owning session's own
  actor or an actor of `kind:"human"` may drain or list a session's
  mailbox. Any other actor fails `access.denied` and reads nothing — an
  unauthorized caller must not be able to read or consume another session's
  mail.
- `drop` is bound to the item's writer, the owning session's actor, or an
  actor of `kind:"human"`; any other actor fails `access.denied` and the
  item is unchanged.
- A broadcast write — the compatibility-shim form `bro notify` without
  `--to` — is fan-out at write time, and the fan-out is facade composition, not
  implementation behavior: the facade resolves the active session set
  through the session facade (never by reading session-ledger files
  directly) and invokes the mailbox implementation once per resolved
  session with a concrete `SessionRef` target. The implementation itself
  never calls the session facade — implementations are leaf slots, and a
  slot input always carries a concrete target. Each invocation stores one
  independent `MailItem` with its own drain state, so the drain-once rule
  holds per session, and a session that does not exist at write time
  receives nothing. A write to a single session returns the stored
  `MailItem`; a broadcast write returns `{ items: MailItem[] }` — one
  entry per resolved recipient, possibly empty when no session is active,
  sorted by UTF-8 byte order of item `id` — so the result covers zero or
  more recipients without shape mismatch.

Admission law, enforced by the facade at write time against BRO-66 tiers:

- Mailbox bodies are bounded input: `body` is at most 16,384 bytes
  (16 KiB) of UTF-8. A write whose body exceeds the limit fails
  `invalid.too_large` and stores nothing — the check runs before any
  persistence or delivery. The same bound applies to message bodies,
  since a message is a mailbox write with a reply channel.
- `blocking` priority may be written only by `core` or `verified` tier actors;
  blocking items bypass every attention mechanism (BRO-62 invariant 7) and
  therefore must never be forgeable by untrusted writers.
- `normal` and `low` may be written by any tier, but items written by
  `untrusted` or `distilled` tier writers are stored **quarantined**
  (`quarantined: true`): they are visible in `list` with the quarantine flag,
  are never returned by `drain`, and become drainable only after an explicit
  `release`. Release is a human act, always: the releasing actor must be
  `actor.kind:"human"` for every quarantined item, whatever tier wrote
  it; any other actor fails `trust.tier_denied` and the item stays
  quarantined. The owning session's own actor may never release, because
  quarantined bodies are visible in `list` — a release power inside the
  same trust domain that reads the payload would let one injection talk
  its victim into laundering the payload into context. Items written by
  `distilled` tier writers additionally mirror the distilled-artifact
  quarantine of BRO-62 invariant 4 exactly: they remain quarantined until
  human review, and no session-side automation can launder distilled
  content into context.
  Release records `releasedBy`/`releasedAt`, is idempotent for an already
  released item, and never applies to a drained or dropped item
  (`conflict.state`).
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
final `MessageRecord`; the default is fire-and-record. The wait is bounded
by the slot: the projection's `maxTimeoutMs` caps `timeoutMs`, and setup
must configure `maxTimeoutMs` no larger than the `comms.message` slot
deadline (10,000 ms), because BRO-63 aborts the invocation at that
deadline. A caller-supplied `timeoutMs` above the cap is clamped, never an
error; when the wait budget expires without an answer, `send` returns the
record in its current state — the timeout is a normal outcome of the wait,
not a slot overrun. Delivery onto the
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
  id: ID; topic: string; kind: string;
  key?: string; cause?: string; ref?: string;
  payload: unknown;
  publisher: Actor; at: string;
};
```

The bus is machine-local, topic-keyed, at-most-once pub/sub with a bounded
retained log. Topics are opaque strings sorted by UTF-8 byte order wherever
the contract enumerates them. `subscribe` is a read of the retained log since
a cursor, not a streaming registration — streaming is the host adapter's
transport concern. The cursor is an opaque token encoding the broker run
generation and sequence (`{gen, seq}` per BRO-5): a cursor whose
generation is not the current run's, or whose sequence has aged out of
the retained log, is a gap — `subscribe` fails it loudly with
`conflict.cursor` and provenance rather than silently resuming into a
different sequence or skipping events. Every event carries the BRO-5
envelope fields — `kind`, plus optional `key`, `cause`, and `ref` — so
existing subscribers keep their filtering and replay semantics; dropping
them would be a wire break, not a simplification. Delivery provenance
(`publisher`) is mandatory on every event; anonymous publication is
rejected with `invalid.provenance`.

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
  target: string;                // credential-free URL or secret reference (see below)
  topics: string[];              // hook event or bus topics projected
  enabled: boolean;
};
type SinkQueryInput =
  | { op: "list" };
type SinkProbeInput =
  | { op: "test"; name: string; actor: Actor; idempotencyKey: string };
```

Sinks are observe-phase projections: hook events and bus events flow outward
to webhooks, never inward. Config legislates the sink set (BRO-62 invariant
3); plugins may declare offered sink kinds as facts but may not enable
themselves.

Target secrecy is structural, not redaction-after-the-fact. A literal
`target` URL must carry no secret material in any component — userinfo,
path, query, or fragment — and setup rejects a literal target that does
(`invalid.target`). Any target that embeds credentials, or whose endpoint
is itself secret, is configured as a secret-source reference of the form
`env:<VAR>` (the existing `urlEnv` mechanism): the lockfile, config echo,
`list` output, and audit records only ever carry the reference, and the
implementation resolves the reference against the host secret environment
at delivery time. `list` therefore renders a literal target verbatim — it
is credential-free by construction — and a secret-referenced target as the
reference itself, never the resolved value; no code path returns a resolved
webhook URL to a caller.

`list` yields `SinkDecl` items per source implementation. `test` is not a
query operation: it sends an outbound probe event, a side effect no read
surface may expose, so it lives on the `comms.sinks.probe` command slot
(BRO-73 projects query slots as read endpoints and MCP tools — a probe must
never ride that projection). The probe is marked `probe: true`, carries
full provenance, returns the transport outcome, and mutates nothing in bro.

Both delivery and probes validate the destination against SSRF policy:
schemes are restricted to `http` and `https`; after DNS resolution the
implementation rejects loopback, private, and link-local address targets
unless the operator explicitly legislates that destination in config; the
connection is pinned to the validated address — the implementation
connects to the address it validated rather than re-resolving at connect
time, so a DNS rebinding between validation and connection cannot
redirect the request; redirects are followed at most three times and
every redirect target is validated and pinned against the same policy
before the request is issued.
Sink delivery failure is reported in diagnostics and audit, never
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
  sinks: { implementations: string[]; probeImplementation: string; declared: SinkDecl[] };
}
```

Keys within the projection are fixed; `declared` is unique by `name` and
sorted in UTF-8 byte order. `quarantineTiers` defaults to
`["untrusted","distilled"]` and those two tiers are a mandatory floor at
every config level: project or global config may only add tiers to the set,
never remove `untrusted` or `distilled` — tightening admission is always
legitimate, loosening it is never legitimate at any level, because
unfloored writes would become drainable without release. Runtime verifies the implementation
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
- Implementations requiring a specific session-ledger or file layout; storage
  backends, files, and sockets are implementation details.
- Silent downgrade of quarantined items, including "helpful" draining with a
  warning. Quarantine release is an explicit act with an actor.

## Verify

- [ ] `bro comms notify --json` round-trips through `comms.mailbox` and the
  drained output carries `writer` + `writerTier` for every item.
- [ ] A write from an `untrusted` tier actor lands quarantined: present in
  `list` with `quarantined: true`, absent from `drain`, drainable after an
  explicit `release` by `actor.kind:"human"` only; release by any other
  actor — including the owning session's own actor — fails
  `trust.tier_denied` and changes nothing. A write from a `distilled`
  tier actor is likewise drainable only after release by
  `actor.kind:"human"`.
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
- [ ] `bro comms sinks list` never emits a resolved secret target:
  credential-free literal targets render verbatim, secret-referenced targets
  render as their `env:<VAR>` reference; a literal target carrying
  credentials in any component fails setup with `invalid.target`. `test`
  probes are dispatched through the `comms.sinks.probe` command slot — never
  through the query projection — carry `probe: true` and full provenance,
  and a probe to a loopback, private, or link-local resolved address is
  refused unless the operator explicitly allowlisted it.
- [ ] A broadcast write fans out to one independent `MailItem` per active
  session at write time; each session drains its copy exactly once.
- [ ] `bro comms msg --wait` with `timeoutMs` above the locked
  `maxTimeoutMs` is clamped, and the wait returns the record in its
  then-current state rather than overrunning the 10-second slot deadline.
- [ ] `drain`/`list`/`drop` by an actor that is neither the owning session
  nor a human fail `access.denied`; `writerTier` on a stored item is
  server-derived even when the caller supplies a conflicting claim.
- [ ] The lockfile key `bro-77.comms` validates against schema
  `bro-77.comms.v1`; a hand-edited implementation hash fails runtime
  verification and refuses mailbox writes.
- [ ] Flat spellings (`bro notify`, `bro msg`, `bro bus`, `bro sinks`) resolve
  through `aliasOf` with identical stdout; while permanent aliases they emit no
  deprecation diagnostic. If BRO-4 later retires an individual spelling with
  `flatDeprecated`, that spelling alone warns on stderr.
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
