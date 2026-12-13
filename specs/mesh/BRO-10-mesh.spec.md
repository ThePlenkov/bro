---
template: brotocol/spec@2
id: BRO-10
title: Mesh federation
status: active
area: mesh
owns: []
beads: [bro-4kywq]
aliases: []
---

## Problem

## Design

## Verify
<!-- markdownlint-disable -->



<!-- bro:migrated-content -->

<!-- Migrated source: specs/mesh/spec.md; preserved verbatim. -->

---
parent: project
---

# mesh — inter-rig work federation protocol

## Scope

The wire contract that lets sovereign agent rigs request work from each
other. A **rig** is any project workspace run by an orchestrator — a bro
instance, a wasteland rig, a gascity/gastown crew, paseo, cao — anything
that can read and write a work store.

The spec is **vendor-neutral**: it defines the envelope, the lifecycle,
and the transport bindings. bro ships the reference implementation; every
other orchestrator joins by writing a conformant connector. Wasteland is
one such transport, not the model.

## Placement in bro's axes

bro already separates two adapter axes: **providers** (bro-ribc) carry
spawns/calls *into* a rig; **planes** (bro-9rls) expose rig state *out*
(REST/SSE/MCP over work·agents·queue·gates·events·judge). **mesh is the
third axis** — rig ↔ rig: a request addressed to a foreign rig's work
plane arrives through a mesh transport and surfaces in `bro mesh inbox`;
`beads-remote` requests remain on the requester's remote.

The intra-rig event broker / notify mailbox (specs/sessions) already
carries session traffic. Mesh has a different recipient contract: `to`
MUST be a non-empty rig URI; an absent or wildcard recipient is a
malformed envelope, never a broadcast (bro-yyxo showed empty `to` fans
out to every session — the protocol forbids it).

## Non-goals (v1)

- Marketplace semantics — no bidding, pricing, or SLA negotiation.
- Reputation scoring — derivable later from accepted history; wasteland
  already models validated completions for public rigs.
- Encryption/identity proofs — v1 trusts the transport's access control
  (you only see requests from peers you subscribed to).
- Streaming/progress — a request is a document, not a session.

## Design

### Identity

A rig is named by URI, mirroring the upstream beads scheme:

```text
mesh://<org>/<repo>          e.g. mesh://sverka-dev/sverka
```

Each rig commits a descriptor at its repo root (`.town.json` precedent):

```json
{
  "rig": "mesh://sverka-dev/sverka",
  "orchestrator": "bro@0.2",
  "accepts": ["request"],
  "inbox": "beads"
}
```

### Envelope (`mesh/1`)

A work request is a record; in beads-backed transports it **is** a bead
(envelope fields carried as labels/`external_ref` — no new storage type).

```json
{
  "v": "mesh/1",
  "id": "req-…",
  "kind": "request | claim | result | accept | reject",
  "thread": "req-…",
  "from": "mesh://sverka-dev/sverka",
  "to": "mesh://ThePlenkov/bro",
  "title": "…",
  "body": "…",
  "refs": [{ "kind": "bead | url | pr", "ref": "sv-yvkl" }],
  "terms": { "priority": "p2", "deadline": null },
  "evidence": []
}
```

All lifecycle messages share one `thread` — the request id.

**Bead encoding** — on beads-backed transports the envelope carries no
document body: `v`/`kind`/`thread`/`from`/`to` ride `mesh:<field>:<v>`
labels, `title`/`body` ride the bead's native fields, `terms.priority`
maps to the bead priority, and structured `refs`/`evidence` entries
ride one label each — `mesh:ref:<kind>:<ref>` for `refs`,
`mesh:ev:<kind>:<ref>` for `evidence`. `external_ref` holds the
request's `beads://<org>/<repo>/<id>` URI. Anything richer is out of
mesh/1 — bump the version rather than inventing per-transport escapes.

### Lifecycle

```text
posted → claimed → submitted ─┬─ accepted
                              └─ rejected → (requester may re-post)
         (abandoned claim → requester re-posts)
```

- **posted** — requester publishes the envelope; where it lands is the
  transport's: `beads-remote` keeps it on the requester's store for the
  target to pull, `local` delivers into the target's store directly.
- **claimed** — target rig binds itself to the thread.
- **submitted** — target attaches evidence refs (PR, commit, bead).
- **accepted** — requester's verdict; completion is never self-declared.

### Transports — the plugin seam

