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
stderr. `bro mesh pull` and `bro mesh inbox` are canonical group-member
operation paths under this surface, not independent flat-plugin spellings;
`flatDeprecated` does not apply to them. Any separate legacy flat spelling
uses BRO-4 `aliasOf` metadata and receives `flatDeprecated` only after an
individual per-name retirement decision.

| slot | contract |
| --- | --- |
| `mesh.identity` | `query` 1.0.0; modes `["single"]`; merge `tagged-union`; timeout 2,000 ms; onError `fail-closed` |
| `mesh.peers` | `command` 1.0.0; modes `["single"]`; timeout 5,000 ms |
| `mesh.peers.query` | `query` 1.0.0; modes `["single"]`; merge `tagged-union`; timeout 2,000 ms; onError `fail-closed` |
| `mesh.transport` | `command` 1.0.0; modes `["multi"]`; timeout 15,000 ms; one implementation per transport binding, config-selected |
| `mesh.inbox` | `query` 1.0.0; modes `["single"]`; merge `tagged-union`; timeout 10,000 ms; onError `fail-open-with-provenance` |

`mesh.transport` is the only multi-mode command slot in the facade: several
transport bindings may be active at
once — the first implementation ships `local`, `beads-remote`, `github`,
and `nats` binding plugins, which are implementation instances, not contract
vocabulary — and fan-out provenance per BRO-71 applies — which transports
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
type MeshPeerUri = `mesh://${string}`;   // mesh://<org>/<repo>; exact grammar below
type TrustTier = "core"|"verified"|"org"|"local"|"untrusted"|"distilled";
type MeshPeer = {
  uri: MeshPeerUri;
  displayName?: string;
  transports: string[];        // binding ids, UTF-8 byte-order sorted
  trustCeiling: TrustTier;     // config-legislated; never self-declared
  keyFingerprint?: string;     // optional pinned ed25519-sha256 fingerprint
  envelopeVersions?: ("mesh/1"|"mesh/2")[];  // locked; absent means ["mesh/1"]
};
type MeshIdentity = {
  self: MeshPeerUri;
  instanceId: string;          // stable random id, created once at setup
  createdAt: string;
};
```

A peer URI retains the live BRO-10 grammar exactly:
`mesh://<org>/<repo>`, matching
`^mesh://[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$` before canonical lowercasing.
It therefore has exactly two non-empty labels and no userinfo, host hint,
query, fragment, wildcard (`*`), or broadcast form. Inputs outside that
grammar — including empty labels and the non-conformant
`mesh://<instance>@<host-hint>` shape — are `invalid.peer_uri` at setup
or envelope validation; there is no runtime normalization migration away
from the live `<org>/<repo>` grammar. Peer URIs stored in `bro.lock` and
compared for provenance are the canonical lowercase form.

`keyFingerprint` is `ed25519-sha256:` followed by the 64 lowercase hex
characters of the SHA-256 digest of the raw 32-byte Ed25519 public key.
Setup rejects malformed fingerprints and rejects duplicate fingerprints
across peer rows, since a signature would otherwise identify an ambiguous
peer.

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
a runtime lower-trust fallback. Because mesh/1 cannot carry a signature, a
peer row that pins `keyFingerprint` but does not include `mesh/2` in its
locked `envelopeVersions` is also a setup error (`invalid.peer_version`):
that configuration could never use its pinned authentication path.

Trust-tier interaction per invariant 4: envelopes arriving from a peer are
treated as input at the peer's `trustCeiling` *or lower* only after ingress
has established authenticated peer provenance. Provenance is never the
advisory `from` field. Every pulled candidate carries an explicit
`attestedPeer` result field. A binding that declares peer authentication
must populate it with the canonical URI of a locked peer row attested by
the transport subscription, account, or session over which that copy
arrived; a binding that does not declare authentication must return
`null`. Otherwise ingress must verify `signature` under the normative
rules below against the unique peer row whose pinned `keyFingerprint`
matches the signing key. When the peer row pins `keyFingerprint`, a valid
signature is mandatory even over an authenticating transport. When both
forms exist they must agree. After authentication, ingress requires the
envelope's advisory `from` to canonicalize to that same authenticated peer.
A missing authentication path, a bad signature, or disagreement between the
attested peer, signature peer, and `from` fails loud as
`unauthenticated.peer`, `invalid.signature`, or `invalid.provenance` with
binding provenance; the envelope is never accepted as the claimed or
higher-trust peer. Envelope payloads are never executed, never interpreted
as config, never fill agent-hooks or core-hooks regardless of ceiling.
Distilled-tier content forwarded over mesh remains quarantined at the
receiving instance until human review under the delegation rule below.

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
type MeshEnvelopeBase = {
  v: "mesh/2";
  id: string;                  // ULID/UUID assigned by originator
  thread: string;              // the request id; lifecycle messages share it
  from: MeshPeerUri;           // advisory display field — provenance is the
                               // authenticated binding/signature, never this value
  to: MeshPeerUri;             // one concrete peer; never a broadcast
  title: string;
  body: string;
  refs: MeshRef[];             // {kind:"bead"|"url"|"pr"; ref:string}
  terms: { priority?: string; deadline?: string | null };
  evidence: MeshRef[];
  // --- mesh/2 additions below; all absent in mesh/1 ---
  idempotencyKey: string;
  sentAt: string;              // RFC 3339
  coordinate?: unknown;        // opaque JSON coordinate payload; mesh never
                               // interprets it
  signature?: string;          // exact v1 form defined below
};
type MeshEnvelope =
| (MeshEnvelopeBase & { kind:"request"; replyTo?:never; signal?:never })
| (MeshEnvelopeBase & {
    kind:"claim"|"result"|"accept"|"reject";
    replyTo:string;             // immediate causal predecessor envelope id
    signal?:never;
  })
