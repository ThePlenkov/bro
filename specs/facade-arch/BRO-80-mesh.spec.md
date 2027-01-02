---
template: brotocol/spec@2
id: BRO-80
title: bro mesh facade
status: draft
area: facade-arch
owns:
  - specs/facade-arch/BRO-80-mesh.spec.md
beads: []
aliases: []
---

## Problem

bro instances must federate work across machines and repositories: one rig
posts a request, a sovereign peer pulls it, claims it, and reports done.
The existing `@broject/mesh` implementation already proves the shape —
`mesh://` peer identity, `mesh/1` request envelopes, read federation over
local, beads-remote, GitHub, Wasteland, and NATS bindings — but it is an
uncontracted plugin surface with its own command grammar, and BRO-73
ratified that coordination semantics (claim gates, waits, leases) belong to
`coordinate`, not to the transport. What is missing is the normative
boundary: mesh is the **federation transport and peer identity layer** that
`coordinate` (and nothing else) uses to propagate coordination semantics
across instances. Without that contract, every transport binding invents
its own envelope semantics, peers cannot interoperate across backends, and
trust posture of cross-machine input is undefined — the exact failure mode
invariant 4 of BRO-62 exists to prevent.

This spec owns the mesh facade contract: peer identity, envelope format,
transport binding slots, and the pull-based request lifecycle. It answers
taxonomy open question 10: mesh is everything about *moving* requests and
signals between sovereign bro instances; nothing about *deciding* them.

## Design

### Position in the architecture

`mesh` is a facade-plugin under BRO-62/BRO-63. Its consumers are:

- the `coordinate` facade (BRO-71), which uses mesh transport bindings to
  propagate claim, gate, and lease state across instances — the network is
  "coordinate with a non-local backend", and mesh is how that backend is
  reached;
- operators and agents posting point-to-point work requests
  (`bro mesh request`).

Mesh never interprets the payloads it carries for `coordinate`; it
guarantees delivery shape, provenance, and trust tiering, not semantics.
Conversely, `coordinate` never speaks to a transport directly — it consumes
mesh slots. A mesh implementation must never push control into a peer:
peers are sovereign, they *pull*. There is no remote-procedure invocation
of another instance's facades, no remote claim, no remote write into a
peer's trackers. Mesh moves envelopes; peers decide.

### Machine surface and slots

The canonical machine interface follows BRO-71:
`bro mesh <op> --json`; stdout is one JSON result envelope, diagnostics on
stderr. Flat/group spellings (`bro mesh pull`, `bro mesh inbox`) are
compatibility aliases retiring after one major cycle.

| slot | contract |
| --- | --- |
| `mesh.identity` | `query` 1.0.0; modes `["single"]`; timeout 2,000 ms |
| `mesh.peers` | `command` 1.0.0; modes `["single"]`; timeout 5,000 ms |
| `mesh.peers.query` | `query` 1.0.0; modes `["single"]`; timeout 2,000 ms |
| `mesh.transport` | `command` 1.0.0; modes `["multi"]`; timeout 15,000 ms; one implementation per transport binding, config-selected |
| `mesh.inbox` | `query` 1.0.0; modes `["single"]`; merge `tagged-union`; timeout 10,000 ms; onError `fail-open-with-provenance` |

`mesh.transport` is the only multi-mode command slot in the facade: several
transport bindings (local, beads-remote, github, nats) may be active at
once, and fan-out provenance per BRO-71 applies — which transports
accepted, refused, timed out, or skipped as unaddressed is always tagged.
Config legislates which bindings are active and which peers route over which
binding; a binding never decides its own activation (invariant 3). BRO-63
multi-command fan-out is invocation distribution, not permission to emit the
same payload on unrelated transports: for binding-addressed operations the
mesh facade stamps the locked target binding into the input before dispatch,
an implementation whose binding id does not match must skip without network
I/O, and skip outcomes never count as delivery, pull, or acknowledgement
success.

### Peer identity

A peer is identified by a `mesh://` URI. Identity is setup-time-resolved:
the peer table is part of mesh configuration validated at `bro setup` and
frozen into `bro.lock`; runtime never discovers peers.

