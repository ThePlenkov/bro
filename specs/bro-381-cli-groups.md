# bro-381 — CLI architecture: limited core, plugin marketplace, one-word-one-meaning

Status: **design proposal for review** — spec-only; no refactor is authorized by this document.
Issue: [#381](https://github.com/ThePlenkov/bro/issues/381)
Baseline inspected: `origin/main` at `22543c81` (`contract/cli.json` version 1).
Direction confirmed: **interview with Petr, 2026-12-28** (see §2) — this revision replaces the freeze-oriented first draft.

## 1. Executive summary

The first draft of this spec recommended ratifying the shipped ten-group taxonomy and freezing it. The interview reversed that. The confirmed direction:

1. **bro is a three-layer system**: a **limited core CLI of facades**, a **plugins marketplace** (connectors, arbitrarily many facade implementations), and **config** binding them. The number of plugins and ecosystem commands may be huge; the **core must be limited** — small enough to hold in one's head.
2. **The real problem is the vocabulary, not group membership.** The same words mean different things as commands, as arguments, and as subcommand terms (`exec`/`update` are both plugin commands and doc-shorthand verbs with different dispatch outcomes; `wtf`/`retrospect`/`retro` triple-name one capability; identical flags/positional terms behave differently across subcommands). And the raw count of subcommands is itself overwhelming.
3. **Breaking correction is authorized.** Petr is ready to refactor toward the new base as the foundation for future extension. Compatibility is not a fetish: bro is 0.x, external consumers are few, and the pain is daily.
4. **Skills are instruction programs, not thin CLI wrappers.** An agent (LLM) can do more than call the CLI. The skill layer grows by **distillation**: frequently used chains of commands and scripts get wrapped into convenient invocations — observed usage first, codified convenience second, never the reverse.

What this document therefore designs:

- the core/marketplace/config boundary: what may live in core, what must be a plugin;
- the vocabulary policy: one word = one meaning across the core surface, machine-checked;
- the distillation pipeline: how usage becomes a skill, and what disciplines the skill vocabulary;
- a phased migration path that uses the authorized breaking-correction window exactly once.

## 2. Interview record (2026-12-28)

Decisions extracted from Petr, in his own framing:

| # | question | decision |
| --- | --- | --- |
| I1 | What is the actual pain? | Too many terms. They contradict: the same words as commands and as arguments of other subcommands mean different things |
| I2 | Collision or vocabulary size? | Both. Collision confirmed, and the sheer count of subcommands is huge |
| I3 | Breaking changes acceptable? | Yes — refactor toward a new base and foundation for future extension |
| I4 | What is bro? | CLI + skill system — not the same thing. CLI is more detailed (plugin system); skills are limited, finite, agent-facing subcommands |
| I5 | What is a skill? | An instruction program — an agent can do more than call the CLI. Core idea: wrap the most frequently used chains of commands and scripts into convenient invocations (code-mod style) |
| I6 | System shape? | Core CLI (facades) + plugins marketplace (connectors, numerous facade implementations) + config. Plugin/command count may be huge; **core must be limited** |

Open refinements still needed from Petr (small, do not block the architecture): exact core membership list in phase 1 (§8).

## 3. The three-layer architecture

### 3.1 Core CLI — limited facades

The core is a **closed, finite** set of facades. Properties:

1. **Membership is capped by budget, not by count of features.** Proposed budget: at most **8 group/namespace rows** plus at most **5 meta singletons** in root help. Any new core entry requires removing or demoting an existing one — the budget cannot grow.
2. A facade is a **stable contract**, not an implementation. `bro pr …`, `bro agent …`, `bro work …` name capabilities; which plugin implements them is config.
3. The core owns the dispatch contract, the vocabulary policy, the machine contract format, and the config plane. Everything behavioral that admits multiple implementations lives outside core.
4. Core entries are the words an operator must be able to hold in memory. Everything else is discovered through plugins, not memorized.

### 3.2 Plugins marketplace — unbounded implementations

1. Plugins implement facades or add ecosystem commands. Their count is **explicitly unbounded** — the architecture does not try to shrink the ecosystem.
2. A plugin may provide a connector for a core facade (`provider`/`backend`-style binding via config), or ship its own namespaced commands (`bro <plugin> …`).
3. Ecosystem commands are subject to collision **rules** (§5.3) but not to the core vocabulary budget — a plugin namespace isolates its own terms.
4. The marketplace discipline: a plugin's quality gate includes its conformance to the collision rules and its ownership declaration, not its size.

### 3.3 Config — the binding layer

1. Config decides which plugin implements which facade (`providers.<name>` pattern already exists).
2. Config is where a deployment's vocabulary extensions live: project-local nouns, aliases, plugin enablement.
3. Config layers (global / committed project / gitignored local) stay separate per the existing convention; this spec adds nothing new here except that facade binding must be resolvable from config alone, never hardcoded.

### 3.4 Skills — the distillation layer, orthogonal to all three

1. A skill is an **instruction program** for an agent. It may chain CLI calls, scripts, judgment steps, and other skills. It is not required to map 1:1 to any CLI command.
2. Skills are **born from observed usage**: a chain of commands/scripts that repeats in practice gets distilled into a convenient invocation. The pipeline is: observe → document the chain → wrap → converge. Never design skills speculatively ahead of usage.
3. The skill vocabulary is finite and curated. A new skill enters by distillation evidence, not by symmetry with CLI structure.
4. The one-word-one-meaning policy applies to the skill vocabulary **strictly** — the skill layer is where agents and humans spend their cognitive budget.

## 4. Today's actual command surface (inventory)

Derived from `contract/cli.json` and the live registry at the baseline — not from the issue text:

| class | count | entries |
| --- | ---: | --- |
| all plugin entries | 77 | every row in `contract/cli.json` |
| non-hidden entries | 72 | includes 3 aliases |
| visible primary commands | 69 | non-hidden minus `unwind`, `wtf`, `telemetry` |
| hidden entries | 5 | `docs`, `hooks`, `acp-worker`, `herdr`, `contract` |
| visible ungrouped operator/meta | 7 | `check`, `router`, `setup`, `doctor`, `wait`, `plugins`, `clients` |
| grouped entries | 65 | including the 3 aliases |
| capability groups | 10 | review, flow, fleet, work, self, comms, plan, mesh, spec, pipeline |

Observations that drive the design:

- The surface grew from 36 commands in October to 77 entries today — the growth rate itself confirms that a freeze-the-membership strategy cannot hold.
- The documented term collisions are already live: `exec` and `update` are simultaneously plugin commands and doc-plane shorthand verbs, with dispatch resolving them differently depending on position; `wtf`/`retrospect`/`retro` triple-names one capability across command/skill/spec-dir.
- Aliases are not uniform: `unwind` is exact, `wtf` is a facade, `telemetry` points at hidden plumbing while serving as the public read.
- Hosted-group help is inconsistent: `bro review --help` shows a member table, the other hosted groups show only host help.

## 5. The vocabulary policy

### 5.1 One word = one meaning

Within the core surface, every term has exactly one meaning, independent of position:

1. A word that is a command is never also a flag name, positional-argument term, or subcommand with a different meaning anywhere in core.
2. A word that names a resource/noun is never also a verb.
3. Flags mean the same thing in every command that accepts them (`--wait`, `--json`, `--deep` must not diverge per command).
4. This applies strictly to the core and to the skill vocabulary. Plugin namespaces isolate their own terms, but a plugin must not redefine a core term inside its own namespace either — the collision rules in §5.3 make this mechanical.

### 5.2 Machine-checked conformance

The policy is worthless without enforcement. Required checks:

1. **Term-collision checker** (new, contract-level): scan the machine contract plus command flag schemas; fail on any core term used with two meanings, any command/verb noun reuse, any flag with divergent semantics.
   - **Comparison input**: meanings are compared as normalized machine-readable declarations, never as prose. Today `CliSubContract` carries flag semantics only as free text, so phase 2 introduces a meaning declaration (a normalized term key, e.g. `wait: block-until-exit-gate`) into the contract for every command/flag/positional term in core, with the prose `description` remaining display-only. The checker fails on: same spelling with two different meaning keys, and same meaning key claimed by two spellings inside one namespace.
   - The exact normalization rules plus worked examples of allowed reuse vs. conflicting meanings are a phase-2 deliverable reviewed alongside the checker itself — the spec fixes the input contract, the checker PR fixes the judgment details.
2. **Core-budget checker**: fail when root help rows exceed the budget (8 groups + 5 singletons, or whatever the final ratified numbers are).
3. **Ownership checker** (carried from the first draft): every visible non-meta command has exactly one behavioral owning spec, machine-readable.

### 5.3 Collision rules (carried forward, still correct)

- plugin names are globally unique, even across different groups;
- a group name may collide only with its declared host plugin;
- external plugins cannot take group names, existing plugin names, doc nouns, standard doc verbs, or the default doc type's verb-first shorthand words;
- doc nouns colliding with plugin names are rejected with a warning rather than silently shadowed;
- verb-first shorthand never shadows a plugin command; root help must filter unreachable shorthand spellings (`exec`, `update` today).

### 5.4 The correction window

Exactly one breaking-correction window is authorized:

1. rename/remap core terms to eliminate every collision the checker reports;
2. demote non-core commands into plugin namespaces;
3. record every removed spelling in `contract/BREAKING.md` — the ledger discipline is unchanged;
4. after the window closes, core spellings are stable and evolve only through deprecation, never silent reroute.

The window is one-time because the vocabulary policy only works if users can trust it afterwards. A second window would teach users that memorization is pointless.

## 6. What moves where

The detailed classification of all 77 entries into core/facade/plugin/demote is phase-1 work (§8) — it requires the exact core budget ratified and is a reviewable table of its own. The classification rules:

1. **Core facade candidates**: capabilities with exactly one meaning that an operator uses daily — the review loop (`act`), the work plane, the fleet plane, the spec plane. Facades keep their contract even when implementations move.
2. **Plugin-bound**: anything backend-specific (connectors, adapters, provider implementations), anything with multiple legitimate implementations, anything ecosystem-growing.
3. **Demote/hidden**: contributor-only and plumbing entries leave the visible surface regardless of layer (`hooks`, `acp-worker`, `herdr` already hidden — more join them).
4. **Dissolve or rename**: any entry whose name collides in meaning with another term. The `exec`/`update` shorthand collisions are the canonical cases: one of the two meanings gets renamed, not documented-around.

## 7. Compatibility posture

1. **During the window**: breaking is allowed and announced. Scripts/hooks inside the repo are migrated in the same PR as the rename they consume.
2. **After the window**: the deprecation path from the first draft stands unchanged — usage evidence, one name at a time, `flatDeprecated`/`deprecated`, ledger entry, removal only in an announced release. No bulk deprecation; group hosts never receive `flatDeprecated`.
3. Aliases keep their current semantics: an `aliasOf` declaration is a claim of exact dispatch equivalence. The field itself is display/filter metadata in `packages/command/src/command.ts` — dispatch runs through `argvPrefix` and the plugin `run`, so exactness is a conformance rule the correction window enforces, not a mechanical guarantee. Entries that cannot honor it today must be resolved as either exact alias or declared facade in the window: `wtf` is the archetype of this divergence — it declares `aliasOf: 'retrospect capture'` yet bare `bro wtf` reports status while `bro wtf <text>` captures.
4. `contract/BREAKING.md` remains the ledger. The breaking window is a ledger event series, not an excuse for unrecorded breaks.

## 8. Phased implementation plan

Each phase is independently green and revertible.

### Phase 0 — shipped baseline (done)

- `BroPlugin.group`, `aliasOf`, `deprecated`, `flatDeprecated`, `hidden` exist in `packages/core/src/plugin.ts`.
- Grouped dispatch, group hosts, nested help exist in `packages/command/src/command.ts`.
- `contract/cli.json` freezes groups, spellings, aliases, hidden state.

### Phase 1 — core boundary ratification (review-heavy, small code)

- decide the exact core budget numbers (proposal: 8+5) and the core membership list — **Petr decision**;
- produce the full 77-entry classification table (core facade / plugin / demote / rename) as a reviewable appendix to this spec;
- no behavior changes; the output is the ratified target.

Validation: spec review sign-off.

### Phase 2 — vocabulary conformance machinery

- implement the term-collision checker, core-budget checker, and ownership checker;
- run them against the current surface and publish the full violation list as the correction-window work queue.

Validation: checkers green on fixtures, violation list complete on main.

### Phase 3 — the correction window (breaking, one-time)

- execute the renames/demotes/remaps per the phase-1 table, one reviewable PR per cluster (not one mega-PR);
- migrate all in-repo consumers (skills, hooks, scripts, docs) in the same PR as each rename;
- ledger entries in `contract/BREAKING.md` for every removed spelling;
- update `specs/BRO-4-cli.spec.md` to this design as the normative spec.

Validation: checkers green on the post-window surface; CI green per PR.

### Phase 4 — skill-layer distillation pipeline

- instrument command usage telemetry sufficiently to observe repeated chains (the plumbing partly exists in hooks perf);
- document the distillation process itself (observe → document → wrap → converge) as the normative path for new skills;
- retrofit nothing speculatively — skills enter only with usage evidence.

Validation: pipeline documented; first distilled skill lands through it with evidence.

### Phase 5 — documentation and help reconciliation

- composite host+member help for hosted groups (first-draft D14, still correct);
- help never advertises unreachable shorthand spellings;
- README/site/docs teach the three-layer model and the post-window core vocabulary;
- regenerate command docs and snapshots.

Validation: generated-doc freshness green; help-contract e2e green.

## 9. Acceptance invariants

1. Root help fits the ratified core budget; everything else is discoverable through plugin namespaces, not memorized.
2. The term-collision checker reports zero violations on the core surface: no word carries two meanings in any position.
3. Every visible non-meta command has exactly one behavioral owning spec, machine-checked.
4. Plugin count can grow without touching core; a new connector ships without a core change.
5. Every skill in the tree has either distillation evidence or a documented grandfathering decision.
6. The correction window is closed and the closure is recorded; post-window spellings change only through the deprecation path.
7. `contract/BREAKING.md` contains every spelling removed during the window — nothing was removed silently.

## 10. Non-goals

- no cap on plugin/ecosystem command count — unbounded by design;
- no requirement that skills be exact aliases of CLI commands — they are instruction programs;
- no mass refactor for its own sake outside the correction window table;
- no merger of the document plane into capability groups (first-draft analysis stands: nouns are data types, not capabilities);
- no speculative skill creation ahead of usage evidence.

## 11. Open decisions for Petr (small, non-blocking)

| id | question | proposal |
| --- | --- | --- |
| N1 | exact core budget | 8 group rows + 5 meta singletons |
| N2 | `status` fate in the new core | cross-plane reads argue for a top-level facade or a dedicated plane — decide during phase 1 |
| N3 | verb-first doc shorthand | keep noun-first canonical, filter shadowed shorthand from help |
| N4 | whether `wtf`'s bare-status behavior survives as facade or becomes exact alias | resolve in the correction window |
| N5 | deprecation-warning UX during the window | warn-once-per-name per session, never spam hooks output |
