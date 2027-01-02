# bro-381 classification draft — current CLI entries

Status: **DRAFT for Petr ratification** — this table mechanically applies [bro-381 §6](bro-381-cli-groups.md#6-what-moves-where) to the current generated surface. It is not a decision record and no row here authorizes a rename, demotion, or refactor by itself.

Source: `contract/cli.json` at the branch head, cross-checked against `contract/surface-inventory.json`. The earlier spec baseline said 77 entries; current `origin/main` has **78** entries, so this draft classifies all 78 rather than freezing the stale count. Petr's facade-as-plugin vision is the governing layer model (recorded verbatim in [bro-surface-inventory](bro-surface-inventory.md#11-governing-vision-refinement)). His `search` example has no current contract entry, so it appears here only as evidence that facade plugins may introduce future commands; no row is invented for it.

## Method

- `core facade`: candidate for the limited stable/default facade contract. Under Petr's refined vision this normally lands in the **facade-plugin** layer, not bootstrap-core; even a default facade remains a plugin architecturally.
- `plugin-bound`: stays in the unbounded plugin/ecosystem surface (§6.2). It can still be a facade-plugin — plugin-bound is a distribution/defaultness fate, while the layer column describes architecture.
- `demote-hidden`: plumbing or contributor tooling removed from visible operator vocabulary (§6.3).
- `rename`: the spelling itself violates the collision policy; the capability may survive under another name (§6.4).
- `resolve-in-window`: the mechanical rules conflict or require Petr judgment; resolve once inside the authorized correction window.

Rows marked ⚠ carry a one-line question for Petr. Non-flagged rows are mechanical applications, not independent design proposals. The four proposed layers are `bootstrap-core` (minimal seed: dispatch, contract, config, marketplace client), `facade-plugin` (generic capability facade plus optional fallback implementation), `implementation-plugin` (fills a facade capability slot), and `host-adapter` (agent-host/transport edge). The generated inventory's `layerBasis` is evidence input; this draft overrides it only where the correction-window question is explicit.

## Draft summary

| fate | rows |
| --- | ---: |
| core facade | 7 |
| plugin-bound | 45 |
| demote-hidden | 11 |
| rename | 2 |
| resolve-in-window | 13 |
| ⚠ judgment-needed rows | 14 |

Layer distribution in this draft: bootstrap-core 7, facade-plugin 14, implementation-plugin 48, host-adapter 9.

## Classification table

| entry | today (group / visibility / alias) | proposed fate | proposed layer | rationale tied to §6 + layer model |
| --- | --- | --- | --- | --- |
| `react` | group `review`; visible | plugin-bound | implementation-plugin | §6.2 — forge/host reaction operation; the implementation belongs behind the review facade rather than in memorized core vocabulary. |
| `debt` | group `review`; visible | plugin-bound | implementation-plugin | §6.2 — review-debt is a behavioral pipeline with storage/import/sync implementations; discover it in the review namespace. |
| `act` | group `review`; visible | core facade | facade-plugin | §6.1 + vision — the daily open-PR review loop is a stable facade-plugin candidate; host execution implementations fill its slots through config/dependencies. |
| `merge` | group `review`; visible | plugin-bound | implementation-plugin | §6.2 — merge execution is host/backend-specific and can be reached through the review facade without memorizing a core spelling. |
| `ship` | group `pipeline`; visible | resolve-in-window | implementation-plugin | ⚠ §6.1 vs §6.2 — ship is product-critical, but the pipeline plane is not one of the named core candidates. Petr: are `ship`/`pipeline` a core plane or marketplace capability? |
| `test` | group `flow`; visible | plugin-bound | implementation-plugin | §6.2 — dev-side test lane is ecosystem automation, not a stable cross-implementation core facade. |
| `convoy` | group `flow`; visible | plugin-bound | implementation-plugin | §6.2 — convoy execution is a beads/molecule orchestration implementation with plausible alternative backends. |
| `next` | group `flow`; visible | plugin-bound | implementation-plugin | §6.2 — backlog selection is autonomous-flow automation outside the four §6.1 core candidates. |
| `loop` | group `flow`; visible | plugin-bound | implementation-plugin | §6.2 — autonomous runner mechanics are orchestration implementation, not core contract. |
| `watchdog` | group `flow`; visible | plugin-bound | implementation-plugin | §6.2 — pipeline watchdog automation belongs in the ecosystem/flow namespace. |
| `pipeline` | group `pipeline`; visible | resolve-in-window | facade-plugin | ⚠ the pipeline row is structurally a facade-plugin (same-named group host), but its default/core status is undecided. Petr: should the pipeline facade ship enabled by default or only through the marketplace? |
| `fleet` | group `fleet`; visible | core facade | facade-plugin | §6.1 + vision — the fleet/agent plane is a stable facade-plugin candidate; concrete orchestrators are implementation plugins or host adapters. |
| `archive` | group `fleet`; visible | plugin-bound | implementation-plugin | §6.2 — session archival is storage/backend mechanics behind the fleet plane. |
| `sessions` | group `fleet`; visible | plugin-bound | implementation-plugin | §6.2 — the session ledger is a projection over multiple agent-host implementations. |
| `mode` | group `fleet`; visible | plugin-bound | implementation-plugin | §6.2 — behavior modes are host/session implementation details inside the fleet namespace. |
| `claim` | group `fleet`; visible | plugin-bound | implementation-plugin | §6.2 — resource claims/leases are orchestration state mechanics, not operator core vocabulary. |
| `delegate` | group `fleet`; visible | plugin-bound | implementation-plugin | §6.2 — agent activation has multiple provider/host implementations. |
| `agents` | group `fleet`; visible | plugin-bound | implementation-plugin | §6.2 — the supervisor is an implementation over orchestrator connectors. |
| `status` | group `fleet`; visible | resolve-in-window | facade-plugin | ⚠ facade/implementation split unclear — the cross-plane read looks like a generic status facade, but today it is one fleet implementation. Petr: should `status` become a facade-plugin with per-plane implementation slots? |
| `notify` | group `comms`; visible | plugin-bound | implementation-plugin | §6.2 — event mailbox publishing is transport-backed comms implementation. |
| `msg` | group `comms`; visible | plugin-bound | implementation-plugin | §6.2 — session messaging depends on host/ledger resolution and stays in the comms ecosystem. |
| `sinks` | group `comms`; visible | plugin-bound | implementation-plugin | §6.2 — outbound webhook sinks are connector configuration, not core vocabulary. |
| `watch` | group `review`; visible | plugin-bound | implementation-plugin | §6.2 — review heartbeat automation is one implementation of the review loop. |
| `drive` | group `review`; visible | plugin-bound | implementation-plugin | §6.2 — post-PR driving is automation built over the review facade. |
| `daemon` | group `fleet`; visible | plugin-bound | implementation-plugin | §6.2 — service lifecycle mechanics are implementation/deployment surface. |
| `resume` | group `fleet`; visible | plugin-bound | implementation-plugin | §6.2 — recovery automation is orchestration implementation. |
| `serve` | group `fleet`; visible | resolve-in-window | host-adapter | ⚠ layer is host-adapter, not facade — `serve` hosts transports rather than introducing a capability facade. Petr: should transport servers be hidden plumbing or visible host-adapter commands? |
| `provider` | group `fleet`; visible | plugin-bound | host-adapter | §6.2 — provider listener/token wiring is a host-transport adapter; it implements host connectivity rather than a generic capability facade. |
| `mcp` | group `fleet`; visible | plugin-bound | host-adapter | §6.2 — MCP is a host-adapter over read planes; transports should not consume core vocabulary. |
| `pulse` | group `fleet`; visible | plugin-bound | implementation-plugin | §6.2 — session metronome automation belongs to fleet implementation space. |
| `bus` | group `comms`; visible | demote-hidden | implementation-plugin | §6.3 — the local event bus is transport plumbing even when operators can start it manually. |
| `check` | ungrouped; visible | resolve-in-window | facade-plugin | ⚠ facade/implementation split unclear — verification could be a generic check facade with test/build/review implementation slots, or one bundled implementation. Petr: is `check` a facade-plugin, and does it take a default meta slot? |
| `cleanup` | group `review`; visible | plugin-bound | implementation-plugin | §6.2 — branch/temp cleanup is git/forge maintenance implementation. |
| `drill` | group `work`; visible | plugin-bound | facade-plugin | §6.2 + vision — scoped descent is a facade-plugin shape explicitly aligned with Petr's `drill` example; beads is today's fallback/implementation rather than proof that the facade itself is core. |
| `unwind` | group `work`; visible; aliasOf `drill up` | resolve-in-window | facade-plugin | ⚠ §7.3 permits exact aliases, but limited vocabulary argues against synonym growth; architecturally the spelling inherits the drill facade-plugin layer. Petr: do exact aliases such as `unwind` survive the window? |
| `queue` | group `work`; visible | plugin-bound | implementation-plugin | §6.2 — frame intake ranking is work-plane implementation state. |
| `retrospect` | group `self`; visible | resolve-in-window | facade-plugin | ⚠ facade/implementation split unclear — self-correction looks like a generic retrospect facade with capture/status/promote implementation slots, while `retrospect`/`wtf`/`retro` also collide as spellings. Petr: is retrospect a facade-plugin, and which spelling is canonical? |
| `wtf` | group `self`; visible; aliasOf `retrospect capture`; facade | resolve-in-window | facade-plugin | ⚠ §7.3/N4 — it is a declared argv-shape facade over the retrospect capability, not an exact alias, and it participates in the retrospect/retro cluster. Petr: keep argv-shape behavior or make the spelling exact? |
| `learn` | group `self`; visible | plugin-bound | implementation-plugin | §6.2 — lesson capture/promotion is self-improvement implementation outside the §6.1 core list. |
| `profile` | group `self`; visible | resolve-in-window | bootstrap-core | ⚠ layer split unclear — profile composition belongs to the config plane, but the minimal bootstrap seed may expose only generic config while profiles are plugin-managed. Petr: is `profile` bootstrap-core config surface or self-plugin surface? |
| `goal` | group `work`; visible | plugin-bound | implementation-plugin | §6.2 — session goals are hook/orchestration implementation inside the work plane. |
| `skills` | group `self`; visible | plugin-bound | implementation-plugin | §6.2/§3.4 — skill installation manages an unbounded skill ecosystem; the skill layer remains orthogonal to core CLI membership. |
| `judge` | group `self`; visible | plugin-bound | implementation-plugin | §6.2 — judgment admits multiple backends/providers and is a connector-style implementation. |
| `dogfood` | group `self`; visible | demote-hidden | implementation-plugin | §6.3 — scenario self-test machinery is contributor tooling, not operator vocabulary. |
| `benchmark` | group `self`; visible | demote-hidden | implementation-plugin | §6.3 — benchmark harnesses are contributor/evaluation tooling. |
| `guard` | group `self`; visible | demote-hidden | implementation-plugin | §6.3 — prompt-guard resolution is hook plumbing/introspection. |
| `docs` | ungrouped; hidden | demote-hidden | bootstrap-core | §6.3 — hidden doc-dispatch machinery belongs to the bootstrap seed but stays out of visible operator vocabulary. |
| `work` | group `work`; visible | core facade | facade-plugin | §6.1 + vision — the work plane is a stable facade-plugin candidate; beads or other backends fill implementation slots. |
| `stack` | group `flow`; visible | plugin-bound | implementation-plugin | §6.2 — stacked bead/worktree/PR execution is git/forge-backed implementation. |
| `stamp` | group `work`; visible | demote-hidden | implementation-plugin | §6.3 — build-write attribution is bookkeeping plumbing. |
| `spec` | group `spec`; visible | core facade | facade-plugin | §6.1 + vision — the spec plane is a stable facade-plugin candidate; spec storage/validation implementations remain plugin-backed. |
| `hooks` | ungrouped; hidden | demote-hidden | host-adapter | §6.3 — hidden lifecycle-hook machinery supports host adapters and stays out of visible operator vocabulary. |
| `telemetry` | group `fleet`; visible; aliasOf `hooks perf`; facade | resolve-in-window | host-adapter | ⚠ §7.3 — it is an argv-shape spelling over hidden host-adapter hook performance plumbing, not exact alias equivalence. Petr: should telemetry become a real public implementation command, exact alias, or hidden detail? |
| `trace` | group `fleet`; visible | plugin-bound | implementation-plugin | §6.2 — provenance/OTLP export is telemetry implementation surface. |
| `otel` | group `fleet`; visible | plugin-bound | implementation-plugin | §6.2 — OpenTelemetry is explicitly backend-specific. |
| `acp-worker` | ungrouped; hidden | demote-hidden | host-adapter | §6.3 — already hidden spawn-unit plumbing; never typed by operators. |
| `herdr` | ungrouped; hidden | demote-hidden | host-adapter | §6.3 — already hidden host bridge plumbing. |
| `acp` | group `fleet`; visible | demote-hidden | host-adapter | ⚠ §6.3 — the layer is host-adapter, but bare `bro acp` is also bro-as-agent. Petr: is the agent interface intentionally public or should the adapter be hidden? |
| `providers` | group `self`; visible | plugin-bound | implementation-plugin | §6.2 — provider catalogs are marketplace/registry surface with unbounded implementations. |
| `router` | ungrouped; visible | plugin-bound | implementation-plugin | §6.2 — model routing is a backend/provider implementation, not core contract. |
| `setup` | ungrouped; visible | core facade | bootstrap-core | §3.1/§3.3 + vision — setup belongs to the bootstrap-core config/binding seed rather than a behavioral plugin. |
| `doctor` | ungrouped; visible | core facade | bootstrap-core | §3.1 + vision — environment diagnosis is bootstrap-core meta surface with a single operational meaning. |
| `rig` | group `fleet`; visible | plugin-bound | implementation-plugin | §6.2 — rig freshness/sync mechanics are deployment implementation. |
| `sync` | group `work`; visible | plugin-bound | implementation-plugin | §6.2 — artifact ref transport is storage backend mechanics. |
| `sweep` | group `work`; visible | plugin-bound | implementation-plugin | §6.2 — bead lifecycle sweeping is maintenance automation. |
| `groom` | group `work`; visible | plugin-bound | implementation-plugin | §6.2 — repo reset is a workflow built over git/worktree primitives. |
| `update` | group `self`; visible | rename | bootstrap-core | §6.4/§5.3 — the self-update capability is bootstrap seed machinery, but `update` already names the standard doc verb; it needs a distinct spelling rather than documentation-around. |
| `query` | group `plan`; visible | plugin-bound | implementation-plugin | §6.2 — cross-provider GraphQL execution is a provider-backed plan implementation. |
| `ask` | group `plan`; visible | plugin-bound | facade-plugin | §6.2 + vision — `ask` is explicitly a facade-plugin example in Petr's model; advisor providers are implementation plugins. |
| `mesh` | group `mesh`; visible | plugin-bound | facade-plugin | §6.2 + vision — federation group hosting gives `mesh` facade-plugin shape, while bindings/connectors remain implementation plugins; its default/core status is not ratified. |
| `request` | group `mesh`; visible | plugin-bound | implementation-plugin | §6.2 — request delivery is mesh/federation implementation edge. |
| `wait` | ungrouped; visible | plugin-bound | implementation-plugin | §6.2 — dependency waiting is a dep-store connector operation. |
| `run` | group `plan`; visible | resolve-in-window | implementation-plugin | ⚠ `run` is a very generic implementation spelling while `plan` is the facade. Petr: is plan execution a default implementation slot, and if so what unambiguous spelling owns it? |
| `exec` | group `work`; visible | rename | implementation-plugin | §6.4/§5.3 — `exec` collides with doc-plane shorthand/dispatch terminology; one meaning must be renamed. |
| `plan` | group `plan`; visible | resolve-in-window | facade-plugin | ⚠ structurally `plan` is a facade-plugin (same-named group host), but its default/core status is unresolved. Petr: should the plan facade ship enabled by default or only through the marketplace? |
| `plugins` | ungrouped; visible | core facade | bootstrap-core | §3.1/§3.2 + vision — marketplace management is bootstrap-core seed machinery that enables facade and implementation plugins. |
| `clients` | ungrouped; visible | resolve-in-window | host-adapter | ⚠ client installation is host-adapter management, not bootstrap dispatch machinery, but it overlaps marketplace/plugin management. Petr: does `clients` remain a separate host-adapter command or fold into `plugins`? |
| `contract` | ungrouped; hidden | demote-hidden | bootstrap-core | §6.3 — hidden machine-contract inspection belongs to the bootstrap seed; core owns the format but not a visible operator command. |

## Review protocol for Petr

1. Ratify the bootstrap-core seed first: dispatch machinery, contract checker, marketplace client, and config. Nothing else should be bootstrap-core merely because it is important.
2. Answer every ⚠ question in-line; those answers turn `resolve-in-window` rows into one of the four durable fates and ratify or correct the proposed layer.
3. Challenge any facade-plugin row where the facade/implementation split is wrong — especially `status`, `check`, `retrospect`, `pipeline`, and `plan` — and any implementation-plugin row that is actually a generic facade.
4. After ratification, copy the accepted table back into the bro-381 phase-1 appendix and only then open correction-window implementation PRs.
