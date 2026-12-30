# Surface taxonomy audit

Status: proposed for ratification. Source audit head: `ec0ea420` plus read-only inventory input from PR #1894 commit `f27c9ae6d283b6de80a53c76af8dc908690f93ea`. No code surface is changed by this document.

This audit treats BRO-62 as law: a facade is a TypeScript interface, a slot is its registered capability name, setup writes resolution into `bro.lock`, and runtime reads the lockfile. A CLI command is a thin verb over those contracts. Direct bd, gh, tracker, session-store, or provider access in shared command logic is legacy under migration.

Vocabulary warning: current code already uses words such as `facade('ledger')`, `ReviewFacade`, and `emitHook facade` for connector planes and implementation seams. Those are not automatically BRO-62 facades. The inventory's `facade-plugin` and `implementation-plugin` layers are evidence about the current registry, not ratification of the target architecture.

## Part 1 — Inventory as-is

### Counts

| surface | count | scope note |
| --- | --- | --- |
| CLI command families | 78 | contract/cli.json keys; grouped and flat spellings are aliases of the same family |
| CLI invocation spellings | 138 | includes flat plus group spellings |
| top-level groups | 10 | review, flow, fleet, work, self, comms, plan, mesh, spec, pipeline |
| packages | 42 | entries under packages/, including multi-package directories |
| skills | 64 | local plus locked external entries |
| hook registrations | 35 | host hook rows in inventory |
| slash commands | 4 | conventional host command files |

Inventory caveat: PR #1894 is machine-generated and complete for command families, skills, hooks, and slash commands. Its `subcommands` column reflects only contract-schema-declared subcommands. The table below supplements those rows from command usage text and dispatch tables; no command family is sampled or omitted.

### CLI commands by current group and plugin

`package/plugin evidence` names the command's owner plugin and the dominant domain package when one exists. Command registration and much command glue still live in `packages/cli`; this column is provenance evidence, not a claim that the command is already packaged as a target plugin.

#### `review` — 7 command families

| command | owner plugin | package/plugin evidence | subcommands / operands | layer | hidden | other spellings | current summary |
| --- | --- | --- | --- | --- | --- | --- | --- |
| bro review act | act | act | status, annotations, wait, merge, rearm, threads, notes, resolve, defer, handoff, reply, dismiss | facade-plugin | no | act | Open-PR loop: status\|annotations\|wait\|rearm\|threads\|resolve\|defer\|reply\|merge\|dismiss |
| bro review cleanup | cleanup | cli | — | implementation-plugin | no | cleanup | Delete local branches whose PR merged and stale temp dirs [--remote] [--dry-run] |
| bro review debt | debt | debt | collect, status, stats, trend, prs, list, mark, set, sync, next, watch, import | implementation-plugin | no | debt | Review-debt pipeline: collect\|status\|stats\|trend\|prs\|list\|mark\|set\|sync\|next\|watch\|import |
| bro review drive | drive | cli | install, uninstall | implementation-plugin | no | drive | Post-PR review driver — poll act gates, spawn fixer agents, merge on green [--once\|--every N\|--no-merge] |
| bro review merge | merge | cli | — | implementation-plugin | no | merge | Full merge cycle as one verb: ready → gate → automerge → retro [--bead\|--no-retro] |
| bro review react | react | cli | — | implementation-plugin | no | react | React to a PR or review finding: &lt;target&gt; &lt;+1\|-1\|emoji&gt; |
| bro review watch | watch | cli | install, uninstall | implementation-plugin | no | watch | Orchestrator heartbeat — mols × act gates × fleet snapshot [--once\|--every N\|--notify\|--json\|install\|uninstall] |

#### `flow` — 6 command families

| command | owner plugin | package/plugin evidence | subcommands / operands | layer | hidden | other spellings | current summary |
| --- | --- | --- | --- | --- | --- | --- | --- |
| bro flow convoy | convoy | convoy | status, next, done, claim, pour, list, wait, run | implementation-plugin | no | convoy | Convoy execution over beads molecules: status\|next\|done\|pour\|list\|run |
| bro flow loop | loop | loop | install, uninstall | implementation-plugin | no | loop | Autonomous backlog runner — claim → agent → gate → close → repeat |
| bro flow next | next | cli | — | implementation-plugin | no | next | Claim + emit the top ready bead — the autonomous backlog loop |
| bro flow stack | stack | stack | push, list, sync, publish, merge | implementation-plugin | no | stack | Stacked bead→worktree→PR chains: push\|list\|sync\|publish\|merge |
| bro flow test | test | cli | — | implementation-plugin | no | test | Scoped dev-side test lane — substring filters over the tsx harness (bro-6xjvb) |
| bro flow watchdog | watchdog | cli | — | implementation-plugin | no | watchdog | Infinite read-only pipeline watchdog — launch brief + tick-0 baselines [--json] |

#### `fleet` — 19 command families

