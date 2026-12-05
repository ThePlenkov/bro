---

title: bro merge
description: The full PR merge cycle as one re-entrant verb — ready, gate, land, settle, retro, bead discharge.
---

`bro merge` runs the merge cycle end-to-end. It composes the act gate and
merge primitives; each phase is idempotent, so re-running after fixing a
blocker resumes where it left off.

```bash
bro merge <PR> [--squash|--merge|--rebase] [--bead <id>[,<id>…]] [--no-retro]
```

`<PR>` is the pull request number in this checkout's repo.

## Phases

| Phase | What it does |
| --- | --- |
| `ready` | Mark a draft PR ready on the host |
| `gate` | Poll the act exit gate (threads, CI, SAST, conflict, BEHIND) until green or blocked |
| `land` | Merge the verified head with a pinned direct merge; host auto-merge is only the refusal fallback (post-arm threads disarm and re-enter the gate) |
| `settle` | Poll until the PR is `MERGED` or `CLOSED` (or timeout) |
| `retro` | On `MERGED`, record the cycle's findings as a retro bead |
| `bead discharge` | With `--bead`, close the claimed bead(s) once the merge lands |

If the gate settles blocked, the run stops and names the blockers — fix and
re-run `bro merge`; finished phases no-op on re-entry. A timeout before the
green gate proves itself also exits for re-entry rather than landing.

## Flags

| Flag | Meaning |
| --- | --- |
| `--squash` / `--merge` / `--rebase` | Merge strategy (default: squash) |
| `--bead <id>[,<id>…]` | Bead(s) the merge discharges on `MERGED` |
| `--no-retro` | Skip the post-merge retro record |
| `--interval <s>` | Poll cadence (default: 60) |
| `--timeout <m>` | Poll budget per wait phase (default: 45) |
| `--admin` | Allow the fallback merge to bypass review rules |
| `--json` | Final verdict as one JSON line |

## Notes

- Merge goes through `bro merge` / `bro review act merge`, never `gh pr merge` — the gate is enforced there.
- A configured merge queue owns landing; an accepted enqueue parks the PR (settled later by the queue) rather than failing.
- `bro ship` composes this same cycle for proof-bearing merges.
