---
template: brotocol/spec@2
id: BRO-10
title: Mesh federation
status: active
area: mesh
owns: []
beads: []
aliases: []
---

## Problem

## Design

## Verify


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

| Binding        | Model | When |
|----------------|-------|------|
| `local`        | `bd create` into a same-machine checkout's store — direct drop | dev workstation, today's manual flow |
| `beads-remote` | **read federation**: subscribe to peer `refs/dolt/data` over the repo's own git remote; inbound = beads addressed to my rig | the mesh default |
| `wasteland`    | adapter over `wl-commons` wanted board | public rigs, reputation |
| `github`       | issue transport, a comment carries the record | repos without federation access |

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