| command | owner plugin | package/plugin evidence | subcommands / operands | layer | hidden | other spellings | current summary |
| --- | --- | --- | --- | --- | --- | --- | --- |
| bro fleet acp | acp | acp | proxy | host-adapter | no | acp | ACP edge — bare `bro acp` is bro-as-agent (slash commands + routed provider); `proxy -- &lt;agent cmd&gt;` the cascade edge |
| bro fleet agents | agents | cli | status, up, run, down, steer, log, prune | implementation-plugin | no | agents | Agent supervisor — status\|up\|down over the orchestrator connectors |
| bro fleet archive | archive | cli | status, run, prune | implementation-plugin | no | archive | Git-linked session archival: status\|run\|prune — verdict legs (dirty/unpushed/pr/active), fail closed; export + git sidecar; prune only with a completed archive |
| bro fleet claim | claim | cli | claim, list, release | implementation-plugin | no | claim | Session resource claims — leases on worktree/branch/task/pr/path/role URIs in the session ledger [--json] |
| bro fleet daemon | daemon | cli | up, status, down, run | implementation-plugin | no | daemon | Project-scoped supervisor — owns the drive pass long-term [up\|status\|down\|run --every N] |
| bro fleet delegate | delegate | cli | — | implementation-plugin | no | delegate | Activate another agent — sync ask (--wait, pooled ACP or api chat turn) or detached registry spawn (--detach) |
| bro fleet | fleet | cli | can-spawn, hosts, leases (list, release), walls (list, clear) | facade-plugin | no | — | Fleet view — mols × steps × agents × worktrees × PRs; walls [--json \| clear &lt;account&gt; \| --all]; leases [--json \| release &lt;key&gt;]; hosts [--json] |
| bro fleet mcp | mcp | mcp | — | host-adapter | no | mcp | Stdio MCP server over the read planes — bro_&lt;plane&gt;_&lt;read&gt; tools |
| bro fleet mode | mode | cli | get, set, list, clear, render | implementation-plugin | no | mode | Per-session behaviour mode — observe \| plan \| code \| review \| orchestrate; get, set, list, clear, render snapshots [--json] |
| bro fleet otel | otel | otel | status, test, on, off | implementation-plugin | no | otel | Hook-first telemetry — status\|test\|on\|off; every dispatched hook exports through the emitHook facade (spec bro-xgejl) |
| bro fleet provider | provider | cli/server | serve, ensure, url, token, env | host-adapter | no | provider | Claude-facing Messages-API plane — host listener + url\|token\|env wiring helpers |
| bro fleet pulse | pulse | cli | — | implementation-plugin | no | pulse | Session-owned metronome — tick + mailbox beat every S seconds [S\|--no-notify\|--json\|-- &lt;cmd&gt;…] |
| bro fleet resume | resume | cli | — | implementation-plugin | no | resume | Post-restart recovery — rearm dead watches, revive the daemon, audit survivors [--dry-run\|--json] |
| bro fleet rig | rig | cli + rig | sync, status, next, watch, install, uninstall | implementation-plugin | no | rig | Rig freshness — main checkout tracks upstream, rebuilt + hotpatched: sync\|status\|watch\|install; `next` is the lifecycle re-entry engine |
| bro fleet serve | serve | cli/server | — | host-adapter | no | serve | Facade host for thin clients — HTTP/JSON on 127.0.0.1 [--port N] |
| bro fleet sessions | sessions | cli | resume | implementation-plugin | no | sessions | Agent sessions on this machine — the session-ledger view: host, sid, state, mode, agent, bead, claims, resume, worktree, parent/origin/trace, tree [--json] |
| bro fleet status | status | cli + session-store | — | implementation-plugin | no | status | The compact live board — beads + fleet + drill + git [--json\|--deep] |
| bro fleet telemetry | telemetry | cli | — | host-adapter | no | telemetry | Hook + command latency report — perf journal rollup [--session &lt;id&gt;] [--json] |
| bro fleet trace | trace | cli | export | implementation-plugin | no | trace | &lt;ref&gt; → provenance chain (VERIFIED/FORGED/MISSING) · export — OTLP export of session trace journals |

#### `work` — 10 command families

| command | owner plugin | package/plugin evidence | subcommands / operands | layer | hidden | other spellings | current summary |
| --- | --- | --- | --- | --- | --- | --- | --- |
| bro work drill | drill | drill | down, up, current, tree, list, park, wake, waiting, report, distill | facade-plugin | no | drill | Scoped descent over beads: down\|up\|current\|tree\|list\|report\|distill |
| bro work exec | exec | cli/hooks | shell command | implementation-plugin | no | exec | Run a shell command, then fire taskFinish connector probes — the pane report-back for agent kinds without a native task-exit wake (spec bro-84zrj) |
| bro work goal | goal | cli | set, status, pause, resume, clear | implementation-plugin | no | goal | Session-scoped completion goal — status\|pause\|resume\|clear, or &lt;condition&gt; to set; hooks remind + judge-verdict |
| bro work groom | groom | cli | — | implementation-plugin | no | groom | Repo reset ritual: checkout default branch, ff-pull, retire merged worktrees/branches (--remote, --sweep opt-in) |
| bro work queue | queue | cli | add/enqueue, ls, drill, bump, rm | implementation-plugin | no | queue | Frame-scoped intake queue: ls\|drill\|bump\|rm — rank-ordered items that promote to frames |
| bro work stamp | stamp | cli/buildstamp | read, record | implementation-plugin | no | stamp | Attribute shared-output writes — record/read the last build stamp |
| bro work sweep | sweep | cli | status, open, distill, run | implementation-plugin | no | sweep | Bead lifecycle sweep: open\|status\|distill\|run — stale-open close, harvest, archive → prune |
| bro work sync | sync | cli/data-ref | push default, pull | implementation-plugin | no | sync | Push/pull artifact dirs on refs/bro/data [--pull]; when `sync.beads` is enabled (default), replicate configured task stores on both push and pull |
| bro work unwind | unwind | drill | alias of drill up | facade-plugin | no | unwind | Alias for `drill up` |
| bro work | work | cli | enter, leave, list, prune | facade-plugin | no | — | Parallel-friendly worktrees: enter\|leave\|list\|prune |

#### `self` — 11 command families

| command | owner plugin | package/plugin evidence | subcommands / operands | layer | hidden | other spellings | current summary |
| --- | --- | --- | --- | --- | --- | --- | --- |
| bro self benchmark | benchmark | cli/dogfood | corpus, run, report | implementation-plugin | no | benchmark | Paired bare-vs-BRO workflow outcome benchmarks |
| bro self dogfood | dogfood | cli | scenarios, run, status, report, benchmark | implementation-plugin | no | dogfood | Scenario-driven e2e self-test — markdown runbook, fresh-agent runner, analyst verdict |
| bro self guard | guard | guard | list, test | implementation-plugin | no | guard | Declarative prompt guards — list resolved declarations [--json] |
| bro self judge | judge | judge | decide, stats, replay | implementation-plugin | no | judge | Calibrated decision judge — decide smoke test over systemone + llm-judge |
| bro self learn | learn | learn | add, list, show, forget, promote, capture, probe | implementation-plugin | no | learn | Self-improvement loop — lessons: add\|list\|show\|forget\|promote\|capture\|probe |
| bro self profile | profile | cli | — | implementation-plugin | no | profile | Composable bro profile — core ⊕ config layers: personality + behavior [--json] |
| bro self providers | providers | providers | models, route, add, test | implementation-plugin | no | providers | Provider registry — models catalog as &lt;provider&gt;/&lt;model&gt; [name…] |
| bro self retrospect | retrospect | retro | capture, record, status, list, schema | implementation-plugin | no | retrospect | Self-correction: capture\|record\|status\|list\|schema |
| bro self skills | skills | cli | sync, list, add, update, remove | implementation-plugin | no | skills | Agent-skill deps — skills.install sources materialise into .agents/skills/ [sync\|list] |
| bro self update | update | cli | — | bootstrap-core | no | update | Self-update: source checkout → build → pinned global install → refresh installed/stale host clients |
| bro self wtf | wtf | retro | alias of retrospect capture | implementation-plugin | no | wtf | Alias for `retrospect capture` — vent, verbatim |

#### `comms` — 4 command families

| command | owner plugin | package/plugin evidence | subcommands / operands | layer | hidden | other spellings | current summary |
| --- | --- | --- | --- | --- | --- | --- | --- |
| bro comms bus | bus | core | serve, publish, subscribe, status | implementation-plugin | no | bus | Local event bus — serve/publish/subscribe agent events by topic |
| bro comms msg | msg | cli | — | implementation-plugin | no | msg | Message a fleet session — ledger-resolved &lt;host&gt;:&lt;sid&gt;\|sid\|agentId\|orchestrator; inbox file on proven hosts + events record |
| bro comms notify | notify | cli | — | implementation-plugin | no | notify | Drop an event into the session mailbox — drained into context by the next postTool probe |
| bro comms sinks | sinks | cli | list, test | implementation-plugin | no | sinks | Outbound event sinks — list configured webhooks, send a probe [list\|test] |

