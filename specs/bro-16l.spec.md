---
id: bro-16l
title: 'host-aware git identity for work branches (and push-time guard)'
status: draft
template: brotocol/spec@2
---

# bro-16l — host-aware git identity for work branches (and push-time guard)

Fix-note. Owning product spec: `specs/BRO-18-agents.spec.md` (worktree
machinery). Live datapoints: 2026-12-03 (GitHub reject), 2026-12-09 (GitLab
reject, the mirror shadow MR), public discussion in
[the public tracking issue](https://github.com/ThePlenkov/bro/issues/1603).

## Problem

The two review hosts demand OPPOSITE commit identities, and both reject at
PUSH time — after the commits already exist:

- **GitHub**: a corporate email is rejected (`push declined due to email
  privacy restrictions`); the required identity is the account noreply
  (`<id>+<login>@users.noreply.<host>`, resolvable via `gh api user`).
- **GitLab** (the mirror): a noreply identity is rejected
  (`You cannot push commits for <identity>. You can only push commits if the
  committer email is one of your own verified emails`).

A single global git identity cannot serve both. Today the conversion is a
hand-run `rebase --exec 'git commit --amend --no-edit --reset-author'`
dance per host (done twice in one week), and the failure surfaces as a raw
remote rejection after the work is already committed.

## Design

### One seam module, two intervention points

`packages/cli/src/git-host-identity.ts` carries the policy seam; two call
sites consume it:

1. **Enter-time alignment** — `bro work enter` resolves the DESTINATION
   host of the origin remote and aligns the worktree-local git identity
   BEFORE the first commit lands.
2. **Push guard** — ship drive's `worktreePush` seam (the seam the failing
   push runs through) classifies the remote, resolves the host policy, and
   throws the conversion guidance BEFORE `git push` runs.

### Host classification

The remote URL classifies through the existing `remoteHost()` parser
(https with or without userinfo, ssh, `git@` forms — userinfo never leaks
into the hostname). Hostname containing `github` → github; containing
`gitlab` → gitlab; anything else (or an unparsable URL) → unclassified, and
both seams skip silently.

### Host policy resolution (best-effort, fail-open)

- **github**: `gh api user` (gh resolves the API host off the repo's
  remotes, so GitHub Enterprise instances resolve too). The stampable
  identity is `<id>+<login>@users.noreply.<host>`; safe emails are that
  noreply form (suffix match covers the legacy form) plus the account's
  public email when one is set.
- **gitlab**: `glab api user` with `GITLAB_HOST` pinned to the remote's
  hostname so self-hosted instances are hit deterministically. The
  stampable identity is the verified primary email + username; safe emails
  are the primary email plus the `<id>-<username>@users.noreply.<host>`
  form. Without a resolvable email-shaped primary email there is no policy.

No policy means the push proceeds exactly as before — the seams add no new
failure mode on the push path.

### Enter-time alignment

When the ambient identity (`git config --get-all user.email` in the new
worktree) is entirely inside the host's safe set, `work enter` prints
nothing. Otherwise it stamps the host identity WORKTREE-LOCAL:

- the worktree config extension (`extensions.worktreeConfig`) is enabled
  idempotently — the one shared-config write, and it carries no identity;
- `git config --worktree user.email/user.name` writes the per-worktree
  identity (`<git-common-dir>/worktrees/<id>/config.worktree`), so sibling
  worktrees and the main checkout never see it — a plain `git config` in a
  worktree would write the shared config and is never used;
- a failed name write rolls the email write back — a half-stamped identity
  is worse than none, and the caller degrades to the remedy;
- the output prints which identity was stamped and why. The github noreply
  identity is public by construction and printed; a gitlab verified email
  is private context, so the line names it as the verified primary email
  from glab auth instead of echoing the value.

The host-CLI probe only fires when action is needed — a locally-aligned
enter never touches the network: github when every ambient identity is the
host noreply form, gitlab when none is a noreply identity (noreply does not
verify on the mirror). An empty ambient identity set is never aligned —
stamping gives a fresh worktree a working identity. After the probe, an
ambient identity that satisfies the FULL policy (for example the account's
public email on github) needs no stamp.

When detection itself fails (no gh/glab auth, unparsable output), enter
stays usable and prints the exact stamp remedy as a warning — the failure
surface moves BEFORE the first commit instead of after the push. Offline
and air-gapped rigs still enter; the push-time guard backstops the residual.
The remedy command carries no interpolated filesystem text: it runs inside
the worktree (the enter output already prints `cd <path>`).

### What each host judges at push time

- **github** declines only identities private to the *pushing* account, so
  the guard judges commits whose author or committer matches an identity
  this clone configures and is not in the safe set. Other contributors'
  commits never trip it.
- **gitlab** refuses the whole pack when any commit's committer email is
  not one of the pusher's verified emails, so the guard judges every commit
  in the pack by committer email.

### Push range

The commits being pushed resolve to the first existing ref of: the remote
branch of the same name, the remote HEAD target, `main`, `master` on the
remote. Nothing resolves → the guard skips (nothing is known about the
range; the push proceeds). The range parses `git log --format` rows of
sha, author email, committer email.

### Fail-fast message

The guard returns (and `worktreePush` throws) a message that names the host,
the offending commit SHAs, the stamp command, the range-conversion rebase
(`git rebase --exec 'git commit --amend --reset-author --no-edit' <resolved
base>`), the retry push with an explicit refspec, and the deliberate
override (`BRO_IDENTITY_GUARD=allow`). Emails never appear in the output —
the guidance must stay paste-safe on public hosts; gitlab's stamp command
resolves the verified email through a `glab` subshell instead of echoing it.

## Non-goals

- No automatic history rewriting by bro itself (no auto-amend, no auto
  rebase) — conversion stays an operator decision with a printed remedy.
- No shared-config identity stamp; the identity never enters the shared
  repo config.
- The github-side residual — commits already made with an identity that is
  no longer configured in this clone — is not detected; enter-time
  alignment exists to prevent that state, and the gitlab-side pack check
  covers the reverse direction of the dual-host flow.
- No change to push mechanics themselves (hooks still run, refspecs
  unchanged).

## Test

Unit tests on the seam with a scripted runner (no network, no real gh):

- classification across https/userinfo/ssh/bare forms, unknown hosts.
- both policy resolutions from scripted `gh`/`glab` output, including probe
  failure and unparsable JSON.
- the safe-set judgment for both scopes: github only ever trips this
  clone's identities on author or committer; gitlab trips any unverified
  committer in the pack.
- enter alignment: an off-policy ambient identity produces the extension
  enable + `--worktree` stamp calls and the printed line; an aligned
  identity stays silent AND spawns no host CLI; a fresh worktree with no
  ambient identity stamps; an ambient identity equal to the account's
  public email needs no stamp; a failed name write rolls the email write
  back and degrades to the remedy; detection failure prints the remedy
  without stamping; a failed stamp degrades to the same remedy warning.
- the guard's fail-fast message and its silent skip paths (unclassified
  host, unresolvable policy or range, empty range, override env) and the
  no-emails-in-output invariant.
- the worktreePush seam throws the guard's message before any push and the
  default guard stays a no-op for the existing fake-path test.

Targeted cli tests, lint, typecheck, build, format locally; no push.
