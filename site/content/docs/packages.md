---

title: Packages
description: The @broject/* package map — what to install, what stays internal.
---

bro is a toolkit. The CLI (`@broject/bro`) is the current starting point,
not the only product surface: skills carry policy, portable agent plugins
carry bro into clients, and brouter routes tasks to configured agents through
user-authored Markdown formulas. Use `bro router` or install `@broject/brouter`
independently.

The [marketplace](/marketplace) is generated from each public package's
`bro` metadata (`kind`, `status`, optional `facade`). It groups connectors
by facade and lists capabilities and core separately. Private packages are
excluded; each entry carries its catalog status and links to its source.

## Install this

| Package                                                      | What it is                                                         |
| ------------------------------------------------------------ | ------------------------------------------------------------------ |
| [`@broject/bro`](https://www.npmjs.com/package/@broject/bro) | The CLI. `npx @broject/bro --help` — this is all most people need. |

## Build on these

The package tree has three seams: **core/runtime packages** implement bro's
lifecycle and execution planes; **connectors** put those planes in front of
external task, review, agent, model, tool, and telemetry systems; and
**plugins and bindings** add client packaging or protocol surfaces. A
connector is not the same thing as every package that is not the CLI.

### Core and runtime

| Package                                            | What it carries                                                                 |
| -------------------------------------------------- | ------------------------------------------------------------------------------- |
| `@broject/core`                                    | Shared `gh`/`git`/`bd` wrappers, config, plugin surface, and task store         |
| `@broject/act`                                     | PR review gate — threads, checks, reviewers, exit verdict, merge slot           |
| `@broject/debt`                                    | Harvest merged-PR review leftovers into a ledger and beads                      |
| `@broject/drill`                                   | Scoped descent frames with result and prevention memos                          |
| `@broject/convoy`                                  | Beads molecule DAG runner                                                       |
| `@broject/loop`                                    | Backlog loop that claims beads, spawns agents, and drives the gate              |
| `@broject/rig`                                     | Lifecycle re-entry verdict and fleet ownership plane                            |
| `@broject/mesh`                                    | Inter-rig identity, envelopes, lifecycle, and transport bindings                |
| `@broject/pipeline`                                | Declarative classify→route→work→review→merge→capture formulas                   |
| `@broject/query`                                   | Deterministic cross-provider GraphQL query plans and merged results             |
| `@broject/brouter`                                 | Model catalog, route table, decision model, and protocol clients                |
| `@broject/router-routes` / `@broject/router-store` | Route definitions and the health/outcome ledger they read                       |
| `@broject/learn`                                   | Lesson schema and `bd kv` store behind `bro self learn`                         |
| `@broject/stack`                                   | Stacked bead→worktree→PR chains and sync planning                               |
| `@broject/retro`                                   | TOML retrospect plans that fan prevention actions into beads, skills, and rules |

### Connectors and provider planes

| Package                               | What it carries                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------ |
| `@broject/github` / `@broject/gitlab` | Review facades over `gh` / `glab`                                                    |
| `@broject/jira` / `@broject/linear`   | Task facades over Atlassian / Linear                                                 |
| `@broject/devin`                      | Devin session facade and lane telemetry                                              |
| `@broject/providers`                  | Vendor-blind typed bindings for systemone, OpenAI-compatible, ACP, and CLI providers |
| `@broject/judge`                      | TypeSafe systemone and llm-judge fallback behind the judge facade                    |
| `@broject/otel`                       | Config-gated hook telemetry to file, OTLP, or stdout                                 |
| `@broject/guard`                      | Declarative prompt contributions gated on live session and repo state                |

### Plugins and protocol bindings

| Package                    | What it carries                                                          |
| -------------------------- | ------------------------------------------------------------------------ |
| `@broject/brose`           | Markdown frontmatter/section templates and a versioned registry          |
| `@broject/brotocol`        | CRUD/search/graph protocol over a templated document tree                |
| `@broject/spec`            | The bro spec facade over Brotocol + Brose                                |
| `@broject/acpx`            | ACP facade and session handoff/retention surface                         |
| `@broject/mcp`             | Stdio MCP server generated from bro plane descriptors                    |
| `@broject/herdr-kit`       | Herdr bridge kit for pane reports, fleet status, and session lifecycle   |
| `@broject/bro-pack`        | Default skills and formulas installed by `bro setup --pack`              |
| `@broject/client-adapters` | Render the router catalog in each thin client's configuration vocabulary |
| `@broject/command`         | Mountable command/plugin primitive used by CLI surfaces                  |

All packages are ESM-only and require Node ≥ 22.18. Versions release in
lockstep; each package page on npm carries its own README.
