---
id: bro-w1i
title: 'Session tree in the ledger — parent_sid, origin, trace_id'
status: draft
template: brotocol/spec@2
area: sessions
owns:
  - packages/core/src/ledger-store.ts
  - packages/core/src/ledger.ts
beads:
  - bro-w1i
---

# bro-w1i — Session tree in the ledger: parent_sid, origin, trace_id

## Problem

bro tracks agent sessions but not their ancestry. The ledger's
`sessions` table carries one link level — `spawned_by`, the
`BRO_AGENT_ID` badge the hook spool records (`packages/core/src/hook-spool.ts`)
— so `bro msg` can resolve a spawned worker one hop, but nothing can
answer "which sessions belong to this session's tree". Three session
kinds are invisible or unlinked:

1. **ACP child sessions** never reach the ledger at all:
   `upsertSession` runs only from the hook-spool ingest
   (`packages/core/src/ledger-store.ts`), while bro serve's ACP plane
   produces OTel spans and the serve-turns journal only.
2. **herdr-spawned workers** land with a `spawned_by` badge (the
   connector pins `BRO_AGENT_ID`/`BRO_SESSION_ID` through
   `prepareSpawn`), but the parent link is a name, not a session, and
   an operator's own herdr panes have no row parent at all.
3. **Trace topology already exists but is not joinable**: every spawn
   path hands `TRACEPARENT` down (`packages/providers/src/otel.ts`,
   `acp-worker.ts:742`, `loop-spawn.ts`, `agents.ts`), so the tree is
   encoded in Tempo, yet a ledger row cannot be joined to its trace.

The trace plane (hookkeeper collector for codex/claude/cursor, bro's
own OTel emit for serve/ACP) is history and topology; the ledger is
the synchronous local registry hooks, gates and `bro msg` read. The
tree must exist in the ledger as registry state, with the trace id as
the join key to the traces.

## Design

### Schema

```sql
ALTER TABLE sessions ADD COLUMN parent_sid TEXT;
ALTER TABLE sessions ADD COLUMN origin TEXT;
ALTER TABLE sessions ADD COLUMN trace_id TEXT;
CREATE INDEX IF NOT EXISTS sessions_parent ON sessions(host, parent_sid);
```

- `parent_sid` — the parent session's `sid` on the same `host`; NULL
  = root. Set at spawn time; hook ingest never overwrites it
  (COALESCE keeps spawn-row values, same rule as `spawned_by`).
- `origin` — the session plane that produced the row:
  `interactive | subagent | acp-child | herdr-worker`. NULL means
  "unknown/legacy row" — never coerced to `interactive`.
- `trace_id` — the trace the session's spans join (the `TRACEPARENT`
  trace id pinned at spawn). Makes ledger → Tempo joins a simple
  attribute lookup; NULL when telemetry is off.

### Write path — spawn sites register the child

Spawn sites already know the parent (they pin the child's env). Each
adds one registry call through a new `LedgerFacade.registerSession`
(upsert, `state: 'live'`) before/with the spawn:

- `agent-connectors/core.ts` `prepareSpawn` path: `origin` =
  `subagent` (or `herdr-worker` when the backend is herdr);
  `parent_sid` = the spawner's own `BRO_SESSION_ID` env; `trace_id` =
  the trace id of the `TRACEPARENT` the spawn hands down.
- `providers/acp-worker.ts`: `origin` = `acp-child`; `host` = `acp`
  (the plane, since no CLI client hooks exist for it); `parent_sid` =
  the serve session's `BRO_SESSION_ID` when pinned; `trace_id` = the
  serve span's trace (itself joined to an instrumented caller's trace
  via the incoming `traceparent` header).
- `loop-spawn.ts` / `agents.ts`: same as the connector path.

Hook ingest keeps its current upsert — a session a hook observes that
spawn registration missed still gets its row, minus the parent fields.

### Read path

- `bro sessions` rows gain `parent`, `origin`, `trace` (JSON) and
  `bro sessions --tree` renders the forest: roots first, children
  indented under `parent_sid`, `—` for unknown parents. Sorting and
  the existing derived `state` rules are unchanged.
- `bro msg` resolution is unchanged (still `spawned_by`-based); the
  tree is a view, not a new routing authority.

### Identity and fallback

`parent_sid` comes only from spawn-site knowledge (env pins). A
`/proc` ancestry walk (pid + `pid_start`, already captured) is a
possible later enrichment for unbadged children; it is explicitly out
of scope here — detached and herdr processes reparent, so env badges
stay the source of truth.

## Verify

- ingest tests: hook upsert preserves spawn-written `parent_sid` /
  `origin` / `trace_id` (COALESCE semantics);
- connector tests: cursor/codex/herdr spawns register the child row
  with the right `origin`, `parent_sid`, `trace_id`;
- acp-worker test: an ACP child session produces a ledger row with
  `host='acp'`, `origin='acp-child'` and the serve trace id;
- `bro sessions --tree` renders a spawn→hook forest from fixtures,
  including an unknown-parent root;
- legacy DB migration: opening a pre-existing ledger adds the columns
  (NULL-filled) without rewriting rows;
- whole-repo build and typecheck pass.

## Out of scope

- no `/proc` ancestry fallback (follow-up bead if needed);
- no changes to hookkeeper, the OTel emit plane, or Tempo wiring;
- no AHP transcript metadata changes;
- no new `bro msg` routing semantics.
