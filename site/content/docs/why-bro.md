---

title: Why bro
description: The problem bro solves — agent workflows are mechanics, not prompts.
---

Agents are good at judgment and bad at bookkeeping. Prompts try to carry
both — and the bookkeeping parts ("remember to check for unresolved
threads", "don't stop while a drill frame is open", "sweep merged PRs")
rot the moment the conversation drifts.

bro's bet: **mechanics belong in a CLI, policy belongs in a skill, and
neither belongs inline in a prompt.**

bro is the bookkeeping core, orchestration engine, and self-correction
machinery around your agent. Today it ships as a broad grouped CLI plus
plugins, layered config, host adapters, and a mixed skill tree. The
ratified target has three layers: a limited core CLI of facades, an
unbounded plugin marketplace implementing and extending those facades,
and config that binds the two. That target is direction, not a completed
migration. Host plugins are transport; hooks put state back in front of
the agent at every lifecycle boundary; connectors swap the backends
(review host, task store, agent plane, events); the judge and guards
decide and nudge.

Skills are in migration. Some already behave as instruction programs:
they chain CLI calls, scripts, judgment steps, and other skills. Others
still describe themselves as thin wrappers. The direction is distillation
from repeated observed work — not a claim that every shipped skill already
fits that model.

Remove any layer and the prompt has to carry it again — that's the rot
bro exists to prevent. bro doesn't make the model smarter and doesn't
claim lower cost or higher reliability — what it keeps is the
deterministic bookkeeping the conversation can't: the PR gate, the
review-debt ledger, the session goal, the proof the merge landed green.
The review gate and debt ledger are the entry point, not the identity;
orchestration (fleet/convoy/loop) and self-correction are part of the
same system, adopted progressively rather than charged as the price of
admission.

And bro is developed by bro itself: a bead becomes a convoy becomes a
PR, `act` gates the merge, `debt` sweeps what reviewers left behind,
`learn` keeps the lesson. The dogfood is the design review.

## The shape of every capability

Each feature ships the same four parts:

1. **a CLI subcommand** — the mechanics, testable and deterministic
2. **an agent skill** — the sequencing, policy, judgment, and stop
   conditions in readable markdown (the instruction-program shape the
   mixed tree is migrating toward)
3. **a config section** — the knobs, validated and defaulted
4. **a plan schema** — structured input, validated before it runs

## Why beads is a default store

`bro review debt collect` creates `.beads/` in a repo that doesn't have one —
on purpose. The jsonl ledger is evidence; beads is the work queue
(`bd ready -l debt`, drill frames, `bro flow next`). An opt-in default would
fill the ledger and starve the queue until the user found a config key —
and `bd` is required by the task commands anyway, so opting out only
defers the dependency to a later, less predictable failure.

The init is stealth: `.beads` is written to `.git/info/exclude`, nothing
lands in git, no hooks or `AGENTS.md` edits, and `rm -rf .beads` reverses
it — the same machine-local contract as `.agents/review-debt/` and the
gitignored `bro.config.local.json`. It announces itself on stderr; a tool
that wants adoption doesn't get to be silent about writing to your repo.
Opt out once: `"stores": ["jsonl"]` in the local layer —
`bro.config.local.json`, or `bro.config.local.ts` where one exists (it
shadows the JSON).

## What it doesn't do

bro doesn't fix your code. bro doesn't write essays in your PRs. bro
collects what's owed, keeps the books clean, and waits.

bro got you.