#### `plan` — 4 command families

| command | owner plugin | package/plugin evidence | subcommands / operands | layer | hidden | other spellings | current summary |
| --- | --- | --- | --- | --- | --- | --- | --- |
| bro plan ask | ask | ask | direct prompt, plan | facade-plugin | no | ask | Ask advisors — `bro ask --role search "prompt"` or `kind = "ask"` via `bro run` |
| bro plan | plan | cli/plan | list, validate, describe | facade-plugin | no | plan | Plan contract — kinds, schema versions, shipped JSON Schemas: list\|validate\|describe |
| bro plan query | query | query | plan file | implementation-plugin | no | query | Cross-provider GraphQL plan — `bro query &lt;plan.toml&gt;` or `kind = "query"` via `bro run` |
| bro plan run | run | cli/plan | plan file | implementation-plugin | no | run | Execute a plan file — `kind` routes to the owning plugin |

#### `mesh` — 2 command families

| command | owner plugin | package/plugin evidence | subcommands / operands | layer | hidden | other spellings | current summary |
| --- | --- | --- | --- | --- | --- | --- | --- |
| bro mesh | mesh | mesh | me, peers list/add/remove, pull, inbox, request, claim, done, accept, reject, wait | facade-plugin | no | — | Inter-rig work federation over local, beads-remote, GitHub, Wasteland, and NATS bindings |
| bro mesh request | request | cli | — | implementation-plugin | no | request | Post a request to a repo or peer — delivers into same-machine checkouts (specs/cross-repo) |

#### `spec` — 1 command families

| command | owner plugin | package/plugin evidence | subcommands / operands | layer | hidden | other spellings | current summary |
| --- | --- | --- | --- | --- | --- | --- | --- |
| bro spec | spec | spec | status, show, list, check, drift, lint, key, new, migrate, tree, init | facade-plugin | no | — | Spec-driven development policy: status\|show\|list\|check\|drift\|lint\|key\|new\|migrate\|tree\|init |

#### `pipeline` — 2 command families

| command | owner plugin | package/plugin evidence | subcommands / operands | layer | hidden | other spellings | current summary |
| --- | --- | --- | --- | --- | --- | --- | --- |
| bro pipeline | pipeline | pipeline | run, accept, answer, delegate, wake | facade-plugin | no | — | Pipeline surface — run\|accept\|answer\|delegate\|wake: queue→run starter, verdict store, judge delegation, settled-run waker |
| bro pipeline ship | ship | cli | status, abandon | implementation-plugin | no | ship | Ship a PR with proof: bro merge → evidence (required checks green on the landed commit) + proof bundle |

#### `ungrouped` — 12 command families

| command | owner plugin | package/plugin evidence | subcommands / operands | layer | hidden | other spellings | current summary |
| --- | --- | --- | --- | --- | --- | --- | --- |
| bro acp-worker | acp-worker | acp | spawn unit | host-adapter | yes | — | ACP provider spawn unit — backends exec this; never typed |
| bro check | check | cli | — | implementation-plugin | no | — | Run the repo sverka workflow — per-step stats + findings [--json] |
| bro clients | clients | client-adapters + agent-plugins | list, install, uninstall | bootstrap-core | no | — | Agents that use bro — install matrix + adapters: list\|install\|uninstall &lt;client&gt; |
| bro contract | contract | cli/contract | dump, check, gen | bootstrap-core | yes | — | The CLI surface as data — dump\|check\|gen over the registry |
| bro docs | docs | cli | internal dispatch | bootstrap-core | yes | — | Doc-type dispatch — `bro &lt;verb&gt; &lt;noun\|ref&gt;` (bro &lt;verb&gt; store\|task) |
| bro doctor | doctor | cli | — | bootstrap-core | no | — | Environment diagnostics: node, git, gh auth, bd, hooks, config, remotes [--json] |
| bro herdr | herdr | herdr-kit | status-view, session-view | host-adapter | yes | — | Herdr bridge — pane-facing helpers (status-view); spawned, never typed |
| bro hooks | hooks | cli/hooks | event dispatch, install, uninstall, perf, status | host-adapter | yes | — | Agent lifecycle hooks |
| bro plugins | plugins | cli + agent-plugins | list, install, uninstall | bootstrap-core | no | — | The BroPlugin registry — plugins for bro (commands, skills, config) |
| bro router | router | cli | models, clients, providers, client, spawn-decide | implementation-plugin | no | — | The model router — the served catalog and the clients it renders for: models\|clients\|client &lt;id&gt; [--write] |
| bro setup | setup | cli | — | bootstrap-core | no | — | Wire bro into the current repo |
| bro wait | wait | cli | — | implementation-plugin | no | — | Dep-plane watcher — `bro wait external:&lt;rig&gt;:&lt;id&gt;` polls the dep stores, verdict = exit code (specs/cross-repo) |

### Agent skills

There are 64 skill entries: 54 local and 10 locked-external. `locked-external` rows are pinned external sources and are not instruction bodies owned by this repository.

