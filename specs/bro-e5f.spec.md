---
template: brotocol/spec@2
id: BRO-22
title: opencode backlog pane — location-routed board + ready ages
status: draft
area: opencode
owns: []
beads: []
aliases:
  - bro-e5f
---

# BRO-22 — opencode backlog pane — location-routed board + ready ages

## Problem

The bro TUI widget in opencode never shows the backlog: in every project the
sidebar stays hidden, and `/bro status` inside a TUI session reads zeros for a
live rig. The first ask for the opencode panes is the backlog view — beads in
work plus the top ready items worth picking up — visible without leaving the
TUI.

Observed cause (verified 2026-12-03, opencode 2.4.3): the TUI calls
`client.rpc(Bro).board({})` without a location. The server then resolves the
RPC in its default location. Under the shared background service that default
is the service startup directory (commonly `$HOME`), not the project the TUI
is attached to, so `bro status --json` reads an empty non-rig and
`boardHasContent()` hides the widget as designed.

A tempting design is to make the directory part of the `Bro.board` input.
That design is rejected: opencode already carries the request location
out-of-band:

- `packages/protocol/src/groups/rpc.ts` declares `query: LocationQuery` on
  `POST /api/rpc/:rpcID/:method`.
- `packages/protocol/src/api.ts` mounts
  `RpcGroup.middleware(locationMiddleware)`.
- `packages/server/src/location.ts` reads `location[directory]` (or the
  `x-opencode-directory` header) and provides the matching location-scoped
  services; omission falls back to `process.cwd()`.
- `packages/client/src/promise/rpc.ts` accepts a second RPC-call options
  argument with `location?: { directory?: string }`.
- TUI plugin `context.location` is the host-synced current location.

The RPC handler context itself still carries only `error`/`signal`; the point
is that it does not need the caller directory. Location routing happens before
the handler, at the opencode HTTP/service layer.

## Design

### Use opencode location routing; do not widen the RPC input

`Bro.board`'s input stays empty:

```ts
board({}): Promise<BroBoard>
```

The TUI passes the current location through the RPC client's existing second
argument:

```ts
const directory = context.location?.directory;
if (directory === undefined) return;
await client().rpc(Bro).board({}, { location: { directory } });
```

The widget does not fetch while the host-synced location is absent. Omitting
the query would fall back to the server default, which is exactly the failure
mode being fixed and can display another project's board under a shared
service. The RPC endpoint keeps that default behavior for older/manual
clients, but the TUI waits until it can name its project location.

When the location is present, opencode's location middleware selects or boots
the location-scoped plugin instance, so the server half's existing setup-time
`ctx.location?.directory` is already the requested project directory. No
`cwd` override is added to `boardSnapshot()` or `core.exec()`.

This is also the security boundary. A caller that can reach the opencode API
can already address locations on every location-scoped endpoint — including
this RPC route today; bro does not add a new caller-supplied-path
capability. A nonexistent directory is rejected by opencode's location layer
before the RPC handler runs. There is no rig-registry check: opencode can open
any directory, bro-ness is the resulting data state (empty board/hidden
widget), and first-opening a rig must work before it appears in any registry.

### No stale cross-project board

The board view is keyed to the location that produced it. When
`context.location?.directory` changes or becomes absent, the TUI clears the
current snapshot; when a directory is present it refreshes immediately. A
fetch result is applied only if its directory is still current when the
promise resolves. The poll loop remains the recovery path while the new
location's plugins finish loading. A failed refresh may keep the last
snapshot for the same directory, but must never show project A's board while
project B is selected or while no trustworthy location is known.

### Location-scoped events

opencode's event stream is global across server locations, and RPC event
envelopes carry a required public `location`. The TUI handles `changed` and
`attention` only when `event.location.directory` matches the current board
location. Events remain triggers, never board data: a matching `changed`
refresh still reads through the location-routed `board` call.

### Ages and priorities in `bro status --json`

The CLI's bead rows gain an optional `created_at` ISO 8601 string in
`beads.ready` and `beads.inProgress`. That spelling matches the existing
bead-row contract style (`issue_type`, and `created_at` in `next.schema.json`).
bd already emits the field; the backend-neutral facade carries it when the
backend provides one and omits it otherwise.

`priority` already exists on CLI bead rows, but the opencode RPC contract and
`parseBeads()` currently drop it. The RPC boundary uses camelCase and converts
`created_at` with `Date.parse` into epoch-ms `createdAt` for age arithmetic.
`BroBead` and the RPC JSON schema carry both optional fields:

```ts
interface BroBead {
  id: string;
  title: string;
  assignee?: string;
  priority?: number;
  createdAt?: number;
}
```

`parseBeads()` passes through integer `priority` and converts a valid ISO
`created_at` to integer epoch-ms `createdAt`; missing or unparsable metadata is
omitted, and bad rows degrade exactly like the existing defensive parser.

### Render

Ready rows render the priority and age when present:

```text
P1 · 3d  —  bead title
```

Age buckets are coarse and deterministic: under five minutes renders
`just now`; under 48 hours renders rounded hours (`5h`); under 30 days renders
rounded days (`3d`); older rows render the raw `YYYY-MM-DD` date.
Missing priority omits `P{n}`; missing `createdAt` omits the age.
In-work rows use the same compact metadata when available. The backlog
view shows in-work items plus the top five ready rows. Items stay read-only
rows; no interactivity beyond the existing collapse toggle.

Non-goals:

- No `directory` field in the `Bro.board` input or in any other bro RPC
  method input.
- No write methods (claim / enter worktree) in the RPC contract — picking up
  work stays `bro flow next` / `/bro`. That is the follow-up pane (variant B).
- No changes to other adapters (pi/omp/kilo) in this PR; they share
  `adapter-core`, not the opencode RPC surface.
- No opencode upstream change. Location routing is already present in 2.4.3.

## Plan

- [ ] TUI source: pass `{ location: { directory } }` as RPC-call options on
      every board fetch; skip fetching and clear the snapshot while the
      location is absent; filter RPC events to the current location (+ tests
      for routed, absent, switching, and cross-location events).
- [ ] CLI: `bro status --json` carries optional ISO `created_at` on bead
      entries (+ tests for pass-through and absent backend timestamps).
- [ ] Contract: add optional `created_at` to the fleet-status `BeadRow` schema
      and keep the emitted payload/schema in lockstep.
- [ ] RPC contract/parser: carry optional `priority` and epoch-ms `createdAt`
      on `BroBead` (+ parser tests for conversion and invalid timestamps).
- [ ] Age formatting helper + widget render `P{n} · {age}` with fallbacks
      (+ tests); show top five ready rows.
- [ ] `npm run gen:plugins` — regenerate the three opencode modules.
- [ ] `npm test`, `npm run check:contract`, `npm run check:plugins`,
      `bro plugins list` = installed.

## Verify

- Unit/integration: RPC input schema remains empty; the TUI client receives
  the location in call options; no directory appears in the method payload;
  an absent host location performs no default-location fallback fetch;
  cross-location events neither refresh nor notify the current view.
- Manual verify against the shared service:
  `POST /api/rpc/bro/board?location[directory]=<rig>` with body
  `{"input":{}}` returns the rig's board; omitting the query preserves the
  current default-location behavior.
- Manual TUI verify: a rig location shows in-work + top ready with priority
  and age; switching locations never shows the previous project's board; a
  non-rig location stays hidden (designed idle state).