```ts
type MeshPeerUri = `mesh://${string}`;   // mesh://<instance>@<host-hint>
type TrustTier = "core"|"verified"|"org"|"local"|"untrusted"|"distilled";
type MeshPeer = {
  uri: MeshPeerUri;
  displayName?: string;
  transports: string[];        // binding ids, UTF-8 byte-order sorted
  trustCeiling: TrustTier;     // config-legislated; never self-declared
  keyFingerprint?: string;     // optional pinned signing key
  envelopeVersions?: ("mesh/1"|"mesh/2")[];  // locked; absent means ["mesh/1"]
};
type MeshIdentity = {
  self: MeshPeerUri;
  instanceId: string;          // stable random id, created once at setup
  createdAt: string;
};
```

`mesh.identity` query ops: `{op:"me"}` returns `MeshIdentity`;
`{op:"resolve"; uri}` returns the `MeshPeer` row or `not_found`.
`mesh.peers` command ops: `peer.add`, `peer.remove` — v1 peer
table mutation is an operator act; non-interactive workers never add peers.
`mesh.peers.query` carries the read side: `{op:"peer.list"}` yields the
locked `MeshPeer` rows in UTF-8 byte order of `uri` and `{op:"peer.get"; uri}`
yields one row or `not_found`. Reads never mutate; the command slot carries
no read operations, per the BRO-71 command/query separation.
`trustCeiling` is law from operator config: a peer cannot raise its own
ceiling by any envelope content, and a self-declared trust field in an
envelope is ignored entirely. Setup must prove at least one authentication
path for every locked peer: either `keyFingerprint` is pinned or at least
one binding in that peer's `transports` declares `authenticatesPeer: true`.
A peer with neither is a setup error (`trust.peer_unauthenticated`), never
a runtime lower-trust fallback.

Trust-tier interaction per invariant 4: envelopes arriving from a peer are
treated as input at the peer's `trustCeiling` *or lower* only after ingress
has established authenticated peer provenance. Provenance is never the
advisory `from` field. A binding that declares peer authentication attests
the peer from the transport subscription, account, or session it received
the envelope over; otherwise ingress must verify `signature` against the
peer row's pinned `keyFingerprint`. When both forms exist they must agree.
A missing authentication path, a bad signature, or disagreement between the
attested peer and `from` fails loud as `unauthenticated.peer`,
`invalid.signature`, or `invalid.provenance` with binding provenance; the
envelope is never accepted as the claimed or higher-trust peer. Envelope
payloads are never executed, never interpreted as config, never fill
agent-hooks or core-hooks regardless of ceiling. Distilled-tier content
forwarded over mesh remains quarantined at the receiving instance until
human review.

### The mesh/2 request envelope — the versioned successor of mesh/1

mesh/1 (BRO-10, implemented in `packages/mesh`) is live on the wire today:
its envelope is `{v:"mesh/1", id, kind, thread, from, to, title, body, refs,
terms, evidence}` with kinds `request|claim|result|accept|reject`, and
BRO-10 itself mandates that anything richer must *bump the version* rather
than invent per-transport escapes. This facade therefore does not invent a
parallel envelope: it ratifies **mesh/2 as the versioned successor of
mesh/1**, preserving every mesh/1 field with its exact name, type, and
meaning; mesh/2 adds fields and one kind under its own exact schema. A
mesh/1 reader must reject the `mesh/2` version tag, never silently parse it
as mesh/1; a mesh/2 reader must accept mesh/1 envelopes under the ingress
rules below. The envelope is exact per version: unknown fields make the
envelope `invalid`; there is no extension namespace outside a version bump.

```ts
type MeshEnvelopeV1 = {
  v: "mesh/1";
  id: string;
  kind: "request"|"claim"|"result"|"accept"|"reject";
  thread: string;
  from: MeshPeerUri;
  to: MeshPeerUri;
  title: string;
  body: string;
  refs: MeshRef[];
  terms: { priority?: string; deadline?: string | null };
  evidence: MeshRef[];
};
type MeshEnvelope = {
  v: "mesh/2";
  id: string;                  // ULID/UUID assigned by originator
  kind: "request"|"claim"|"result"|"accept"|"reject"|"signal";
  thread: string;              // the request id; lifecycle messages share it
  from: MeshPeerUri;           // advisory display field — provenance is the
                               // authenticated binding/signature, never this value
  to: MeshPeerUri;             // non-empty; never a broadcast
  title: string;
  body: string;
  refs: MeshRef[];             // {kind:"bead"|"url"|"pr"; ref:string}
  terms: { priority?: string; deadline?: string | null };
  evidence: MeshRef[];
  // --- mesh/2 additions below; all absent in mesh/1 ---
  idempotencyKey: string;
  sentAt: string;              // RFC 3339
  replyTo?: string;            // causal predecessor envelope id; required for
                               // mesh/2 claim/result/accept/reject
  signal?: { name: string; detail?: Record<string,unknown> };
                               // required exactly when kind is "signal"
  coordinate?: unknown;        // opaque coordinate-owned payload; mesh never
                               // interprets it
  signature?: string;          // over RFC 8785 canonical JSON minus this field
};
type MeshWireEnvelope = MeshEnvelopeV1 | MeshEnvelope;
type MeshRef = { kind: "bead"|"url"|"pr"; ref: string };
```

Envelope ordering wherever lists are produced (inbox, outbox, peer lists)
is UTF-8 byte order of envelope `id` — never arrival order, which is
transport-dependent and unobservable. That list ordering is deterministic
presentation only; it is not causal application order. In mesh/2, `claim`,
`result`, `accept`, and `reject` must set `replyTo` to their immediate
causal predecessor (`claim`→`request`, `result`→`claim`, verdict→`result`)
in the same thread. A consumer applies a lifecycle envelope only after its
predecessor has been applied; an unresolved predecessor remains pending
rather than letting a later fact regress or complete the lifecycle early.
A cross-thread predecessor is `invalid.causality`. mesh/1 carries no causal
pointer, so legacy ingress uses the mesh/1 kind order within one thread as
a compatibility approximation and must never present UTF-8 id ordering as
causal evidence.

`kind` lifecycle for `request` is the mesh/1 lifecycle unchanged: `request`
(posted) → `claim` (claimed) → `result` (submitted, evidence attached) →
`accept`/`reject` (the requester's verdict). The receiver's claim/result
and the requester's accept/reject are *notifications of sovereign
decisions*, not mesh-level state transitions. Mesh records envelope facts;
the receiving instance's `task`/`coordinate` facades own the actual work
lifecycle. A mesh implementation must not fabricate transitions it did not
receive as envelopes — no timeouts synthesized into `reject`, no "assumed
done" (invariant 7: fail loud with provenance; an unanswered request is
visibly unanswered, never silently empty).

### mesh/1 interoperation

Interop is contractual, not best-effort:

- **Version negotiation is configuration.** `MeshPeer` carries optional
  `envelopeVersions?: ("mesh/1"|"mesh/2")[]`, setup-validated and locked;
  absent means `["mesh/1"]` — the conservative reading of the existing
  fleet — and config legislates each peer's upgrade. A peer never
  negotiates its version at runtime and an envelope never upgrades a peer.
- **Ingress of mesh/1.** A conformant implementation must accept mesh/1
  envelopes from any peer and normalize them into the facade record: the
  mesh/1 fields carry over unchanged, `v` records the received version,
  `sentAt` is the transport-attested receipt time (never fabricated
  backwards), and `idempotencyKey` is derived deterministically as
  `mesh1/` plus the lowercase hex SHA-256 of the RFC 8785 canonical JSON
  of the received mesh/1 envelope, so transport redelivery dedups exactly
  once. A mesh/1 envelope carrying an unknown kind or a missing mandatory
  field is `invalid`, never coerced.
- **Egress to mesh/1-only peers.** The implementation projects mesh/2 down:
  drop every mesh/2-only field and emit `v:"mesh/1"`. All mesh/1 fields are
  preserved unchanged. The mesh/2-only metadata is not representable on that
  wire: `sentAt` and `idempotencyKey` are re-derived by the receiving
  implementation under the ingress rule above, and dropping `replyTo`
  explicitly degrades causal application to the legacy mesh/1 kind-order
  approximation. This configured downgrade is permitted only for kinds
  `request|claim|result|accept|reject` with no `signal`/`coordinate`
  content. A `signal` kind or a present `coordinate`/`signal` field can
  never be silently dropped: the send fails loud with
  `unsupported.peer_version` and provenance. Replies to mesh/1 threads use
  `thread` exactly as mesh/1 requires — the request id.
- **Bead encoding.** On beads-backed transports the mesh/1 label encoding
  (`mesh:<field>:<value>` labels, `mesh:v:1` membership) extends unchanged:
  mesh/2 envelopes carry `mesh:v:2`, and each additional mesh/2 field rides
  its own `mesh:<field>:<value>` label under the same rule. The wire never
  requires a storage migration: a mesh/1-only peer simply does not see
  mesh/2 traffic because routing never sends it there.

### Transport bindings

A transport binding implements `mesh.transport` command ops:

```ts
type MeshTransportInput =
| { op:"send"; binding:string; envelope:MeshEnvelope; actor:Actor }
| { op:"pull"; binding?:string; cursor?:string; limit:number } // absent binding = every binding pulls itself
| { op:"ack"; binding:string; envelopeId:string; actor:Actor } // consumed out of inbox
| { op:"probe" };                                             // binding health fan-out
type MeshTransportInfo = { binding:string; ok:boolean; detail?:string };
type MeshPulledEnvelope = {
  envelope: MeshWireEnvelope;
  receivedAt: string;          // transport-attested receipt time
  binding: string;
  transportCursor?: string;
};
type MeshTransportResult =
| { op:"send"; binding:string; disposition:"sent"|"skipped"; envelopeId:string }
| { op:"pull"; binding:string; disposition:"pulled"|"skipped";
    envelopes:MeshPulledEnvelope[]; nextCursor?:string }
