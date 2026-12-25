---
id: bro-w1i
title: 'Session tree in the ledger — parent key, origin, trace_id'
status: draft
template: brotocol/spec@2
area: sessions
owns:
  - packages/core/src/ledger-store.ts
  - packages/core/src/ledger.ts
  - packages/cli/src/agent-connectors/core.ts
  - packages/providers/src/acp-worker.ts
  - packages/cli/src/commands/serve-acp.ts
  - packages/cli/src/commands/loop-spawn.ts
  - packages/cli/src/commands/agents.ts
  - packages/cli/src/commands/sessions.ts
beads:
  - bro-w1i
---

# bro-w1i — Session tree in the ledger: parent key, origin, trace_id

## Problem

bro tracks agent sessions but not their ancestry. The ledger's
`sessions` table carries one link level — `spawned_by`, the
`BRO_AGENT_ID` badge the hook spool records (`packages/core/src/hook-spool.ts`)
— so `bro msg` can resolve a spawned worker one hop, but nothing can
answer "which sessions belong to this session's tree". Three session
kinds are invisible or unlinked:

1. **ACP child sessions** never reach the ledger at all:
   `upsertSession` runs only from the hook-spool ingest
   (`packages/core/src/ledger-store.ts`), while the serve ACP plane
   (`packages/cli/src/commands/serve-acp.ts`) produces OTel spans and
   the serve-turns journal only.
2. **herdr-spawned workers** land with a `spawned_by` badge (the
   connector pins `BRO_AGENT_ID`/`BRO_SESSION_ID` through
   `packages/cli/src/agent-connectors/core.ts` `prepareSpawn`), but
   the parent link is a name, not a session, and an operator's own
   herdr panes have no row parent at all.
3. **Trace topology already exists but is not joinable**: every spawn
   path hands `TRACEPARENT` down (`packages/providers/src/otel.ts`,
   `packages/providers/src/acp-worker.ts:742`,
   `packages/cli/src/commands/loop-spawn.ts`,
   `packages/cli/src/commands/agents.ts`), so the tree is encoded in
   Tempo, yet a ledger row cannot be joined to its trace.

The trace plane (hookkeeper collector for codex/claude/cursor, bro's
own OTel emit for serve/ACP) is history and topology; the ledger is
the synchronous local registry hooks, gates and `bro msg` read. The
tree must exist in the ledger as registry state, with the trace id as
the join key to the traces.

## Design

This spec declares **new facade surface**: `LedgerFacade.registerSession`
and the four `sessions` columns below do not exist yet — adding them
is the implementation work this spec owns (bro-w1i), not a defect of
the document.

### Schema

```sql
ALTER TABLE sessions ADD COLUMN parent_sid TEXT;
ALTER TABLE sessions ADD COLUMN parent_host TEXT;
ALTER TABLE sessions ADD COLUMN origin TEXT;
ALTER TABLE sessions ADD COLUMN trace_id TEXT;
CREATE INDEX IF NOT EXISTS sessions_parent ON sessions(parent_host, parent_sid);
```

- **Parent key is `(parent_host, parent_sid)`** — the parent's full
  ledger key, never assumed same-host. A parent and child may run
  different clients (`claude` parent, `codex` child) and an ACP child
  (`host='acp'`) may have its parent on any CLI host; the same-host
  rule would orphan both. `parent_host` NULL means same-host (the
  common subagent case); set whenever the parent lives on another
  plane.
- `parent_sid` / `parent_host` — set at spawn/registration time; hook
  ingest never overwrites them (COALESCE keeps written values, same
  rule as `spawned_by`).
- `origin` — the session plane that produced the row:
  `interactive | subagent | acp-child | herdr-worker`. NULL means
  "unknown/legacy row" — never coerced to `interactive`.
- `trace_id` — the trace the session's spans join (the `TRACEPARENT`
  trace id pinned at spawn). Makes ledger → Tempo joins a simple
  attribute lookup; NULL when telemetry is off.
- **Migration is guarded per column** — the same shape as the claims
  migration (`PRAGMA table_info` column check before each
  `ADD COLUMN`, `packages/core/src/ledger-store.ts:779`): opening an
  already-migrated ledger is a no-op, never a duplicate-column error.
  The block above is the target shape, not the literal migration.

### Write path — two registration routes, one row

