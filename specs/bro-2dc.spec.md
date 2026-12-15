# bro-2dc — 🤖 marks every bro-spawned agent session in herdr

Status: approved (user picked the semantics inline)
Bead: bro-2dc

## Intent and why

The user cannot tell bro-spawned agent sessions apart from non-bro
sessions in herdr. Today the robot icon means "acp lane only" (spec
bro-l8wqu operator decision): a bro worker on a CLI provider (cursor,
devin, claude) wears `⚙️` like a human worktree, and workspaces the CLI
connector opens carry no label at all until the projector's first pass.

User decision (2026-12-15): **🤖 = every bro-spawned agent session,
regardless of provider; ⚙️ stays for human worktrees** (`bro work enter`
claim/marker arms with no live bro agent). This amends the bro-l8wqu
label contract.

## Goals

1. A live **registry-backed** bro agent (an `agents.json` entry bound to
   the worktree) marks the workspace 🤖 whatever its provider type is.
2. Foreign host sessions (user-run opencode/claude discovered from
   session planes, `sessionRows` rows) do **not** mark the robot — they
   are not bro's sessions.
3. The CLI herdr connector labels its workspace 🤖 at `worktree open`
   time — no unlabeled window before the projector converges.
4. acp lane semantics stay intact elsewhere (acp-watch, session view
   attach) — only the LABEL icon changes meaning.

## Non-goals

- No pane-title or agent-name changes — the workspace label is the surface.
- No changes to what the projector counts as live.

## The design

- `packages/herdr-kit/src/fleet/classify.ts`: `TreeProjection` gains
  `agentOwned?: true` — set by `projectTree` when any live agent row
  without a `session` field exists (registry rows never carry `session`;
  foreign sessionRows always do). `labelFor` renders 🤖 when `acp === true`
  OR `agentOwned === true`.
- `plugins/herdr/src/lanes.ts`: `robotsRead(common)` reads the same
  fleet-status docs and marks worktrees carrying `agentOwned === true`
  (both path spellings, mirroring `lanesRead`).
- `plugins/herdr/src/reconcile.ts`: `desiredLabel` takes the robot
  verdict — 🤖 when the lane is acp OR the tree is agent-owned; comment
  cites bro-2dc alongside bro-l8wqu.
- `packages/cli/src/agent-connectors/herdr.ts`: `worktree open` gains
  `--label '🤖 <basename(repoRoot)>'` — the same shape `labelFor` renders.
- Docs: BRO-17-core.spec.md's label paragraph and the code comments that
  cite bro-l8wqu note the amendment.

## Tests

- herdr-kit: `projectTree` sets `agentOwned` for a live registry row with
  a non-acp provider, does NOT set it for a live foreign session row;
  `labelFor` renders 🤖 for agent-owned non-acp.
- plugin: `robotsRead` reads agentOwned docs; `desiredLabel` renders 🤖
  for a robot-marked non-acp tree, ⚙️ for a plain armed tree.
- cli: the connector's open args carry the label (extracted pure builder).

## Constraints

- Consumer conventions: small change; verify with `npm run check:sast`
  before commit; herdr-kit/plugin/cli tests green; `check:plugins` fresh
  if bundled adapters change (plugin source changes → gen:plugins).
