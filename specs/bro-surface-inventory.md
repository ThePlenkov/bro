# bro surface inventory — generated contract of CLI, plugin, skill, and host surfaces

Status: **phase-1 groundwork** for [bro-381](bro-381-cli-groups.md); no command behavior is changed by this spec.

## 1. Purpose

Petr's review question for the CLI architecture is not answerable from root help alone: the system surface includes CLI commands and subcommands, facade spellings, capability-group membership edges, skills, agent-host commands, and lifecycle hooks. This spec makes that surface a generated inventory so phase-1 classification reviews data, not memory.

The inventory is descriptive. It records what exists today; it does not ratify the future core boundary. The classification table in `specs/bro-381-classification-draft.md` consumes it and remains a human-reviewed draft.

## 1.1 Governing vision refinement

Petr refined the target model verbatim:

> "bro - single cli, facades - are plugins too, like bro work, bro ask, bro search, bro drill, and so on.. those are generic plugins introducing facades + fallback implementation (in some cases). End plugins implement these facades (introduce bro facade dependencies). Bro cli to come by default with marketplace where we can enable certain plugins and these plugins will enable corresponding facades.. that's how bro becomes truly extendable and hackable. I need to have this matrix respecting my vision."

The matrix therefore carries an approximate layer dimension (`bootstrap-core`, `facade-plugin`, `implementation-plugin`, `host-adapter`) and explicit facade-plugin → implementation-plugin edges where today's structure supports them. This is still evidence, not ratification: the inference basis is emitted per row so Petr can challenge the split.

Do not confuse the two uses of “facade” in the inventory:

- `facade: true` in `contract/cli.json` means **argv-shape dispatch is not exact alias equivalence** (the `wtf`/`telemetry` metadata contract).
- `facade-plugin` in the layer dimension means the **capability facade plugin** from Petr's target architecture (for example `work`, `ask`, or `drill`).

## 2. Generated artifacts

`npm run gen:surface` writes exactly two committed artifacts:

1. `contract/surface-inventory.json` — the machine-readable inventory.
2. `docs/surface-inventory.md` — the human-readable rendering of the same inventory.

Both files carry generated-file banners. They must never be hand-edited. `npm run check:surface` regenerates them in memory and fails when either committed file differs.

## 3. Sources and ownership

The generator reads committed/source-of-truth inputs only:

- `contract/cli.json` — command entries, spellings, groups, hidden/deprecated/alias/facade metadata, owning plugin entry, and declared subcommand contracts. `contract/cli.json` remains owned by `bro contract gen` / `npm run gen:contract`; the inventory generator never writes it.
- `skills/*/SKILL.md` — local skill inventory.
- `skills-lock.json` — externally installed skill inventory and provenance hashes.
- root and host plugin manifests (`plugin.json`, `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, `plugins/*/*/plugin.json`, `plugins/cursor/bro/.cursor-plugin/plugin.json`, `plugins/omp/bro/package.json`, marketplace manifests) — host plugin package presence plus declared `commands`/`agents` sections when present.
- conventional host command files (`commands/*.md`, `.opencode/command/*.md`) — slash-command files materialized for agent hosts.
- `hooks.json` and host hook manifests under `plugins/<host>/bro/**/hooks.json` — hook activation edges.

The owning input for every row is explicit in the JSON row (`source` / `path` / `manifest` fields). If two inputs disagree, the generator emits both rows with their owning source rather than silently reconciling them.

## 4. Inventory sections

The human document has six inventory sections, matching the review questions in bro-381. The machine document carries the same sections plus a `facadeEdges` edge collection that backs the facade/implementation part of section 3:

1. **commands** — every CLI contract entry, including hidden and aliased rows, with group/host membership, bare-command flags, owning plugin entry, spellings, declared subcommands, deprecation metadata, approximate layer, and the evidence for that layer inference.
2. **facades** — every contract entry with `facade: true`. This section remains about argv-shape dispatch facades, not the broader facade-plugin layer.
3. **groups** — capability groups, their host plugin, member edges showing which plugin entry contributes which command into the group's namespace, and facade-plugin → implementation-plugin edges. Today's edge approximation uses non-alias members hosted inside a same-named facade plugin's group namespace; groups without a same-named host expose the missing facade-owner question rather than inventing one.
4. **skills** — local skills, locked external skills, and reverse edges from CLI entries that declare `skill`. Locked `skillPath` values are upstream source paths, not checkout paths. Installation state under `.agents/skills` is machine-local and intentionally not part of the committed reproducible inventory (`present: null` for locked rows).
5. **agentCommands** — commands or agents contributed to agent hosts through plugin manifests or conventional command directories.
6. **hooks** — host/plugin activation edges: which host plugin activates which lifecycle event, matcher, launcher command, and normalized bro hook name when one can be extracted.

## 5. Facade contract metadata

`BroPlugin` gains optional `facade?: true` metadata. The field means:

> This command is a facade: it dispatches by argv shape rather than exact alias equivalence.

The contract dump serializes the field into `contract/cli.json`. It is additive metadata and does not alter dispatch. Commands that are exact aliases continue to use only `aliasOf` plus fixed `argvPrefix`. Commands whose behavior depends on the user's argv shape must declare `facade: true` so review tooling can distinguish intentional argv-shape facades from incorrect alias claims. This metadata alone does not make a plugin a capability `facade-plugin` in the layer model.

## 6. Freshness contract

- `npm run gen:surface` rewrites both artifacts deterministically: stable input ordering, no timestamps, no machine-specific paths.
- `npm run check:surface` is the freshness gate and exits non-zero on drift.
- `check:surface` does not replace `check:contract` or `check:plugins`; those gates remain responsible for their own source artifacts.
- CI should run the same generation/freshness chain that already guards generated plugin and contract artifacts.

## 7. Non-goals

- No vocabulary-collision checker (phase 2).
- No command renames, demotions, or dispatch changes (phase 3).
- No speculative skills or skill redesign.
- No hand-maintained inventory tables.
