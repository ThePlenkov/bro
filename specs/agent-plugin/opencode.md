---
parent: agent-plugin
---

# agent-plugin/opencode — the opencode adapter

## Problem

opencode loads plugins as directories over its native V2 plugin bus and
raises a TUI half only for a package that also has a server. The bro
adapter is therefore not a `hooks.json` — it is a three-module
extension — but it must still deliver the same lifecycle contract as the
hook-shaped clients, plus the push channel that turns bro from something
an agent polls into something that arrives.

## Design

- **Install**: `"plugin": ["@broject/bro"]` in `opencode.json`, or
  `bro clients install opencode` → `~/.config/opencode/plugins/bro`
  (global) / `.opencode/plugins/bro` (local). This directory is a
  **catalog plugin** — the three modules belong together.
- **`index.ts`** — the server half, a `bundleAdapter` bundle of
  `packages/agent-plugins/opencode/src/opencode.ts` — the shared
  adapter core folded in, `@opencode/plugin` kept external, `rpc.ts`
  inlined: the
  context/compaction/prompt session hooks, the tool guard + result
  enrichment, the permission evaluate hook, the shell env, the bro tool
  namespace (`bro_status`, `bro_convoy_status`, `bro_act_status`,
  `bro_fleet`, `bro_next`, `bro_drill_status`, `bro_review_threads`),
  the `/bro` and `/act` commands, bro's skills registered into opencode's
  skill registry, and the RPC registration — the `bro` contract: the
  `board`, `notify` and `prompt` methods plus the `changed` and
  `attention` events, the channel bro pushes state INTO opencode through.
- **`rpc.ts` / `tui.tsx`** — the RPC client and the terminal half (the
  TUI raises only because the server half exists).
- **Skills**: installed as a directory, bro's skills reach opencode
  through opencode's own plane — the run root's `.agents/skills/`, where
  `bro skills sync` puts them (`--root <dir>`, default the current
  directory) — so the plugin-side registration and the agents-skills
  plane never double-register.
- Generated-adapter direction: the server half already folds the shared
  core (`packages/agent-plugins/adapter-core/`) via bundling, the way pi
  and omp do; a divergence between the emitted artifact and a fresh
  bundle is drift to regenerate, not a fork to maintain.

## Verify

- `bro clients list` shows opencode installed in exactly one scope —
  opencode loads both scopes' plugin dirs without dedupe, so the
  singleScope convergence (AGT-6 §Install, bro-b7mae) installs to one
  scope and removes the losing copy.
- RPC board state pushes (`changed` / `attention`) reach an open TUI
  without the agent polling.
- Skills register exactly once across both paths (plugin-adjacent and
  the run root's `.agents/skills/`).