| (MeshEnvelopeBase & {
    kind:"signal";
    replyTo?:never;
    signal:{ name:string; detail?:Record<string,unknown> };
  });
type MeshWireEnvelope = MeshEnvelopeV1 | MeshEnvelope;
type MeshRef = { kind: "bead"|"url"|"pr"; ref: string };
```

`coordinate` and every nested `signal.detail` value must be JSON data:
no `undefined`, functions, symbols, non-finite numbers, or implementation
objects. Before any RFC 8785 canonicalization used for signing,
idempotency, admission, or bead encoding, every string in the envelope
must consist only of Unicode scalar values. A lone surrogate is the typed
failure `invalid.unicode` with binding and envelope provenance; it is never
replaced, escaped lossily, or passed into canonicalization.

The v1 signature scheme is normative, not optional metadata. `signature`
has the exact form
`ed25519:<base64url-no-pad-public-key>:<base64url-no-pad-signature>`,
where the public key is the raw 32-byte Ed25519 key and the signature is
the raw 64-byte Ed25519 signature. Base64url uses RFC 4648 §5 without
padding. The corresponding private key is operator-provisioned local secret
material: it is never stored in `bro.lock`, never carried in an envelope,
and its local storage mechanism is outside the wire contract. The signed
bytes are the UTF-8 bytes of the RFC 8785 canonical JSON of the exact
mesh/2 envelope object with the `signature` property omitted. Any other
algorithm prefix, malformed encoding, wrong byte length, or verification
failure is `invalid.signature`. The public key's
`ed25519-sha256:` fingerprint authenticates a peer only when it equals
that peer's unique pinned `keyFingerprint`; a self-contained key without a
pin never substitutes for transport authentication. A valid signature
whose key identifies a different locked peer is `invalid.provenance`.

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
  envelopes from any peer when peer authentication admits them, and
  normalize them into the facade record: the mesh/1 fields carry over
  unchanged, `v` records the received version, `sentAt` is the
  transport-attested receipt time (never fabricated backwards), and
  `idempotencyKey` is derived deterministically as `mesh1/` plus the
  lowercase hex SHA-256 of the RFC 8785 canonical JSON of the received
  mesh/1 envelope, so transport redelivery dedups exactly once. A mesh/1
  envelope carrying an unknown kind or a missing mandatory field is
  `invalid`, never coerced. Because the exact mesh/1 schema cannot carry
  `signature`, mesh/1 cannot satisfy a pinned-key authentication
  requirement even over an authenticating transport: unsigned mesh/1 from
  a pinned-key peer is rejected under the pinned-key rule rather than
  silently downgrading trust.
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
- **Bead encoding (implementation mapping).** On beads-backed transports the mesh/1 label encoding
  remains byte-for-byte unchanged for mesh/1 envelopes. mesh/2 does not
  extend that label-as-record rule: beads labels are bounded query indexes,
  not a nested document encoding. A mesh/2 bead instead carries the exact
  UTF-8 bytes of the RFC 8785 canonical JSON of the complete validated
  mesh/2 envelope in its `notes` field, with no prose, prefix, suffix, or
  trailing newline. That document is the authoritative record; RFC 8785's
  JSON string escaping is the only escaping layer, so nested `signal` and
  `coordinate` objects and strings containing commas or colons round-trip
  without a label-specific encoding. Parsing the document and serializing
  it again with RFC 8785 must reproduce the stored bytes exactly;
  otherwise the bead is `invalid.encoding`, never partially recovered.
  The canonical document is at most 64 KiB. An oversized envelope fails
  before write as `unsupported.binding_capacity` with provenance, never
  truncates, chunks, or silently drops a field.
  The bead carries mandatory `mesh:v:2` membership. Native `title` and
  `description` mirror envelope `title` and `body` exactly for operator
  inspection, and `kind`/`thread`/`from`/`to` plus refs/evidence labels may
  be written under the legacy raw grammar only when each complete label
  fits the backend label limit. Those native fields and labels are query
  indexes and mirrors, never envelope authority; `id` comes only from the
  document, not the storage bead id. When an index or mirror is present it
  must agree with the authoritative document, and disagreement is
  `invalid.encoding`. If the backend cannot store an exact native mirror,
  send fails as `unsupported.binding_capacity` rather than truncating it.
  The wire never requires a storage migration: a mesh/1-only peer simply
  does not see mesh/2 traffic because routing never sends it there.

### Transport bindings

A transport binding implements `mesh.transport` command ops:

```ts
type MeshTransportInput =
| { op:"send"; binding:string; envelope:MeshEnvelope; actor:Actor }
| { op:"pull"; binding:string; cursor?:string; limit:number }   // one binding
| { op:"pull"; binding?:never; cursors?:Record<string,string>; limit:number } // fan out; cursors are per binding
| { op:"ack"; binding:string; inboxId:string; actor:Actor }      // carrier cleanup for a logical ack
| { op:"probe" };                                               // binding health fan-out
type MeshTransportInfo = { binding:string; ok:boolean; detail?:string };
type MeshPulledEnvelope = {
  envelope: MeshWireEnvelope;
  receivedAt: string;          // transport-attested receipt time
  binding: string;
  attestedPeer: MeshPeerUri | null;  // canonical peer authenticated by this
                                     // binding copy; null when unauthenticated
  transportCursor?: string;
};
type MeshTransportResult =
| { op:"send"; binding:string; disposition:"sent"|"skipped"; envelopeId:string }
| { op:"pull"; binding:string; disposition:"pulled"|"skipped";
    envelopes:MeshPulledEnvelope[]; nextCursor?:string }
