# bro surface inventory — generated contract of CLI, plugin, skill, and host surfaces

Status: **phase-1 groundwork** for [bro-381](bro-381-cli-groups.md); no command behavior is changed by this spec.

## 1. Purpose

Petr's review question for the CLI architecture is not answerable from root help alone: the system surface includes CLI commands and subcommands, facade spellings, capability-group membership edges, skills, agent-host commands, and lifecycle hooks. This spec makes that surface a generated inventory so phase-1 classification reviews data, not memory.

The inventory is descriptive. It records what exists today; it does not ratify the future core boundary. The classification table in `specs/bro-381-classification-draft.md` consumes it and remains a human-reviewed draft.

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

The JSON document has six top-level inventory sections, matching the review questions in bro-381:

1. **commands** — every CLI contract entry, including hidden and aliased rows, with group/host membership, flags, owning plugin entry, spellings, declared subcommands, and deprecation metadata.
2. **facades** — every contract entry with `facade: true`. A facade is a spelling that dispatches by argv shape rather than exact alias equivalence; it is not exact-alias metadata.
3. **groups** — capability groups, their host plugin, and member edges showing which plugin entry contributes which command into the group's namespace.
4. **skills** — local skills, locked external skills, and reverse edges from CLI entries that declare `skill`.
5. **agentCommands** — commands or agents contributed to agent hosts through plugin manifests or conventional command directories.
6. **hooks** — host/plugin activation edges: which host plugin activates which lifecycle event, matcher, launcher command, and normalized bro hook name when one can be extracted.

## 5. Facade contract metadata

`BroPlugin` gains optional `facade?: true` metadata. The field means:

> This command is a facade: it dispatches by argv shape rather than exact alias equivalence.

The contract dump serializes the field into `contract/cli.json`. It is additive metadata and does not alter dispatch. Commands that are exact aliases continue to use only `aliasOf` plus fixed `argvPrefix`. Commands whose behavior depends on the user's argv shape must declare `facade: true` so review tooling can distinguish intentional facades from incorrect alias claims.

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
