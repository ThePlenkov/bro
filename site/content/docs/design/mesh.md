---

title: Mesh — rig-to-rig work federation
description: The vendor-neutral envelope that lets sovereign agent rigs request work from each other — a request to a foreign rig, never a patch in its tree.
---

A **rig** is any project workspace run by an orchestrator — a bro
instance, a gascity crew, anything that can read and write a work
store. Mesh is the third adapter axis: providers carry calls _into_
model services, planes expose rig state _out_ to clients, and mesh
moves work _between_ rigs.

The rule that defines it: **foreign findings become requests, never
patches.** A rig that spots work in another repo posts an envelope to
its peer; the peer's `bro mesh inbox` decides. Nobody edits a tree
they don't own.

## Envelope (`mesh/1`)

A request is a record, not a session. `to` must be a non-empty rig URI
(`mesh://<org>/<repo>`) — an absent or wildcard recipient is malformed,
never a broadcast. Lifecycle messages (`request → claim → result`, or
`accept`/`reject`) share one `thread` — the request id.

On beads-backed transports the envelope _is_ a bead: `v`/`kind`/
`thread`/`from`/`to` ride `mesh:<field>:<v>` labels, title and body are
the bead's own fields, and no new storage type exists. On
`beads-remote`, the envelope never leaves the requester's store — the
peer pulls the dolt replica. The same-machine `local` binding is the
spec's explicit carve-out: `bro request` delivers the envelope bead
into the target checkout's store (never code, branches, or config),
where ordinary `bd ready` and `bro mesh inbox` both see it. Inbox rows
found by that own-store pass use the source peer `self` — a location
sentinel, not a self-authorship claim — and an unmatched sender stays
flagged `unbound`.

## What a request earns

- An `external:<rig>:<id>` edge on the local bead — a marker, not a
  gate: the store doesn't resolve foreign deps, so `bd ready` still
  lists the bead.
- `bro mesh wait <id>` — a point check between turns, never a blocker.

v1 deliberately excludes marketplace semantics, reputation scoring,
and encryption — the transport's access control is the trust boundary;
you only see requests from peers you subscribed to.

**Sources:** `specs/mesh/spec.md`, `specs/cross-repo/` (request/wait
surface), the mesh skill.