| { op:"ack"; binding:string; disposition:"acked"|"skipped"; inboxId:string }
| { op:"probe"; info:MeshTransportInfo };
```

The first implementation's v1 binding plugins (implementation mapping, not
contract vocabulary — a binding is a plugin instance behind the
`mesh.transport` slot): `local` (same-machine checkouts, filesystem drop),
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
the transport copy whose carrier cleanup is being attempted, normally one
binding already present in the inbox row's provenance. For either
binding-addressed operation, only the implementation locked under that
binding id may perform network or carrier I/O, while every unaddressed
implementation returns `skipped` with no side effect. A send whose route is
absent fails at setup, never by runtime discovery. For `send`, the
addressed binding's result is the delivery result. For `ack`, that result
is carrier-cleanup provenance subordinate to the facade's logical journal
transition defined below. Skipped rows are provenance only. `pull` with a
`binding` uses that binding's optional
opaque `cursor`. `pull` with no `binding` is the intentional fan-out case:
`cursors` is a partial map keyed by active binding id, each binding uses
only its own entry, and an omitted entry starts at that binding's initial
position. Unknown binding keys are `invalid.cursor`. Resuming fan-out
means re-supplying the independent `nextCursor` values returned on each
binding's prior result row; the facade never merges them into one opaque
cursor. `probe` is also intentional fan-out. No routing rule may send one
peer's envelope through a binding not locked for that peer.

Acknowledgement is logical, not per-binding. The mesh facade first marks
the deterministic admission row (`inboxId`) consumed exactly once in its
own journal. Only after that atomic transition does it dispatch `ack` to
the addressed binding as carrier cleanup for one copy present in the row's
provenance. Transport implementations never decide whether the logical row
is acknowledged, and a cleanup error or timeout is tagged in provenance
without reversing the journal transition. Copies of the same admission on
other bindings do not have independent acknowledgement state. A copy
pulled after logical acknowledgement may merge binding provenance into the
row but must not resurface it as `new` or change `state` back from
`acked`; transport-level cleanup of those other copies is best-effort and
never a second delivery.

Delivery semantics: at-least-once at the transport, exactly-once at the
facade via scoped `idempotencyKey` dedup. The dedup scope is the triple of
authenticated sender peer, recipient peer, and `idempotencyKey`; it is
never the bare key, because distinct senders or recipients may reuse the
same string. Canonical wire content is the RFC 8785 canonical JSON of the
validated versioned envelope; transport receipt metadata is outside that
content. The admission journal stores that canonical content hash beside
the scoped lookup key. Re-delivery of the same canonical wire envelope in
the same scope returns the original admission record without duplicating.
Reusing the scoped key with different canonical envelope content fails with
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
  trustCeiling: TrustTier;     // sender's locked ceiling captured at admission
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

Quarantine release is deliberately not a mesh operation. The captured
`trustCeiling` is the authenticated peer ceiling, never proof of the
payload's origin. When that ceiling is `distilled` — or when the locked
owning facade identifies the payload itself as distilled, even under a
higher peer ceiling — the content is inert evidence for operator
inspection and must not be exposed to an agent, interpreted as
configuration, or used to fill hooks, memory, lessons, or executable
surfaces. Before any such use, the receiving instance must import the
payload through the locked facade that owns that payload type and use
that owner's human-review release path:
`learning` (`lesson.promote` for lesson content or `retro.release` for
retro artifacts), or the BRO-66 `bro distill review`/`approve` path for
executable/distilled artifacts. If no locked owning facade and
human-release path exists for the payload type, the content remains
permanently inert as far as mesh consumers are concerned.
An envelope, peer, or transport binding cannot release itself, and mesh
never rewrites the raw transport row after approval; consumers use the
approved owning-facade artifact, not the raw copy, after release.

`bro wait external:<rig>:<id>` remains a marker-backed watcher, not a
coordinate gate kind: BRO-71 closes the v1 `GateKind` union and ratifies
the state-dimension composition for external waits. The locked in-process
external-wait composition — not mesh, a transport implementation, or a
public caller — reads authenticated mesh lifecycle facts for the external
request and writes through coordinate's reserved-dimension path with
dimension `mesh.external`, opaque key `<rig>/<id>`, and a structured value
carrying at least `{rig, requestId:id, kind, envelopeId, sender, at}` from
the authenticated fact. Projection is serialized per key in lifecycle causal
order. Each write uses `baseRevision` compare-and-swap; after a conflict the
composition rereads and retries only a causally newer fact, while a stale or
parallel older fact is dropped with provenance. A terminal `accept`/`reject` fact is
authoritative only from the request-origin peer recorded in the request
fact's `sender`: an authenticated terminal verdict whose `sender` is any
other peer is an unauthorized verdict — it never settles the key, is
recorded with provenance as an unauthorized-conflict diagnostic, and the
wait remains open for the origin peer's verdict. Once an authorized terminal
`accept`/`reject` fact is written, the key is immutable: no result,
causally earlier or parallel fact, or competing terminal verdict may
overwrite it; conflicting facts are dropped with provenance rather than
replacing the settled value. The watcher then uses `coordinate.state.get` or
`coordinate.events` for its bounded wait. Mesh supplies the facts and never
blocks, polls, decides a verdict, or writes coordinate state. No transport
implementation calls coordinate. Any future external gate kind requires a
BRO-71 revision rather than invention here.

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
  externalWaitComposition: {
    coordinateDimension: "mesh.external";
    writer: "bro-80.external-wait-composition";
  };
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
- Peer URI conformance: setup rejects empty labels, wildcard/broadcast
  spellings, userinfo/host hints, queries, and fragments; canonical locked
  peers round-trip in `mesh://<org>/<repo>` lowercase form.