| Binding          | Model                                                                                                                       | When                                 |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `local`          | `bd create` into a same-machine checkout's store — direct drop                                                              | dev workstation, today's manual flow |
| `beads-remote`   | **read federation**: subscribe to peer `refs/dolt/data` over the repo's own git remote; inbound = beads addressed to my rig | the mesh default                     |
| `wasteland`      | adapter over `wl-commons` wanted board                                                                                      | public rigs, reputation              |
| `github`         | issue transport, a comment carries the record                                                                               | repos without federation access      |
| `nats`           | `mesh.<rig>.inbox`/`.reply` JSON binding with a JetStream stream per rig                                                    | live peers on a shared NATS network  |

**Sovereignty rule:** a transport writes a foreign store only inside
a shared trust domain — across one, never. `local` is the carve-out:
same-machine checkouts share a filesystem trust domain — the writer
provably has access already — so the drop delivers straight into the
target's store, writing envelope beads only, never code, branches, or
config (specs/cross-repo/bro-oam4.md). `beads-remote` requests sit on
the requester's remote and are *pulled* — the same fork-and-propose
model wasteland proves, minus the mandatory commons hub.

### Discovery

- `bro.config.json` — `mesh.peers`: `{ rig, remote }` static entries
  (plus an optional `login`, the account that speaks for the rig, on
  planes that authenticate by account — github).
- Any commons/registry (wasteland rig registry) can act as a *public*
  directory later; private meshes need only static config.

### Trust (v1)

- Inbox = peers you subscribed to → spam resistance is the peer list.
- **Provenance is the transport, not the envelope.** `from` is an
  advisory field for display; the authenticated origin of a request is
  the peer binding it arrived over (the `mesh.peers` remote name). A
  conformant implementation keys inbound requests by *which remote
  fetched them*, never by the claimed `from`, and flags a request whose
  `from` disagrees with that peer's declared rig URI rather than
  silently trusting either.
- Acceptance requires the requester's `accept` → the requester owns
  quality; the worker owns delivery.
- Evidence refs are advisory in v1; structured verdicts come as features.

## bro MVP

