---

title: Plugins
description: bro is a host — definePlugin, external loading, custom components.
---

bro is a plugin system on top of beads and `gh`. Every built-in command
is a plugin in one registry; external plugins load from config and get
the same contract — command, skill, config section, plan schema.

There are three distinct seams: CLI extensions add commands, connectors
bind external systems behind facades, and **agent plugins** install bro
into clients. The portable Agent Plugin is the root `plugin.json` plus
`skills/` for Claude Code and Codex. Other hosts use generated package
directories under `plugins/<host>/bro/` because their manifest, hook, or
module shapes differ. See [agent plugins](/plugins) and the
[connector marketplace](/marketplace). The separate “Claude Code on other
agents” plugin lets Claude Code act as a CLI client over a configured
agent or ACP/provider preset; it is distinct from the bro host adapter.

## Client adapters

`bro clients` installs bro _into_ native agent clients — the CLI writes
the adapter module or module directory to the client's own plugin or
extension directory. `bro plugins` is the registry — plugins FOR bro —
while the agents that USE bro live under `bro clients`. Both mutation
spellings run ONE shared implementation (bro-kur): `plugins.ts` owns the
adapter surface, `clients.ts` delegates to it, so `bro plugins list`,
`bro clients list` and `bro doctor` cannot disagree. New documentation
uses the canonical `bro clients` spelling.

| Command                                                                    | What it does                                                                       |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `bro clients list [--json]`                                                | Client × scope install matrix — `installed`, `stale`, `present`, `absent`          |
| `bro clients install <client> [--global\|--local] [--dry-run]`             | Write the adapter module (a current file is a no-op; a differing one is `updated`) |
| `bro clients uninstall <client> [--global\|--local] [--dry-run] [--force]` | Remove it                                                                          |

Native clients: `opencode` (a plugin _directory_ — global
`$XDG_CONFIG_HOME/opencode/plugins/bro/`, local `<repo>/.opencode/plugins/bro/`
— holding the server entrypoint `index.ts`, the TUI half `tui.tsx` and the
RPC contract `rpc.ts`), `kilo` (module plus a `file:///` entry in
`kilo.json`'s `plugin` array on global installs), `pi`
(`<agentDir>/extensions/bro.ts`), and `omp`
(`<agentDir>/extensions/bro.ts`, or `<repo>/.omp/extensions/`). Every
adapter carries a `bro-adapter` sentinel comment so detection survives a
rename.

Manifest/marketplace clients — Claude Code, Codex, Cursor, and Devin —
consume a repository or generated package through their own plugin
machinery; `bro clients` emits no loose adapter for them. For the three
local install surfaces it can probe — Claude Code, Codex, and Cursor — the
matrix still answers "is it installed" via a read-only probe (marketplace
registration + cached plugin copy, version-compared against this bro —
`stale` when an update is pending), and `bro clients install <client>`
refuses with the client's own install command. Devin is different: its
sessions are cloud-side and bro has no local Devin install slot to probe,
so `bro clients` carries no Devin row. Install that package with
`devin plugins install ThePlenkov/bro`.

The generated host packages are the packaging source of truth:

| host     | generated package       |
| -------- | ----------------------- |
| Cursor   | `plugins/cursor/bro/`   |
| Devin    | `plugins/devin/bro/`    |
| OpenCode | `plugins/opencode/bro/` |
| Kilo     | `plugins/kilo/bro/`     |
| pi       | `plugins/pi/bro/`       |
| omp      | `plugins/omp/bro/`      |

The `omp` install paths are intentionally different. The full package in
`plugins/omp/bro` carries the extension module plus bro's skills link, the
pre-tool guard hook, `WATCHDOG.md` (the advisor's review priorities), and
the mode bridges. Install it with `omp plugin install bro@bro` from the
marketplace or `omp plugin install ./plugins/omp/bro` from a checkout.
`bro clients install omp` writes only the loose generated `bro.ts`
extension into omp's extension directory. That file still carries the
in-process board, lifecycle wiring, and native stop gate, but it does not
install the package-only skills tree, watchdog brief, permission-hook
layout, or `modes.ts` mode bridges. The mode bridges
hand omp's native Plan, Goal, Vibe, Prewalk and Advisor the durable state
they lack — claims, specs, the judge, the review-debt ledger — without
reimplementing any of them. See
[specs/bro-omp-plugin.md](https://github.com/ThePlenkov/bro/blob/main/specs/bro-omp-plugin.md).

## The contract

A plugin is a plain object — or typed via the side-effect-free
`@broject/bro/plugin` entry point:

```ts
// bro-memory.ts
import { definePlugin } from '@broject/bro/plugin';

export default definePlugin({
  name: 'memory', // → `bro memory <args>`
  summary: 'remember what matters', // shows in `bro plugins` + help
  skill: 'memory', // skills/memory/SKILL.md
  argvPrefix: ['mem'], // aliases
  configKey: 'memory', // owns the `memory` config section
  configSchema: raw => ({
    dir: typeof raw?.dir === 'string' ? raw.dir : '.agents/memory',
  }),
  planSchema: validateMemoryPlan, // validates `kind = "memory"` plans
  runPlan: runMemoryPlan, // executes them via `bro plan run`
  run: argv => {
    /* ... */
  },
});
```

Required: `name`, `summary`, `run`. Everything else is optional and
type-checked at load — wrong field types warn and skip the plugin.
`@broject/bro/plugin` also exports `defineConfig`, `makePrinter`, and
the `BroPlugin` / `BroConfig` / `ConfigSection` / `PlanSchema` types —
it never runs the CLI on import.

## Loading external plugins

```ts
// bro.config.ts
export default {
  plugins: ['./bro-memory.ts', '@acme/bro-standup'],
};
```

- Relative paths resolve from the repo root and **cannot escape it**
- Default export must be a `BroPlugin` (or an array)
- Names colliding with built-ins are rejected; so are `configKey`s that
  shadow an owned section
- Invalid plugins warn and are skipped — they never crash the CLI
- TypeScript files load natively (Node ≥ 26.4, erasable syntax only —
  enums and parameter properties need a build step, not `import()`)

## Bring your own memory

Everyone's memory layer is different — that's the point of the split. A
memory plugin is a plugin that owns a config section and a command:

```ts
// bro-memory.ts — a repo-local plugin
export default {
  name: 'memory',
  summary: 'project memory, my way',
  configKey: 'memory',
  configSchema: raw => ({ dir: raw?.dir ?? '.memory' }),
  run: async argv => {
    // write/read whatever store you want — sqlite, files, a service
  },
};
```

Artifacts that shouldn't touch the review surface go on the data ref —
`bro work sync` carries them. Stores, commands, config, plans: if your
component fits the contract, bro hosts it.

## Guardrails

- Built-in command names and config sections are protected from external
  collisions
- `bro plugins` lists the live registry — name, skill, config, summary
- External plugins can't be `hidden` from the help output
