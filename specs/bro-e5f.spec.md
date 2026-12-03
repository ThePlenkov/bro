# bro-e5f — opencode backlog pane — per-directory board + ready ages

## Problem

The bro TUI widget in opencode never shows the backlog: in every project the
sidebar stays hidden, and `/bro status` inside a TUI session reads zeros for a
live rig. The first ask for the opencode panes is the backlog view — beads in
work plus the top ready items worth picking up — visible without leaving the
TUI.

Root cause (verified 2026-12-03, opencode 2.4.3):

1. The server half of the opencode plugin binds one directory at setup time
   (`makeCore({ directory: ctx.location?.directory ?? process.cwd() })`) and
   `board()` runs `bro status --json` there. Under the shared background
   service (`opencode serve --service`, booted in `$HOME`) that directory is
   `/home/pplenkov` — not a rig — so the board is always empty.
2. The sidebar widget renders only when `boardHasContent()` is true, so an
   empty board hides the widget by design. The design is fine; the data is
   wrong.
3. Verified non-path: the RPC handler context carries only `error`/`signal`
   (DeepWiki on sst/opencode) — the requesting client's location does NOT
   reach the handler. The per-request directory must travel in the input.

## Design

### Per-directory board RPC

Contract `Bro.board` input grows an optional `directory`:

```ts
board(input: { directory?: string }): Promise<BroBoard>
```

Server half:

- Validate: `directory` must be a non-empty string; anything else (absent,
  wrong type, empty) falls back to the setup-time directory — the current
  behavior, so old clients and the HTTP default path stay correct.
- `boardSnapshot()` resolves the CLI invocation with `cwd = directory`.
- Trust: the caller is a local client passing a local path — the same trust
  level the tool path (`bro_status` etc.) already has; no new surface.

TUI half (`tui.tsx`):

- Every board fetch passes `{ directory: context.location?.directory }` —
  absent when the host gives no location, degrading to today's behavior.

### Ages in `bro status --json`

The CLI's status payload adds `created` (epoch ms) to each bead entry in
`beads.ready` and `beads.inProgress`. bd already stores it; this is payload
plumbing only.

### Render

Widget rows show `P{n} · {age}` (`3d`, `5h`, `just now` — coarse buckets;
`>30d` renders as the raw date). Items stay read-only rows; no interactivity
beyond the existing collapse toggle.

Non-goals:

- No write methods (claim / enter worktree) in the RPC contract — picking up
  work stays `bro flow next` / `/bro`. That is the follow-up pane (variant B).
- No per-request location via the opencode RPC context — the host does not
  pass it (see root cause 3).
- No changes to other adapters (pi/omp/kilo) in this PR; they share
  `adapter-core`, not the opencode RPC surface.

## Plan

- [ ] CLI: `bro status --json` carries `created` on bead entries (+ test).
- [ ] Adapter source: `board` validates `input.directory`, snapshot runs with
      that cwd (+ tests: absent/empty/wrong type/valid).
- [ ] TUI source: board fetches pass the session's directory.
- [ ] `npm run gen:plugins` — regenerate the three opencode modules.
- [ ] Age formatting helper + widget render `P{n} · {age}` (+ tests).
- [ ] `npm test`, `check:plugins`, `bro plugins list` = installed.
- [ ] Manual verify: HTTP RPC `{"input":{"directory":<rig>}}` returns the
      rig's board; TUI in a rig shows in-work + top ready; non-rig stays
      hidden (designed idle state).
