# bro vision alignment — one system, many host adapters

Status: **positioning spec** — documentation and metadata alignment only; no CLI or hook behavior is authorized by this document.

Baseline: interview with Petr, 2026-12-28. The detailed CLI correction design is bro-381; at the time of this alignment pass that design exists only as an unmerged proposal in [PR #1874](https://github.com/ThePlenkov/bro/pull/1874), so this spec vendors the architectural statements it depends on rather than pretending the referenced file is in this checkout.

## 1. Shipped reality vs ratified direction

### What ships today

- `contract/cli.json` still describes the broad grouped CLI: **77 command keys across 10 groups**.
- External plugin loading, connector/facade binding, and layered config ship today.
- Host adapters ship today with materially different surfaces: manifest+hook packages, in-process modules, catalog plugins, and orchestration channels.
- The review gate and review-debt ledger ship today and are the best first use for the current ICP.
- The skill tree is mixed. Some skills are already multi-step instruction programs, while **29 root skills still self-describe as thin wrappers** around CLI mechanics. That mismatch is inventory for the migration, not something documentation may erase.

### The ratified direction

Petr ratified this direction in the 2026-12-28 interview; bro-381 turns it into a migration design, but that migration has not shipped:

1. **Core CLI** — a limited, closed set of facade contracts, small enough for an operator to hold in their head. The core owns dispatch, vocabulary, machine contracts, and the config plane.
2. **Plugins marketplace** — an unbounded ecosystem of connectors and facade implementations. The ecosystem may grow large without making the core large.
3. **Config** — the binding layer that decides which plugin implements which facade for a repository, machine, or session.

Orthogonal to those three layers, **skills are intended to become instruction programs for agents**. A skill may chain CLI calls, scripts, judgment steps, and other skills; it is not merely an alias for one command. The direction is distillation: repeated observed chains become convenient invocations, not speculative command mirrors. The distillation pipeline and wholesale migration of legacy thin-wrapper skills are future work.

The review gate and review-debt ledger remain the entry point into bro today. They are not bro's identity.

## 2. Positioning rules

1. Never describe bro as only a review gate, a review-debt tool, or a PR bot.
2. It is honest to lead with the review gate and debt ledger as the entry point for the current ICP: maintainers and small teams with existing agents, a task store, and PR/CI.
3. Descriptions must distinguish:
   - the shipped broad grouped CLI, plugins/config system, host adapters, and mixed skill tree;
   - the ratified target architecture (limited core + unbounded marketplace + config + instruction-program skills);
   - what a particular host package ships today.
4. Do not claim the CLI correction window has already happened. Where the limited core is mentioned in user-facing prose, label it as direction/target architecture, never as a completed migration.
5. Do not claim that every shipped skill is already distilled or already an instruction program. It is honest to say some are, that the tree is in migration, and that distillation is the direction.
6. Keep the vocabulary plain. No buzzwords, no claims that bro makes a model smarter, no aspirational feature claims.
7. One word means one thing. In particular, do not use `wedge` as a synonym for product identity.
8. Host copy must describe delivered effects, not merely fired events. Where post-tool output is discarded by the host, call it post-tool bookkeeping and gate arming rather than context.
9. Use **orchestration engine** for the machinery that spawns, supervises, and corrects work; use **orchestration state** for the fleet/work/PR planes an adapter reads or renders. The distinction is intentional.

## 3. Canonical short description

Use this when a manifest allows only one host-neutral paragraph:

> Bookkeeping core, orchestration engine, and self-correction machinery for coding agents — broad grouped CLI, plugins, config, and host adapters today; direction: a limited facade core, an unbounded plugin marketplace, and instruction-program skills. The review gate and debt ledger are the entry point, not the identity.

Host-specific manifests may compress or extend this, but must keep both halves: today's shipped surface and the direction they are aligned toward.

## 4. Per-host package matrix

| host | package path | what ships today | positioning emphasis |
| --- | --- | --- | --- |
| Claude Code | repo root plus `plugins/claude/bro/hooks/` | root `skills/` tree; Claude hook manifest for session start, pre-compact, prompt submit, pre/post tool, and stop | hooks + shared skills in migration toward instruction programs; native stop gate can block |
| Codex | repo root plus `plugins/codex/bro/` | root `skills/` tree; `INSTRUCTIONS.md`; Codex hook manifest including post-compaction and permission request | instructions + lifecycle hooks; native stop gate can block |
| Cursor | `plugins/cursor/bro/` | generated `.cursor-plugin/plugin.json`; `skills` symlink; Cursor-native generated hooks; README/LICENSE | shared skills through Cursor's plugin schema; stop gate is one follow-up, not a hard block |
| Devin | `plugins/devin/bro/` | `plugin.json`; `skills` symlink; generated Devin hook map and launcher | agent-plugin manifest + shared skills + Devin-native hooks; stop gate can block |
| herdr | `plugins/herdr/` | herdr plugin TOML; pull-only reconciler and sync loop; workspace/board/actions; fleet panes; ACP session watch; OpenTUI session viewer | orchestration channel for bro's fleet/work/PR state, not an agent-skill package |
| kilo | `plugins/kilo/bro/` | bundled native plugin module and README | bro tool surface, session rehydration, bro/bd auto-approval, stop-gate warning; kilo cannot hard-block stop |
| omp | `plugins/omp/bro/` | bundled extension module; `package.json`; `skills` symlink; mode bridges; watchdog brief; native pre-tool permission hook; README | full omp package: live board + lifecycle + native stop gate + mode bridges into Plan/Goal/Vibe/Prewalk/Advisor |
| opencode | `plugins/opencode/bro/` | server plugin module, TUI module, typed RPC contract, README; no skills symlink because skills register through opencode's own plane | server + TUI + RPC catalog plugin with tools, commands, skill registration, and a live board |
| pi | `plugins/pi/bro/` | bundled extension module and README | live board + lifecycle + `/bro` + model-callable board read; stop refusal is a re-prompt |

## 5. Install-surface rule for omp

The two omp install paths are not interchangeable:

- `omp plugin install bro@bro` (or a local install of `plugins/omp/bro`) installs the full package surface: extension module, skills link, mode bridges, watchdog brief, and the native pre-tool permission hook.
- `bro clients install omp` writes only the loose generated `bro.ts` extension into omp's extension directory. That file still provides the in-process board, lifecycle wiring, and native stop gate, but not the package-only skills tree, watchdog brief, permission-hook layout, or `modes.ts` mode bridges.

Docs may present both paths, but must state that difference next to the table or list where both appear.

## 6. Metadata matrix

| file | role | required shape |
| --- | --- | --- |
| `plugin.json` | host-neutral Agent Plugin manifest | canonical short description |
| `.agents/plugins/marketplace.json` | agent-plugins marketplace | canonical short description |
| `.claude-plugin/marketplace.json` / `.claude-plugin/plugin.json` | Claude marketplace and manifest | Claude-specific hook+skills expression of the same vision |
| `.codex-plugin/plugin.json` | Codex manifest | Codex-specific instructions+hooks expression |
| `.cursor-plugin/marketplace.json` and `plugins/cursor/bro/.cursor-plugin/plugin.json` | Cursor marketplace/manifest | Cursor-specific skills+generated-hooks expression |
| `.omp-plugin/marketplace.json` and `plugins/omp/bro/package.json` | omp marketplace/manifest | omp-specific full-package expression, distinct from the loose `bro clients install omp` adapter |
| `plugins/devin/bro/plugin.json` | Devin manifest | Devin-specific skills+hooks expression |
| `plugins/herdr/herdr-plugin.toml` | herdr plugin manifest | orchestration-channel expression |

## 7. Acceptance invariants

1. No marketplace or host manifest contains the stale sentence pattern `Wedge: review gate + debt ledger`.
2. No host description is merely the generic description copied unchanged when the host has a materially different surface.
3. Generated adapter files are changed through `scripts/gen-plugins.ts`; `npm run check:plugins` is green.
4. README and site pages present the review gate/debt ledger as the entry point while naming the broader bookkeeping, orchestration, and self-correction system.
5. README and site pages that mention the limited facade core identify it as direction/target architecture and do not erase the shipped 77-command, 10-group contract.
6. Skill-facing copy says the tree is mixed/in migration when it talks about what ships today; it may describe instruction programs and distillation as the ratified direction.
7. `site/content/docs/plugins.md` uses the generated `plugins/<host>/bro` package paths, includes Devin in the manifest-client story, and contains no placeholder host names.
8. Every host claim is backed by files that exist in the checkout today.

## Positioning source of truth (added in the SSOT round)

`scripts/positioning.ts` is the single source of truth for every public description
string: the punchline, the identity sentence, the skills-migration clause, the
direction statement, and the entry-wedge framing. `scripts/gen-plugins.ts` composes
host descriptions from it and stamps the hand-maintained root manifests
(`plugin.json`, the four marketplace files) — parse/serialize roundtrip verified.
`check:plugins` fails CI when any downstream file drifts, so a voice change is
exactly one edit plus `npm run gen:plugins`. README and site prose are hand-written;
their taglines mirror the punchline but are not machine-stamped.
