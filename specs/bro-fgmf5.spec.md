---
id: bro-fgmf5
title: 'epic: relation-aware selection formula — sweep materializes edges, scheduler clusters and batches'
status: draft
template: brotocol/spec@2
---


# bro-fgmf5 — relation-aware selection formula (v2, post-critique rewrite)

Related: bro-0ykhg (brouter routes a *chosen* task to a lane — orthogonal,
verified), bro-nspj7 (loop `--batch` affinity clumping — the machinery this
spec extends), bro-7d5nb (pipeline classify stage — judge-based dup/clump),
bro-oa47g (codescene re-scope instance), bro-pj2g.1 (`bro work sweep` —
closed-bead lifecycle, the surface this spec's hygiene leg joins).

v2 incorporates the hostile-review verdict "flawed in a load-bearing way":
the v1 spec ignored four existing mechanisms and its fail-open claim was
false for `blocks` edges. What survives hostile review is marked ✔.

## Problem

Verified against code, not memory:

1. **Stale claims reach the top — genuinely unswept.** ✔ bro-ezboq sat
   open two weeks after PR #1066 merged; `closeLandedBead` only discharges
   *loop-claimed* beads via watch markers — nothing sweeps unclaimed open
   beads against landed work. bd ships `orphans`/`stale`/`duplicates`
   primitives doing ~80% of this; nothing wires them in.
2. **Cluster-batching exists but is opt-in and edge-blind.** Correction
   of v1: `bro loop --batch` (bro-nspj7) already clumps affinity-keyed
   beads into one worktree+one PR — but `batch` defaults to 1, affinity
   keys are computed on the fly from `spec:`/`epic:`/`area:`/`path:`
   heuristics, and dependency edges never feed them. The seven codescene
   beads would clump today *if* batch were on — the real gaps are the
   default, the edge-blindness, and the absence of leverage ordering.
3. **Implicit ordering lives in prose.** ✔ bro-ezboq's description
   carries `Related: bro-56o2a, bro-y3jvd, …` as text. But v1's
   "high precision" claim was asserted, not argued: the same prose also
   carries *citations* ("that spec scoped OUT…") that are not ordering
   constraints. Extraction must split ordering language from information.
4. **Ordering consumes nothing.** ✔ narrow claim: `bro next` orders by
   bare priority+age. `bd ready` rows already carry `dependent_count` —
   the unblocking-leverage signal arrives free inside the existing call
   and is dropped on the floor (`ReadyBead` doesn't declare it).

## Design

Two passes, strict separation: **the sweep writes the graph, selection
reads it.** Everything composes bd's shipped verbs + bro's existing
clumping — nothing re-derives what exists.

### The hygiene leg — joins `bro work sweep`, does not mint a fourth sweep

New subcommand `bro work sweep open` — the open-bead counterpart of the
existing closed-bead lifecycle sweep; its close-as-landed output feeds
the existing harvest→prune pipeline. Cadence: pre-loop *invocation*
(never per-iteration — spawn floor ~0.65s × per-bead commands × 200-bead
queue = minutes; bulk operations only: `bd dep add --file` newline-JSON,
`bd dep list` multi-id). Claim-aware: closes only `status=open` +
unassigned beads; foreign-prefix beads are never written; `--global`
store is out of scope for v1.

| step | mechanism | primitive composed |
| --- | --- | --- |
| staleness | commit/PR references vs open beads | `bd orphans --fix` + dead-file check (`existsSync` on structured debt metadata, not regex) |
| duplicates | mechanical Jaccard first; judge only through bro's `JudgeFacade` on a `judge:` lane — never bd's `--method ai` (bypasses quota infra) | `bd duplicates --auto-merge`, `bd duplicate --of` — dups are *eliminated*, never batched |
| prose extraction | `<prefix>-[\w.]+` with dot-aware boundaries (the `coveredBeadIds` discipline), parameterized on `issue_prefix`, code blocks and citation contexts excluded | see edge-type split below |
| cycle validation | after edge writes | `bd dep cycles` — note bd 1.3 broke `--json` shape; pin/version-floor needed |

**The edge-type decision is the load-bearing one** (v1's fatal flaw):
`bd dep add` defaults to `blocks`, and a `blocks` edge removes the bead
from `bd ready` *upstream of everything bro does* — fail-dead-silent,
not fail-open. Therefore:

- **Ordering language only** ("depends on", "blocked by", "after X
  lands", "before working") → `blocks`, the high-evidence bar.
- **Bare mentions, "related/see also", spec citations** → nothing at
  all in v1 of the sweep (not even `related` — citation noise is not
  worth the edges). `related` may be revisited when a consumer exists.
- Fail-open restated honestly: writing nothing degrades to today;
  writing `blocks` requires declared ordering language, never inference.

### The selection leg — extend affinity, don't mint a third clustering

| what exists | this spec |
| --- | --- |
| affinity keys: `spec:`→`epic:`→`area:`→`path:` | + `dep:`-edge keys — beads joined by sweep-materialized edges clump together |
| `loop.batch` defaults to 1 | cluster-aware fill for plan `limit` — `limit` currently emits N independent work orders; the batch shape (one worktree/PR) stays the loop clump path's, which the fill targets |
| ordering: priority+age | + `dependent_count` leverage (free on ready rows — just declare the fields), then cluster size, then age |

Representation conflicts settled explicitly: sweep-materialized **edges
are the durable truth**; pipeline classify's `dup:`/`clump:` labels are
a per-intake transient input *into* the same judgement, not a competing
truth — where they disagree, edges win for scheduling, labels are
evidence for the next sweep. Affinity keys remain the fallback when no
edges exist — they do not conflict, they degrade gracefully.

### What this is not

- Not a third clustering mechanism — it extends bro-nspj7's.
- Not embedding/AI-first — mechanical heuristics are the floor; the
  judge is a sweep-time amplifier on bro's own lanes, never a
  selection-time dependency.
- Not batching for quota convenience — one cluster = one PR because the
  review unit is coherent, and duplicate elimination always precedes
  batching (working a dup pair twice is waste, not batching).

## Requirements

Proposed decomposition (children filed after spec review):

| child | concern |
| --- | --- |
| .1 | `bro work sweep open`: staleness leg — `bd orphans` composition + dead-file check, claim-aware, foreign-excluded |
| .2 | sweep dedup leg — mechanical Jaccard + `bd duplicate` elimination, JudgeFacade for the ambiguous tier |
| .3 | sweep prose-extraction leg — ordering-language classifier → `blocks` edges + cycle validation + bulk writes |
| .4 | selection: `dependent_count` leverage ordering (cheapest — declare fields, extend comparator) |
| .5 | selection: `dep:`-edge affinity keys + cluster-aware limit fill riding the loop clump path |
| .6 | contract/config surface: `sweep` configKey collision resolution, contract/cli.json regen, probeBdCompat for new bd verbs, bd version floor |

Order: .4 first (hours, immediate), .1 next (the queue is half-rotten
today), .2/.3 the sweep core, .5 the prize, .6 threaded through all.

## Non-negotiables

- Sweep writes, selection reads. Never recompute relations at claim.
- `blocks` edges require declared ordering language — never inference.
  Fail-open means *writing nothing*, not writing wrong edges.
- Duplicates are eliminated, never batched. Same-area is batched.
- Edges are the durable truth; classify labels are transient evidence.
- Bulk bd operations only — no per-bead spawns in a loop.
- Human gates, epic exclusion, mol-step exclusion — unchanged.

## Verify

- `bro work sweep open` on a fixture store closes a seeded orphan and
  never touches a claimed or foreign-prefix bead.
- A prose mention without ordering language produces no edge; "after X
  lands" produces a `blocks` edge; `bd dep cycles` stays clean.
- `bro flow next --list` surfaces leverage ordering and cluster
  composition audibly — inspectable, not magic.
- The codescene acp-proxy batch (post-bro-oa47g re-scope) clumps into
  one work order via `dep:`/affinity keys without manual `batch` tuning.

## Changelog

- 2026-11-30 — v1 draft from operator design session.
- 2026-11-30 — v2 rewrite after hostile subagent review: reframed
  against bro-nspj7 affinity clumping + bro-7d5nb classify + bd hygiene
  primitives (all pre-existing, v1 ignored them); edge-type split fixes
  the false fail-open claim; sweep joins `bro work sweep` instead of
  minting a fourth sweep; extraction/prefix/bulk/cadence/locking fixed.
