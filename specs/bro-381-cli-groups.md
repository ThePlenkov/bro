# bro-381 — CLI command grouping design

Status: **design proposal for review** — spec-only; no refactor is authorized by this document.  
Issue: [#381](https://github.com/ThePlenkov/bro/issues/381)  
Baseline inspected: `origin/main` at `22543c81` (`contract/cli.json` version 1).

## 1. Executive summary

The October issue described 36 top-level commands. That surface has moved substantially:

- the registry now contains **77 plugin entries**;
- **72** are non-hidden and **5** are hidden plumbing entries;
- **65** entries claim one of **10 capability groups**;
- **7** visible entries are deliberately ungrouped operator/meta commands;
- **3** entries are explicit aliases (`unwind`, `wtf`, `telemetry`);
- root help renders **10 group rows + 7 top-level rows**, not 72 peer commands.

The first two implementation phases envisioned in the issue have therefore already landed in form, though not as a reviewed design record: `BroPlugin.group`, `aliasOf`, grouped help, nested dispatch, group hosts, and the machine contract all exist. What remains is the design work this document concentrates on:

1. decide whether the shipped taxonomy is the target taxonomy or whether selected commands move before the taxonomy hardens;
2. define the compatibility semantics of flat spellings, aliases, and future group moves;
3. reconcile the capability plane with the doc plane in one written dispatch contract;
4. restore a machine-checked ownership model — the old `specs/project.md` matrix no longer exists and `specs/BRO-4-cli.spec.md` still describes the October surface.

**Recommended default:** ratify the current 10-group taxonomy as the baseline and avoid membership churn unless Petr explicitly overrides one of the open decisions in §10. The grouped spellings are already part of `contract/cli.json`; even a “purely organizational” move removes a spelling and is treated as a contract-breaking reroute by `contract/BREAKING.md`.

## 2. Sources of truth inspected

This inventory is not copied from the issue text. It is derived from the live machine-readable contract and cross-checked against the registry and dispatcher:

- `contract/cli.json` — generated command/group/spelling inventory;
- `packages/cli/src/plugins.ts` — built-in registry, `GROUP_META`, and group derivation;
- `packages/cli/src/plugin-archive.ts`, `packages/cli/src/commands/sessions-plugin.ts`, `packages/cli/src/commands/profile-plugin.ts` — plugin entries extracted out of the large registry file;
- `packages/core/src/plugin.ts` — `BroPlugin.group`, `aliasOf`, `deprecated`, `flatDeprecated`, `hidden` contract;
- `packages/cli/src/index.ts` — root command tree and doc-plane fallback;
- `packages/command/src/command.ts` — nested command/group dispatch, group tables, spelling warnings;
- `packages/cli/src/docs.ts` — noun/verb doc-plane dispatch and reserved-word filtering;
- `contract/BREAKING.md` — compatibility ledger rules.

`specs/BRO-4-cli.spec.md` is the prior normative spec, but its inventory is stale: it still says 36 commands, nine groups, and a `specs/project.md` ownership matrix that is absent today.

## 3. Today's actual command surface

### 3.1 Counts

| class | count | entries |
| --- | ---: | --- |
| all plugin entries | 77 | every row in `contract/cli.json` |
| non-hidden entries | 72 | includes 3 aliases |
| visible primary commands | 69 | non-hidden minus `unwind`, `wtf`, `telemetry` |
| hidden entries | 5 | `docs`, `hooks`, `acp-worker`, `herdr`, `contract` |
| visible ungrouped operator/meta | 7 | `check`, `router`, `setup`, `doctor`, `wait`, `plugins`, `clients` |
| grouped entries | 65 | including the 3 aliases |
| capability groups | 10 | see §4 |

Root help therefore shows 17 structural rows before examples and doc-plane lines: ten groups plus seven meta commands. This is no longer the original “36 peer commands” wall, but the grouped surface is large enough that membership quality matters.

### 3.2 What moved since the issue text

- The registry grew from 39 plugin entries (36 visible plus aliases) to 77 entries.
- The issue's nine proposed groups are all present, and a tenth (`pipeline`) now exists for the post-issue ship/pipeline customer surface.
- `archive`, `sessions`, and `profile` are easy to miss in a naive read of `plugins.ts` because they are imported plugin objects rather than inline `definePlugin({...})` blocks; they are part of the real surface.
- Several memberships the issue left open are already shipped: `status` is in `fleet`, `sync`/`goal`/`drill` are in `work`, and `check` is top-level.
- Aliases are not hidden entirely. They render as arrow rows in group help; whether that is correct is decision D12.
- The issue described the second dispatch layer as verb-first. Today's doc plane is canonically noun-first (`bro task list`) with a verb-first shorthand (`bro list`) for the default task type.
- The shorthand layer has two live collisions: plugin lookup wins argv[0], so `bro exec` reaches the work plugin and `bro update` reaches the self-update plugin even though root help also lists `exec` and `update` as task shorthand verbs. The noun-first forms (`bro task exec`, `bro task update`) remain unambiguous.
- Hosted-group help is currently host-only. `bro review --help` shows the review member table, but `bro fleet --help`, `bro spec --help`, `bro plan --help`, `bro mesh --help`, `bro work --help`, and `bro pipeline --help` show only the host command's own help. Their members are discoverable from root help, not from the group page. This is a real reconciliation gap, not intended final behavior.

### 3.3 Complete migration map

“Old spelling” means the flat spelling existing before and after grouping. “Preferred target” is the spelling documentation should teach. “Current spellings” is the surface frozen in `contract/cli.json` today; for hidden rows it means mechanical dispatch/registration only, not a supported user-facing promise. No row in this table authorizes removal.

| entry | target surface | old spelling | preferred target | current spellings | notes |
| --- | --- | --- | --- | --- | --- |
| `react` | review | `bro react` | `bro review react` | `bro react` + `bro review react` | |
| `debt` | review | `bro debt` | `bro review debt` | `bro debt` + `bro review debt` | |
| `act` | review | `bro act` | `bro review act` | `bro act` + `bro review act` | |
| `merge` | review | `bro merge` | `bro review merge` | `bro merge` + `bro review merge` | |
| `ship` | pipeline | `bro ship` | `bro pipeline ship` | `bro ship` + `bro pipeline ship` | |
| `test` | flow | `bro test` | `bro flow test` | `bro test` + `bro flow test` | |
| `convoy` | flow | `bro convoy` | `bro flow convoy` | `bro convoy` + `bro flow convoy` | |
| `next` | flow | `bro next` | `bro flow next` | `bro next` + `bro flow next` | |
| `loop` | flow | `bro loop` | `bro flow loop` | `bro loop` + `bro flow loop` | |
| `watchdog` | flow | `bro watchdog` | `bro flow watchdog` | `bro watchdog` + `bro flow watchdog` | |
| `pipeline` | pipeline | `bro pipeline` | `bro pipeline` | `bro pipeline` | Group host. There is no `bro pipeline pipeline` spelling; `bro pipeline <verb>` is already the grouped form. |
| `fleet` | fleet | `bro fleet` | `bro fleet` | `bro fleet` | Group host. There is no `bro fleet fleet` spelling; bare/subcommand argv falls through to this host unless it names another fleet member. |
| `archive` | fleet | `bro archive` | `bro fleet archive` | `bro archive` + `bro fleet archive` | |
| `sessions` | fleet | `bro sessions` | `bro fleet sessions` | `bro sessions` + `bro fleet sessions` | |
| `mode` | fleet | `bro mode` | `bro fleet mode` | `bro mode` + `bro fleet mode` | |
| `claim` | fleet | `bro claim` | `bro fleet claim` | `bro claim` + `bro fleet claim` | |
| `delegate` | fleet | `bro delegate` | `bro fleet delegate` | `bro delegate` + `bro fleet delegate` | |
| `agents` | fleet | `bro agents` | `bro fleet agents` | `bro agents` + `bro fleet agents` | |
| `status` | fleet | `bro status` | `bro fleet status` | `bro status` + `bro fleet status` | |
| `notify` | comms | `bro notify` | `bro comms notify` | `bro notify` + `bro comms notify` | |
| `msg` | comms | `bro msg` | `bro comms msg` | `bro msg` + `bro comms msg` | |
| `sinks` | comms | `bro sinks` | `bro comms sinks` | `bro sinks` + `bro comms sinks` | |
| `watch` | review | `bro watch` | `bro review watch` | `bro watch` + `bro review watch` | |
| `drive` | review | `bro drive` | `bro review drive` | `bro drive` + `bro review drive` | |
| `daemon` | fleet | `bro daemon` | `bro fleet daemon` | `bro daemon` + `bro fleet daemon` | |
| `resume` | fleet | `bro resume` | `bro fleet resume` | `bro resume` + `bro fleet resume` | |
| `serve` | fleet | `bro serve` | `bro fleet serve` | `bro serve` + `bro fleet serve` | |
| `provider` | fleet | `bro provider` | `bro fleet provider` | `bro provider` + `bro fleet provider` | |
| `mcp` | fleet | `bro mcp` | `bro fleet mcp` | `bro mcp` + `bro fleet mcp` | |
| `pulse` | fleet | `bro pulse` | `bro fleet pulse` | `bro pulse` + `bro fleet pulse` | |
| `bus` | comms | `bro bus` | `bro comms bus` | `bro bus` + `bro comms bus` | |
| `check` | top-level | `bro check` | `bro check` | `bro check` | |
| `cleanup` | review | `bro cleanup` | `bro review cleanup` | `bro cleanup` + `bro review cleanup` | |
| `drill` | work | `bro drill` | `bro work drill` | `bro drill` + `bro work drill` | |
| `unwind` | work | `bro unwind` | `bro work drill up` | `bro unwind` + `bro work unwind` | Alias entry. Prefer the explicit target `bro work drill up`; `bro unwind` and `bro work unwind` remain compatibility spellings. |
| `queue` | work | `bro queue` | `bro work queue` | `bro queue` + `bro work queue` | |
| `retrospect` | self | `bro retrospect` | `bro self retrospect` | `bro retrospect` + `bro self retrospect` | |
| `wtf` | self | `bro wtf` | `bro self retrospect capture` or `bro self retrospect status` | `bro wtf` + `bro self wtf` | Alias entry, but not behaviorally exact today: bare `bro wtf` reports status while arguments route to capture. Prefer `bro self retrospect …`; see decision D6. |
| `learn` | self | `bro learn` | `bro self learn` | `bro learn` + `bro self learn` | |
| `profile` | self | `bro profile` | `bro self profile` | `bro profile` + `bro self profile` | |
| `goal` | work | `bro goal` | `bro work goal` | `bro goal` + `bro work goal` | |
| `skills` | self | `bro skills` | `bro self skills` | `bro skills` + `bro self skills` | |
| `judge` | self | `bro judge` | `bro self judge` | `bro judge` + `bro self judge` | |
| `dogfood` | self | `bro dogfood` | `bro self dogfood` | `bro dogfood` + `bro self dogfood` | |
| `benchmark` | self | `bro benchmark` | `bro self benchmark` | `bro benchmark` + `bro self benchmark` | |
| `guard` | self | `bro guard` | `bro self guard` | `bro guard` + `bro self guard` | |
| `docs` | hidden | `bro docs` | `bro docs` | `bro docs` | Hidden registry/config owner for the doc plane, not a user command; actual doc dispatch is `bro task …` / `bro store …`. |
| `work` | work | `bro work` | `bro work` | `bro work` | Group host. There is no `bro work work` spelling; `bro work <verb>` is already the grouped form. |
| `stack` | flow | `bro stack` | `bro flow stack` | `bro stack` + `bro flow stack` | |
| `stamp` | work | `bro stamp` | `bro work stamp` | `bro stamp` + `bro work stamp` | |
| `spec` | spec | `bro spec` | `bro spec` | `bro spec` | Group host. There is no `bro spec spec` spelling; `bro spec <verb>` is already the grouped form. |
| `hooks` | hidden | `bro hooks` | `bro hooks` | `bro hooks` | Hidden host plumbing. User-facing telemetry reaches selected reads through `telemetry`/`trace`/`otel`. |
| `telemetry` | fleet | `bro telemetry` | `bro fleet telemetry` | `bro telemetry` + `bro fleet telemetry` | Public facade entry. Prefer `bro fleet telemetry`; the implementation currently forwards to hidden `hooks perf`. See decision D6. |
| `trace` | fleet | `bro trace` | `bro fleet trace` | `bro trace` + `bro fleet trace` | |
| `otel` | fleet | `bro otel` | `bro fleet otel` | `bro otel` + `bro fleet otel` | |
| `acp-worker` | hidden | `bro acp-worker` | `bro acp-worker` | `bro acp-worker` | Hidden spawn unit; never typed by users. |
| `herdr` | hidden | `bro herdr` | `bro herdr` | `bro herdr` | Hidden bridge helper; spawned by integration code. |
| `acp` | fleet | `bro acp` | `bro fleet acp` | `bro acp` + `bro fleet acp` | |
| `providers` | self | `bro providers` | `bro self providers` | `bro providers` + `bro self providers` | |
| `router` | top-level | `bro router` | `bro router` | `bro router` | Top-level namespace host for the router sub-CLI, not a capability member in the current taxonomy. |
| `setup` | top-level | `bro setup` | `bro setup` | `bro setup` | |
| `doctor` | top-level | `bro doctor` | `bro doctor` | `bro doctor` | |
| `rig` | fleet | `bro rig` | `bro fleet rig` | `bro rig` + `bro fleet rig` | |
| `sync` | work | `bro sync` | `bro work sync` | `bro sync` + `bro work sync` | |
| `sweep` | work | `bro sweep` | `bro work sweep` | `bro sweep` + `bro work sweep` | |
| `groom` | work | `bro groom` | `bro work groom` | `bro groom` + `bro work groom` | |
| `update` | self | `bro update` | `bro self update` | `bro update` + `bro self update` | |
| `query` | plan | `bro query` | `bro plan query` | `bro query` + `bro plan query` | |
| `mesh` | mesh | `bro mesh` | `bro mesh` | `bro mesh` | Group host. There is no `bro mesh mesh` spelling; `bro mesh <verb>` is already the grouped form. |
| `request` | mesh | `bro request` | `bro mesh request` | `bro request` + `bro mesh request` | |
| `wait` | top-level | `bro wait` | `bro wait` | `bro wait` | Deliberately top-level: putting it in mesh would shadow the mesh host's own `wait` thread subcommand. |
| `run` | plan | `bro run` | `bro plan run` | `bro run` + `bro plan run` | |
| `exec` | work | `bro exec` | `bro work exec` | `bro exec` + `bro work exec` | |
| `plan` | plan | `bro plan` | `bro plan` | `bro plan` | Group host. There is no `bro plan plan` spelling; `bro plan <verb>` is already the grouped form. |
| `plugins` | top-level | `bro plugins` | `bro plugins` | `bro plugins` | |
| `clients` | top-level | `bro clients` | `bro clients` | `bro clients` | |
| `contract` | hidden | `bro contract` | `bro contract` | `bro contract` | Hidden machine-contract surface for generators and conformance tooling. |

## 4. Target grouping

The recommended target is the shipped ten-group taxonomy, with memberships frozen unless one of the explicit decisions in §10 selects a move.

| group | entries | members | purpose |
| --- | ---: | --- | --- |
| `review` | 7 | react, debt, act, merge, watch, drive, cleanup | PR review loop — gates, threads, debt |
| `flow` | 6 | test, convoy, next, loop, watchdog, stack | scheduling & work chains — claims, loops, stacks |
| `fleet` | 19 | **fleet** (host), archive, sessions, mode, claim, delegate, agents, status, daemon, resume, serve, provider, mcp, pulse, telemetry → hooks perf, trace, otel, acp, rig | agent plane — workers, serve, the board |
| `work` | 10 | drill, unwind → drill up, queue, goal, **work** (host), stamp, sync, sweep, groom, exec | worktree & session mechanics |
| `self` | 11 | retrospect, wtf → retrospect capture, learn, profile, skills, judge, dogfood, benchmark, guard, providers, update | self-correction — retro, lessons, judgment, guards |
| `comms` | 4 | notify, msg, sinks, bus | events & session mailbox |
| `plan` | 3 | query, run, **plan** (host) | versioned plans |
| `mesh` | 2 | **mesh** (host), request | inter-rig federation |
| `spec` | 1 | **spec** (host) | spec-driven development |
| `pipeline` | 2 | ship, **pipeline** (host) | pipeline customer surface — accept verdicts, intake answers |

Visible singletons stay top-level because they are operator/meta planes rather than capability members:

| singleton | rationale |
| --- | --- |
| `check` | repository verification workflow; broader than PR review |
| `setup` | installation/bootstrap |
| `doctor` | environment diagnostics |
| `plugins` | plugin registry/introspection and client plugin installation |
| `clients` | agent-client adapter installation matrix |
| `router` | namespace host for the model-router sub-CLI |
| `wait` | dependency-plane watcher; deliberately outside `mesh` to avoid stealing `bro mesh wait` |

Hidden singletons are plumbing, not user-facing structure:

| hidden entry | rationale |
| --- | --- |
| `docs` | owns the beads config section and documents the doc plane; direct invocation is not the dispatch path |
| `hooks` | host lifecycle hook entrypoint |
| `acp-worker` | provider spawn unit executed by backends |
| `herdr` | spawned bridge helper |
| `contract` | machine contract/generator surface |

## 5. Naming and canonical spelling contract

1. Group names and plugin names are short lowercase nouns. Verbs live below a member (`bro review debt collect`) or below a group host (`bro spec check`).
2. Every non-hidden, non-meta plugin claims exactly one group.
3. A plugin whose name equals its group is the **group host**. There is no doubled spelling: `bro plan`, not `bro plan plan`; `bro mesh peers`, not `bro mesh mesh peers`. The host keeps its own bare behavior and help, but its help must also expose the group members (decision D14); today it does not.
4. For a non-host member, both spellings currently exist:
   - flat compatibility spelling: `bro act status`;
   - grouped canonical spelling: `bro review act status`.
5. Flat spellings are **not** `aliasOf` rows. They are the original registry names and remain supported compatibility spellings. `aliasOf` is reserved for a differently named spelling of another command or subcommand.
6. New documentation should use grouped spelling for non-host members and host spelling for hosts. Existing scripts, hooks, skills, and muscle memory continue to use flat spelling without warnings unless a per-command retirement decision is made.
7. External plugins may join an existing group, but group names are reserved so an external plugin cannot silently shadow a namespace.

## 6. Alias and backward-compatibility strategy

### 6.1 Compatibility classes

There are four different compatibility mechanisms and they must not be conflated:

| mechanism | meaning | current examples | removal posture |
| --- | --- | --- | --- |
| flat spelling | original plugin name, still dispatched from the root | `bro act`, `bro debt`, `bro loop` | default permanent; warning only through explicit per-name `flatDeprecated` |
| grouped spelling | capability spelling produced by `group` | `bro review act` | part of the machine contract; moving groups is a breaking reroute |
| alias entry | separate name pointing at another command/subcommand | `wtf`, `unwind`, `telemetry` | may be permanent; removal requires `deprecated` first |
| implementation forwarding | one implementation reused internally | `telemetry` forwards to `hooks perf` | not itself a public compatibility promise |

### 6.2 Current aliases

- `unwind` → `drill up` is an exact argv-prefix alias.
- `wtf` → `retrospect capture` is **not exact today**: bare `bro wtf` reports status while `bro wtf <text>` captures. Either the special bare behavior must become part of the alias contract or `wtf` is a facade, not a pure alias.
- `telemetry` → `hooks perf` points at a hidden plumbing command while serving as the public telemetry read. That inversion should be corrected conceptually: `bro fleet telemetry` is the public facade; `hooks perf` is an implementation detail.

### 6.3 Deprecation path, not breaking removal

No alias or flat spelling is removed as part of this design. If Petr chooses retirement later, the path is:

1. collect usage evidence from command telemetry;
2. mark one name explicitly — never in bulk;
3. for flat spellings use `flatDeprecated`, which warns only on `bro <name>` and points at `bro <group> <name>`;
4. for a whole alias/command use `deprecated`, optionally with `hidden: true` after at least one published deprecation cycle;
5. remove only in a release whose notes and `contract/BREAKING.md` entry announce the removal;
6. keep tombstones in the contract ledger.

`deprecated` and `flatDeprecated` additions are intentionally non-breaking under `contract/BREAKING.md`; deletion of the spelling is the breaking step.

### 6.4 Group moves

Changing `group` changes or removes a grouped spelling. The current contract correctly treats it as a breaking reroute. Three possible policies:

| option | policy | cost/benefit |
| --- | --- | --- |
| **A — freeze (recommended)** | ratify current memberships; no moves without an exceptional design decision | zero user churn; some imperfect memberships remain |
| B — one-time correction window | move disputed commands now and record each removed grouped spelling in `contract/BREAKING.md` | cleaner taxonomy before wider adoption, but breaks early grouped-spelling users |
| C — compatibility shim | teach dispatch to accept old grouped spellings temporarily and warn | best user experience, but adds a second compatibility layer and new contract state |

Because grouped spelling has already shipped in the machine contract, this spec recommends **A**. Choose B or C only as a deliberate Petr decision for specific rows, not as a taxonomy cleanup habit.

## 7. Dispatch reconciliation

### 7.1 The two planes

The CLI has two distinct planes:

1. **Capability plane** — plugin commands and groups: `bro review act status`, `bro spec check`, `bro fleet sessions`.
2. **Document plane** — typed document nouns and adapter verbs: `bro task list`, `bro store init --global`.

The doc plane is not a third capability group. Its nouns are data types, can come from plugins, and have their own verb registry. Folding it into a capability namespace would confuse extensible data nouns with fixed product capabilities.

### 7.2 Root dispatch order

The effective root order today is:

1. root help/version normalization;
2. exact plugin-name match — this is the flat compatibility path;
3. group command match — this is the grouped namespace path;
4. doc-plane fallback (`runDocVerb`);
5. unknown-command usage error.

The host case is more subtle and must remain explicit: when a group has a same-named host plugin (`fleet`, `work`, `spec`, `mesh`, `plan`, `pipeline`), the plugin match wins first. If the next token names another member of that group, dispatch transfers to that member; otherwise the host consumes the argv. Thus `bro mesh request` reaches the separate `request` plugin, while `bro mesh peers` falls through to the `mesh` host's own `peers` subcommand. The same precedence means `--help` currently reaches the host rather than a group table; see D14.

### 7.3 Collision rules

Required invariants:

- plugin names are globally unique, even across different groups;
- a group name may collide only with its declared host plugin;
- external plugins cannot take group names, existing plugin names, doc nouns, standard doc verbs, or the default doc type's verb-first shorthand words;
- a separate group member must not unintentionally steal a host subcommand spelling. The existing `wait`/`mesh wait` split is the canonical example: `wait` stays top-level because membership in `mesh` would intercept the mesh host's own thread-wait subcommand;
- doc nouns that collide with plugin names are rejected with a warning rather than silently shadowed;
- a doc verb used against the wrong noun returns a noun-first redirect instead of being reinterpreted;
- verb-first shorthand is best-effort, never shadowing a plugin command. Root help must filter shorthand verbs that collide with plugin names rather than advertising unreachable spellings; the noun-first form remains the contract.

### 7.4 Doc-plane shorthand decision

The doc plane currently accepts both canonical noun-first form (`bro task list`) and verb-first shorthand (`bro list`, `bro show <id>`). The shorthand is intentionally subordinate to the capability plane: exact plugin names win first. That makes `bro task exec` and `bro task update` the only reliable spellings for those two task verbs today. Options:

| option | policy | recommendation |
| --- | --- | --- |
| **A — document both (recommended now)** | noun-first is canonical; shorthand remains a convenience for the default `task` type | least churn; matches existing help and muscle memory |
| B — deprecate shorthand | warnings on verb-first, removal later | simpler grammar but breaks a convenient interactive surface |
| C — hide shorthand | keep it working but remove from help | worst of both worlds: undocumented but still implicit |

Recommendation: **A**. The reconciliation required by [#381](https://github.com/ThePlenkov/bro/issues/381) is documentation and collision rules, not removal of the doc plane.

## 8. Ownership model

The old spec required every command to be claimed by a capability spec exactly once, but the enforcement mechanism bit-rotted:

- `specs/project.md` does not exist in the current tree;
- `specs/BRO-4-cli.spec.md` has an empty `owns:` frontmatter list and an obsolete inventory;
- several product specs use `owns:` for files, but there is no current machine check tying a CLI command to exactly one behavioral owner.

Target ownership model:

1. `BRO-4` owns the **taxonomy and dispatch contract**: group names, host semantics, spelling rules, dispatch order, compatibility policy.
2. The capability product spec owns each command's **behavior**. Examples: review-gate owns `act`/`debt` behavior, sessions owns `sessions`/`agents` behavior, plans owns `plan`/`run`, ship/pipeline owns `pipeline`/`ship`.
3. Ownership is machine-readable. The minimum viable check is a generated mapping in the CLI contract plus a spec conformance rule that fails when a visible non-meta command has no owning spec or is claimed twice.
4. Group membership alone is not ownership proof. It is user-interface taxonomy; `Owns` is behavioral accountability. They should usually align, but the checker must not infer ownership merely from `group`.
5. Meta commands are owned by `BRO-4` or by the most specific product spec (`BRO-7` for distribution/install surface, `BRO-3` for persistence-backed behavior) rather than being unclaimed.

This document does not attempt to write all ownership rows; phase 2 below does that as a small, reviewable conformance change.

## 9. Non-goals

- no mass rename of commands, skills, config keys, or spec directories;
- no removal of flat spellings;
- no bulk `flatDeprecated` rollout;
- no movement of implementation files solely to match group names;
- no merger of the document plane into capability groups;
- no assumption that command name, skill name, config key, and spec directory must always be identical.

Known naming drift (`retrospect`/`wtf`/`retro`, `work` owning `configKey: 'stack'`, `spec` using skill/config key `sdd`) is real, but renaming those internals is a separate compatibility exercise. The CLI grouping design only requires the drift to be owned and documented.

## 10. Decisions for Petr

The recommended answers keep the shipped taxonomy stable. Alternatives are explicit because the issue correctly identified them as design judgment calls.

| id | question | options | recommendation |
| --- | --- | --- | --- |
| D1 | Is the current taxonomy frozen? | freeze / one-time correction window / compatibility shims | **Freeze by default**; override per row below only if the benefit exceeds contract churn |
| D2 | `status` | `fleet` (current) / top-level meta | **Keep `fleet` for now** despite its cross-plane reads; moving it removes `bro fleet status`. Revisit only with usage evidence or a shim |
| D3 | `sync` | `work` (current) / new `backends` group / top-level | **Keep `work`**; a one-command backends namespace adds structure without helping users, while `store` remains the doc-plane persistence noun |
| D4 | `goal` and `drill` | `work` (current) / `self` | **Keep `work`**; they manipulate beads/workflow state rather than bro's self-correction loop |
| D5 | `check` | top-level (current) / `review` | **Keep top-level**; it is repository verification, not only PR review |
| D6 | alias exactness | exact aliases only / documented facades | **Prefer exact aliases**; reclassify `wtf` and `telemetry` as facades or make their behavior exact in a later small PR |
| D7 | fleet size | keep observability in `fleet` / add `observe` group | **Keep in `fleet` now**; reconsider an `observe` group if telemetry/trace/otel acquire more user commands |
| D8 | `test` placement | `flow` (current) / hidden contributor command / meta | **Keep `flow` now**; it is verification inside the autonomous work loop. Hiding is reasonable if it is confirmed contributor-only |
| D9 | `providers` and `router` | current split (`self` + top-level host) / both in fleet / new router group | **Keep current split now**; a router namespace redesign is separate from [#381](https://github.com/ThePlenkov/bro/issues/381) |
| D10 | admin commands (`profile`, `skills`, `update`, `plugins`, `clients`) | current mixed self/top-level / new `ops` group | **Do not add `ops` yet**; it would be a bucket, not a capability. Re-evaluate if admin surface grows |
| D11 | doc verb-first shorthand | document both / deprecate / hide | **Document both**, noun-first canonical |
| D12 | aliases in group tables | arrow rows visible (current) / hidden entirely | **Keep arrow rows visible**; they teach the target without pretending aliases are peers |
| D13 | shadowed doc shorthand (`exec`, `update`) | filter unreachable shorthand from help / deprecate all shorthand / rename a plugin | **Filter help and keep noun-first as the contract**; do not rename shipped plugins for a shorthand convenience |
| D14 | hosted-group help | current host-only help / composite host + members help / group table instead of host help | **Composite help**: preserve bare host behavior, but `bro <group> --help` shows host usage plus the member table |
| D15 | runtime member usage lines | keep flat spellings / rewrite static usage to grouped spellings / invocation-aware help | **Keep flat usage lines for now**; grouped spelling is the discovery/documentation canonical form, while flat execution remains a supported stable spelling |

## 11. Phased implementation plan

Each phase is independently green and revertible. Phase 0 describes the already-shipped baseline for context; phase 1 is this spec-only PR.

### Phase 0 — shipped baseline (done)

- `BroPlugin.group`, `aliasOf`, `deprecated`, `flatDeprecated`, `hidden` exist in `packages/core/src/plugin.ts`.
- `GROUP_META` and `pluginGroups()` exist in `packages/cli/src/plugins.ts`.
- The generic command tree dispatches nested groups, renders grouped help, and keeps flat spellings in `packages/command/src/command.ts`.
- `contract/cli.json` freezes groups, spellings, aliases, hidden state, and contract metadata.

### Phase 1 — design reconciliation (this PR)

- land this spec only;
- Petr decides D1–D15 or explicitly defers individual rows;
- no code or generated-surface churn.

Validation: markdown-only diff; normal CI green.

### Phase 2 — ownership conformance

- update `specs/BRO-4-cli.spec.md` to point at this design or fold the accepted decisions back into BRO-4;
- add/complete machine-readable ownership rows in the relevant product specs;
- implement a small checker that fails on unowned or double-owned visible commands;
- document the group-host/member-shadowing rule near the registry.

Validation: checker green, spec lint green, no command behavior changes.

### Phase 3 — help/dispatch reconciliation

- implement the D14 result for hosted groups, preferably composite host + member help;
- stop advertising shorthand verbs shadowed by plugin commands (`exec`, `update` today), or implement the D13 alternative Petr selects;
- add focused e2e coverage for hosted and unhosted group help plus the shadowed shorthand cases.

Validation: help-contract e2e green; no command behavior changes beyond help/dispatch disambiguation.

### Phase 4 — documentation migration

- update README, site command docs, skills, examples, and onboarding to prefer grouped spelling for non-host members;
- apply the D15 decision to runtime member usage lines explicitly rather than rewriting them as a side effect;
- explain host spelling (`bro spec check`, not `bro spec spec check`) and the doc plane (`bro task list`) in one CLI overview page;
- regenerate command docs and embedded snapshots.

Validation: generated-doc freshness checks green; no dispatch changes.

### Phase 5 — alias semantics cleanup

Only after D6:

- either make `wtf` an exact alias or declare it a facade with explicit bare-command behavior;
- make `telemetry` conceptually public (`bro fleet telemetry`) with `hooks perf` as implementation detail;
- add conformance tests that `aliasOf` targets are public or explicitly whitelisted.

Validation: contract unchanged except documented metadata corrections; no removal.

### Phase 6 — optional taxonomy corrections

Only if Petr rejects the freeze recommendation for a specific row:

- implement one move per PR, never a mass move;
- choose either a `contract/BREAKING.md` announced break or a temporary compatibility shim before implementation;
- update docs, tests, contract snapshot, and ownership rows in the same PR.

Validation: focused dispatch tests for old/new spelling behavior.

### Phase 7 — optional, evidence-led retirement

- use command telemetry to identify unused flat or alias spellings;
- apply `flatDeprecated` or `deprecated` one name at a time;
- do not bulk-deprecate; group hosts never receive `flatDeprecated`;
- removal, if ever justified, is a separate explicitly announced breaking change.

Validation: deprecation e2e tests plus contract ledger correctness.

## 12. Acceptance invariants

A complete implementation of this design satisfies:

1. `bro --help` renders groups plus a small meta row, never every grouped plugin as a peer.
2. `bro <group> --help` renders the group's member table — composite host + member help for hosted groups after D14; aliases display as `name → target`, not independent capabilities.
3. Every visible non-meta plugin has exactly one valid group; hidden plumbing is explicit.
4. Group hosts have no doubled spelling and their fallthrough semantics are tested.
5. Flat spellings continue to work silently unless an explicit per-name `flatDeprecated` entry exists.
6. Alias entries carry `aliasOf`; ownership and command-count checks exclude them as independent capabilities.
7. A group membership change is impossible to merge silently because the contract check requires a breaking-change ledger entry or compatibility design.
8. The doc plane is documented in help; plugin/doc collisions resolve deterministically, and help never advertises a shorthand spelling that dispatch cannot reach.
9. Every visible command has exactly one behavioral owning spec, checked mechanically.
10. The taxonomy can evolve, but only through the phased path above — not through mass refactor PRs.