| skill | kind | present | path | source | command refs |
| --- | --- | --- | --- | --- | --- |
| acp | local | yes | skills/acp | — | acp |
| act | local | yes | skills/act | — | react, act, merge |
| agents | local | yes | skills/agents | — | agents |
| ask | local | yes | skills/ask | — | ask |
| bro | local | yes | skills/bro | — | — |
| bro-herdr | local | yes | skills/bro-herdr | — | — |
| brouter | local | yes | skills/brouter | — | router |
| check | local | yes | skills/check | — | check |
| client-adapters | local | yes | skills/client-adapters | — | — |
| clients | local | yes | skills/clients | — | clients |
| configuring-codescene-mcp | locked-external | no | skills/configuring-codescene-mcp/SKILL.md | codescene-oss/codescene-mcp-server | — |
| convoy | local | yes | skills/convoy | — | convoy |
| daemon | local | yes | skills/daemon | — | daemon |
| debt | local | yes | skills/debt | — | debt |
| delegate | local | yes | skills/delegate | — | delegate |
| docs | local | yes | skills/docs | — | docs |
| dogfood | local | yes | skills/dogfood | — | dogfood, benchmark |
| drill | local | yes | skills/drill | — | drill |
| drive | local | yes | skills/drive | — | drive |
| exec | local | yes | skills/exec | — | exec |
| explaining-code-health | locked-external | no | skills/explaining-code-health/SKILL.md | codescene-oss/codescene-mcp-server | — |
| goal | local | yes | skills/goal | — | goal |
| groom | local | yes | skills/groom | — | groom |
| guard | local | yes | skills/guard | — | — |
| guiding-refactoring-with-code-health | locked-external | no | skills/guiding-refactoring-with-code-health/SKILL.md | codescene-oss/codescene-mcp-server | — |
| herdr-orchestrate | local | yes | skills/herdr-orchestrate | — | — |
| installing-and-activating-codescene-mcp | locked-external | no | skills/installing-and-activating-codescene-mcp/SKILL.md | codescene-oss/codescene-mcp-server | — |
| judge | local | yes | skills/judge | — | judge |
| learn | local | yes | skills/learn | — | learn |
| loop | local | yes | skills/loop | — | loop |
| making-the-business-case-for-code-health | locked-external | no | skills/making-the-business-case-for-code-health/SKILL.md | codescene-oss/codescene-mcp-server | — |
| mcp | local | yes | skills/mcp | — | mcp |
| mesh | local | yes | skills/mesh | — | mesh |
| mode | local | yes | skills/mode | — | mode |
| msg | local | yes | skills/msg | — | msg |
| next | local | yes | skills/next | — | next |
| notify | local | yes | skills/notify | — | notify |
| otel | local | yes | skills/otel | — | otel |
| prioritizing-technical-debt | locked-external | no | skills/prioritizing-technical-debt/SKILL.md | codescene-oss/codescene-mcp-server | — |
| provider | local | yes | skills/provider | — | provider |
| providers | local | yes | skills/providers | — | providers |
| pulse | local | yes | skills/pulse | — | pulse |
| query | local | yes | skills/query | — | query |
| resume | local | yes | skills/resume | — | resume |
| retro | local | yes | skills/retro | — | — |
| rig | local | yes | skills/rig | — | rig |
| risk-based-testing-with-code-health | locked-external | no | skills/risk-based-testing-with-code-health/SKILL.md | codescene-oss/codescene-mcp-server | — |
| routing-work-with-code-ownership | locked-external | no | skills/routing-work-with-code-ownership/SKILL.md | codescene-oss/codescene-mcp-server | — |
| safeguarding-ai-generated-code | locked-external | no | skills/safeguarding-ai-generated-code/SKILL.md | codescene-oss/codescene-mcp-server | — |
| sdd | local | yes | skills/sdd | — | spec |
| serve | local | yes | skills/serve | — | serve |
| ship | local | yes | skills/ship | — | ship |
| skills | local | yes | skills/skills | — | skills |
| stack | local | yes | skills/stack | — | stack |
| status | local | yes | skills/status | — | status |
| sweep | local | yes | skills/sweep | — | sweep |
| sync | local | yes | skills/sync | — | sync |
| trace | local | yes | skills/trace | — | trace |
| typesafe-ai | locked-external | no | skills/typesafe-ai/SKILL.md | typesafe-ai/skills | — |
| update | local | yes | skills/update | — | update |
| watch | local | yes | skills/watch | — | watch |
| watchdog | local | yes | skills/watchdog | — | watchdog |
| work | local | yes | skills/work | — | work |
| wtf | local | yes | skills/wtf | — | retrospect |

### Host hooks

There are 35 hook registrations by host/plugin — claude/bro: 7, codex/bro: 8, cursor/bro: 7, devin/bro: 12, omp/bro: 1. The devin host currently carries duplicate rows because `hooks.json` and `plugins/devin/bro/hooks.json` are byte-identical copies.

| host | plugin | event | matcher | activates | path |
| --- | --- | --- | --- | --- | --- |
| claude | bro | PostToolUseFailure | Bash | post-tool | plugins/claude/bro/hooks/hooks.json |
| claude | bro | PostToolUse | Bash | post-tool | plugins/claude/bro/hooks/hooks.json |
| claude | bro | PreCompact | — | pre-compact | plugins/claude/bro/hooks/hooks.json |
| claude | bro | PreToolUse | Bash | pre-tool | plugins/claude/bro/hooks/hooks.json |
| claude | bro | SessionStart | — | session-start | plugins/claude/bro/hooks/hooks.json |
| claude | bro | Stop | — | stop | plugins/claude/bro/hooks/hooks.json |
| claude | bro | UserPromptSubmit | — | prompt-submit | plugins/claude/bro/hooks/hooks.json |
| codex | bro | PermissionRequest | Bash | permission | plugins/codex/bro/hooks/hooks.json |
| codex | bro | PostCompact | — | post-compaction | plugins/codex/bro/hooks/hooks.json |
| codex | bro | PostToolUse | Bash | post-tool | plugins/codex/bro/hooks/hooks.json |
| codex | bro | PreCompact | — | pre-compact | plugins/codex/bro/hooks/hooks.json |
| codex | bro | PreToolUse | Bash | pre-tool | plugins/codex/bro/hooks/hooks.json |
| codex | bro | SessionStart | startup\|resume\|clear\|compact | session-start | plugins/codex/bro/hooks/hooks.json |
| codex | bro | Stop | — | stop | plugins/codex/bro/hooks/hooks.json |
| codex | bro | UserPromptSubmit | — | prompt-submit | plugins/codex/bro/hooks/hooks.json |
| cursor | bro | beforeShellExecution | ^\s*(bro\|bd)(\s\|$)\|^\s*npx\s+(-y\s+)?@broject/bro(@[\w.:-]+)?(\s\|$) | permission | plugins/cursor/bro/hooks/hooks.json |
| cursor | bro | beforeSubmitPrompt | — | prompt-submit | plugins/cursor/bro/hooks/hooks.json |
| cursor | bro | postToolUseFailure | ^Shell$ | post-tool | plugins/cursor/bro/hooks/hooks.json |
| cursor | bro | postToolUse | ^Shell$ | post-tool | plugins/cursor/bro/hooks/hooks.json |
| cursor | bro | preCompact | — | pre-compact | plugins/cursor/bro/hooks/hooks.json |
| cursor | bro | sessionStart | — | session-start | plugins/cursor/bro/hooks/hooks.json |
| cursor | bro | stop | — | stop | plugins/cursor/bro/hooks/hooks.json |
| devin | bro | PermissionRequest | ^exec$ | permission | hooks.json |
| devin | bro | PermissionRequest | ^exec$ | permission | plugins/devin/bro/hooks.json |
| devin | bro | PostCompaction | — | post-compaction | hooks.json |
| devin | bro | PostCompaction | — | post-compaction | plugins/devin/bro/hooks.json |
| devin | bro | PostToolUse | ^exec$ | post-tool | hooks.json |
| devin | bro | PostToolUse | ^exec$ | post-tool | plugins/devin/bro/hooks.json |
| devin | bro | SessionStart | — | session-start | hooks.json |
| devin | bro | SessionStart | — | session-start | plugins/devin/bro/hooks.json |
| devin | bro | Stop | — | stop | hooks.json |
| devin | bro | Stop | — | stop | plugins/devin/bro/hooks.json |
| devin | bro | UserPromptSubmit | — | prompt-submit | hooks.json |
| devin | bro | UserPromptSubmit | — | prompt-submit | plugins/devin/bro/hooks.json |
| omp | bro | pre/permission | — | pre/permission | plugins/omp/bro/hooks/pre/permission.ts |

