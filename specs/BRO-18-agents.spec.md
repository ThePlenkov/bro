---
template: brotocol/spec@2
id: BRO-18
title: Agent integrations
status: draft
area: agents
owns: []
aliases: []
beads: []
---

# Agent integrations

## AGT-1 — One bro, any agent X: the host-neutral agent-plugin contract

### Problem

bro reaches agent hosts through nine different plugin shapes — hook
manifests (Claude/Codex/Devin/Cursor), generated manifests (Cursor),
in-process extensions (pi/omp), catalog plugin directories
(opencode/kilo), and a herdr plugin that is not an agent host. The
agent-facing surface — what bro *adds* to a session — is real but
scattered: `hooks/run.sh`, `host-matrix.ts`, `adapter-core`,
`gen-plugins.ts`, nine `plugins/` dirs, 49 skills, marketplace
manifests. No spec states what "bro inside agent X" means, what the
plugin *adds* (commands, tools, skills, UX), or how it correlates
with the host's native commands. The contract exists de facto —
`HOOK_MATRIX` + `host-matrix.test.ts` + `integrations.md` — but as a
test fixture, not a declared spec.

### Design

#### The four planes (unchanged framing, now with the surface inventory)

**1. Lifecycle plane — `bro hooks <event>`.** Eight events, one
protocol (stdin payload → JSON control out). Per-hook logic, stated
once for every host:

| event | what bro does | host-visible effect |
| ----- | ------------- | ------------------- |
| `session-start` / `post-compaction` / `pre-compact` | rehydrate: beads ready, drill frame, PR gate, debt, merge slot, work nudges, matched lessons, SDD policy | context injection (never enforced) |
| `prompt-submit` | drill-frame reminder; review host parses its own PR URLs → act snapshot; SDD nudge on own claims; matched lessons | context injection |
| `pre-tool` | guard plane: connector verdicts — first `block` vetoes the call, `tool_input` overrides merge | block/rewrite where host allows |
| `post-tool` | exec nudges (`gh pr create` → act gate + trace stamp; merge → debt sweep; first mutating bro subcommand → cites governing skill); **arms the stop gate** via per-session `.git` markers (act/drill/work/task aspects); drains session mailbox; connector postTool probes | context/observe; arming is invisible state |
| `stop` | connector GateContributions — each system reports unfinished work; blocks only aspects this session armed; one-shot per aspect | block / reprompt / notify per host cell |
| `permission` | auto-approve `bro`/`bd`/`npx @broject/bro` self-tools — scoped opt-in, never the host's security plane | approve / mandatory-answer (Cursor) / absent |

Plus non-event ops: `install`/`uninstall` write git-hook shims
(`prepare-commit-msg` provenance trailers, `reference-transaction`
shared-branch ref guard, `post-merge` dep-graph refresh) — repo
hooks, host-independent.

**2. State plane — the repo is the session.** Claims, `.work`/`.task`/
`.act`/`.drill` markers in the git common dir, mailbox drops, spec
tree, guard/lesson caches — durable state lives on disk, host-blind
by construction. The stop gate's arming markers are written by
`post-tool` and read by `stop` — both sides of the gate are bro
state, the host only carries the event.

**3. Surface plane — what the plugin ADDS.** Four asset classes,
delivered per host capability:

- **`/bro` command** — the unified dispatcher, with one declared
  variant. Canonical (shared driver, pi/omp): bare `/bro` refreshes
  the board widget; `/bro <args>` runs `bro <args>` and drops output
  into the transcript without a turn. OpenCode's command palette is
  prompt-submission by design, so its `/bro [args]` runs the verb and
  submits the output *as the next prompt* (bare defaults to `status`)
  — the model sees the result immediately. On manifest hosts there
  is no command surface — bro reaches the model through hook
  context + skills instead.
- **Command family** — the curated verbs as first-class slash
  commands, registered by the same shared table on every command
  surface (`BRO_COMMANDS` in `adapter-core/core.ts`):
  `/act`, `/wtf`, `/retro` (→ `retrospect`), `/learn`, `/drill`,
  `/judge`, `/loop`, `/goal`. Each dispatches `bro <verb> [args]`
  through the identical output path as `/bro <args>` — quote-aware
  split where the host provides it, transcript injection or
  next-prompt per host semantics. **Native correlation is
  mandatory**: a host that already owns a name keeps it — the bro
  alias then registers as `bro:<name>` (`/bro:loop`, `/bro:goal`)
  instead of shadowing. Verified collisions: omp owns `/goal` +
  `/loop`, opencode owns `/goal`; pi owns none of the eight.
  Hosts declare their native set via `nativeCommands` (pi/omp
  lineage) or a local set (opencode). Kilo has no command slot —
  the family is reachable through its write-capable `bro` tool
  (`{sub:'learn', args:[…]}`).
