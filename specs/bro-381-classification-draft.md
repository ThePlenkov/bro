# bro-381 classification draft — current CLI entries

Status: **DRAFT for Petr ratification** — this table mechanically applies [bro-381 §6](bro-381-cli-groups.md#6-what-moves-where) to the current generated surface. It is not a decision record and no row here authorizes a rename, demotion, or refactor by itself.

Source: `contract/cli.json` at the branch head, cross-checked against `contract/surface-inventory.json`. The earlier spec baseline said 77 entries; current `origin/main` has **78** entries, so this draft classifies all 78 rather than freezing the stale count.

## Method

- `core facade`: candidate for the limited stable core contract; implementation can still be plugin-backed through config.
- `plugin-bound`: stays in the unbounded plugin/ecosystem surface (§6.2).
- `demote-hidden`: plumbing or contributor tooling removed from visible operator vocabulary (§6.3).
- `rename`: the spelling itself violates the collision policy; the capability may survive under another name (§6.4).
- `resolve-in-window`: the mechanical rules conflict or require Petr judgment; resolve once inside the authorized correction window.

Rows marked ⚠ carry a one-line question for Petr. Non-flagged rows are mechanical applications, not independent design proposals.

## Draft summary

| fate | rows |
| --- | ---: |
| core facade | 7 |
| plugin-bound | 45 |
| demote-hidden | 11 |
| rename | 2 |
| resolve-in-window | 13 |
| ⚠ judgment-needed rows | 14 |

## Classification table

| entry | today (group / visibility / alias) | proposed fate | rationale tied to §6 |
| --- | --- | --- | --- |
| `react` | group `review`; visible | plugin-bound | §6.2 — forge/host reaction operation; the implementation belongs behind the review facade rather than in memorized core vocabulary. |
| `debt` | group `review`; visible | plugin-bound | §6.2 — review-debt is a behavioral pipeline with storage/import/sync implementations; discover it in the review namespace. |
| `act` | group `review`; visible | core facade | §6.1 — the daily open-PR review loop is explicitly named as a core facade candidate; host execution stays config-bound. |
| `merge` | group `review`; visible | plugin-bound | §6.2 — merge execution is host/backend-specific and can be reached through the review facade without memorizing a core spelling. |
| `ship` | group `pipeline`; visible | resolve-in-window | ⚠ §6.1 vs §6.2 — ship is product-critical, but the pipeline plane is not one of the named core candidates. Petr: are `ship`/`pipeline` a core plane or marketplace capability? |
| `test` | group `flow`; visible | plugin-bound | §6.2 — dev-side test lane is ecosystem automation, not a stable cross-implementation core facade. |
| `convoy` | group `flow`; visible | plugin-bound | §6.2 — convoy execution is a beads/molecule orchestration implementation with plausible alternative backends. |
| `next` | group `flow`; visible | plugin-bound | §6.2 — backlog selection is autonomous-flow automation outside the four §6.1 core candidates. |
| `loop` | group `flow`; visible | plugin-bound | §6.2 — autonomous runner mechanics are orchestration implementation, not core contract. |
| `watchdog` | group `flow`; visible | plugin-bound | §6.2 — pipeline watchdog automation belongs in the ecosystem/flow namespace. |
| `pipeline` | group `pipeline`; visible | resolve-in-window | ⚠ same conflict as `ship`: customer-facing pipeline control may be core product or plugin marketplace. Petr: should the pipeline plane consume one core group row? |
| `fleet` | group `fleet`; visible | core facade | §6.1 — the fleet/agent plane is explicitly named as a core facade candidate. |
| `archive` | group `fleet`; visible | plugin-bound | §6.2 — session archival is storage/backend mechanics behind the fleet plane. |
| `sessions` | group `fleet`; visible | plugin-bound | §6.2 — the session ledger is a projection over multiple agent-host implementations. |
| `mode` | group `fleet`; visible | plugin-bound | §6.2 — behavior modes are host/session implementation details inside the fleet namespace. |
| `claim` | group `fleet`; visible | plugin-bound | §6.2 — resource claims/leases are orchestration state mechanics, not operator core vocabulary. |
| `delegate` | group `fleet`; visible | plugin-bound | §6.2 — agent activation has multiple provider/host implementations. |
| `agents` | group `fleet`; visible | plugin-bound | §6.2 — the supervisor is an implementation over orchestrator connectors. |
| `status` | group `fleet`; visible | resolve-in-window | ⚠ §6.1 and open decision N2 — the cross-plane read may deserve core status, but exact membership is undecided. Petr: does `status` become a top-level core facade? |
| `notify` | group `comms`; visible | plugin-bound | §6.2 — event mailbox publishing is transport-backed comms implementation. |
| `msg` | group `comms`; visible | plugin-bound | §6.2 — session messaging depends on host/ledger resolution and stays in the comms ecosystem. |
| `sinks` | group `comms`; visible | plugin-bound | §6.2 — outbound webhook sinks are connector configuration, not core vocabulary. |
| `watch` | group `review`; visible | plugin-bound | §6.2 — review heartbeat automation is one implementation of the review loop. |
| `drive` | group `review`; visible | plugin-bound | §6.2 — post-PR driving is automation built over the review facade. |
| `daemon` | group `fleet`; visible | plugin-bound | §6.2 — service lifecycle mechanics are implementation/deployment surface. |
| `resume` | group `fleet`; visible | plugin-bound | §6.2 — recovery automation is orchestration implementation. |
| `serve` | group `fleet`; visible | resolve-in-window | ⚠ §6.1 facade language vs §6.3 plumbing — `serve` hosts facades but is itself a transport service. Petr: should transport servers be hidden plumbing or visible plugin commands? |
| `provider` | group `fleet`; visible | plugin-bound | §6.2 — provider listener/token wiring is one host transport implementation. |
| `mcp` | group `fleet`; visible | plugin-bound | §6.2 — MCP is a transport adapter over read planes; transports should not consume core vocabulary. |
| `pulse` | group `fleet`; visible | plugin-bound | §6.2 — session metronome automation belongs to fleet implementation space. |
| `bus` | group `comms`; visible | demote-hidden | §6.3 — the local event bus is transport plumbing even when operators can start it manually. |
| `check` | ungrouped; visible | resolve-in-window | ⚠ §3.1 budget pressure — verification is daily, but the five-meta budget is unratified. Petr: does `check` take a core meta singleton slot? |
| `cleanup` | group `review`; visible | plugin-bound | §6.2 — branch/temp cleanup is git/forge maintenance implementation. |
| `drill` | group `work`; visible | plugin-bound | §6.2 — scoped descent is beads-backed orchestration state machinery. |
| `unwind` | group `work`; visible; aliasOf `drill up` | resolve-in-window | ⚠ §7.3 permits exact aliases, but the limited-vocabulary direction argues against synonym growth. Petr: do exact aliases such as `unwind` survive the window? |
| `queue` | group `work`; visible | plugin-bound | §6.2 — frame intake ranking is work-plane implementation state. |
| `retrospect` | group `self`; visible | resolve-in-window | ⚠ §6.4 synonym collision — `retrospect`/`wtf`/`retro` name one capability across CLI, skill, and spec terms. Petr: which spelling is canonical? |
| `wtf` | group `self`; visible; aliasOf `retrospect capture`; facade | resolve-in-window | ⚠ §7.3/N4 — it is a declared argv-shape facade, not an exact alias, and also participates in the retrospect/retro synonym cluster. Petr: keep facade behavior or make the alias exact? |
| `learn` | group `self`; visible | plugin-bound | §6.2 — lesson capture/promotion is self-improvement implementation outside the §6.1 core list. |
| `profile` | group `self`; visible | resolve-in-window | ⚠ §3.1 says core owns the config plane, but `profile` is not in the explicit §6.1 examples. Petr: is profile composition core config surface or self-plugin surface? |
| `goal` | group `work`; visible | plugin-bound | §6.2 — session goals are hook/orchestration implementation inside the work plane. |
| `skills` | group `self`; visible | plugin-bound | §6.2/§3.4 — skill installation manages an unbounded skill ecosystem; the skill layer remains orthogonal to core CLI membership. |
| `judge` | group `self`; visible | plugin-bound | §6.2 — judgment admits multiple backends/providers and is a connector-style implementation. |
| `dogfood` | group `self`; visible | demote-hidden | §6.3 — scenario self-test machinery is contributor tooling, not operator vocabulary. |
| `benchmark` | group `self`; visible | demote-hidden | §6.3 — benchmark harnesses are contributor/evaluation tooling. |
| `guard` | group `self`; visible | demote-hidden | §6.3 — prompt-guard resolution is hook plumbing/introspection. |
| `docs` | ungrouped; hidden | demote-hidden | §6.3 — already hidden doc-dispatch plumbing; stays out of visible core. |
| `work` | group `work`; visible | core facade | §6.1 — the work plane is explicitly named as a core facade candidate. |
| `stack` | group `flow`; visible | plugin-bound | §6.2 — stacked bead/worktree/PR execution is git/forge-backed implementation. |
| `stamp` | group `work`; visible | demote-hidden | §6.3 — build-write attribution is bookkeeping plumbing. |
| `spec` | group `spec`; visible | core facade | §6.1 — the spec plane is explicitly named as a core facade candidate. |
| `hooks` | ungrouped; hidden | demote-hidden | §6.3 — already hidden lifecycle-hook plumbing. |
| `telemetry` | group `fleet`; visible; aliasOf `hooks perf`; facade | resolve-in-window | ⚠ §7.3 — it is a facade spelling over hidden `hooks perf`, not exact alias equivalence. Petr: should telemetry become a real public command, exact alias, or hidden detail? |
| `trace` | group `fleet`; visible | plugin-bound | §6.2 — provenance/OTLP export is telemetry implementation surface. |
| `otel` | group `fleet`; visible | plugin-bound | §6.2 — OpenTelemetry is explicitly backend-specific. |
| `acp-worker` | ungrouped; hidden | demote-hidden | §6.3 — already hidden spawn-unit plumbing; never typed by operators. |
| `herdr` | ungrouped; hidden | demote-hidden | §6.3 — already hidden host bridge plumbing. |
| `acp` | group `fleet`; visible | demote-hidden | ⚠ §6.3 — protocol edge looks like host plumbing, but bare `bro acp` is also bro-as-agent. Petr: is the agent interface intentionally public or should it be hidden? |
| `providers` | group `self`; visible | plugin-bound | §6.2 — provider catalogs are marketplace/registry surface with unbounded implementations. |
| `router` | ungrouped; visible | plugin-bound | §6.2 — model routing is a backend/provider implementation, not core contract. |
| `setup` | ungrouped; visible | core facade | §3.1/§3.3 — setup belongs to the core config/binding plane rather than a behavioral plugin. |
| `doctor` | ungrouped; visible | core facade | §3.1 — environment diagnosis is core meta surface with a single operational meaning. |
| `rig` | group `fleet`; visible | plugin-bound | §6.2 — rig freshness/sync mechanics are deployment implementation. |
| `sync` | group `work`; visible | plugin-bound | §6.2 — artifact ref transport is storage backend mechanics. |
| `sweep` | group `work`; visible | plugin-bound | §6.2 — bead lifecycle sweeping is maintenance automation. |
| `groom` | group `work`; visible | plugin-bound | §6.2 — repo reset is a workflow built over git/worktree primitives. |
| `update` | group `self`; visible | rename | §6.4/§5.3 — `update` already names the standard doc verb; the self-update command needs a distinct spelling rather than documentation-around. |
| `query` | group `plan`; visible | plugin-bound | §6.2 — cross-provider GraphQL execution is a provider-backed plan implementation. |
| `ask` | group `plan`; visible | plugin-bound | §6.2 — advisor execution admits multiple providers/roles. |
| `mesh` | group `mesh`; visible | plugin-bound | §6.2 — federation has multiple bindings/connectors; even the group host remains ecosystem implementation. |
| `request` | group `mesh`; visible | plugin-bound | §6.2 — request delivery is mesh/federation implementation edge. |
| `wait` | ungrouped; visible | plugin-bound | §6.2 — dependency waiting is a dep-store connector operation. |
| `run` | group `plan`; visible | resolve-in-window | ⚠ §5.1/§6.1 — `run` is a very generic spelling and plan execution is not named as a core candidate. Petr: is plan execution core, and if so what unambiguous spelling owns it? |
| `exec` | group `work`; visible | rename | §6.4/§5.3 — `exec` collides with doc-plane shorthand/dispatch terminology; one meaning must be renamed. |
| `plan` | group `plan`; visible | resolve-in-window | ⚠ §3.1 core contract ownership vs §6.1 omission — plan schemas are contract machinery, but the plan plane is not an explicit core example. Petr: does `plan` consume a core group row? |
| `plugins` | ungrouped; visible | core facade | §3.1/§3.2 — marketplace management is part of the core plugin/config plane. |
| `clients` | ungrouped; visible | resolve-in-window | ⚠ §3.1 budget vs §3.2 unbounded adapters — client installation overlaps plugins/marketplace management. Petr: does `clients` deserve a core meta slot or fold into `plugins`? |
| `contract` | ungrouped; hidden | demote-hidden | §6.3 — already hidden machine-contract inspection; core owns the format but not a visible operator command. |

## Review protocol for Petr

1. Ratify or adjust the core budget first (proposal: 8 group rows + 5 meta singletons).
2. Answer every ⚠ question in-line; those answers turn `resolve-in-window` rows into one of the four durable fates.
3. Challenge any mechanical `plugin-bound`/`demote-hidden` row that contradicts the intended three-layer architecture.
4. After ratification, copy the accepted table back into the bro-381 phase-1 appendix and only then open correction-window implementation PRs.