- Signature conformance: a pinned ed25519 key verifies exactly over the
  RFC 8785 canonical envelope bytes minus `signature`; wrong algorithms,
  malformed base64url, wrong key/signature lengths, key fingerprints for
  another peer, missing signatures on pinned mesh/2 traffic, and lone
  surrogates in signed input all fail with their typed errors. A valid
  signed mesh/2 envelope is admitted with the signature peer, not merely
  the advisory `from`.
- Bead-encoding conformance: nested `signal`/`coordinate` JSON and
  strings containing commas, colons, spaces, and non-ASCII text round-trip
  byte-identically through the canonical `notes` document; malformed or
  noncanonical JSON, disagreeing index labels or mirrors, oversized
  documents, and lone surrogates fail loud rather than truncating.
- Pull/ack conformance: fan-out pull resumes from independent per-binding
  cursors, and acknowledging one admission row through one binding is a
  logical exactly-once ack that prevents copies on other bindings from
  resurfacing as new work while preserving every binding provenance entry.
- Quarantine conformance: a distilled-tier row is visible only as inert
  operator evidence until the locked owning facade's human-release path
  approves the imported payload; mesh exposes no self-release path.
- Two-instance claim propagation: a `coordinate` lease acquired on instance
  A is observable on instance B through mesh-carried `coordinate` payloads,
  with mesh itself exposing no lease verbs.
- External-wait composition: an authenticated terminal lifecycle fact for
  `external:<rig>:<id>` is projected to coordinate state dimension
  `mesh.external` at key `<rig>/<id>`; direct public writes to that dimension
  are rejected, concurrent projection cannot overwrite the terminal fact with
  an earlier lifecycle fact, and the bounded watcher observes that state
  without any mesh-side wait or new gate kind.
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

- Signature key rotation and revocation: v1 pins one ed25519 fingerprint
  per peer and rotation requires operator setup; overlap or revocation
  semantics are not yet defined.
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
