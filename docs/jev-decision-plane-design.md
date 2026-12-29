# Jev decision plane — fleet-wide (design)

Status: draft for approval · 2026-12-28 · approach A picked in conversation

## Intent

One decision model — TypeSafe Jev or any model on the systemone wire — decides
**which agent kind and which model** runs a task, for every orchestrating client
(opencode, codex, claude, cursor), from **one roster, one budget, one journal**.
bro is the decision plane; clients stay thin. Phase 1 wires the OpenCode
orchestrator (driving bro sessions through herdr).

This extends the shipped spawn router (`docs/brouter-spawn-router.md`, approach
A) from two worker-spawning call sites to the whole fleet plane, and adds the
budget periods the operator needs (day/week/month). No new decision mechanism —
the five-question formula, hard filters, journal, card, and off/shadow/enforce
ladder are kept exactly as designed and shipped.

## What already exists (reused, not rebuilt)

| Piece                                                                                         | Where                                                               |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Five-question Jev formula (`isolate_worthwhile`, `capacity`, `profile`, `agent_kind`, `lane`) | `docs/brouter-spawn.formula.md`                                     |
| Spawn decider: hard filters → one decide() → thresholds → fail-open                           | `packages/brouter/src/spawn-decide.ts` (off/shadow/enforce, tested) |
| Decision surface + card + journal                                                             | `bro router spawn-decide`                                           |
| Unified roster mechanism                                                                      | `providers` registry + `brouter.models` + `bro providers models`    |
| Judge chain (systemone → llm-judge), wire adapters                                            | `packages/judge`, `packages/providers`                              |
| herdr as a spawn backend + fleet projector                                                    | `bro agents`, `packages/cli/src/commands/drive.ts`                  |
| bro ↔ opencode RPC (bro pushes into opencode sessions)                                        | opencode bro adapter (`plugins/opencode/bro`)                       |

Operator-side (config layer only — never bro core): a per-turn skill-router
plugin in the orchestrating client stays the **fast local path** (no roundtrip).
It does not decide spawns; bro does.

## Goals

- **One decision point.** Every child-capacity ask from any orchestrating
  client goes through `bro router spawn-decide`; the journal row is the receipt.
- **Fleet-wide `agent_kind`.** Candidates are every configured spawnable
  provider (`cli`, `acp`) — codex, claude, cursor, opencode, provider-a, … —
  filtered by the capability matrix, not by who happens to be asking; `api`
  entries ride along as decision metadata only.
- **Budget v2.** Periods `daily | weekly | monthly`, stacked; global + per-provider
  caps; **per-provider spend sources** — agents bring their own gateways, each
  entry declares its own (usage read or the local ledger); unknown =
  pass-through, journaled — unchanged.
- **Re-decide on failure.** A wall or death feeds a bounded re-decision with
  the failure in the state — retry rows link to their parent; the chain walk
  stays the fallback.
- **Operator wiring is config-only.** A systemone-lane `api` provider entry
  (endpoint, model, `apiKeyCommand` token lookup) in the operator's
  `bro.config.json`. Vendor names never enter `packages/core` (core-vendor
  boundary guard).
- **OpenCode phase 1.** The OpenCode orchestrator asks bro before each herdr
  spawn; the verdict (card + one session line) lands in the orchestrating
  session; shadow first, flip to enforce after a replay review.

## Non-goals

- No change to per-turn skill routing inside clients (typesafe-router stays).
- No outcome-stat collection in this slice (the seam stays as-is).
- No client model-picker rewrites (client-adapters phase 2).
- No autonomous policy/profile authoring.

## Anti-goals (failure even if it works)

- Deterministic arithmetic (dates, quotas) delegated to the model.
- A decision the operator cannot see, explain, or replay.
- A second formula drifting per client.
- Vendor specifics in `packages/core`.

## Approaches

- **A (picked): bro is the decision plane; clients are thin.** One roster, one
  formula, one journal, one budget; clients ask via CLI/RPC and render the
  verdict. Per-client Jev plugins remain local fast paths only.
- B (rejected): replicate the Jev plugin into every client — N formulas, N
  journals, no shared budget; drift by construction.
- C (deferred): a standalone decision service (`brouter serve` decision
  endpoint). Approach A keeps the surface service-shaped (configurable decider
  provider, self-describing journal rows) so C drops in later without a
  contract change; the bro CLI/RPC bridge is enough for phase 1.

## Design (the decided parts)

1. **Decision surface.** `bro router spawn-decide --task "<digest>" [--needs …]`
   is THE surface, unchanged in shape. Any orchestrator consumes it: OpenCode
   via the bro adapter (RPC method or CLI call), cursor/claude/codex sessions
   via the CLI. Output: the card (text) + one session line + a journal row.
2. **Fleet roster (static-declared).** The spawn path never pays a live
   catalog probe (shipped rule, 3s decision budget): `agent_kind` options are
   filled from what provider entries statically declare — pinned `model`s and
   declared `models` maps/templates' declared ids — intersected with the hard
   filters. Only spawnable kinds are offered (`cli`, `acp`); an `api` entry
   has no spawn surface (shipped contract), so it is decision metadata only
   and never an offered kind. `agent_kind` candidates the formula's lanes
   never classified fall to the lane's cheapest surviving candidate,
   journaled. Lane candidates may name `brouter.models` aliases; resolution
   goes through the static index; a candidate naming an unconfigured provider
   is an unavailable candidate — filtered, journaled, warned on stderr —
   never a thrown refusal (the shipped `resolveCandidate` behavior; only a
   malformed formula stays a config error).
3. **Capability matrix.** The task's declared `needs` match against declared
   provider capabilities (connectors, tools, isolation). Source of truth: a
   `capabilities` field on provider entries (builder decision below); an
   undeclared matrix stays PENDING, never rejected.
