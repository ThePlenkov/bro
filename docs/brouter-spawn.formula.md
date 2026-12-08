---
kind: spawn-formula
version: 1

# The five judgment questions every spawn decision asks in ONE request.
# `isolate_worthwhile` rides the calibrated yes/no wire; the rest are
# choices. `agent_kind` leaves its options open on purpose — the decider
# fills them from the candidates the hard filters left standing, so the
# model can never name a kind the budget or the capability matrix removed.
questions:
  isolate_worthwhile:
    type: bool
    instructions: >-
      Would isolating this task in its own session pay for the setup — the
      context switch, the claim, the cleanup — or is it small enough that the
      asking session should just do it?
  capacity:
    type: choice
    options: [current, subagent, worker]
    instructions: >-
      Which capacity should run this task? `current` when it is a few minutes
      of work in a tree the asking session already holds; `subagent` for
      bounded single-file or single-concern work; `worker` for repo-wide,
      multi-step work that needs its own worktree and its own review gate.
  profile:
    type: choice
    options: [sweep, feature]
    instructions: >-
      Which work profile fits? `sweep` for debt, cleanup, mechanical
      propagation; `feature` for new behaviour that needs a spec and tests.
  agent_kind:
    type: choice
    instructions: >-
      Which offered agent kind should run this task? Prefer the cheapest kind
      that can finish it; name an expensive one only when the task's
      difficulty genuinely needs it.
  lane:
    type: choice
    options: [base, smart]
    instructions: >-
      Which lane fits? `base` is the cheap flash-class lane; `smart` is the
      high-reasoning lane. Pick `smart` only when the task's ambiguity or
      blast radius justifies the spend.

# Lanes are the route table's spawn-shaped face: concrete (provider, model)
# candidates with a relative cost weight. `base` first — the shipped policy
# is to spend the cheap lane until the work says otherwise. These IDs
# match this repository's providers; adapt them to your effective registry.
lanes:
  base:
    - provider: opencode-free
      model: opencode/space-bunny-free
      costWeight: 1
    - provider: pi
      costWeight: 1.5
  smart:
    - provider: kilo-cli
      model: kilo/orcarouter/typesafe/jev-1.13
      costWeight: 9
    - provider: provider-a-acp
      costWeight: 12

# Both hard filters run in code BEFORE the model is asked, and the model
# cannot override either:
#   budget     — UTC calendar month spend vs the operator's cap (a provider cap
#                takes precedence only where provider spend is available);
#                gateway quota or the local ledger; an unknown source PASSES
#                and journals "budget unknown".
#   capability — the task's declared `needs` against each provider entry's
#                declared `capabilities`; an undeclared matrix is PENDING
#                (kept, listed), never rejected.
filters:
  budget: true
  capability: true
---

# Spawn policy

Every time an orchestrating session needs child capacity, the choice of
*current session vs subagent vs worker*, *which profile*, and *which agent
kind + model* is a decision — not a habit. This formula declares the
questions; the decider asks them once, in one request; the journal records
the answer with its probabilities.

## The rules the model is asked to apply

**Bounded work stays close.** A one-file fix, a failing test, a small
refactor inside a tree you already hold → `current`. Isolating it costs more
than doing it.

**Bounded work that would dirty your tree → `subagent`.** One concern, one
worktree's worth of risk, a result you paste back.

**Repo-wide or multi-step work → `worker`.** Anything that needs its own
branch, its own review gate, its own claim: a migration, a feature, a sweep
across packages.

**Early in the period, prefer `base`.** Cheap models finish bounded work
fine, and the period's budget is a resource you spend down deliberately.
Move to `smart` when the task is genuinely ambiguous, or when a wrong answer
would cost more than the model does — a subtle concurrency bug, a schema
migration, a design decision.

**Late in the period, spend down.** The budget filter's arithmetic already
knows where the period's clock stands; the prose does not need to restate
the date. Prefer finishing the period's work on the base lane rather than
carrying a cap into next month.

## What the code owns, and the model never touches

- Period dates and burn arithmetic — code (the budget snapshot).
- Which candidates are over a cap or missing a declared capability — code
  (the two hard filters, before the request).
- Confidence thresholds — code. A valid `capacity` or required `lane` answer
  below the bar **voids** the decision (no spawn under `enforce`). An untrusted
  `agent_kind` leaves the chosen lane's cheapest candidate in place; an
  untrusted `profile` is omitted. Profile and isolation are advisory evidence.
- Operator precedence — `--provider`, `--model`, `--class` and convoy class
  labels preserve their own routes even under `enforce`.
- Fail-open — no decider, a timeout, an unreachable backend, every lane
  emptied by the filters, or malformed required answers: today's table
  order stands, journaled with the reason.
