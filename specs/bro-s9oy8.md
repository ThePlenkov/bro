# bro-s9oy8 — digest-gated polling: one gh call per wait poll, full fetch only on change

## Problem (measured)

`bro act wait` defaults: `--interval 60` (s), `--timeout 45` (min) → up to
45 polls. Every poll runs `fetchPrActState`, which costs **5-7 gh CLI
invocations** (checks, requiredStatusChecks, prMeta, reviewThreads,
reviewedShas, plus conditional humanApproved/veto/annotations). The
shared state cache TTL is 30 s — shorter than the poll interval, so the
cache never dedupes a lone waiter: **every poll is a full fresh fetch**.

Cost of one representative wait: 20 min of CI latency ≈ 20 polls × 6
calls ≈ **120 gh invocations** — Devin's session-side gh budget (50/h)
dies in under 10 minutes of a single wait. Mutations are NOT the
problem: thread reply/resolve mutations have been aliased-batch GraphQL
since bro-495bp (#1810) — 25 mutations per call.

## Design

Gate-pending evaluation needs only: PR state, mergeable/mergeState,
draft, reviewDecision, pending-check count, pending-reviewer count.
All of these plus the catch-all `updatedAt` are fetchable in **one
GraphQL probe** (`prDigest`). Per poll:

1. Probe digest (1 gh call).
2. If digest == reference digest captured at the last full fetch → reuse
   the previous full result verbatim (0 further calls).
3. If different (or first poll) → full `fetchPrActState` (5-7 calls) and
   re-probe once to pin the reference digest (+1 call).

Steady-state cost: **1 gh call per poll**; settle/transition rounds pay
one full fetch. 20-minute wait: ~20 probes + ~1-2 full fetches ≈
**28-35 calls instead of ~126** (~4-5× reduction). Any facade without
`prDigest` falls back to the current behavior — semantics unchanged.

Correctness argument: the digest fields cover every input the
gate-pending verdict reads, and `updatedAt` bumps on any comment /
review / thread / commit activity — a change invisible to every digest
field cannot be gate-relevant. Thread-count changes are covered through
`updatedAt` plus the unresolved-thread count baked into the digest.
False negatives require activity appearing and reverting between two
polls without touching `updatedAt` — not possible for gate-relevant
state on GitHub.

## Scope

- `packages/github/src/reviews.ts`: `prDigest(t)` — one aliased graphql
  probe; exported on the facade as an optional method.
- `packages/act`: `digestGatedFetcher(fetch, probe)` wrapper — reusable
  by act-wait and merge wait paths; facade without probe → passthrough.
- `packages/cli/src/commands/act-wait.ts` (+ merge.ts if it polls):
  compose the wrapper.
- Tests: counting fake gh — N quiet polls cost N probe calls + 1 full
  fetch; a digest change triggers exactly one full refetch; passthrough
  when probe missing.
