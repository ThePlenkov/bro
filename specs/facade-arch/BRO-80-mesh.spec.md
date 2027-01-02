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
| `mesh.inbox` | `query` 1.0.0; modes `["single","multi"]`; merge `tagged-union`; timeout 10,000 ms; onError `fail-open-with-provenance` |

`mesh.transport` is the only multi-mode command slot in the facade: several
transport bindings (local, beads-remote, github, nats) may be active at
once, and fan-out provenance per BRO-71 applies — which transports
accepted, refused, timed out is always tagged. Config legislates which
bindings are active and which peers route over which binding; a binding
never decides its own activation (invariant 3).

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
envelope is ignored entirely.

Trust-tier interaction per invariant 4: envelopes arriving from a peer are
treated as input at the peer's `trustCeiling` *or lower*. Envelope payloads
are never executed, never interpreted as config, never fill agent-hooks or
core-hooks regardless of ceiling. Distilled-tier content forwarded over
mesh remains quarantined at the receiving instance until human review.

### The mesh/2 request envelope — a versioned superset of mesh/1

mesh/1 (BRO-10, implemented in `packages/mesh`) is live on the wire today:
its envelope is `{v:"mesh/1", id, kind, thread, from, to, title, body, refs,
terms, evidence}` with kinds `request|claim|result|accept|reject`, and
BRO-10 itself mandates that anything richer must *bump the version* rather
than invent per-transport escapes. This facade therefore does not invent a
parallel envelope: it ratifies **mesh/2 as the versioned successor of
mesh/1**, a strict field-for-field superset. Every mesh/1 field keeps its
exact name, type, and meaning; mesh/2 only adds fields and one kind. A
mesh/1 reader must reject the `mesh/2` version tag, never silently parse it
as mesh/1; a mesh/2 reader must accept mesh/1 envelopes under the ingress
rules below. The envelope is exact per version: unknown fields make the
envelope `invalid`; there is no extension namespace outside a version bump.

```ts
type MeshEnvelope = {
  v: "mesh/2";
  id: string;                  // ULID/UUID assigned by originator
  kind: "request"|"claim"|"result"|"accept"|"reject"|"signal";
  thread: string;              // the request id; lifecycle messages share it
  from: MeshPeerUri;           // advisory display field — provenance is the
                               // transport binding, never this value (BRO-10)
  to: MeshPeerUri;             // non-empty; never a broadcast
  title: string;
  body: string;
  refs: MeshRef[];             // {kind:"bead"|"url"|"pr"; ref:string}
  terms: { priority?: string; deadline?: string | null };
  evidence: MeshRef[];
  // --- mesh/2 additions below; all absent in mesh/1 ---
  idempotencyKey: string;
  sentAt: string;              // RFC 3339
  replyTo?: string;            // envelope id this answers
  signal?: { name: string; detail?: Record<string,unknown> };
                               // required exactly when kind is "signal"
  coordinate?: unknown;        // opaque coordinate-owned payload; mesh never
                               // interprets it
  signature?: string;          // over RFC 8785 canonical JSON minus this field
};
type MeshRef = { kind: "bead"|"url"|"pr"; ref: string };
```

Envelope ordering wherever lists are produced (inbox, outbox, peer lists)
is UTF-8 byte order of envelope `id` — never arrival order, which is
transport-dependent and unobservable.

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
  drop every mesh/2-only field and emit `v:"mesh/1"`. Downgrade is only
  lossless for kinds `request|claim|result|accept|reject` with no
  `signal`/`coordinate` content. A `signal` kind or a present
  `coordinate`/`signal` field can never be silently dropped: the send fails
  loud with `unsupported.peer_version` and provenance. Replies to mesh/1
  threads use `thread` exactly as mesh/1 requires — the request id.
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
| { op:"send"; envelope:MeshEnvelope; actor:Actor }
| { op:"pull"; cursor?:string; limit:number }        // inbound since cursor
| { op:"ack"; envelopeId:string; actor:Actor }       // consumed out of inbox
| { op:"probe" };                                    // binding health
type MeshTransportInfo = { binding:string; ok:boolean; detail?:string };
```

Ratified v1 bindings: `local` (same-machine checkouts, filesystem drop),
`beads-remote` (Dolt remote refs as the carrier), `github` (issue/comment
plane — the proven no-checkout plane), `nats` (operator-provided NATS
subjects). Wasteland is recorded as direction, not v1 contract. A binding
declares facts (`implements: mesh.transport@^1`, its addressing grammar,
its durability properties); config legislates which bindings are active and
which peers resolve to which binding. Bindings are pull-shaped: `send`
writes to the peer-visible end of the channel, `pull` reads one's own end.
There is no push-into-peer-execution primitive in the contract; a binding
offering one is non-conformant.

Delivery semantics: at-least-once at the transport, exactly-once at the
facade via `idempotencyKey` dedup — re-delivery of a key already in the
inbox returns the original record without duplicating. Ordering is not
guaranteed across transports; per-binding ordering is a declared fact
consumers may read but mesh never relies on.

### Inbox and pull surface

`mesh.inbox` query ops: `{op:"list"; states?:…; limit}` yields envelope
records `{envelope, receivedAt, binding, state:"new"|"acked"}`;
`{op:"get"; id}`. In single mode the operator-selected primary binding
answers; multi mode fans out across active bindings with tagged-union
provenance — a binding that errors or times out degrades to `incomplete`,
never to empty success.

`bro wait external:<rig>:<id>` resolves through mesh: the wait is a
`coordinate` gate check (BRO-71), and the external target data — whether
the remote side reported done — is mesh-provided signal envelopes. Mesh
supplies the facts; coordinate owns the waiting. A mesh implementation must
not itself block, poll, or decide verdicts.

### Forbidden

- Runtime peer discovery, dynamic binding registration, or envelope-driven
  reconfiguration (invariant 2).
- Push-control: remote facade invocation, remote claims, remote tracker
  writes, or executing envelope payloads of any tier.
- Self-declared trust elevation, or trusting `signature` absence silently —
  when a peer row pins `keyFingerprint`, unsigned or mis-signed envelopes
  fail loud with provenance, never pass as lower-trust input.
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
    transportFacts: { ordered:boolean; durable:boolean; addressing:string };
  }[];
  routes: { peer:MeshPeerUri; binding:string }[];  // sorted by peer then binding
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
  posted by A is visible in B's inbox with provenance, B's `accept`,
  `claim`, and `result` arrive back at A in UTF-8 id order, and no duplicate
  appears under forced redelivery of the same `idempotencyKey`. A mesh/1
  envelope posted to the same instance is accepted, normalized with a
  derived `mesh1/`-prefixed idempotency key, and dedups under redelivery;
  a `signal` or coordinate-bearing envelope sent to a mesh/1-only peer fails
  loud with `unsupported.peer_version` and nothing is silently dropped.
- Two-instance claim propagation: a `coordinate` lease acquired on instance
  A is observable on instance B through mesh-carried `coordinate` payloads,
  with mesh itself exposing no lease verbs.
- An envelope with unknown fields, or unsigned where `keyFingerprint` is
  pinned, fails loud with provenance; nothing is executed or quarantined
  silently.
- Every transport binding active in config appears in the lockfile
  projection with its declared facts; an unrouted peer produces a setup
  error before runtime, never a runtime resolution attempt.
- A timed-out binding in multi-mode inbox yields `incomplete: true` with
  the binding tagged — never empty success.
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
