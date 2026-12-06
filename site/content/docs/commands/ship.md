---

title: bro ship
description: Ship a PR with proof — the act-gated merge, then required checks green on the landed commit, recorded in a proof bundle.
---

`bro ship` takes a change to **proven**, not just merged. `bro merge` stops
at MERGED. `bro ship` keeps going until the default branch shows the change
works, and it writes the proof down. It composes the existing primitives
(the act gate, `bro merge`, the pipeline runner and the judge) and
re-implements none of them. The design is spec BRO-21.

| Command                                                                                                                                                     | What it does                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bro ship <PR> [--dry-run] [--json]`                                                                                                                        | The fast path: the act-gated merge cycle, then evidence. `<PR>` is a number or a link to this checkout's repo. `--dry-run` prints the entry stage and plan and writes nothing |
| `bro ship <target> [--from <stage>] [--delegate judge[=<stage>,…]] [--customer <id>] [--interactive\|--orchestrated] [--max-slices N] [--dry-run] [--json]` | The pipeline path: free text or a known bead id enters at `interview`; `KEY-N` enters at `incept`; mode defaults to interactive on a TTY, orchestrated otherwise              |
| `bro ship status [<run>] [--json]`                                                                                                                          | Every ship run, or one run with its proof bundle                                                                                                                              |
| `bro ship abandon <run> --reason <text>`                                                                                                                    | Close the run's open `ship:<run>` beads and open PRs (branches kept), report merged PRs as kept, leave the spec `draft`                                                       |
| `bro pipeline answer <item>`                                                                                                                                | Answer a parked run's questions — the one customer channel                                                                                                                    |
| `bro pipeline delegate <item> judge[=<stage>,…]`                                                                                                            | Record a standing, customer-signed judge delegation (`none` revokes)                                                                                                          |

Exit codes: `0` proven · `1` parked, red, unverifiable or abandoned · `2`
usage. `--admin` is refused: ship lands only through the act gate.

## The lifecycle

A ship run is a `@broject/pipeline` run, so durability, park/wake and the
customer channel come from the pipeline journal. The stages:

| Stage       | What it settles                                                                                             |
| ----------- | ----------------------------------------------------------------------------------------------------------- |
| `interview` | Is the intent ready (outcome, acceptance, scope)? It asks only what neither the intent nor the repo answers |
| `spec`      | Drafts a `brotocol/spec@2` spec, gates it on `bro spec lint` and opens the spec PR as slice 0               |
| `incept`    | Slices the spec into beads carrying `spec: KEY-N#Rn`, the `ship:<run>` label and `blocks` edges             |
| `triage`    | Duplicates and conflicts; every duplicate-linked closure closes `superseded`, unaccounted closure abandons  |
| `develop`   | Each slice is a child run seeded with its ship lineage; `ship.prePush` guards run before pushes             |
| `evidence`  | Required checks green on the first default-branch commit that contains each merged sha                      |

A run reaches `end` only through `evidence: proven`. Unknown is never
green. A missing check, an unreachable host or a probe without a result is
`unverifiable`. A red default branch files a P0 `regression` bead and asks
fix-forward (the default), revert or judge. A revert ships as its own PR
through the same pipeline. Nothing is pushed to main.

## Questions and the judge

Only the run's customer answers questions: `--customer`, then
`$BRO_CUSTOMER`, then the bd actor. Every question carries a `judge`
option. Picking it hands the decision to the [judge](/docs/commands/judge).
The judge's answer counts only at or above `judge.confidence`. An abstention
returns the question to the customer, so a run never falls back to a silent
default. A delegated answer journals `decided_by`, the model and the
confidence.

## The proof bundle

`<git-common>/bro/ship/<run>/evidence.json` records, per slice, the PR link
and merged sha, the final act gate snapshot with its `exit_gate=` and
`mergeable=` lines verbatim, and the verify rows. `bro ship status <run>` is
the source for any claim that a run shipped.

## Config

The `ship` section of `bro.config.json`:

| Key                   | Meaning                                                                                                         |
| --------------------- | --------------------------------------------------------------------------------------------------------------- |
| `evidence.timeoutMin` | Minutes to wait on pending required checks before the verdict settles as `unverifiable` (default 30)            |
| `prePush`             | Ordered guard commands run in the slice worktree before every push. A command carrying `--no-verify` is refused |
| `delegate.provider`   | Named provider pin for the spec-author draft turn; absent leaves provider resolution to `fleet.routing`         |
| `delegate.model`      | Model request pin for that delegate turn; requires `delegate.provider`                                          |
| `delegate.timeoutSec` | Seconds the spec-author waits for one synchronous delegate reply (default 120, maximum 86400)                   |

## Agent surfaces

The [`ship` skill](/docs/skills) carries the policy and the CLI carries the
mechanics. Agent plugins expose it as **`/bro:ship`**. The namespace is
deliberate: Claude Code has a built-in `/ship`, and bro does not shadow it.
`scripts/gen-plugins.ts` generates `commands/ship.md` from
`skills/ship/SKILL.md`, and `check:plugins` fails on drift.
