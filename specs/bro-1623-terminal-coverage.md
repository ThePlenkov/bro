# bro-1623 — terminal coverage: an open PR is never left unwatched

## Problem (observed)

Incident on abapify/adt-cli#405: repeated CI-only failures in an /act
loop, local reproduction uncertain. The agent treated the failure
streak as a circuit breaker and disengaged — no detached watch, no debt
bead, no named owner. The PR sat open and unwatched: nobody would ever
learn that CI eventually went green, that a review round landed, or
that the PR became mergeable.

The failure is structural, not attitudinal: **nothing in bro makes
disengagement expensive**. Every act/drive exit path — success,
blocked, timeout, circuit-broken — is equally easy to walk away from.

The act connector's stop gate already covers part of this — it blocks
session end when the *current branch's* PR has a non-OK gate or no
live watch. Three gaps remain, and the incident lives in them:

1. **Current-branch only** — `prProbe` resolves the checked-out
   branch. An orchestrator session acting on several PRs (or acting
   from a detached/neutral checkout) is uncovered for every PR but
   one.
2. **Watch-or-nothing** — the guard recognizes only a live watch.
   Deferring to a debt bead or an explicit handoff — the remedies its
   own block message preaches for threads — still blocks the stop, so
   the guard teaches agents that debt coverage does not count.
3. **Drive exits uncovered** — a circuit-broken or exhausted drive
   loop is a machine-side disengagement no session hook sees: the
   verdict drops the PR with no watch, no bead, no owner.

## Definitions

An open PR has **terminal coverage** when at least one of:

1. **Watch coverage** — a live or detached `bro review act wait`
   marker exists for the PR (the watcher owns the settle verdict and
   the `--merge` landing).
2. **Debt coverage** — an open bead references the PR and names the
   remaining work (the bead queue owns the continuation).
3. **Handoff coverage** — an explicit handoff recorded for the PR
   naming every blocker and its owner (a human owns the continuation).

A PR that is open and has none of the three is **uncovered** — the
incident state.

## Design

Two enforcement seams, matching where disengagement actually happens:

### Seam 1 — drive terminal verdicts (the automated owner)

When `bro drive` reaches a terminal non-green verdict for a PR —
attempts exhausted, circuit-broken, blocked with no wait — the verdict
is incomplete until coverage exists. Drive already knows how to arm
detached waits; the terminal path gains a coverage step:

- attempts exhausted / circuit-broken → arm `act wait --merge --detach`
  for the PR (CI may still go green; the landing is wanted regardless
  of who broke the loop), OR create the debt bead when arming is
  impossible, AND record which in the verdict detail.
- if neither succeeds, the drive verdict itself is `error` — a silent
  uncovered drop is worse than a loud failure.

### Seam 2 — the session-end guard (the human-agent owner)

The stop hook's sweep gains one more finding class: **uncovered open
PR** — a PR this session pushed to or ran /act on that is still open
and has no terminal coverage. Same severity as unresolved threads:
stop once, name the exact remedy:

```
bro review act wait <PR> --merge --detach   # watch coverage
bd create "…" --pr <PR>                     # debt coverage
```

The coverage check is local-state only (watch markers, beads) — no
host calls in a hook. One probe of each store, milliseconds.

### What this is not

- Not an auto-watch for every PR the session glances at — coverage is
  required only for PRs the session *acted on* (pushed a head, ran a
  fix round, or drove). Read-only inspection creates no ownership.
- Not a ban on disengagement — the circuit breaker is correct to stop
  pushing. The guardrail owns the handoff, not the decision to stop.

## Regression scenario (from the issue)

1. act loop hits repeated CI-only failures. 2. local repro uncertain.
3. circuit breaker forbids more pushes. 4. agent stops without
   watch/handoff. 5. **stop is rejected** — the session-end guard
   surfaces the uncovered PR and the exact one-line remedy.

## Verification

- e2e: drive terminal verdict with attempts exhausted → wait marker
  armed, verdict detail names it.
- e2e: session-end with an acted-on open PR and no coverage → the
  guard fires once, names the remedies; with coverage → silent.
- unit: coverage probe reads markers + beads without host calls.
