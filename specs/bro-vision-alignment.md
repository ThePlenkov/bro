# bro vision alignment — one system, many host adapters

Status: **positioning spec** — documentation and metadata alignment only; no CLI or hook behavior is authorized by this document.
Baseline: interview with Petr, 2026-12-28; architecture direction in `specs/bro-381-cli-groups.md`.

## 1. Canonical vision

bro is the bookkeeping core, orchestration engine, and self-correction machinery that coding agents plug into.

The system has three layers:

1. **Core CLI** — a limited set of facade contracts, small enough for an operator to hold in their head. The core owns dispatch, vocabulary, machine contracts, and the config plane.
2. **Plugins marketplace** — an unbounded ecosystem of connectors and facade implementations. The ecosystem may grow large without making the core large.
3. **Config** — the binding layer that decides which plugin implements which facade for a repository, machine, or session.

Orthogonal to those three layers, **skills are instruction programs for agents**. A skill may chain CLI calls, scripts, judgment steps, and other skills; it is not a thin wrapper around one command. Skills grow by distillation: repeated observed chains become convenient invocations, not speculative command mirrors.

The review gate and review-debt ledger are the most useful entry point into bro today. They are not bro's identity.

## 2. Positioning rules

1. Never describe bro as only a review gate, a review-debt tool, or a PR bot.
2. It is honest to lead with the review gate and debt ledger as the entry point for the current ICP: maintainers and small teams with existing agents, a task store, and PR/CI.
3. Descriptions must distinguish:
   - the cross-host vision (core + marketplace + config + instruction-program skills);
   - what a particular host package ships today.
4. Do not claim the CLI correction window has already happened. Where the limited core is mentioned in user-facing prose, frame it as the architecture bro is built around, not as a completed migration.
5. Keep the vocabulary plain. No buzzwords, no claims that bro makes a model smarter, no aspirational feature claims.
6. One word means one thing. In particular, do not use `wedge` as a synonym for product identity.
7. Host copy must describe delivered effects, not merely fired events. Where post-tool output is discarded by the host, call it post-tool bookkeeping and gate arming rather than context.

## 3. Canonical short description

Use this when a manifest allows only one host-neutral paragraph:

> Bookkeeping core, orchestration engine, and self-correction machinery for coding agents: a core CLI of facades, plugins that implement and extend them, and config that binds the two. Skills are instruction programs; the review gate and debt ledger are the entry point, not the identity.

Host-specific manifests may compress or extend this, but must keep both halves: the three-layer system and the host's actual shipped surface.

## 4. Per-host package matrix

| host | package path | what ships today | positioning emphasis |
| --- | --- | --- | --- |
| Claude Code | repo root plus `plugins/claude/bro/hooks/` | root `skills/` tree; Claude hook manifest for session start, pre-compact, prompt submit, pre/post tool, and stop | hooks + instruction-program skills; native stop gate can block |
| Codex | repo root plus `plugins/codex/bro/` | root `skills/` tree; `INSTRUCTIONS.md`; Codex hook manifest including post-compaction and permission request | instructions + lifecycle hooks; native stop gate can block |
| Cursor | `plugins/cursor/bro/` | generated `.cursor-plugin/plugin.json`; `skills` symlink; Cursor-native generated hooks; README/LICENSE | shared skills through Cursor's plugin schema; stop gate is one follow-up, not a hard block |
| Devin | `plugins/devin/bro/` | `plugin.json`; `skills` symlink; generated Devin hook map and launcher | agent-plugin manifest + shared skills + Devin-native hooks; stop gate can block |
| herdr | `plugins/herdr/` | herdr plugin TOML; pull-only reconciler and sync loop; workspace/board/actions; fleet panes; ACP session watch; OpenTUI session viewer | orchestration channel for bro's fleet/work/PR planes, not an agent-skill package |
| kilo | `plugins/kilo/bro/` | bundled native plugin module and README | bro tool surface, session rehydration, bro/bd auto-approval, stop-gate warning; kilo cannot hard-block stop |
| omp | `plugins/omp/bro/` | bundled extension module; `package.json`; `skills` symlink; mode bridges; watchdog brief; native pre-tool permission hook; README | live board + lifecycle + native stop gate + mode bridges into Plan/Goal/Vibe/Prewalk/Advisor |
| opencode | `plugins/opencode/bro/` | server plugin module, TUI module, typed RPC contract, README; no skills symlink because skills register through opencode's own plane | server + TUI + RPC catalog plugin with tools, commands, skill registration, and a live board |
| pi | `plugins/pi/bro/` | bundled extension module and README | live board + lifecycle + `/bro` + model-callable board read; stop refusal is a re-prompt |

## 5. Metadata matrix

| file | role | required shape |
| --- | --- | --- |
| `plugin.json` | host-neutral Agent Plugin manifest | canonical short description |
| `.agents/plugins/marketplace.json` | agent-plugins marketplace | canonical short description |
| `.claude-plugin/marketplace.json` / `.claude-plugin/plugin.json` | Claude marketplace and manifest | Claude-specific hook+skills expression of the same vision |
| `.codex-plugin/plugin.json` | Codex manifest | Codex-specific instructions+hooks expression |
| `.cursor-plugin/marketplace.json` and `plugins/cursor/bro/.cursor-plugin/plugin.json` | Cursor marketplace/manifest | Cursor-specific skills+generated-hooks expression |
| `.omp-plugin/marketplace.json` and `plugins/omp/bro/package.json` | omp marketplace/manifest | omp-specific board+native-gate+mode-bridges expression |
| `plugins/devin/bro/plugin.json` | Devin manifest | Devin-specific skills+hooks expression |
| `plugins/herdr/herdr-plugin.toml` | herdr plugin manifest | orchestration-channel expression |

## 6. Acceptance invariants

1. No marketplace or host manifest contains the stale sentence pattern `Wedge: review gate + debt ledger`.
2. No host description is merely the generic description copied unchanged when the host has a materially different surface.
3. Generated adapter files are changed through `scripts/gen-plugins.ts`; `npm run check:plugins` is green.
4. README and site pages present the review gate/debt ledger as the entry point while naming the broader bookkeeping, orchestration, and self-correction system.
5. Central skill frontmatter revised in this pass does not define those skills as thin CLI wrappers. A wholesale rewrite of every legacy frontmatter line is explicitly out of scope; body rewrites are outside this alignment pass.
6. Every host claim is backed by files that exist in the checkout today.
