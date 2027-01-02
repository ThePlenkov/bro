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
- a filled query-shape slot projects to a read endpoint and, when its
  effective BRO-63 `mcp.projection` policy is `projected` or
  `projected-readonly` — absent metadata means `projected` — an MCP
  resource-like tool; `operator-only` suppresses the MCP row while leaving
  CLI/server operator transport intact;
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

### Server endpoint projection v1

The server projection lives at key `"bro-73.serverEndpoints"` and has
schema `"bro-73.serverEndpoints.v1"`:

```ts
interface ServerEndpointsProjection {
  schema: "bro-73.serverEndpoints.v1";
  endpoints: {
    slot: string;              // canonical lockfile slot id
    shape: "command" | "query";
    method: "POST" | "GET";
    path: string;              // /api/v1/slots/<encodeURIComponent(slot)>
    timeoutMs: number;         // copied from the slot contract at setup
  }[];
}
```

Rows are unique and sorted by UTF-8 byte order of `slot`. A row exists
exactly when the named command/query slot is filled in `bro.lock`; event
slots and unfilled slots never have rows. The endpoint path carries the
whole slot id as one percent-encoded segment so a registry namespace slash
cannot become path structure. The row deliberately does not duplicate the
active implementation list: runtime joins `slot` back to the lockfile slot
table and verifies that the slot is filled before mounting. An inherited or
hand-written projection input is never law; setup regenerates this key from
the current contracts and slot table.

The v1 server binds loopback by default (`127.0.0.1`); a LAN bind is an
explicit operator choice. Every request requires
`Authorization: Bearer <token>`, including health and endpoint-index reads.
The token is startup input and must never be carried in argv. Server start
reads the lockfile once; restarting the server is the only reload boundary
after `bro setup`. Hot reload would be runtime resolution by another name.
`/api/v1/health` and `/api/v1/endpoints` are bootstrap transport metadata,
not facade capability projections; capability routes live only under
`/api/v1/slots/`.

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

The MCP projection lives at key `"bro-73.mcpTools"` and has schema
`"bro-73.mcpTools.v1"`:

```ts
interface McpToolRowBase {
  slot: string;                // canonical lockfile slot id
  name: string;                // bro_ prefix; @ becomes an extra _, / and . become _
  description: string;         // facade declaration, never plugin prose
  inputSchema: {               // canonical BRO-71 op-envelope schema
    type: "object";
    properties: { op: { type: "string" } };
    required: ["op"];
    additionalProperties: true;
  };
  timeoutMs: number;           // copied from the slot contract at setup
}

type McpToolRow =
  | (McpToolRowBase & { shape: "command"; projectionPolicy?: never })
  | (McpToolRowBase & {
      shape: "query";
      projectionPolicy: "projected" | "projected-readonly"; // required effective BRO-63 policy
    });

interface McpToolsProjection {
  schema: "bro-73.mcpTools.v1";
  protocolVersion: "2025-11-25";
  transports: ["stdio"];
  tools: McpToolRow[];
}
```

Rows are unique and sorted by UTF-8 byte order of `slot`. A row exists for
a filled query slot whose effective BRO-63 `mcp.projection` is `projected`
or `projected-readonly` (absent metadata means `projected`), and for a
filled command slot only when its facade contract explicitly carries
`mcp.agentSafe: true` (BRO-63). Event slots, unfilled slots,
`operator-only` query slots, and unmarked command slots never have rows.
A query row copies the effective query projection policy rather than
rederiving it, so the mounted surface is auditable against the facade
declaration; command rows omit that field.

The v1 protocol version is exactly MCP `2025-11-25`. If a client offers an older
dialect, the server answers with the locked v1 version rather than silently
downgrading the projection; MCP-standard client negotiation then decides
whether the client can continue. That boundary never rederives or alters the
locked tool rows. Stdio is the only v1 transport.
Streamable HTTP/SSE belongs to the server transport after auth and session
semantics settle, and mesh is coordination rather than an MCP transport.

A missing facade description uses BRO-63's deterministic fallback,
`Invoke <slot> (<shape>).`; it is never plugin prose or runtime invention.
Tool names are deterministic and injective for the BRO-63/BRO-65 grammar:
`task.query` becomes `bro_task_query`, and `@broject/task.query` becomes
`bro__broject_task_query`. Underscore is outside slot id and registry
namespace alphabets, so the separator rewrite cannot merge distinct slots.
The input schema is deliberately only the BRO-71 invocation envelope — an
object with string discriminator `op`. Slot-specific payload typing remains
TypeScript contract law and is not copied into `bro.lock` (BRO-63); the MCP
skeleton must not invent a parallel runtime schema system. Runtime joins
`slot` back to the lockfile slot table, verifies that it is filled, and
omits the tool with explicit provenance if any active implementation is
`untrusted`. As with server endpoints, startup reads the lockfile once;
restart after `bro setup` is the only reload boundary. A missing default
lockfile is the zero-plugin surface; an explicitly operator-selected lock
path that does not exist is an input error rather than a fake empty surface.
Until facade invocation lands, a projected `tools/call` answers a loud
`mcp.execution_unimplemented` tool result rather than pretending success.

## Open points

- Which command slots are agent-safe for MCP, and rate/timeout mapping
  onto SlotContract.timeoutMs once invocation lands.
- Whether the server is a facade-plugin itself (slot `serve.host`) or
  bootstrap-core machinery — bet: facade-plugin, since safe mode must boot
  without it and recovery never needs it.
- Wire auth model beyond operator tokens (defer; SaaS horizon).
- Cross-instance lockfile drift: what `coordinate` does when two instances
  resolve different plugin sets (bet: nothing — coordination is
  backend-level, plugin sets are operator business).
