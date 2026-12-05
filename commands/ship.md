---
description: bro ship — take a PR to proven (act-gated merge, then required checks green on the landed commit)
argument-hint: "<PR> | status [<run>] | abandon <run> --reason <text>"
allowed-tools: Bash(bro ship *), Bash(bro pipeline *), Bash(bro review act *), Bash(npx -y @broject/bro@0.3 ship *), Bash(npx -y @broject/bro@0.3 pipeline *), Bash(npx -y @broject/bro@0.3 review act *)
---

<!-- GENERATED from skills/ship/SKILL.md — edit the skill, then `npm run gen:plugins` -->

# /bro:ship (bro)

The user invoked `/bro:ship` with arguments: `$ARGUMENTS`

**All mechanics live in the `bro` CLI.** This skill is policy only — do not
reimplement what `bro ship` already does (spec BRO-21).

Prereq: `bro` on PATH or `npx -y @broject/bro@0` (major-pinned), plus `gh`
auth. In Claude Code the bare `/ship` is the host's built-in command; bro's
surface is `/bro:ship`. Do not route the built-in through bro, or bro
through the built-in.

## Commands

| Command                                          | What it does                                                                                                                                                                                                                     |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bro ship <PR> [--dry-run] [--json]`             | The fast path: the act-gated merge, then evidence (every required check green on the landed commit), proof bundle at `<git-common>/bro/ship/<run>/evidence.json`. `--dry-run` prints the entry stage and plan and writes nothing |
| `bro ship status [<run>] [--json]`               | The run list, or one run with its proof bundle                                                                                                                                                                                   |
| `bro ship abandon <run> --reason <text>`         | Compensation: closes the run's open `ship:<run>` beads and open PRs (branches kept), leaves the spec `draft`                                                                                                                     |
| `bro pipeline answer <item>`                     | The customer's answers to a parked run's questions                                                                                                                                                                               |
| `bro pipeline delegate <item> judge[=<stage>,…]` | A standing, customer-signed judge delegation (`none` revokes)                                                                                                                                                                    |
| `bro pipeline wake`                              | One waker pass over parked runs                                                                                                                                                                                                  |

Exit codes: `0` proven · `1` parked, red, unverifiable or abandoned · `2`
usage. Config: the `ship` section of `bro.config.json` (`prePush`,
`evidence.timeoutMin`).

## Policy

- **Only exit 0 is shipped.** A run is shipped when `bro ship` exits 0
  with verdict `proven`, and only then. `red`, `unverifiable` and `parked`
  are not "shipped, pending CI". Unknown evidence is never green: a
  missing check or an unreachable host is `unverifiable`, so report it
  that way.
- **Claims come from the bundle.** Every user-facing ship claim cites
  `bro ship status <run>` output from this turn. Link the PR as
  `[#N](https://github.com/<owner>/<repo>/pull/N)` and give the merged
  sha. Quote the bundle's `exit_gate=`/`mergeable=` lines verbatim, with
  their timestamp. Don't paraphrase the bundle or recall it from memory.
- **The gate is never bypassed.** Ship lands only through the act gate on
  the evaluated head sha. Don't fall back to `gh pr merge`, `--admin`
  (ship refuses it), a blind auto-merge arm or a push to the default
  branch. A parked merge is act work: run the `act` skill's loop until
  `bro review act status` is green, then re-run `bro ship <PR>`.
- **`--dry-run` before an unfamiliar target.** It resolves the entry
  stage and prints what ship would do. It writes nothing, so it is the
  safe way to confirm the target before a run that merges.
- **Questions belong to the customer.** A parked run is waiting for an
  answer. Don't pick an option yourself, and don't time a run out into a
  default. In an interactive session, put the run's options to the user
  through the host's native question tool, with the `judge` option
  included as written. Record the reply with `bro pipeline answer`. In
  orchestrated mode the `bro review drive` tick wakes the run, so don't
  write a polling loop.
- **Delegation is the customer's call.** Use `--delegate judge` or
  `bro pipeline delegate` only when the user asked the judge to decide.
  A worker never writes a delegation record. When the judge abstains or
  falls below `judge.confidence`, the question comes back to the user.
  Ask again rather than substituting your own answer.
- **Red after merge is fix-forward through the pipeline.** On a red
  default branch, ship files a P0 `regression` bead and asks: fix-forward
  (default), revert, or judge. Answer through `bro pipeline answer`. A
  revert ships as its own PR through the same gate, never as a direct
  push or a hand-rolled `git revert` on main.
- **Abandon only on instruction.** `bro ship abandon` needs the user's go
  and a `--reason`. It closes only `ship:<run>` work and keeps unmerged
  branches. Don't delete those branches afterward, and don't close
  foreign beads to "finish" the abandon.
- **Spec promotion is proposed, not applied.** When the evidence report
  proposes `draft → active`, relay the proposal. The spec edit is the
  customer's to make.