### Slash commands

| host | invocation | path | source skill | description |
| --- | --- | --- | --- | --- |
| claude | /bro:ship | commands/ship.md | skills/ship/SKILL.md | bro ship — take a PR to proven (act-gated merge, then required checks green on the landed commit) |
| claude | /bro | commands/bro.md | skills/bro/SKILL.md | bro dispatcher — orient on the board, then hand off to the named bro family and its skill |
| claude | /models | commands/models.md | — | List every bro provider's models as &lt;provider&gt;/&lt;model&gt; |
| opencode | /bro | .opencode/command/bro.md | skills/bro/SKILL.md | bro dispatcher — read the canonical skill, then run bro |

## Part 2 — Target taxonomy

### Facade list

The first twelve rows are anchored in BRO-62 through BRO-73. The remaining seven are required by the current surface but do not yet have facade-architecture child specs; treating them as already ratified would hide a real architecture gap.

| facade | TS interface | owning spec | contract scope |
| --- | --- | --- | --- |
| task | TaskFacade | BRO-71 | discrete work mutation and reads |
| project | ProjectFacade | BRO-71 | hierarchy, dependency, rollup, blocked analysis |
| coordinate | CoordinateFacade | BRO-71 | gates, leases, merge lanes, small state |
| workflow | WorkflowFacade | BRO-71 | parameterized DAG instantiation and reconciliation |
| memory | MemoryFacade | BRO-71 | durable notes, episodes, kv, recall |
| audit | AuditFacade | BRO-71 | append-only provenance and history reads |
| hooks | HooksFacade | BRO-67 | event catalog projection, guard/observer operator surface |
| decision | DecisionFacade | BRO-68 | arbiter, advisor, scorer, router decision roles |
| skills | SkillsFacade | BRO-69 | active/dormant skill catalog and lifecycle |
| arena | ArenaFacade | BRO-70 | frozen experiments, runs, export, abort |
| mirror | TrackerMirrorFacade | BRO-72 | push-only tracker projection and recovery |
| server | ServerProjectionFacade | BRO-73 | HTTP/API/MCP projection of locked slots |
| mesh | MeshFacade | BRO-73 partial; gap spec required | peer identity, request envelopes, federation transports |
| review | ReviewFacade | gap spec required | review hosts, threads, gates, reactions, landing evidence, review debt |
| session | SessionFacade | gap spec required | session ledger, agent registry, modes, resume, spawn/supervision |
| workspace | WorkspaceFacade | gap spec required | worktrees, branches, stacks, cleanup, local attribution |
| comms | CommsFacade | gap spec required | mailbox, messages, local bus, outbound sinks |
| learning | LearningFacade | gap spec required | retrospects, lessons, drill/frame knowledge capture |
| provider | ProviderFacade | gap spec required | provider catalog, invocation, route health, raw connector queries |

### Naming rule

The current surface is not consistently verb-first. It is plugin/group-first (`bro review debt collect`, `bro fleet agents status`), with verb-first fragments inside individual plugins (`bro work enter`, `bro drill down`) and flat compatibility spellings (`bro debt`). Extending the current mixture would preserve the defect being removed.

Recommendation: make the machine contract facade-first and operation-second, exactly as BRO-71 already states: `bro <facade> <op> --json`. Human sugar may be generated from operation metadata, but it must not create a second canonical namespace. Flat plugin names become compatibility aliases during migration and then retire. If Petr wants verb-first instead, BRO-71 must be amended before implementation; do not implement both as coequal contracts.

### Command disposition map

Sorted by target facade. “Composing” means the command may call more than one facade but still has no direct backend access.

