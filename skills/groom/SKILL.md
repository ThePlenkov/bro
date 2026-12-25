---

name: groom
description: "Use when the user invokes /groom or asks to reset the repo to a clean synced state — checkout the default branch, retire merged worktrees/branches; remote and bead-sweep legs opt-in. Thin wrapper over `bro groom` — mechanics live in the CLI (spec: specs/bro-zml.spec.md)."
---

# /groom (bro)

**All mechanics live in the `bro` CLI.** This skill is policy only.

`bro groom` is the repo analogue of a session `/clear`: one command
returns the rig to a clean, synced state on the default branch and
sweeps the local residue landed work left behind — merged worktrees,
merged local branches, optionally merged remote branches and the bead
outflow.

## The contract

- Every deletion is gated on merged evidence — the review host's
  merged-PR heads (the only proof that survives squash merges) or an
  offline `merge-base --is-ancestor` proof against the target's
  remote-tracking base. Unmerged work is **never** deleted — not even
  by `--force`.
- `--force` bypasses only bro's dirty main-checkout pre-check; worktree
  occupancy guards (live processes, sessions, registry claims) and every
  merge proof stay unconditional.
- The checkout and pull act on the **main** checkout — running groom
  from a linked worktree switches the main checkout and says so.
- `pull --ff-only` only: a diverged upstream is a loud refusal (exit 1)
  and a hand-fix — never an automatic rebase. No upstream = skipped
  with a note.
- A missing remote-tracking ref only turns off the offline ancestry
  channel — the review-host channel still plans, and keeps everything
  when it has no evidence either (fail-closed on absent evidence).
- The sweep leg is best-effort: a `bro sweep run` gate refusal (or an
  absent store) is reported as `sweep skipped` and does not fail groom.

## Commands

| Command                                                           | What it does                                                          |
| ----------------------------------------------------------------- | --------------------------------------------------------------------- |
| `bro groom [--remote] [--sweep] [--dry-run] [--force] [<branch>]` | guard → checkout → ff-pull → clean merged worktrees/branches → report |

- `[<branch>]` — checkout target override (implies the checkout leg);
  default resolves the repo's default branch remote-agnostically
  (`defaultBranchName()`) via config `groom.checkout`.
- `--remote` — also delete merged remote branches on the target's
  tracking remote only.
- `--sweep` — chain `bro sweep run` (the bead outflow) after the git legs.
- `--dry-run` — print the whole plan without acting.
- `--force` — proceed despite dirty/live pre-checks; merge proofs stay absolute.

## Config (bro.config.json, key `groom`)

| Key        | Default     | Meaning                                                                     |
| ---------- | ----------- | --------------------------------------------------------------------------- |
| `checkout` | `"default"` | `false` skips the switch/pull leg; or the branch to return to               |
| `clean`    | `"local"`   | `"all"` adds the remote-branch leg without the flag; `false` cleans nothing |
| `sweep`    | `false`     | `true` chains the bead outflow after the git legs                           |

## Policy

- Run groom after work lands — it is the end-of-work ritual, not a
  scheduler job; for scheduled disposal wire `bro sweep run` instead.
- Groom targets ONE remote: the one the target branch tracks
  (`branch.<target>.remote`). A push mirror or a second host is never
  groomed by implication.
- Kept residue is always reported — read the `kept:` lines before
  re-running with `--force`.