- **`bro_*` model tools** — read-verbs pinned to fixed argv so the
  model gets reads, never arbitrary bro: `bro_status` (board JSON),
  `bro_convoy_status`, `bro_act_status`, `bro_fleet`, `bro_next`,
  `bro_drill_status`, `bro_review_threads`, `bro_worktree_status`
  (opencode); `bro_status` (pi/omp); kilo's `bro` tool is the one
  *write-capable* variant (`sub` + `args` → any bro subcommand).
- **Skills** — the portable 49-skill tree (`skills/*/SKILL.md`,
  Agent Skills format). Delivery per host: plugin `skills/` dir
  (manifest hosts), host skill registry (opencode),
  `~/.agents/skills/` via `bro skills sync` (directory installs).
  Skills are how the model *invokes* bro workflows (`/act`,
  `/drill`, `/loop`… as skill names, not host commands).
- **UX surfaces** — board widgets (pi/omp `setWidget`, opencode
  TUI sidebar+panel), toasts/sound (opencode `attention` event,
  pi/omp `notify`), keymap commands (`bro.status`/`bro.board`),
  warn logs (kilo), follow-up messages (Cursor `loop_limit`,
  manifest context lines). Cosmetic by contract — never enforcement.

**4. Delivery plane — four surfaces.** `manifest` (host hooks.json →
run.sh), `generated` (gen-plugins.ts output), `extension` (in-process
TS on pi/omp API), `plugin` (catalog module on opencode/kilo bus).
All terminate in `bro hooks`; surface decides transport/timing, never
semantics. `HOOK_MATRIX` is the machine form — per host, per event:
native names, matchers, effects, outcome source, stop refusal,
sync/async.