- `bro mesh peers add|list` — manage `mesh.peers`.
- `bro mesh request <rig> <title>` — publish an envelope (`local` drops
  into the target's store, `beads-remote` leaves it on mine for pull),
  wire `bd dep add <waiting-bead> external:<rig>:<id>`.
- `bro mesh inbox` — surface pending requests addressed to me across
  peers; a thread the requester already verdicted (accepted/rejected)
  no longer lists.
- `bro mesh claim|done|accept|reject <thread>` — lifecycle transitions
  (`accept`/`reject` are the requester's verdicts; `claim`/`done` the
  worker's).
- `bro mesh wait <thread>` — point-check watcher (act wait pattern).

Out of MVP: wasteland adapter, reputation, `github` transport polish.

## Owns

```text
packages/mesh/                  envelope schema, lifecycle, connectors
packages/cli/src/commands/mesh.ts
skills/mesh/
```

## Alternatives

- **Direct foreign-store writes across a trust boundary** — rejected:
  needs write access, breaks sovereignty; wasteland's PR-mode exists
  precisely because pull wins.
- **Central server** — rejected: defeats decentralization; a DoltHub
  commons stays *optional* transport for public meshes.
- **Embed wasteland SDK as core** — rejected: couples v1 to DoltHub;
  wasteland is a conformant adapter instead.

## Related

- bro-5nnj — bilateral request protocol (phase 1 of this).
- bro-5eaa — bro mesh epic (this spec is its design record).
- gastown wasteland — prior art: wanted board, sovereign forks, PR-mode.

## Transport facade + NATS bridge

This amendment resolves the deferred NATS decision recorded by bro-ymswu.
The owner mandate is an asynchronous agent bus: bro must be able to remain
the local operator surface while a remote agent receives the same work and
event traffic. NATS is therefore an implementation of the transport seam,
not a replacement for beads, git, or the mesh envelope. The original
sovereignty rule still applies: NATS moves messages; beads/git remains the
state of record and no NATS component writes a foreign repository's code,
branch, config, or beads database.

### Layers and ownership

There are three deliberately separate layers:

1. **Facade** is the stable consumer contract. It exposes local comms
   fan-out (the intra-rig event plane) and mesh delivery (the cross-rig
   request/reply plane) through one transport-neutral surface. Existing
   `bro comms`, `bro notify`, and `bro mesh` commands do not gain a NATS
   spelling and callers do not select a NATS client. A conceptual contract
   (the implementation may choose different names) is:

   ```ts
   interface TransportFacade {
     publishEvent(event: BusEnvelope): Promise<PublishResult>
     sendMesh(envelope: MeshEnvelope): Promise<PublishResult>
     close(): Promise<void>
   }
   ```

   `BusEnvelope` is the existing local bus record and `MeshEnvelope` is
   `mesh/1`; neither is changed to contain NATS metadata. Results distinguish
   `published`, `offline`, and `rejected` so callers never mistake an
   unavailable transport for durable completion.

2. **Bridge** is the daemon-owned adapter between the local bus and NATS.
   It connects once, subscribes to the local bus, maps matching events to
   subjects, and republishes them. It is not a notify sink. The current sink
   contract is stateless HTTP-per-event (`{url, body}` with a bounded
   `AbortSignal`); a sink cannot honestly own a persistent NATS connection.
   The bridge owns connection, subscription, reconnect, drain, and close
   lifecycle. There is exactly one bridge/connection owner per daemon and
   no per-event connect/publish/close cycle.

3. **Bindings** translate an already validated envelope to a transport
   subject and back. The NATS binding carries JSON payloads with the
   unchanged `mesh/1` envelope (and the bus event shape for comms). It does
   not create a second envelope, infer `to`, or use a claimed `from` as
   provenance. The authenticated peer/account and configured binding remain
   authoritative.

The facade spans both directions: local comms events are intra-rig fan-out,
while mesh request/reply traffic is inter-rig delivery. The daemon, rather
than either command or sink, is the single place where their connection
ownership and failure policy meet.

### NATS subject grammar

Subjects are stable, lowercase, and derived from canonical rig identity:

```text
bro.<rig>.<plane>.<event>
mesh.<rig>.inbox
mesh.<rig>.reply
```

`<rig>` is the canonical subject token for `mesh://<org>/<repo>` (the
implementation MUST use one reversible, documented encoding for characters
that cannot be a NATS token separator; it MUST NOT concatenate an
ambiguous pair of identifiers). `<plane>` is `comms` or another registered
intra-rig plane; `<event>` is the validated bus topic/kind event name.
`bro.<rig>.<plane>.<event>` is fan-out and is not a durable ledger.

`mesh.<rig>.inbox` carries requests addressed to that rig. The target replies
on `mesh.<requester-rig>.reply`, with the request `thread` retained so a
reply cannot be mistaken for a new request. A NATS binding MUST reject an
empty, wildcard, or malformed mesh recipient before publish; there is no
mesh broadcast subject. Subject construction and parsing MUST use structured
components, not bare string concatenation.

Core NATS is the first phase: delivery is live while the connection exists,
with no server-side replay guarantee. JetStream is deferred to the
bro-o6968 mesh binding phase, where a stream per rig can provide offline
delivery and consumer acknowledgements. Queue groups for multi-worker rigs
are also deferred; core fan-out must not accidentally load-balance away an
event.

The bro-o6968 binding provisions one JetStream stream and explicit-ack
consumer per rig. A rejoining rig drains requests missed while it was
offline before invoking its inbox/lifecycle handler. Core mode remains
best-effort and reports missed messages; it does not claim offline delivery.

### Daemon lifecycle and adopt-first behavior

The daemon adopts an already listening NATS endpoint before attempting to
start anything:

1. Resolve the configured URL and credentials reference without printing the
   credential or putting it in argv.
2. Probe the endpoint. If it accepts a connection, use it and record
   `adopted`.
3. If it does not listen, and local NATS is enabled, start a managed
   `nats-server` child only when the executable is available on `PATH`; wait
   for readiness, then connect and record `spawned`.
4. If neither connection nor managed start succeeds, keep the local bus and
   file/git mesh paths operational and record `offline` with an actionable
   diagnostic. Never silently turn an intended NATS binding into a
   different transport.

The daemon owns the child marker, process group, reconnect backoff, and
shutdown drain. `daemon down` stops only a child that this daemon spawned;
it MUST NOT stop an adopted server. A second daemon in the same repository
must fail the existing daemon ownership lock rather than create a second
bridge. On reconnect, subscriptions are restored before the bridge reports
ready. Core NATS has no replay: events published while disconnected are
reported as missed, not fabricated as delivered.

### `bro doctor` contract

When NATS/facade is configured, `bro doctor` MUST emit one stable row (human
and `--json`) covering: configured URL (redacted to scheme/host/port),
credentials reference name (never its value), probe result, owner mode
(`adopted`, `spawned`, `unconfigured`, or `offline`), `nats-server` PATH
availability when spawning is enabled, and the last bridge error without
credentials. The row is `ok` for adopted/spawned, `warn` for unconfigured
or offline when NATS is optional, and `error` when NATS is required or the
configuration is malformed. `doctor` is read-only: it may probe but MUST
not spawn a server, publish an event, or mutate beads/git. Exit status
follows the existing doctor rule for error rows; optional offline transport
does not make an otherwise healthy rig fail.

### Offline, retry, and security semantics

Local bus publication and the state-of-record write happen before optional
bridge fan-out. A bridge publish failure is bounded, observable, and
non-blocking for the originating agent; it must not roll back or mark the
bead/git operation failed. Core NATS does not queue missed messages. A
mesh request remains recoverable through its existing beads/git or other
configured binding and may be retried idempotently by `id`/`thread`; inbound
duplicates must not create duplicate beads or lifecycle transitions.

Credentials are configured by a reference (environment variable or
credential-helper key), never a literal secret in committed config. The
resolved value is passed through the client API only; it must not appear in
argv, logs, doctor output, error text, or subject names. TLS is required for
remote endpoints unless the operator explicitly marks a loopback endpoint.
Subject ACLs follow least privilege: a rig may publish only its own
`bro.<rig>.*` and its authorized `mesh.<rig>.reply`, may subscribe to
approved peer inboxes/replies, and may not publish another rig's inbox.
The hub/leaf account mapping and onboarding policy are owned by bro-a2b0n;
JetStream stream/consumer policy is owned by bro-o6968. NATS authorization
does not grant foreign-store write authority.

### Ordered implementation slice plan

The following slices are independently mergeable. Each slice must retain the
facade contract and this spec's fail-open/offline behavior; later slices add
implementations, not incompatible consumer APIs.

1. **Facade seam and subject codec (core + tests).** Add transport-neutral
   facade/result types, validated subject construction/parsing for both
   grammars, and a fake transport used by tests. Acceptance: existing comms,
   notify, and mesh commands remain unchanged; malformed/wildcard recipients
   are rejected; round trips preserve `mesh/1`, rig identity, plane, event,
   and thread; no persistent client is created by a sink.
2. **Core-NATS bridge (daemon + fixture tests).** Implement one daemon-owned
   connection, local-bus subscription, publish mapping, bounded reconnect,
   drain, and adopt-first managed-child lifecycle. Acceptance: an existing
   listener is adopted and never stopped by `down`; an absent listener is
   spawned only when configured and available; one bridge is enforced by the
   daemon lock; offline operation leaves local bus and beads/git behavior
   green; tests use a deterministic NATS fixture or protocol stub and do not
   require a developer's ambient server.
3. **Doctor and operator diagnostics.** Add the configured NATS/facade row,
   redaction, readiness and PATH checks, and stable JSON fields. Acceptance:
   doctor never spawns, publishes, or mutates state; exit status matches the
   contract above; credentials and raw URLs/secrets are absent from output;
   adopted, spawned, unconfigured, optional-offline, required-offline, and
   malformed cases are covered.
4. **Mesh NATS binding (bro-o6968).** Route `mesh/1` request/reply through
   `mesh.<rig>.inbox/reply`, preserving provenance checks and idempotent
   `id`/`thread` handling; retain local, beads-remote, wasteland, and GitHub
   bindings. Acceptance: a live peer can request, claim, submit, accept, and
   reject without changing CLI commands; unauthorized subjects and mismatched
   `from` are rejected; core mode documents missed offline messages; a
   JetStream stream per rig and explicit consumer/ack tests prove offline
   delivery before the binding is called durable.
5. **Hub/leaf accounts and JetStream hardening (bro-a2b0n + o6968).**
   Define onboarding, account/credential mapping, ACL rollout, stream
   retention, replay, and multi-worker queue-group policy. Acceptance:
   cross-rig authorization is least privilege and tested with positive and
   negative subjects; state-of-record remains in beads/git; restart/replay,
   duplicate, expiry, and revoked-credential cases have deterministic
   evidence; JetStream is opt-in and core-NATS remains a supported live
   mode.