| target facade / disposition | current command | target placement | migration note |
| --- | --- | --- | --- |
| task | bro flow next | facade verb | top-ready selection and atomic claim are task.query plus task.command |
| task | bro work sweep | facade verb composing learning | stale/closed work lifecycle; harvest writes learning artifacts |
| project | bro fleet status | facade verb composing session/workspace | aggregate board is a project read composed from locked facades |
| coordinate | bro fleet claim | facade verb | resource claims are leases with fencing tokens |
| coordinate | bro work goal | facade verb | session goal state is small state plus gates/hook observation |
| coordinate | bro wait | facade verb using mesh backend | waiting is a gate check; external dependency resolution is mesh-provided target data |
| coordinate | bro review watch | facade verb | the observer is a composition over coordinate gates plus read facades; install/uninstall become gate/pulse lifecycle |
| workflow | bro flow convoy | facade verb | molecules are workflow instances; bd becomes one backend |
| workflow | bro flow loop | facade verb | the runner instantiates work and supervises recurrence; no direct bd access |
| workflow | bro pipeline | facade verb | customer gates map to workflow state plus coordinate human gates |
| workflow | bro pipeline ship | facade verb; split PR proof | free-text/bead pipeline runs are workflow; PR proof is a review evidence read |
| audit | bro fleet telemetry | facade verb | latency and perf journals are audit/provenance reads |
| audit | bro fleet trace | facade verb | trace provenance/export is audit; export backend is an implementation detail |
| hooks | bro work exec | facade verb or retire | shell wrapper exists only to emit task-finish events; fold into hook-aware runner |
| hooks | bro self guard | facade verb | guards are validate/transform hook contributions |
| hooks | bro hooks | facade/operator verb | hidden dispatcher remains internal; visible surface is hook catalog, guard state, and diagnostics |
| hooks | bro fleet otel | facade verb | hook observer configuration/status belongs to the hook event plane |
| decision | bro plan ask | facade verb | advisor fan-out is the decision advisor role |
| decision | bro self judge | facade verb | advisor/scorer smoke, stats, replay are decision role operations |
| decision | bro router | facade verb composing provider | decide.router selection; catalog/health reads come from provider |
| decision | bro flow watchdog | facade verb or retire | baseline collection is useful; the prompt-loop half belongs in skills/decision attention policy |
| skills | bro self skills | facade verb | sync/list become lockfile catalog operations under BRO-69 |
| arena | bro self benchmark | merge into arena/dogfood | paired measurement is arena execution/export, not a separate facade |
| arena | bro self dogfood | facade verb | scenario runner becomes an arena experiment type |
| server | bro fleet acp | core host projection | ACP is a host adapter edge; mount through host-adapter machinery |
| server | bro fleet mcp | facade projection | MCP is a lockfile projection under BRO-73 |
| server | bro fleet provider | core host projection | Messages-API listener is a host adapter/projection, not provider catalog management |
| server | bro fleet serve | facade projection | HTTP transport over locked slots; no parallel plane registry |
| mesh | bro mesh | facade verb | peer/request lifecycle |
| mesh | bro mesh request | facade verb | posting a federated request |
| review | bro review act | facade verb; split waits | threads/reply/gate/merge evidence are review; wait/rearm become coordinate gate operations |
| review | bro review debt | facade verb; split internals | review-debt collection/verdicts stay review-native; task projection uses task rather than ledger-specific sync |
| review | bro review drive | facade verb composing session | review verdicts decide; session facade spawns fixers; coordinate owns locks |
| review | bro review merge | facade verb | landing is review evidence guarded by coordinate merge lease |
| review | bro review react | facade verb | reaction mutation on review artifacts |
| session | bro fleet agents | facade verb | supervisor lifecycle over agent registry/connectors |
| session | bro fleet archive | facade verb | session retention and export are session lifecycle |
| session | bro fleet daemon | facade verb | supervisor process lifecycle is session orchestration |
| session | bro fleet delegate | facade verb composing provider | agent activation/spawn is session; sync asks use provider |
| session | bro fleet | facade verb; split leases | agents/sessions/worktrees are session reads; leases and walls move to coordinate |
| session | bro fleet mode | facade verb | per-session behavior state |
| session | bro fleet pulse | facade verb using coordinate | session metronome/wake ownership; lock is coordinate lease |
| session | bro fleet resume | facade verb | restart recovery reads session/workspace intent |
| session | bro fleet sessions | facade verb | ledger listing and resume are the session facade center |
| workspace | bro review cleanup | facade verb | merged branches and temp worktrees are workspace lifecycle |
| workspace | bro work groom | facade verb | repo reset and branch/worktree retention |
| workspace | bro flow stack | facade verb composing workflow | branch stack topology is workspace; bead ordering can project through workflow |
| workspace | bro work stamp | facade verb | worktree output attribution |
| workspace | bro work | facade verb | worktree enter/leave/list/prune |
| comms | bro comms bus | facade verb | local event broker operator surface |
| comms | bro comms msg | facade verb | session-directed message |
| comms | bro comms notify | facade verb | mailbox write |
| comms | bro comms sinks | facade verb | outbound sink inspection/probe |
| learning | bro work drill | facade verb; split tree reads | frames capture result/prevention knowledge; pure hierarchy reads can project through project |
| learning | bro self learn | facade verb | lesson CRUD/capture/probe; current lessons live in bd kv, and BRO-71 excludes lesson/drill state from memory.write |
| learning | bro work queue | facade verb; possible task projection | frame intake and promotion; open question whether this is generic task ordering |
| learning | bro self retrospect | facade verb | retro capture/record/status are learning artifact lifecycle; current retro/wtf/prevention records are task beads, including memory-sink prevention intents |
| provider | bro self providers | facade verb | provider catalog, models, registration, smoke tests |
| provider | bro plan query | facade verb | raw connector query fan-out is provider infrastructure, not work data |
| core | bro check | core | repository verification machinery |
| core | bro clients | host adapter management | host install matrix |
| core | bro contract | bootstrap core | surface snapshot/drift machinery |
| core | bro docs | core | document dispatcher |
| core | bro doctor | bootstrap core | environment diagnostics and recovery |
| core | bro herdr | core host adapter | pane helper is host-adapter plumbing, never user surface |
| core | bro plan | transitional core; then retire | plan schema registry is superseded by typed slot contracts unless Petr keeps human plan files |
| core | bro plugins | bootstrap core | plugin registry inspection/install |
| core | bro self profile | core config projection | composition of config layers belongs to config machinery |
| core + workflow | bro fleet rig | split command | sync/status/watch/install are installation freshness/self-maintenance; `next` is lifecycle re-entry and belongs with workflow/session orchestration |
| core | bro setup | bootstrap core | setup/resolution/lockfile writer |
| core | bro spec | core spec machinery | spec system remains core per audit charter |
| core | bro flow test | core | developer verification lane, not an agent work facade |
| core | bro self update | core | self-update and host refresh |
| retire/merge | bro acp-worker | retire as typed command | spawn unit remains an internal artifact of provider/session implementations |
| retire/merge | bro plan run | merge into owning facades | generic kind-dispatched plans conflict with typed slot invocation; keep only as transition adapter |
| retire/merge | bro work sync | retire as facade | artifact/data-ref push-pull plus configured task-store replication are backend storage administration forbidden as a user facade by BRO-71; keep inside implementations or mirror machinery |
| retire/merge | bro work unwind | merge into drill | one alias is not a facade |
| retire/merge | bro self wtf | merge into retrospect capture | alias retained only as compatibility shim |

## Part 3 — Consolidation, split, and retirement proposals

### Package disposition map

