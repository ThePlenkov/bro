---
title: "bro mesh"
description: "Inter-rig work federation over local, beads-remote, GitHub, Wasteland, and NATS bindings"
---

**`bro mesh`** — Inter-rig work federation: me|peers|pull|inbox|request|claim|done|accept|reject|wait

`bro mesh me|peers|pull|inbox|request|claim|done|accept|reject|wait`

| | |
| --- | --- |
| group | `mesh` |
| npm latest | `0.3.0` — new in `0.4.0`: accept, reject |
| skill | `mesh` |
| config | `mesh` in bro.config |
| guide | [commands/mesh](/docs/commands/mesh) |

Peer bindings are `local`, `beads-remote`, `github`, `wasteland`, or
`nats`. The first four read or write through their configured checkout,
Dolt replica, issue/comment, or commons transport. A NATS peer uses the
configured endpoint (`url`/`remote`) and carries the unchanged `mesh/1`
envelope on `mesh.<rig>.inbox` and `mesh.<rig>.reply`; `credentialsRef`
keeps credentials out of the envelope and command arguments.

When mesh NATS is configured, the daemon owns one bridge connection. It
adopts a listening server, or spawns one when `allowSpawn` is enabled, and
reports `adopted`, `spawned`, or `offline`. NATS bindings can use a
JetStream stream and explicit consumer acknowledgements, so a rejoining
peer drains requests missed while offline; core NATS remains live-only.
