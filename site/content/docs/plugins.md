---

title: Plugins
description: bro is a host — definePlugin, external loading, custom components.
---

bro is a plugin system on top of beads and `gh`. Every built-in command
is a plugin in one registry; external plugins load from config and get
the same contract — command, skill, config section, plan schema.

There are three distinct seams: CLI extensions add commands, connectors
bind external systems behind facades, and **agent plugins** install bro
into clients. The portable Agent Plugin is one root `plugin.json` plus
`skills/`; client-specific manifests and hooks package it for each client.
See [agent plugins](/plugins) and the [connector marketplace](/marketplace).
The separate “Claude Code on other agents” plugin lets Claude Code act as
a CLI client over configured agents such as OpenCode and provider-a.

## Client adapters

`bro clients` installs bro _into_ agent clients — the native-plugin
clients ship an adapter module the CLI writes to the client's own plugin
directory. `bro plugins` is the registry — plugins FOR bro — while the
agents that USE bro live under `bro clients`. The adapter mutation surface
is duplicated rather than forwarded: `bro plugins install|uninstall|list`
still runs the same client-adapter implementation in-process, with no
stderr redirect note. New documentation uses the canonical `bro clients`
spelling; do not read the legacy spelling as proof of a routing layer.

| Command                                                                    | What it does                                                                       |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `bro clients list [--json]`                                                | Client × scope install matrix — `installed`, `stale`, `present`, `absent`          |
| `bro clients install <client> [--global\|--local] [--dry-run]`             | Write the adapter module (a current file is a no-op; a differing one is `updated`) |
| `bro clients uninstall <client> [--global\|--local] [--dry-run] [--force]` | Remove it                                                                          |

Clients: `opencode` (a plugin _directory_ — global
`$XDG_CONFIG_HOME/opencode/plugins/bro/`, local `<repo>/.opencode/plugins/bro/`
— holding the server entrypoint `index.ts`, the TUI half `tui.tsx` and the
RPC contract `rpc.ts`), `kilo` (module plus a `file:///` entry in
`kilo.json`'s `plugin` array on global installs), `pi`
(`<agentDir>/extensions/bro.ts`), `omp`
(`<agentDir>/extensions/bro.ts`, or `<repo>/.omp/extensions/`). Every
adapter carries a `bro-adapter` sentinel comment so detection survives a
rename.

Marketplace clients — Claude Code, Codex, Cursor — consume the repo-root
plugin through their own marketplace machinery; bro emits no adapter for
them. The matrix still answers "is it installed" for them via a read-only
probe (marketplace registration + cached plugin copy, version-compared
against this bro — `stale` when an update is pending), and
`bro clients install <client>` refuses with the client's own install
command. provider-a installs from the repo's plugin manifests too; see
[Getting started](/docs).

The `omp` client has a second, richer form: `integrations/omp` is a
full omp plugin package — the adapter plus bro's skills, a pre-tool
guard hook, and `WATCHDOG.md` (the advisor's review priorities).
Install it with `omp plugin install ./integrations/omp`. Its mode
bridges hand omp's native Plan, Goal, Vibe, Prewalk and Advisor the
durable state they lack — claims, specs, the judge, the review-debt
ledger — without reimplementing any of them. See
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