| package | package name(s) | current role | proposed disposition |
| --- | --- | --- | --- |
| acp | multi-package dir | @broject/acp-client: The ACP client half — a persistent, queueing ACP session over stdio, dependency-free; @broject/acp-handoff: The handoff transcoder — journal events to a seed package for cross-agent session continuation, pure and deterministic; @broject/acp-session: Renderer-independent ACP session package — wire decode, archive contract + tail, session model, segment/card view language; @broject/acp-model: Framework-free ACP session model — reducer, items, sanitiser (vendored from FasterPHP/acp-tui @ 70b8a6d, Apache-2.0); @broject/acp-tui: Bun/OpenTUI/Solid session-view shell for the ACP wire — serve() + mountPane | split — wire/client/session model libraries stay implementation plugins; host-edge pieces move to host adapters |
| acpx | @broject/acpx | — | merge into acp — duplicate/unclear ACP packaging axis |
| act | @broject/act | PR review gate for bro — threads, checks, reviewers, exit gate, merge slot | split — review-facing contract becomes review facade; gate/landing machinery becomes implementation |
| agent-e2e | @broject/agent-e2e | — | retain as test infrastructure — not a runtime plugin |
| agent-plugins | multi-package dir | @broject/opencode: bro's OpenCode plugin — server + TUI + RPC parts; @broject/omp: bro's OMP agent plugin adapter; @broject/kilo: bro's Kilo agent plugin adapter; @broject/pi: bro's Pi agent plugin adapter; @broject/adapter-core: Shared core for bro agent adapters (self-contained, bundled into adapters) | retain as host-adapter package family — already host-scoped |
| ahp-session-store | @broject/ahp-session-store | ahp-session-store — atomic AHP chat-document storage for bro session journals | merge into session-store — one session storage contract with backend implementations |
| ask | @broject/ask | Cross-asker question fan-out plans for bro — deterministic merged results over advisors | merge into decision advisor implementation — advisor fan-out is a decision role |
| brose | @broject/brose | Markdown template engine — frontmatter+section templates, a name@version registry, parse/render/validate/new | merge into brotocol or keep as internal library — template engine has no independent facade surface |
| brotocol | @broject/brotocol | Filetree protocol — CRUD/search/graph ops over a configured tree of templated markdown docs; the spec protocol is the shipped specialization | retain as spec/core document protocol library — core machinery, not work facade |
| brouter | @broject/brouter | brouter — the model router: the served catalog, the route table and decision model, the outcome ledger, and the protocol clients (thin-client adapters are @broject/client-adapters) | merge router-routes and router-store here — one router implementation artifact |
| cli | @broject/bro | bro — bookkeeping core, orchestration engine, and self-correction machinery for coding agents: PR review gate, review-debt ledger, session goals, lifecycle hooks; broad CLI today, limited facade core direction | split — bootstrap-core, facade plugins, implementation plugins, and host adapters must not live in one registry blob |
| client-adapters | @broject/client-adapters | client-adapters — render the router's served catalog in each thin client's own vocabulary (the model block its settings file carries) | retain as host adapters, but move ownership out of the router core |
| command | @broject/command | The command primitive — a command is a CLI: it holds commands and plugins, and any command can be mounted as a bin | merge into bootstrap-core — command primitive is seed machinery |
| convoy | @broject/convoy | Beads molecule runner for bro — DAG workflows scheduled inside the agent | convert to workflow implementation; merge scheduling overlap with loop/pipeline only if one bd backend results |
| core | @broject/core | Shared primitives for bro packages — gh/git/bd wrappers, config, plugin surface, task store | split — bootstrap seed primitives vs shared types vs legacy backend accessors |
| debt | @broject/debt | Review-debt pipeline for bro — harvest unresolved threads on merged PRs into a ledger and beads | merge debt-core into this package — one review-debt implementation plugin |
| debt-core | @broject/debt-core | Tool-agnostic debt model, review-thread collection, collector contracts, and GitHub debt query fragments | merge into debt — the split is library-internal, not a plugin boundary |
| devin | @broject/devin | The devin facade for bro — the session plane (live sessions, worker/batch split), the CLI's session grammar and the store-backed lane telemetry | retain as host/session implementation plugin — replaceable backend |
| drill | @broject/drill | Scoped descent frames for bro — drill down/up over beads with result + prevention memos | convert to learning/frame implementation — no raw bd access |
| github | @broject/github | GitHub connector for bro — reviews facade over the gh CLI | retain as review implementation plugin — one host backend |
| gitlab | @broject/gitlab | GitLab connector for bro — reviews facade over the glab CLI | retain as review implementation plugin — one host backend |
| guard | @broject/guard | Guard engine for bro — declarative prompt contributions gated on live session/repo state | convert to hooks validate/transform implementation plugin |
| herdr-kit | @broject/herdr-kit | bro-side herdr bridge kit — pane report envelope, fleet-status doc, line-mode session lifecycle, view-convergence decisions | retain as host adapter implementation — pane-specific edge |
| jira | @broject/jira | Jira connector for bro — tasks facade (TaskStore) over the atlassian CLI's Jira REST surface | retain as task implementation plugin — replaceable tracker backend |
| judge | @broject/judge | Judge connectors for bro — TypeSafe /v1/systemone (systemone) + llm-judge fallback behind the judge facade | convert to decision advisor/scorer implementation plugin |
| learn | @broject/learn | Learn store for bro — lesson schema and bd-kv CRUD behind `bro learn` | convert to learning implementation plugin |
| linear | @broject/linear | Linear connector for bro — tasks facade (TaskStore) and queries facade over the Linear GraphQL API | retain as task/query implementation plugin — replaceable tracker backend |
| loop | @broject/loop | Autonomous backlog loop for bro — claim beads, spawn agents in worktrees, drive the act gate | convert to workflow runner implementation; overlap with convoy/pipeline is a judgment call |
| mcp | @broject/mcp | MCP server binding for bro's plane catalog — stdio tools generated from plane descriptors (specs/bro-9rls.1.md) | retain as server/MCP projection host — BRO-73 projection, no separate registration |
| mesh | @broject/mesh | Inter-rig work federation for bro — mesh:// identity, mesh/1 envelopes, sovereign peers pulling requests over read federation | retain as mesh implementation plugin after mesh facade contract exists |
| otel | @broject/otel | Hook-first telemetry for bro — emitHook facade: config-gated sampling + field allowlist over every dispatched hook event, exported to file/OTLP/stdout sinks | convert to hooks observe/telemetry implementation plugin |
| pack | @broject/bro-pack | Default capability pack for bro — skills/ + formulas/ trees installed by `bro setup --pack` | retain as distribution/marketplace artifact — not a facade implementation itself |
| pipeline | @broject/pipeline | Pipeline formulas for bro — declarative gate stages (classify→route→work→review→merge→capture) interpreted by core | convert to workflow implementation — formula stages become workflow templates/gates |
| providers | @broject/providers | Provider bindings for bro — the typed provider registry's per-kind clients (systemone typed calls, openai-compat chat, acp sessions, cli command templates); consumers stay vendor-blind | convert to provider implementation/registry plugin |
| query | @broject/query | Cross-provider GraphQL query plans for bro — raw fan-out over connectors, deterministic merged results | merge into provider plane or retain as raw-query implementation — open judgment call |
| retro | @broject/retro | Retrospect engine for bro — TOML retro plans fan prevention actions out to beads, skills, rules | convert to learning implementation plugin |
| rig | @broject/rig | bro lifecycle engine — the re-entry verdict, convoy/loop/drive runner policies, fixer helpers, and fleet/worktree ownership checks over durable state (specs bro-oy3k1, bro-jamp7) | split — runner policies move to workflow implementations, drive/fixer policy to review implementations composed with session spawning, and ownership/worktree checks to session/workspace implementations |
| router-routes | @broject/router-routes | router-routes — the route table: TOML routes, the candidate builder, and the resolver | merge into brouter — routing table is internal implementation detail |
| router-store | @broject/router-store | router-store — the router's own ledger: the health facts a route decision reads | merge into brouter — outcome ledger is internal implementation detail |
| session-store | @broject/session-store | session-store facade — backend-neutral bro session storage contract | split contract from backends; absorb ahp-session-store as one backend |
| spec | @broject/spec | Bro plugin binding the spec engine to bro — specs-facade connector over @broject/brotocol + @broject/brose (bro spec verbs, sdd config, hook probes) | retain as core spec machinery binding — outside facade migration |
| stack | @broject/stack | Stacked bead→worktree→PR chains for bro — stack/&lt;name&gt;/&lt;n&gt;-&lt;slug&gt; branch namespace over worktree stack edges | convert to workspace implementation plugin |

### Merge proposals

- `debt-core` → `debt`: the split is internal library organization, not a replaceable plugin boundary.
- `router-routes` + `router-store` → `brouter`: route table and outcome ledger are implementation details of one router artifact.
- `ahp-session-store` → `session-store`: one session storage contract should carry backend implementations.
- `acpx` → `acp`: ACP packaging currently has two axes without a documented contract difference.
- `command` → bootstrap-core: the command primitive is seed machinery, not a capability plugin.
- `brose` → `brotocol` or internal-only library: markdown templating has no independent agent facade.