4. **Budget v2 — per-provider sources, stacked caps.** There is no single
   quota authority: agents come with their own gateways, each its own service.
   A provider entry may declare its own spend source (its gateway's usage
   read, or bro's local ledger); the global pool sums what is declared, and an
   undeclared source stays "unknown = pass-through, journaled" (shipped rule).
   Caps stack: a candidate is removed when ANY declared period is exhausted —
   daily inside weekly inside monthly, the standard quota ladder — per
   provider and globally (a provider over its own cap is removed while the
   global pool may still have room). `BudgetPeriodKind` grows
   `daily | weekly` beside `monthly`. Sources plug behind the existing
   budget-snapshot interface; the source that fed each filter is named in the
   journal (shipped rule). Arithmetic stays in code.
5. **Spawn integration points.** The decider binds to every child-capacity
   path: `delegate --detach`, convoy steps, loop providers
   (`bro flow loop --provider …`), and the herdr backend spawn path. Operator
   precedence (`--provider`, `--model`, `--class`) is preserved everywhere —
   enforce never overrides a flag.
   - **Chains are precedence, not a rival.** When `fleet.routing` declares a
     chain for the task's class, that chain IS the operator's choice: the
     decider fills only what it leaves unspecified (the model within the
     named provider). When no routing config stands, the lane/kind verdict
     replaces the default chain walk. One routing mechanism, never two.
   - **Walls are facts, like budget.** A provider behind a rate/quota wall
     (`rate_limited` with `resetAt`, `quota`) is removed by the hard filters
     before the model is asked, journaled with the reason; `onWall`
     park/fallthrough keeps its shipped meaning for the chain walk.
6. **OpenCode orchestration (phase 1).** The OpenCode session (herdr
   orchestrator) asks bro for the decision before each spawn, spawns through
   herdr per the verdict, and appends the session line to its visible output.
   The bro adapter may expose the same decision over its RPC so TUI surfaces
   can render the card without shelling out.
   - **One decision, one row.** The ask returns a verdict + journal id; the
     subsequent herdr spawn pins that id. bro's backend spawn path never
     re-decides a pinned spawn — two decisions could disagree, and the
     journal would carry both.
   - **Enforce binds in bro, not in the client.** bro owns the spawn path, so
     enforcement is mechanical regardless of what the orchestrating client
     does: a voided verdict or `current` launches no child, and an unasked
     (unpinned) spawn under enforce decides in-path in bro — one row, the
     gate holds whatever the client does. The only refusal is a supplied
     pinned decision id missing from the journal. The skill text telling
     the agent to ask is UX, not the gate.
7. **Mode ladder.** Off → shadow → enforce, per call site, exactly as the spawn
   router shipped: **shadow never acts** — it decides, journals, and renders a
   card marked `shadow` while the caller's pick stands; nothing is filtered
   from a live spawn in shadow. Hard filters bind when a site is enabled at
   `enforce`. Promotion per site only after a journal replay review.
8. **Formula file.** One fleet formula extends `docs/brouter-spawn.formula.md`:
   same five questions; lanes list the fleet's real candidates with cost
   weights; prose policy unchanged in spirit (bounded work stays close; spend
   the base lane until the work says otherwise; spend down late in the period).
9. **Journal read surface (in scope, minimal).** The promotion gate needs a
   review surface: a read-only listing + render of spawn journal rows
   (`bro router spawn-decide --journal [--last N]` or the nearest natural
   spelling). No replay-by-id re-execution; the row IS the record.
10. **Re-decision with failure context — the feedback loop.** A wall is not a
    dead end: when a spawn's child dies on a decidable cause (rate_limited with
    resetAt, quota, a capability miss discovered at runtime), bro re-asks the
    decider **with the failure in the state** — what failed, the wall kind and
    reset window, what was already tried, the budget now — and the retry row
    links to its parent decision row. The fleet-routing spec's waste ("a
    rate-limited worker idles until reset while a free-tier provider could run
    the step now") becomes a contextual re-decide instead of a fixed
    fallthrough. Bounded by design: a capped number of re-decides per task
    (operator-configured — `brouter.spawn.redecide.max`, default 1 in the
    plan), journaled; `onWall` park/fallthrough keeps its shipped meaning whenever the
    decider is off, unavailable, or the cap is spent — the chain walk remains
    the deterministic fallback, never a second routing mechanism.

## Left to the builder

- Capability-matrix home: **settled by shipped code** — provider-entry
  `capabilities` already parses for all three kinds and the spawn wiring
  already reads it; the plan documents provider entries as the winner.
- Spend-source declaration schema: the per-provider `spend` field (source kind,
  lookup) and the global pool's rollup over declared sources.
- Exact CLI spelling of the herdr-backend spawn path the decider binds to.
- Card rendering for the OpenCode TUI (reuse the judge TUI pattern).

## Verify

- `spawn-decide` tests extended for fleet rosters (spawnable `cli`/`acp`
  candidates with `api` as decision metadata only) and stacked budgets
  (day/week/month caps, per-provider over-cap removal, walls as filter facts).
- The feedback loop: a scripted wall (`rate_limited`, `resetAt`) triggers one
  contextual re-decide whose journal row links the parent; the retry cap holds;
  with the decider off, the shipped `onWall` fallthrough is byte-identical.
- A scripted replay: five tasks through `bro router spawn-decide` in shadow,
  journal rows self-describing, card renders per decision.
- Fail-open edges: no decider, timeout, emptied lanes — table order stands,
  journaled; no spawn refusal anywhere.
- Operator config smoke: a systemone-lane provider resolves from a pure
  config entry; no vendor name in `packages/core` (core-vendor probe stays
  green).