**Route 1 — serve ACP children (direct registration, real key).** The
serve plane owns the child's session identity: `session/new` in
`packages/cli/src/commands/serve-acp.ts` receives the session table
verbatim and obtains the upstream session id there. It calls
`LedgerFacade.registerSession({ host: 'acp', sid: <upstream session
id>, origin: 'acp-child', parentSid, parentHost, traceId })` — the
same `(host, sid)` the serve plane addresses on every later turn, so
no reconciliation exists or is needed.

**Route 2 — connector spawns (registry back-fill, no guessed key).**
A spawn site (`packages/cli/src/agent-connectors/core.ts`
`prepareSpawn`, `packages/cli/src/commands/loop-spawn.ts`,
`packages/cli/src/commands/agents.ts`) cannot know the child's future
hook-native sid: `BRO_SESSION_ID` pins `agentId`, while hook ingest
reads the client's native session id from its payload — the two may
differ, and a spawn-time row keyed by the pin would split ancestry
from activity across two rows. Spawn therefore writes the edge into
the **agent registry** (the existing `<git-common>/bro/agents.json`
row, already keyed by `agentId`): `parentSid`, `parentHost`,
`origin` (`subagent`, or `herdr-worker` for the herdr backend), and
`traceId` (the `TRACEPARENT` trace handed down). Hook ingest is
extended by one join: when a session row upserts whose `spawned_by`
resolves to a registry row, the store back-fills the row's
`parent_sid`/`parent_host`/`origin`/`trace_id` from the registry
(COALESCE — spawn-side values win once written; the spawn itself
never inserts a `sessions` row on this route).

Registration and ingest therefore converge on one row per session,
keyed by the hook-native `(host, sid)`; a worker whose payload sid
differs from its `agentId` still ends up with one enriched row.

**Lifecycle.** Route 1 writes `state: 'live'` only after the upstream
session is accepted; the serve plane marks the row `'ended'` when the
ACP session closes (the close already flows through
`packages/cli/src/commands/serve-acp.ts`), so an ACP child that
finishes without client hooks does not stay live. A Route 1 spawn
failure writes `'ended'` with the spawn error outcome (the existing
ledger outcome vocabulary) at the key it already owns; a retry
re-registers `'live'` over the same key, parent fields preserved by
COALESCE. A Route 2 spawn failure writes **no** `sessions` row —
before hooks land there is no native key to key it with — so the
failure lives in the registry edge (the row's attempt outcome) until
a successful spawn produces hooks; the ledger row then appears,
enriched, through the normal ingest back-fill. The derived
`interrupted` rule (a live row whose last event predates this boot)
is unchanged and still applies to hook-fed rows.

### Read path

- `bro sessions` rows gain `parent`, `origin`, `trace` (JSON) and
  `bro sessions --tree` renders the forest: roots first, children
  indented under their `(parent_host, parent_sid)` key, `—` for
  unknown parents. A cross-plane child renders under its parent
  wherever the parent sits. Sorting and the existing derived `state`
  rules are unchanged.
- `bro msg` resolution is unchanged (still `spawned_by`-based); the
  tree is a view, not a new routing authority.

### Identity and fallback

Parent identity comes from spawn-site knowledge (env pins, the serve
session) and the agent registry — never from guessing the child's
key. A `/proc` ancestry walk (pid + `pid_start`, already captured) is
a possible later enrichment for unbadged children; it is explicitly
out of scope here — detached and herdr processes reparent, so env
badges stay the source of truth.

## Verify

- ingest tests: hook upsert preserves written `parent_sid` /
  `parent_host` / `origin` / `trace_id` (COALESCE semantics);
- registry back-fill test: a spawn writes the registry edge, hook
  ingest lands the native-sid row, and the result is ONE enriched
  session row (spawn key ≠ payload sid is the fixture);
- serve test: an ACP `session/new` registers a row with
  `host='acp'`, the upstream session id, `origin='acp-child'` and the
  serve trace id; session close marks it `'ended'`;
- mixed-client tree fixture: a `claude` parent with a `codex` child
  and an `acp` child all render under the parent in
  `bro sessions --tree` — no unknown-parent roots;
- lifecycle tests: spawn failure leaves `'ended'`, retry re-registers
  `'live'` with parent fields preserved;
- guarded migration: opening an already-migrated ledger is a no-op;
- `bro sessions --tree` renders a spawn→hook forest from fixtures,
  including an unknown-parent root;
- whole-repo build and typecheck pass.

## Out of scope

- no `/proc` ancestry fallback (follow-up bead if needed);
- no changes to hookkeeper, the OTel emit plane, or Tempo wiring;
- no AHP transcript metadata changes;
- no new `bro msg` routing semantics.