**One implementation of the shared mechanics.** Every in-process
adapter (pi, omp, opencode, kilo) is generated by the same
`bundleAdapter` build: `adapter-core`'s CLI ladder (pin → sibling →
checkout → PATH → npx, each tier probed with `bro hooks`), hook
protocol (`callHook`/`parseControl`/`contextOf`), spawn-and-capture
(`runCommand`), board rendering, and the lazy retrying resolver
(`createCommandResolver`) live in `adapter-core/src/core.ts` exactly
once. A host file carries only its own shape — event names, UI calls,
stop-refusal spelling, tool/command registration. Host halves may
differ (opencode's bus vs pi/omp's extension API vs kilo's transform);
the mechanics may not.

#### Native correlation — extend, never shadow

The plugin's first law: **bro supplies what the host lacks; the
host's own commands/modes keep their semantics.** The correlation
matrix per host names native features bro rides:

- omp Plan/Goal/Vibe/Prewalk/Advisor → `modes.ts` injects claims,
  specs, judge, debt — omp keeps the mode UX.
- Codex `/goal` `/plan` `/agent` `/fork` → `INSTRUCTIONS.md`
  ownership table routes durable-plane work to bro, session work
  stays Codex.
- opencode native commands/tools → bro adds `bro_*` namespace +
  `/bro`/`/act`, never redefines host verbs.
- Where a host has NO native equivalent (most do not), bro's skills
  are the interface — the model invokes `act`, `drill`, `loop` by
  skill name.

A host-native feature that overlaps a bro concept gets a **bridge**
(state injection), never a competing implementation — two "review
the approach first" buttons is the failure mode `bro-omp-plugin.md`
already named.

#### What a host X must supply (contract checklist)

1. **Cells** — `HOOK_MATRIX` entry: native events → bro events,
   honest `—` gaps (declared gap = contract; silent absence = bug).
2. **Transport** — surface artifact to `bro hooks` + install path.
3. **Opt-in** — `bro.config.json`/`.beads/` gates everything;
   fail-open everywhere except the host's own permission-answer
   shape (Cursor's empty-reply-is-deny).
4. **Surface assets** — at minimum skills delivery; commands/tools/
   UX only where the host has the slots (declared per child spec).

#### Boundaries (canonized)

- Advisory ≠ enforcement — only host `block`/`rewrite`/`approve`
  slots enforce; reprompt/notify/context are UX.
- bro policy ≠ host permissions — bro answers permission events for
  self-tools only; the host's approval plane stays the user's.
- Fail-open, bounded — every probe deadline-bound; stop gate is the
  single blocking surface, one-shot per armed aspect.
- Sync vs async declared per host in the matrix.

### Requirements

- **R1** — The four planes, eight events + per-hook logic, four
  asset classes, five boundaries are the declared contract;
  `HOOK_MATRIX` remains machine form, `host-matrix.test.ts` its
  enforcement.
- **R2** — Every shipped host has a child spec (AGT-2…AGT-10)
  inventorying: hook cells, `/bro`+command surface, `bro_*` tools,
  skills delivery, UX surfaces, native-command correlation, gaps.
- **R3** — New-host checklist covers assets too: which of
  command/tools/UX the host can carry, declared not assumed.
- **R4** — Evolution is spec-governed: cell/asset changes bump
  `HOOK_MATRIX_VERSION` + Changelog; `integrations.md` renders the
  matrix, never paraphrases.
- **R5** — Honest gaps are contract; silent absence is a defect.
- **R6** — Degenerate contract: no hook surface → skills + CLI
  only, advisory, explicitly declared.
- **R7** — The scenario catalog below is the conformance contract:
  every child spec's Verify maps the S-IDs its host must pass;
  inapplicable scenarios are declared, never silently omitted.
- **R8** — A scenario passes only on its stated acceptance
  criterion, verified against journals (aimock request log,
  FakeBro/ScriptedCli invocation log) — never on host output alone.

### Verify

- `bro spec tree` shows AGT-1 root of the family.
- `host-matrix.test.ts` + `hooks.e2e.test.ts` green.
- `packages/agent-e2e` matrix green: `bro-command.e2e.test.ts`
  (S4 `/bro` argv identical on pi/omp/opencode/kilo) +
  `manifest.e2e.test.ts` (every hooks.json-declared event reaches
  `bro hooks <event>` on claude/codex/cursor/devin) + fakebro/deps
  legs for S1/S2/S3/S8.
- `integrations.md` matrix == `HOOK_MATRIX`.
- Per-child Verify names live evidence (commands/tools/UX exercised).
- New-host dry run against the checklist before contract is stable.

### Test scenarios

Canonical catalog — `packages/agent-e2e` implements these against
real host binaries. Mock planes: **LLM** = aimock HTTP server
(OpenAI/Anthropic/Responses wires, SSE, journal at
`/__aimock/journal`); **bro** = FakeBro scripted `bro hooks`
responder or the real CLI; **deps** = ScriptedCli PATH shims
(`bd`, `gh`, `dolt`, …). A scenario is *applicable* to a host only
where its native surface can express the trigger.

| ID | Scenario | Trigger | Acceptance criterion |
| --- | --- | --- | --- |
| S1 | session-start context | session/turn start | hook's `additionalContext` appears verbatim in the first model request body (aimock journal) |
| S2 | pre-tool guard | model calls a tool | veto (`decision:block`/deny/empty per host) reaches the model as the tool result; the tool never executes; journal shows exactly one guard probe |
| S3 | stop gate | clean turn end | first stop probe blocks once → host reprompts → second probe (with `stop_hook_active`) passes → turn ends; failed/interrupted turns never gate |
| S4 | `/bro` dispatch | user runs `/bro <args>` | host executes `bro <args>` (quote-aware split) and surfaces output per its semantics — transcript injection or next-prompt; bare `/bro` defaults to `status` |
| S5 | compaction rehydrate | context compaction | post-compaction hook re-primes; the next model request carries fresh context (aimock journal delta) |
| S6 | multi-turn | N prompts, one session | hooks fire per turn in declared order; journals show the expected event sequence with no cross-turn leakage |
| S7 | fail-open | CLI missing / nonzero exit / malformed JSON / timeout | host completes the turn unharmed; journal records the attempt; no crash, no silent swallow of host-native behavior |
| S8 | service-degraded | downstream dep fails (bd/dolt/gh via ScriptedCli) | hook responds within contract — degraded context allowed, host never blocked by dep failure; dep journal shows the call |
| S9 | skills delivery | plugin install | plugin skills register exactly once; dedup vs `~/.agents/skills/` holds; no shadowing of native skills |
| S10 | native correlation | plugin + native commands coexist | plugin assets extend, never shadow — `/loop`, `/goal`, native slash commands and tools keep native behavior (AGT-1 §Native correlation) |
| S4f | command family | user runs `/learn`, `/wtf <frustration>`, `/bro:<name>` | family verb reaches `bro <verb> [args]` with identical argv semantics as `/bro`; a host-native name forces `bro:<name>` registration and the native command is untouched |
| S11 | dead-loop gate | agent repeats one identical tool call ≥4× | post-tool warns once + arms `trace/<session>.deadloop.json`; the next identical pre-tool is vetoed (`decision:block`/codex deny); different signature or session passes; observe mode stays silent (bro-803dm) |

Hosts declare applicability in their child spec's Verify; the
e2e suite tags each test with its S-ID so coverage is auditable.

### Changelog

- 2026-11-12 — v1 draft: four planes, event vocabulary, boundaries.
- 2026-11-12 — v2 rewrite after review: added the surface inventory —
  per-hook logic table, `/bro` dispatcher contract, `bro_*` tool
  taxonomy, skills delivery matrix, UX tiers, native-correlation
  rule. Specs are engineering docs, not architecture prose.
- 2026-11-12 — v3: uniform-implementation clause — all four
  in-process adapters ship through `bundleAdapter` over
  `adapter-core/core.ts`; opencode + kilo migrated off their
  verbatim-copy helper blocks (kilo gains the full CLI ladder incl.
  npx, opencode's pinned `command` is now probed like every tier).
- 2026-11-12 — v4: Test scenarios catalog (S1–S10) — canonical
  conformance contract with per-scenario acceptance criteria
  verified against journals; mock planes named (aimock LLM,
  FakeBro, ScriptedCli deps). R7/R8 bind children to the catalog.
- 2026-11-14 — v5: command family — `BRO_COMMANDS` table
  (`/act` `/wtf` `/retro` `/learn` `/drill` `/judge` `/loop`
  `/goal`) registered on every command surface; mandatory
  native-correlation rule (`bro:<name>` fallback, verified omp
  `/goal`+`/loop`, opencode `/goal`); S4f scenario added;
  `nativeCommands` host field carries each host's native set.
- 2026-11-14 — v6: S11 dead-loop gate — `bro hooks` detects
  ≥4 consecutive identical tool signatures from the trace journal
  (post-tool warn + marker) and vetoes the repeat at pre-tool;
  signature-scoped, 15min TTL, observe-passive; every hook host
  inherits it through the shared `bro hooks` path (bro-803dm).
<!-- markdownlint-disable -->


<!-- bro:migrated-content -->

<!-- Migrated source: specs/agent-plugin/claude.md; preserved verbatim. -->

<!-- Migrated source metadata: parent: agent-plugin -->

## agent-plugin/claude — the Claude Code adapter

### Problem — agent-plugin/claude — the Claude Code adapter

Claude Code loads plugins from marketplaces; a marketplace may be
registered as a GitHub source or as a directory source pointing at a
local checkout — the plugin's skills and hooks then track whatever that
directory contains at any moment. Cached plugin versions also drift from
the installed CLI (a 0.2.5 plugin cache beside a 0.3.0 CLI was a live
instance on a real machine). The adapter must be correct in both worlds
and the drift must be visible, not silent.

### Design — agent-plugin/claude — the Claude Code adapter

- **Install**: `/plugin marketplace add ThePlenkov/bro` →
  `/plugin install bro@bro`.
- **Surface**: `integrations/claude/hooks/hooks.json` only. Claude sets
  `CLAUDE_PLUGIN_ROOT`; the shared `hooks/run.sh` resolves the bro binary
  and carries the fail-open contract. No INSTRUCTIONS.md, no extension
  code, no per-client skill copies.
- **Event map**: `SessionStart`, `PreCompact`, `UserPromptSubmit`,
  `PostToolUse`, `PostToolUseFailure`, `Stop`, `PreToolUse` — each
  dispatched as `"${CLAUDE_PLUGIN_ROOT}/hooks/run.sh" <event> || true`
  with timeout 20. **Gap (documented, per the master table's paired
  pre/post-compact requirement):** Claude Code exposes no `PostCompact`
  event — the manifest carries `PreCompact` only; the post-compact
  rehydrate rides the post-compaction `SessionStart` instead.
- **Marketplace sources**: a directory source (pointing at a dev
  checkout) is a supported, documented split — the plugin is
  dev-reactive while hooks still resolve the stable PATH binary in
  foreign repos (master spec, "Install surface"). A GitHub source pins
  plugin and hooks to published releases.
- **Cloud agents** do not run `SessionStart`; the first prompt
  rehydrates once.
- Skills arrive through the plugin's own `skills/` tree — no separate
  skills-sync plane for Claude.

### Verify — agent-plugin/claude — the Claude Code adapter

- Fresh install: `/plugin install bro@bro` yields skills + hooks;
  `bro clients list` shows the claude row installed.
- Hook chain: with bro absent or broken, every mapped event exits 0 and
  the session proceeds.
- Version drift between the plugin cache and `bro --version` is
  advisory: reportable, never a gate — hooks fail open either way.

<!-- SUPERSEDED: the normative Codex adapter contract moved to
specs/agent-plugin/AGT-3-codex.spec.md. The text below is frozen migration
history; the hooks path it names (integrations/codex/) still exists in the
tree but is the stale pre-migration copy — the live surface is
plugins/codex/bro/ per AGT-3. -->

<!-- Migrated source: specs/agent-plugin/codex.md; preserved verbatim. -->

<!-- Migrated source metadata: parent: agent-plugin -->

## agent-plugin/codex — the Codex adapter

### Problem — agent-plugin/codex — the Codex adapter

Codex discovers plugins through configured marketplaces
(`codex plugin marketplace add`) and injects agent instructions
separately from hooks. Without a normative surface, Codex-only session
instructions and hook coverage drift from the shared core — instructions
duplicating skills text, or hook events silently missing.

### Design — agent-plugin/codex — the Codex adapter

- **Install**: `codex plugin marketplace add ThePlenkov/bro` →
  `codex plugin add bro@bro`. Cache root:
  `~/.local/share/agent-config/codex/plugins/cache/bro/bro/<version>`.
- **Surface**: `integrations/codex/hooks/hooks.json` +
  `hooks/run.sh` (the shared chain) + `INSTRUCTIONS.md` — Codex-only
  session instructions injected from the plugin (the
  feature/codex-instructions lineage). `INSTRUCTIONS.md` carries only
  host vocabulary: how Codex should reach bro, never shared policy that
  duplicates skills text.
- **Event map**: `SessionStart`, `PreCompact`, `PostCompact`,
  `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PermissionRequest`,
  `Stop`. `PermissionRequest`'s stdout is the answer — a denied tool call
  must never be a silent fail-open there (master spec, lifecycle table).

### Verify — agent-plugin/codex — the Codex adapter

- `codex plugin list` shows `bro@bro` installed and enabled at the
  expected cache root.
- All eight events dispatch through `run.sh` with the shared contract;
  the permission path answers through stdout even when bro is degraded.
- `INSTRUCTIONS.md` contains no skills-derived policy text — a review
  check, not a lint.

<!-- Migrated source: specs/agent-plugin/opencode.md; preserved verbatim. -->

<!-- Migrated source metadata: parent: agent-plugin -->

## agent-plugin/opencode — the opencode adapter

### Problem — agent-plugin/opencode — the opencode adapter

opencode loads plugins as directories over its native V2 plugin bus and
raises a TUI half only for a package that also has a server. The bro
adapter is therefore not a `hooks.json` — it is a three-module
extension — but it must still deliver the same lifecycle contract as the
hook-shaped clients, plus the push channel that turns bro from something
an agent polls into something that arrives.

### Design — agent-plugin/opencode — the opencode adapter

- **Install**: `"plugin": ["@broject/bro"]` in `opencode.json`, or
  `bro clients install opencode` → `~/.config/opencode/plugins/bro`
  (global) / `.opencode/plugins/bro` (local). This directory is a
  **catalog plugin** — the three modules belong together.
- **`index.ts`** — the server half, a verbatim copy of
  `packages/agent-plugins/opencode/src/opencode.ts`: the
  context/compaction/prompt session hooks, the tool guard + result
  enrichment, the permission evaluate hook, the shell env, the bro tool
  namespace (`bro_status`, `bro_convoy_status`, `bro_act_status`,
  `bro_fleet`, `bro_next`, `bro_drill_status`, `bro_review_threads`),
  the `/bro` and `/act` commands, bro's skills registered into opencode's
  skill registry, and the RPC registration — the `bro` contract: the
  `board`, `notify` and `prompt` methods plus the `changed` and
  `attention` events, the channel bro pushes state INTO opencode through.
- **`rpc.ts` / `tui.tsx`** — the RPC client and the terminal half (the
  TUI raises only because the server half exists).
- **Skills**: installed as a directory, bro's skills reach opencode
  through opencode's own plane — the run root's `.agents/skills/`, where
  `bro skills sync` puts them (`--root <dir>`, default the current
  directory) — so the plugin-side registration and the agents-skills
  plane never double-register.
- Generated-adapter direction: the verbatim-copy modules fold into the
  shared core (`packages/agent-plugins/adapter-core/`) the way pi and omp did;
  a divergence between the copy and the core is drift to repair, not a
  fork to maintain.

### Verify — agent-plugin/opencode — the opencode adapter

- `bro clients list` shows the opencode global and local rows installed.
- RPC board state pushes (`changed` / `attention`) reach an open TUI
  without the agent polling.
- Skills register exactly once across both paths (plugin-adjacent and
  the run root's `.agents/skills/`).

<!-- Migrated source: specs/agent-plugin/spec.md; preserved verbatim. -->

<!-- Migrated source metadata: parent: project -->

## agent-plugin — the client-adapter contract

### Problem — agent-plugin — the client-adapter contract

bro ships one plugin per client — `integrations/<client>` for claude,
codex, cursor, devin, kilo, omp, opencode, pi. Each grew ad hoc: whatever
that client's marketplace or loader could carry, wired by hand. Nothing
normative says what "the bro plugin is installed" must deliver, so
adapters drift: hook coverage differs silently, a client's vocabulary
leaks into shared code, and a new client means reverse-engineering the
last one. The README install table tells users where to click; nothing
tells maintainers what they must have built.

Second failure mode: agents run with and without bro, globally. A session
in a repo without bro must lose nothing but the nudges — a hook that
fails closed breaks foreign sessions. And the binary a hook resolves is
not always the binary the user is developing: global installs track a
stable line while the dev checkout moves daily. The contract must hold in
both worlds.

### Design — agent-plugin — the client-adapter contract

#### One portable package

The product is an [Agent Plugin](https://agent-plugins.org/) whose skills
are [Agent Skills](https://agentskills.io/): root `plugin.json` plus
`skills/<name>/SKILL.md`. Those two specs are the contract for every
agent. Claude, Codex, Cursor, Devin, and the rest get only the extra
files that client needs on top — a hook event map, a client manifest, an
extension shim. They do not get a `skills/` tree, a symlink to one, or a
second portable manifest. A client that cannot see `skills/` until the
plugin root is the repo root is installed from the repo root.

#### Shared core, client vocabulary

The emitted adapters are generated from `packages/agent-plugins/adapter-core/` —
the core holds bro's mechanics, each client holds only its host's
vocabulary (spec bro-omp-plugin). New clients fold into this direction;
a per-client copy of shared mechanics is a defect, not a shortcut.

#### The hook chain — resolution and fail-open

`hooks/run.sh` resolves the bro binary: the checkout's built CLI (local
dist) → `bro` on PATH. No network fallback on the hook path. Always
fail-open: normal candidate failures fall through, deadline exhaustion
stops the chain, the script always exits 0 — nothing may stall or fail
the session.

- `BRO_HOOKS=0` marks a machine-backend tree (the acp provider pins it on
  spawned agents, spec bro-ddksm): session hooks rehydrate and gate for a
  human session that isn't there, so each event is pure deadline cost —
  exit before resolving any binary. Exception: `permission`, whose stdout
  IS the answer (a host denies a beforeShellExecution hook that prints
  nothing, even the self-tools it must allow).
- No-op fast path (spec bro-arm83): post-tool and prompt-submit answer
  "could this event emit or mutate?" from on-disk state and exit 0 when
  every answer is no. Doubt always defers to Node: a wasted spawn beats a
  skipped gate, never the other way round.

#### Lifecycle events — the required map

Every adapter maps these events to the host's equivalents or records a
documented gap in its child spec:

| Event | Must do |
| --- | --- |
| session-start | rehydrate state; nudge when another live session armed work in this repo — detection only, never a block |
| pre/post-compact | rehydrate once after compaction |
| prompt-submit | sdd/learn/guard nudges for the session's own claims |
| post-tool | notify drain (mailbox → context); no-op fast path applies |
| stop | the review/work/task/drill gates — gates, not loops: block once, a repeated stop passes |
| permission | stdout is the answer — a denied tool call must never be a silent fail-open; this row holds even under `BRO_HOOKS=0` (the exception the hook-chain section carves) |

#### Stop-gate connector model

Each contribution is a connector's `stopGate` probe — the hook owns the
arming policy (`bro review act`/`gh pr`/`git push` arm act;
`bro work drill`/`wtf` arm drill; worktree mutations arm work;
`bd --claim`/`bro work enter` arm task — per-session markers in the
common git dir). Connectors only report state; ambient repo state is
passive context for everyone else. Only the session's own armed aspects
block, and only once.

#### Install surface — the global question

Two decoupled planes:

- **CLI binary**: `npm i -g @broject/bro` (published, stable, updated
  explicitly) or an npm link to a stable checkout/worktree (pre-release,
  promoted on demand with pull + build). The dev checkout must never be
  the global binary by accident — hooks in foreign repos resolve PATH,
  not the repo that happens to be open in an editor.
- **Plugin**: installed per client from the marketplace. A
  directory-source marketplace registration (pointing at a dev checkout)
  makes the plugin dev-reactive while hooks still resolve the stable PATH
  binary in foreign repos — a supported, documented split, not an
  accident.
- **Zero install**: `npx -y @broject/bro@0` — major-pinned; the hook
  chain never auto-upgrades the major.

#### Client capability matrix

| Client | Plugin surface | Install | Child spec |
| --- | --- | --- | --- |
| Claude Code | `hooks.json` + shared `run.sh` | `/plugin marketplace add ThePlenkov/bro` → `/plugin install bro@bro` | [claude](claude.md) |
| Codex | `hooks.json` + `INSTRUCTIONS.md` + `run.sh` | `codex plugin marketplace add ThePlenkov/bro` → `codex plugin add bro@bro` | [codex](codex.md) |
| opencode | `index.ts` / `rpc.ts` / `tui.tsx` extension | `"plugin": ["@broject/bro"]` or `bro clients install opencode` | [opencode](opencode.md) |
| Cursor | hooks in Cursor's schema (`additional_context`, one `followup_message` on stop) | `/add-plugin https://github.com/ThePlenkov/bro`, or symlink `integrations/cursor` to `~/.cursor/plugins/local/bro` | — |
| Devin | plugin via `devin plugins install ThePlenkov/bro` | marketplace | — |
| kilo / pi / omp | generated from the shared core | `bro clients install <client>` / `omp plugin install bro@bro` | — |

Matrix rows without child specs are tracked here until a client carries
capabilities or gaps worth design mass — a child spec exists when the
client's story no longer fits a table row.

#### Child specs

- [claude](claude.md) — Claude Code: hook event map, marketplace sources
  (directory vs GitHub), version drift between plugin cache and CLI
- [codex](codex.md) — Codex: marketplace, INSTRUCTIONS.md injection,
  eight-event map including PermissionRequest
- [opencode](opencode.md) — opencode: V2 plugin bus, bro tool namespace,
  RPC push channel, skills via the agents-skills plane

### Verify — agent-plugin — the client-adapter contract

- An adapter ships the same skills and lifecycle hooks as every other;
  `bro clients list` reports install state per client and `bro doctor`'s
  plugins row agrees with it. Manifest clients (claude, codex, cursor)
  are probed read-only — marketplace registration plus a version-compared
  cache copy (`installed`/`stale`), no emitted adapter (spec bro-cl1).
- Fail-open holds: any hook invocation with bro absent or broken exits 0
  and the session proceeds — fixtures per event, per client.
- The `BRO_HOOKS=0` fast-exit path answers `permission` via stdout even
  when every other event exits before resolving a binary — a fixture
  pins it: machine-backend tree, permission event, correct stdout.
- The no-op fast path exits 0 without a Node spawn when nothing can emit
  or mutate (bro-arm83 fixtures).
- Each client's event map covers the required lifecycle table or names
  the gap in its child spec; a gap silently missing from the child spec
  is a conformance defect.
- `check:docs` guards load-bearing quotes the way it guards the
  `act.ignoreChecks` wording — a rotting quote fails the check.
