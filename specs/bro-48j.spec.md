---
id: bro-48j
title: 'work enter — a fresh work branch must not inherit the base branch push target'
status: draft
template: brotocol/spec@2
---

# bro-48j — work enter — a fresh work branch must not inherit the base branch push target

## Problem

Reproduced 2026-12-03, bro 0.3.0 (f6579628), repo ThePlenkov/bro: after
`bro work enter bro-1gg-backlog-pane` the new branch
`work/bro-e5f-backlog-pane` carried `branch.<name>.merge=refs/heads/main`,
and the machine runs `push.default=upstream`. A bare `git push` from the
worktree then pushed the work branch ONTO upstream `main` — rejected only
by non-fast-forward; a fast-forwardable work branch would have landed on
`main`. A bare push must never target the base branch.

Verified mechanism (git 2.56, scratch repos): git auto-sets tracking for a
freshly minted branch off its start point in two everyday paths, both of
which `bro work enter` exercises:

- **Stock config, remote-tracking base.** `branch.autoSetupMerge` defaults
  to `true`, so `git worktree add -b <branch> <path> origin/main` — which
  is exactly the enter default since bro-k0kzv (the remote default base) —
  writes `branch.<branch>.remote=origin` +
  `branch.<branch>.merge=refs/heads/main`.
- **Local base, opt-in inheritance.** With
  `branch.autoSetupMerge=inherit` (or `always`), a local start point
  (`--base main`) writes the same pair — with `always`, `remote=.`.

With `push.default=upstream`, a bare `git push` follows
`branch.<branch>.merge` and targets the base branch on the remote. With
the stock `simple`, a bare push on a branch with no upstream fails loudly;
after git has planted the base's merge target, the safety net is gone.

## Design

### Neutralize the inherited upstream at mint time

`createWorktree` (`packages/cli/src/commands/work.ts`) unsets the
auto-planted tracking right after a fresh `git worktree add -b`, before
returning (so the plan→create window of `stack push` closes with the
branch already safe):

- Only fresh mints (`!branchExists`) are touched. Checking out an
  existing branch keeps its config — an existing work branch may
  legitimately track its own remote ref from an earlier `push -u`.
- Read `git config --get branch.<branch>.merge`. Absent → nothing to do.
- Pointing at the branch's own ref (`refs/heads/<branch>`) → a legit
  self-tracking upstream, keep it.
- Anything else → `git config --unset` both `branch.<branch>.merge` and
  `branch.<branch>.remote`, and print the house-style `work: note —`
  line on stderr naming the branch and the `push -u REMOTE` remedy.
- Best-effort: an unset that fails leaves enter unaffected, but the
  note must not claim a clear that did not land — a failed unset prints
  a `work: warning —` naming the residual risk instead. This mirrors
  `recordStackEdge`'s advisory posture — enter must not fail because a
  config write did.

After the fix, the inherited base target is gone. For the `push.default`
modes that require an upstream (`upstream`, `simple` with
`push.autoSetupRemote` unset), a bare `git push` on a fresh work branch
then fails loudly with "no upstream branch" — loud, never silent-main.
`current`/`matching` follow their own branch-name rules and never
inherited the base target in the first place.

### Non-goals

- Re-entering an existing branch is not swept for a stale inherited
  tracking config; the mint-time guard stops the bug at its source and
  retroactive sweeps mutate config bro does not own.
- bro does not change or document the user's `push.default` — the
  neutralization removes the inherited-upstream routing; bare-push
  behavior for modes that do not require an upstream remains git's own.

## Tests

`packages/cli/src/commands/work.e2e.test.ts`, real git fixtures:

- Enter with a remote default base (stock config): after `work enter`,
  `branch.<branch>.merge`/`branch.<branch>.remote` are unset, and a
  `git push --dry-run` in the worktree with `push.default=upstream`
  fails with "no upstream branch" instead of proposing a main push.
- Enter with `--base main` under `branch.autoSetupMerge=inherit` (the
  reported repro): the same pair is unset and the note explains why.