| { op:"ack"; binding:string; disposition:"acked"|"skipped"; envelopeId:string }
| { op:"probe"; info:MeshTransportInfo };
```

Ratified v1 bindings: `local` (same-machine checkouts, filesystem drop),
`beads-remote` (Dolt remote refs as the carrier), `github` (issue/comment
plane — the proven no-checkout plane), `nats` (operator-provided NATS
subjects). Wasteland is recorded as direction, not v1 contract. A binding
declares facts (`implements: mesh.transport@^1`, its addressing grammar,
its durability properties, and whether the transport authenticates peer
identity); config legislates which bindings are active and which peers
resolve to which binding. Bindings are pull-shaped: `send`
writes to the peer-visible end of the channel, `pull` reads one's own end.
There is no push-into-peer-execution primitive in the contract; a binding
offering one is non-conformant.

Routing law: setup locks exactly one egress route for each peer. Before a
`send` invocation the mesh facade resolves that route and stamps its
`binding` into the input. An `ack` is not peer-routed: its `binding` names
the transport copy being acknowledged, normally one binding already present
in the inbox row's provenance. For either binding-addressed operation, only
the implementation locked under that binding id may perform network or
carrier I/O, while every unaddressed implementation returns `skipped` with
no side effect. A send whose route is absent fails at setup, never by
runtime discovery. The addressed binding's result is the delivery or
acknowledgement result; skipped rows are provenance only. `pull` with no
`binding` is the intentional fan-out case: every active binding pulls its
own end and returns its own envelopes and cursor. `probe` is also
intentional fan-out. No routing rule may send one peer's envelope through a
binding not locked for that peer.

Delivery semantics: at-least-once at the transport, exactly-once at the
facade via scoped `idempotencyKey` dedup. The dedup scope is the triple of
authenticated sender peer, recipient peer, and `idempotencyKey`; it is
never the bare key, because distinct senders or recipients may reuse the
same string. Canonical wire content is the RFC 8785 canonical JSON of the
validated versioned envelope; transport receipt metadata is outside that
content. Re-delivery of the same canonical wire envelope in the same scope
returns the original admission record without duplicating. Reusing the
scoped key with different canonical envelope content fails with
`conflict.idempotency` and provenance, per BRO-71. Ordering is not
guaranteed across transports; per-binding ordering is a declared fact
consumers may read but mesh never relies on.

Cross-binding dedup happens at the facade's single shared admission
boundary before inbox query execution, not by merging query results. The
mesh facade admits each pulled candidate into the one logical ingress
journal exactly once, keyed by `meshadm/` plus the lowercase hex SHA-256 of
the RFC 8785 canonical JSON object `{sender,recipient,idempotencyKey}`. A
second copy of the identical envelope over another binding does not create
a second inbox row; it merges that binding and receipt time into the row's
provenance. This preserves BRO-71's tagged-union rule without cross-source
deduplication: v1 `mesh.inbox` is single-mode precisely because
exactly-once admission requires one logical journal, while transport
diversity is already handled by pull fan-out.

### Inbox and pull surface

```ts
type MeshInboxRecord = {
  id: string;                  // meshadm/<lowercase hex sha256 of scoped key>
  envelope: MeshWireEnvelope;  // original wire shape, including v
  sender: MeshPeerUri;         // authenticated peer provenance, never
                               // the advisory envelope `from`
  idempotencyKey: string;      // wire key, or derived mesh1/ key on mesh/1 ingress
  sentAt: string;              // mesh/2 sentAt; transport receipt time for mesh/1
  firstReceivedAt: string;
  lastReceivedAt: string;
  bindings: string[];          // every transport copy, UTF-8 byte-order sorted
  state: "new"|"acked";
};
```

`mesh.inbox` query ops: `{op:"list"; states?:…; limit}` yields
`MeshInboxRecord` rows from the admission journal; `{op:"get"; id}`
addresses the deterministic admission id. The operator-selected single
inbox implementation answers; an error or timeout degrades to `incomplete`,
never to empty success. Transport bindings are not inbox truth and never
bypass the shared admission boundary. Multi-mode inbox query is
non-conformant in v1 because independent journals cannot preserve the
exactly-once admission invariant.

`bro wait external:<rig>:<id>` remains a marker-backed watcher, not a
coordinate gate kind: BRO-71's fixed gate targets have no external rig/id
target, and this spec does not invent one. The coordinate-side wait
composition reads authenticated mesh lifecycle facts for the external
request and writes the latest one into coordinate state under dimension
`mesh.external`, key `<rig>/<id>`; the watcher then uses
`coordinate.state.get` or `coordinate.events` for its bounded wait. Mesh
supplies the facts and never blocks, polls, decides a verdict, or writes
coordinate state. No transport implementation calls coordinate. Any future
external gate kind must be ratified in BRO-71 rather than invented here.

### Forbidden

- Runtime peer discovery, dynamic binding registration, or envelope-driven
  reconfiguration (invariant 2).
- Push-control: remote facade invocation, remote claims, remote tracker
  writes, or executing envelope payloads of any tier.
- Self-declared trust elevation, treating unauthenticated transport input
  as a configured peer, or trusting `signature` absence silently — when a
  peer row pins `keyFingerprint`, unsigned or mis-signed envelopes fail
  loud with provenance, never pass as lower-trust input, and without a pin
  only a binding-declared authenticated transport path may establish peer
  provenance.
- Mesh-level coordination semantics: no leases, gates, merge lanes, or
  waits inside mesh. Those are coordinate's, full stop (ratified decision 9).
- Consensus, partitioning, federation-wide ordering, discovery protocols
  (BRO-73: instances trust by configuration, never by discovery).

### Lockfile projection

Setup resolves the mesh section into key `"bro-80.mesh"`, schema
`"bro-80.mesh.v1"`:

```ts
interface MeshProjection {
  schema: "bro-80.mesh.v1";
  self: MeshIdentity;
  peers: MeshPeer[];              // unique, UTF-8 byte-order sorted by uri
  bindings: {
    binding: string;              // implementation id, sorted by id
    transportFacts: { ordered:boolean; durable:boolean; addressing:string;
      authenticatesPeer:boolean };
  }[];
  routes: { peer:MeshPeerUri; binding:string }[];  // at most one egress row per peer; sorted by peer then binding
}
```

Runtime reads this key only. A route naming a peer or binding absent from
the projection is a setup error, not a runtime fallback. Changing the peer
set requires `bro setup` and a lockfile rebuild — hot peer mutation by a
running instance would be runtime resolution by another name, with the
operator-driven `peer.add` acting as a config edit followed by re-setup,
never as a live rebind.

## Verify

- `bro mesh me --json` returns the locked `MeshIdentity` identical to the
  `bro.lock` projection on every invocation; zero-plugin safe mode boots
  without any mesh slot filled.
- Two conformance instances on `local` transport: a `request` envelope
  posted by A is visible in B's inbox with authenticated provenance; B's
  `claim` and `result` and A's `accept` are returned in UTF-8 id order in
  the list regardless of arrival order, while their `replyTo` chain applies
  them causally. No duplicate appears under forced redelivery of the same
  scoped `idempotencyKey`, and reuse of that scoped key with different
  canonical content returns `conflict.idempotency`. A mesh/1 envelope
  posted to the same instance is accepted, normalized with a derived
  `mesh1/`-prefixed idempotency key, and dedups under redelivery; a
  `signal` or coordinate-bearing envelope sent to a mesh/1-only peer fails
  loud with `unsupported.peer_version` and nothing is silently dropped.
- Routing conformance: with two active bindings and a peer locked to one of
  them, `send` performs carrier I/O only on the addressed binding; the other
  reports `skipped` with provenance and no network emission. `pull` without
  a binding still collects both bindings, and identical copies admitted over
  both bindings appear as one inbox row carrying both binding provenance
  entries.
- Provenance conformance: an envelope whose `from` disagrees with the
  authenticated transport peer, or one arriving over an unauthenticated
  binding without a valid pinned-key signature, is rejected loudly and never
  inherits the claimed peer's trust ceiling.
- Two-instance claim propagation: a `coordinate` lease acquired on instance
  A is observable on instance B through mesh-carried `coordinate` payloads,
  with mesh itself exposing no lease verbs.
- External-wait composition: an authenticated terminal lifecycle fact for
  `external:<rig>:<id>` is projected to coordinate state dimension
  `mesh.external` at key `<rig>/<id>`, and the bounded watcher observes that
  state without any mesh-side wait or new gate kind.
- An envelope with unknown fields, or unsigned where `keyFingerprint` is
  pinned, fails loud with provenance; nothing is executed or quarantined
  silently.
- Every transport binding active in config appears in the lockfile
  projection with its declared facts; an unrouted peer or a peer with no
  pinned key or authenticating transport produces a setup error before
  runtime, never a runtime resolution or trust fallback.
- A timed-out binding in pull fan-out is tagged with that binding in the
  command provenance — never collapsed into empty success.
- No code path in mesh imports or calls coordinate/task/tracker backends;
  the facade boundary holds in the migrated `bro mesh` and
  `bro mesh request` commands.

## Open points

- Signature scheme: which key type and canonical signing format v1 pins
  (bet: ed25519 over RFC 8785 canonical JSON; key distribution is
  operator-manual in v1).
- Whether `signal` envelopes need a TTL/expiry field once waits span
  long-lived rigs.
- NATS binding durability facts: exactly which `ordered`/`durable` claims
  hold under operator-provided subject configurations, and whether probe
  can verify them or must trust declaration.
- Wasteland binding shape — recorded as direction only; contract impact
  unknown until the transport exists.
- Inbox retention and GC: mesh currently has no deletion semantics; whether
  `ack` implies eventual transport-level cleanup is binding-specific and
  unspecified in v1.
- Cross-instance lockfile drift (inherited from BRO-73): mesh does nothing
  about peers running different plugin sets — confirmed out of scope here,
  and while the mesh/1 → mesh/2 upgrade path is now contractual, the
  operator UX of flipping a peer's `envelopeVersions` (how config learns a
  peer actually runs mesh/2) is deliberately manual in v1.
