# brouter spawn router — decided child capacity (design)

Status: draft for approval · 2026-12-04 · approach A picked in conversation

## Intent

Every time bro (or an orchestrating session) needs child capacity — `fleet delegate`,
convoy steps, loop providers — the choice of *current session vs subagent vs new worker*,
*which profile*, and *which agent kind + model* is today made by prose policy plus
operator config. This design turns that choice into a **calibrated, journaled, visually
explained decision**: deterministic facts stay in code; semantic judgment goes to a
decision model on the systemone wire; every decision is journaled and replayable.

## Goals

- One decision point; one JSON journal line per decision (bench-replay compatible).
- Hard factors as code filters: task+agent budget remaining (per-provider caps, e.g. a
  daily limit), budget burn vs days remaining in the period, required integrations and
  agent-specific capabilities (some kinds carry connectors others lack).
- Judgment factors to the decision model: task complexity → base vs smart lane; whether
  isolation is worthwhile at all; profile fit.
- Visible explainability in three layers (see Visual explainability).
- Fail-open: no decider/model → today's behavior, unchanged.

## Non-goals

- No change to what a client's model catalog shows (existing brouter serving untouched).
- No outcome-stat collection work in v1 (the outcomes seam stays as-is).
- No autonomous policy/profile authoring.

## Anti-goals (what would make this a failure even if it works)

- A decision the operator cannot see, explain, or replay.
- Deterministic arithmetic (dates, budgets) delegated to the model.
- Loosening any existing deny/permission rule.

## Approaches

- **A (picked): facts-as-filters, judgment-as-Choices.** Hard filters in code; one
  `decide()` on the systemone wire for the judgment questions; lanes from the route
  table. Small new spawn-decider module consumed by the fleet delegate path.
- B (rejected): fold capacity/kind/model into one score-tuple table — one mechanism,
  but muddier calibration and replay; mixes "how to execute" with "what to execute".
- C (rejected): one all-decision-model Choice — puts arithmetic in the model and loses
  auditability; against the existing `enforce`/filter design.

## Design (the decided parts)

1. **Decision shape** — one request to the systemone lane returns, in parallel:
   `noul isolate_worthwhile`; `choice capacity {current, subagent, worker}`;
   `choice profile` (consumed only when capacity = subagent);
   `choice agent_kind` (over budget/integration-filtered candidates);
   `choice lane {base, smart}`. Code combines: hard filters first, then the model's
   top answer per question, with per-question probabilities kept for the journal.
2. **Formula file** — `brouter-spawn.md`: frontmatter declares the questions and the
   hard filters (budget table from providers config: per-provider caps; capability
   matrix per agent kind; period burn arithmetic in code); body carries the short prose
   policy ("early in the period prefer the base lane; late in the period spend down";
   "bounded single-file work → subagent; repo-wide multi-step → worker").
3. **Config** — a systemone lane entry (endpoint + bearer auth from an env token;
   deployment-specific, not hardcoded); `brouter.spawn.formula` names the file; the
   route table names concrete (kind, model) candidates per lane with cost weights —
   e.g. base: cheap flash-class entries, smart: high-reasoning entries.
4. **Budget state** — per-provider spend behind a small interface. v1 sources: the
   gateway quota read and the local ledger file; **the period is operator-declared,
   default monthly** (burn = remaining budget vs days left in the period — arithmetic in
   code); a missing source yields "unknown", the filter degrades to pass-through and the
   journal records that explicitly. The two measures (gateway quota vs local ledger)
   are distinct; the interface names which one fed each filter so replay can tell.
5. **Visual explainability** — three layers, cheapest first:
   - **Session line**: one compact line appended to the orchestrator's visible output,
     e.g. `▸ brouter: worker · cursor/glm-5.3-flash (base) — decided by Jev · budget ok
     · no special connectors needed · 0.5s · journaled`.
   - **Workspace label**: the label surface becomes
     `brouter: worker/cursor/glm-5.3-flash` while the worker lives (metadata stays
     program-only; the label is for people).
   - **Full card on demand**: `bro brouter decisions <id>` renders the journal entry as
     a card — task digest, each question with its top answer + probability, which
     filters fired (facts, not probabilities), final pick, latency, model id. The card
     template lives next to the decider so every surface renders the same shape.
6. **Journal** — reuse the existing decision journal: task digest, questions + answers +
   probabilities, filters fired, final choice, ms, model id. **One row per spawn, written
   by the spawn decider alone** (the spawn path never also runs the route `decideRoute` —
   the spawn verdict subsumes routing for that spawn; served-catalog routing is a
   different concern and keeps its own rows). The row is **self-describing** (a `spawn`
   payload with its question list, not a route-candidate row) and bench-replay gains a
   discriminator that skips spawn rows in route scoring instead of mis-scoring them.
7. **Fail-open ladder** — decision error/timeout → the formula path's existing fallback
   (current table order). The spawn layer ships in `shadow` mode first (journal without
   acting) and promotes to `enforce` only after replay looks right. In shadow, the card
   and session line appear **marked `shadow`**; the workspace label is NOT touched
   (a label naming an unspawned worker would mislabel live state).
8. **Precedence** — explicit operator choices always win: `--provider`, `--class`,
   `--profile`, and routing-class labels are consulted as-is and the spawn decider only
   fills what they leave unspecified. Enforce mode never overrides a flag.
9. **Combining answers** — per-question confidence thresholds: a below-threshold
   `capacity` or `lane` answer voids the decision (safe default, journaled as
   voided-by-confidence); a below-threshold `agent_kind` or `profile` falls back to the
   chosen lane's default candidate. Filtered-out candidates stay visible in the card
   with the filter reason; an emptied lane falls to the next lane by cost order; all
   lanes empty → today's table order, journaled.
10. **Integration requirements** — declared, never inferred: an optional task `needs`
    field (spawn callers may set it) plus per-profile declared capabilities; the hard
    filter matches task needs against the capability matrix. In shadow mode the model
    may *suggest* a missing `needs` value in the card, marked as a suggestion.
11. **v1 call sites** — only the worker-spawning paths (`delegate --detach`,
    `convoy-run`); loop providers come in a later slice. **Enforcement contract** — the
    decider's verdict is binding for `delegate --detach` (which spawns per the verdict,
    flagged override possible) and advisory elsewhere (`--wait` and same-session work
    get the verdict plus explanation injected into context; the caller acts or not).
12. **Decider identity and latency** — a dedicated `brouter.spawn.provider` entry (never
    aliased to the serving router's provider), interactive budget: decision timeout 3s,
    cached by task-digest (decision-cache), so repeated identical asks do not re-pay.

## Left to the builder

- Exact module placement (fleet plane vs brouter re-export) per the existing dependency
  direction.
- Capability matrix source of truth (providers config vs per-agent plugin manifest).
- Card rendering per client surface (TUI/statusline/desktop) — reuse the judge TUI
  pattern where it exists.
- Threshold defaults and the shadow→enforce promotion criteria.
