---
template: brotocol/spec@2
id: BRO-73
title: bro server, API projection, and MCP surface
status: draft
area: facade-arch
owns:
  - specs/facade-arch/BRO-73-server-api-mcp.spec.md
beads: []
aliases: []
---

## Problem

bro today is a CLI plus agent-host plugins (skills, hooks, slash commands).
The architecture must also carry three further surfaces without new
mechanism: a **bro server** with its own API (serviced anywhere, not only
localhost — the distant SaaS horizon included), a **network of bro
instances** that coordinate and claim work across machines, and an **MCP
surface** whose tool list reflects the connected plugins. The constraint
that makes all three cheap instead of crazy: they are projections of the
one registration mechanism, never parallel registration systems.

## Design

### The projection principle

The resolved slot table in `bro.lock` is the single source of what bro can
do. Server endpoints and MCP tools are **projections** of that table:

- a filled command-shape slot projects to an API endpoint and, where the
  facade marks it agent-safe, an MCP tool;
- a filled query-shape slot projects to a read endpoint / MCP resource-like
  tool;
- event-shape slots never project directly — they are internal, but their
  observe-phase may emit externally (webhooks, mirror plugins).

Enabling a plugin changes the slot table at `bro setup` time; the server
and MCP surfaces change with the next lockfile build. There is no runtime
registration, consistent with invariant 2 of BRO-62. An endpoint or tool
that exists without a filled slot is a bug in the projection, not a feature.

### CLI-first forever

The server is optional. Every capability must remain reachable from the
CLI on a machine with no server running; the server is a transport over
the same facades, never a requirement. v1 deployment model: single
operator, single machine or LAN-reachable host, token auth. The SaaS
horizon (multi-tenant, hosted) is recorded as direction and must not shape
v1 mechanisms.

### Network of bro

Multiple bro instances coordinating — claiming tasks, exchanging state —
generalize the existing mesh/comms plane (the github-issue transport
already proves a no-checkout plane). Coordination semantics belong to the
`coordinate` facade (BRO-71): gates, leases, reclaim are exactly the
primitives a network needs; the network is the coordinate facade with a
non-local backend. v1 scope: claim propagation and gate waits across two
instances. Consensus, partitioning, and Byzantine anything are out of
scope — instances trust each other by configuration, never by discovery.

### MCP as consequence

The MCP server is a thin projection host: it reads the lockfile, mounts
the projected tools, and answers MCP protocol. Tool naming carries the
facade namespace; tool descriptions come from facade declarations, not
per-plugin prose. Trust tiers apply unchanged — a tool projected from an
untrusted-tier implementation must not be mounted.

## Open points

- Exact projection rules per slot shape (which command slots are
  agent-safe for MCP, rate/timeout mapping onto SlotContract.timeoutMs).
- Whether the server is a facade-plugin itself (slot `serve.host`) or
  bootstrap-core machinery — bet: facade-plugin, since safe mode must boot
  without it and recovery never needs it.
- Wire auth model beyond operator tokens (defer; SaaS horizon).
- Cross-instance lockfile drift: what `coordinate` does when two instances
  resolve different plugin sets (bet: nothing — coordination is
  backend-level, plugin sets are operator business).
