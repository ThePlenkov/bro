# bro-626 — goal verdict gains `blocked`: a human-blocked goal pauses, not loops

## Problem (observed)

With an active goal whose last clause needs a human action (an MR
`not_approved`, a merge API returning 405, keys only the operator can
regenerate), the Stop hook re-injects the goal and the judge verdict
after every assistant turn. The agent cannot make progress, yet each
reply triggers another hook turn — sessions looped 40+ turns doing
nothing but re-confirming the same external blocker.

The failure is a missing verdict class, not judge quality: the
three-choice schema (`met` / `not_met` / `impossible`) has no honest
answer for "the remaining work is not the agent's". `not_met` is a lie
in the keep-going direction (it prints "keep going", so the loop
continues); `impossible` is a lie in the give-up direction (the goal
is achievable — by the human).

## Semantics

The verdict schema gains a fourth choice:

- **blocked** — every remaining step requires an action only a human
  or an external system can take (an approval, a merge the agent is
  not authorized to perform, a secret regeneration, an outage).
  Reachability is not in question; agency is.

On a confident `blocked` verdict the goal is **paused** (the existing
`paused` machinery — a paused goal stays silent, so the loop dies
immediately), with the stop line naming the pause and the way back:

```text
goal blocked on external action: "<condition>" — paused after N turns;
`bro goal resume` continues when the blocker clears, `bro goal clear` drops it
```

`bro goal resume` already exists and already resets evals — no new
verbs.

## What does not change

- `met` / `impossible` semantics, the budget path, the fail-open
  degradation (a wedged judge still degrades to the plain reminder —
  never a stall).
- The judge instructions for the existing three choices stay strict:
  `blocked` must not become the lazy verdict. The instructions name
  the test: blocked means **no agent action can advance the goal** —
  if any code, test, or message the agent can still write would move
  it, the verdict is `not_met`.
- Verdicts remain advisory — the hook never blocks the stop.

## Tests

- A scripted judge answering `blocked` pauses the goal: status file
  reads `paused`, the line names resume/clear, the next stop is silent.
- A scripted `not_met` keeps the existing keep-going behavior.
- A pause landing mid-eval is still never clobbered back (the existing
  recheck-under-lock covers the new write path).