### Split proposals

- `cli`: split bootstrap-core, facade plugins, implementation plugins, host adapters, and legacy command bodies; the current single registry hides all four layers.
- `core`: split seed machinery (resolver, lockfile, verified fetch, hook bus) from shared types and legacy backend accessors.
- `act`: split the review facade contract from PR-gate/landing implementation and coordinate wait composition.
- `session-store`: split the backend-neutral contract from bd/file/AHP implementations.
- `acp`: split protocol/model libraries from host-adapter edges and spawn units.
- `agent-plugins`: keep host adapters separate from one another; do not let a shared adapter core become a runtime resolution mechanism.
- `rig`: separate the `bro rig` checkout-refresh command from `@broject/rig`'s lifecycle engine; the package splits across workflow, review, session, and workspace implementations rather than moving into update machinery.

### Retire or demote

- `bro wtf` and `bro unwind`: compatibility aliases, not facades.
- `bro run` as a generic kind dispatcher: typed slot invocation replaces it; keep a temporary migration adapter only if operators need plan files.
- `bro sync` as a user facade: data-ref push/pull is backend storage administration and must move behind implementations or mirror machinery.
- `bro acp-worker` as typed surface: it is an implementation spawn unit.
- parallel plane registration in `serve`/`mcp`: both become BRO-73 lockfile projections.

### Open questions for Petr

1. Ratify the seven gap facades (`review`, `session`, `workspace`, `comms`, `learning`, `provider`, `mesh`) as new BRO child specs, or explicitly fold their scope into existing BRO-67..73 specs.
2. Is review debt a review-native ledger with task projections, or should findings be ordinary `task` records with review provenance?
3. Who owns drill frames, intake queues, and goals: `learning`, `project`, `coordinate`, or a separate frame facade?
4. Are TOML plan files (`bro run`, `bro plan`, `kind = ...`) a permanent user authoring format or only migration glue?
5. Confirm facade-first machine naming (`bro <facade> <op>`) and the retirement schedule for flat/group aliases.
6. Should `serve`, `provider`, `mcp`, and `acp` be modeled as server facade projections, host adapters, or both with separate package boundaries?
7. BRO-71 allows `memory.write` for `kind:"episode"` but forbids lesson/drill writes; current code stores lessons in bd kv and retros as task beads. Ratify whether retrospective process episodes may move to `memory.write` as episodes, or whether `learning` owns all retrospective artifacts.
8. Is `bro sync` eliminated outright, or is artifact synchronization part of tracker/backend mirroring under BRO-72?
9. Do `check` and `test` remain core verification commands, or is a verification/quality facade required?
10. What exactly is the mesh facade after BRO-73 assigns cross-instance coordination semantics to `coordinate`?

## Part 4 — Migration ordering

Ordering follows dependency, not command count. A cluster migrates only when its contract, conformance vectors, and lockfile projection exist. First candidates are spec-backed and have the strongest existing backend mapping.

| order | cluster | commands absorbed | dependency rationale | exit gate |
| --- | --- | --- | --- | --- |
| 0 | bootstrap and contract spine | setup, doctor, plugins, clients, contract, docs, check, spec, profile, update, rig | BRO-63/64/65/66 land first; split cli/core enough to boot with zero plugins | zero-plugin safe boot and lockfile verification green |
| 1 | hook bus and audit skeleton | hooks, otel, guard, exec, trace, telemetry | BRO-67; event catalog and audit provenance needed before facade mutations | catalog events emit with provenance; no model import edge from hooks |
| 2 | coordinate | claim, wait, goal, parts of watch/fleet/pulse | BRO-71; strongest bd mapping; required by merge lanes, gates, network coordination | non-bd conformance vectors plus bd backend pass |
| 3 | task and project | next, sweep, status, parts of drill/queue | BRO-71; coordinate task gates need task ids; project reads replace bd graph access | task/project conformance green without bd; direct bd calls removed from migrated commands |
| 4 | session/workspace prerequisite spine | — (no command migration) | gap specs and minimal spawn/worktree implementations are prerequisites for workflow runners and review drive | session/workspace contracts ratified; minimal spawn/worktree conformance passes |
| 5 | workflow | convoy, pipeline, loop, ship, remaining plan/run transition | task + coordinate + session/workspace prerequisite spine; workflow creates tasks and waits on gates | one bd workflow backend and one non-bd conformance backend pass |
| 6 | learning and memory | retrospect, wtf alias, learn, drill, queue | task exists for prevention actions; BRO-71's memory.write boundary must be implemented | lesson/retro ownership explicit; memory write/query fan-out conformance green |
| 7 | review | react, debt, act, merge, drive, PR-side ship evidence | coordinate merge lanes plus session spawn for drive; provider only where judge participates | GitHub and GitLab implementations pass the same review contract |
| 8 | session and workspace command migration | fleet, sessions, mode, agents, delegate, daemon, resume, pulse, archive; work, stack, cleanup, groom, stamp | prerequisite spine exists; remaining supervisor/session/worktree commands migrate without changing facade contracts | two host/worktree backends pass; no direct session-store or raw worktree access remains in migrated commands |
| 9 | comms | notify, msg, sinks, bus | session identity and hook event plane | mailbox/bus/sink operations are slot-backed with trust enforcement |
| 10 | provider and decision | providers, router, ask, query, judge, watchdog | provider invocation cannot be a hook hot path; decision roles come from BRO-68 | decide.router/advisor contracts green; hook hot-path dependency check proves no model call |
| 11 | mesh | mesh, request, external-wait target resolution | coordinate network semantics from BRO-73; task/workflow ids stable | two-instance claim propagation and request lifecycle pass |
| 12 | arena | dogfood, benchmark | session, provider, decision scorer, workspace isolation | frozen runner executes repeated three-arm experiment and exports BRO-20 rows |
| 13 | skills lifecycle | skills | filled slot table and trust quarantine must exist before dormancy is meaningful | active/dormant projection is lockfile-only; no runtime rescan |
| 14 | mirror and server/MCP projections | serve, mcp, provider listener, BRO-72 mirror commands | mirror writes depend on task/audit; server/MCP project every prior filled slot | endpoint/tool list exactly matches lockfile projection; no endpoint without a filled slot |

Migration rule: do not migrate a command by renaming it. A command is migrated only when its implementation calls the typed facade contract, its backend access is inside a locked implementation plugin, and its output carries provenance. Aliases may persist, but the implementation path must not.

## Decision summary

Petr must ratify: the 19-facade list or amend it; the gap-spec owners; facade-first naming; the plan-file retirement policy; the storage-administration retirement of `bro sync`; the memory/learning episode boundary; and the ownership of drill/queue/goal. Everything else in this document is mechanical derivation from those decisions.
