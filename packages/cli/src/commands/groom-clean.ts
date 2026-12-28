/**
 * The merged-residue retirement module behind `bro groom` — every
 * deletion channel (linked worktrees, local branches, remote branches)
 * gated on ONE shared predicate: the union of the review host's
 * merged-PR heads (the only proof that survives squash merges, owned by
 * `cleanup`) and an offline ancestry proof against the target's
 * remote-tracking base. The primitives are borrowed, never
 * reimplemented: worktree retention from `work.ts` (spec bro-dgp),
 * merged-branch retention from `cleanup.ts`'s `planCleanup`. The
 * dispatcher lives in `groom.ts`; this module composes the facades and
 * reports.
 */
import { type ExitCode, EXIT, CommandError, gitTry } from '@broject/core';
import {
  defaultBranchName,
  deleteMergedLocalBranch,
  isAncestor,
  parseWorktreePorcelain,
  removeMergedWorktree,
  worktreeKeepReason,
  type WorktreeInfo,
} from './work.ts';
import { checkedOutBranches, localBranches, mergedPrEvidence, planCleanup } from './cleanup.ts';
import { loadBroConfig } from '../plugins.ts';

/** One groom run's decisions — the legs fill it, one printer emits it. */
export interface GroomReport {
  dryRun: boolean;
  switchTo?: string;
  pulled?: string;
  removedWorktrees: string[];
  keptWorktrees: string[];
  retiredBranches: string[];
  keptBranches: string[];
  deletedRemote: string[];
  keptRemote: string[];
  swept: boolean;
}

/** Everything a leg needs — one object keeps every leg at ≤3 args. */
export interface GroomCtx {
  rep: GroomReport;
  main: WorktreeInfo;
  target: string;
  proof: { remote: string; ref: string } | undefined;
  evidence: Map<string, string>;
  prefer: Record<string, string> | undefined;
  dryRun: boolean;
}

export interface GroomConfig {
  checkout: false | string;
  clean: 'local' | 'all' | false;
  sweep: boolean;
}

export function fail(msg: string, code: ExitCode = EXIT.error): never {
  throw new CommandError(`error: ${msg}`, code);
}

/** The remote the target branch tracks — `branch.<name>.remote`, git's
 *  own facade, falling back to the first configured remote (the same
 *  origin-first order defaultBranchName probes). */
function trackingRemote(target: string): string {
  const configured = gitTry(['config', '--get', `branch.${target}.remote`]).out.trim();
  if (configured !== '') {
    return configured;
  }
  const remotes = gitTry(['remote']).out.split('\n').filter(Boolean);
  if (remotes.length > 0) {
    return remotes[0];
  }
  return 'origin';
}

/** The remote-tracking base every deletion is gated on, resolved as
 *  `<remote>/<branch>`. `undefined` = no proof ref: the offline ancestry
 *  channel is off and the host channel plans alone. */
export function proofBase(target: string): { remote: string; ref: string } | undefined {
  const remote = trackingRemote(target);
  const res = gitTry(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${target}`]);
  if (res.code !== 0) {
    return undefined;
  }
  return { remote, ref: res.out.trim() };
}

/** The main checkout's current branch — the never-delete floor. */
export function currentBranch(): string | undefined {
  const res = gitTry(['symbolic-ref', '--short', 'HEAD']);
  if (res.code !== 0) {
    return undefined;
  }
  return res.out.trim();
}

/** The ONE deletion predicate every channel shares: a head retires when
 *  the offline ancestry proof passes against the tracking base, or the
 *  review host's merged-PR head contains it (squash merges; isAncestor
 *  covers the equal case). Exported for tests — the invariant it pins:
 *  every deletion channel consults the complete evidence set, never a
 *  single channel. */
export function headIsMerged(
  head: string,
  branch: string | undefined,
  proof: { remote: string; ref: string } | undefined,
  evidence: Map<string, string>
): boolean {
  if (proof !== undefined) {
    if (isAncestor(head, proof.ref)) {
      return true;
    }
  }
  if (branch === undefined) {
    return false;
  }
  const hostOid = evidence.get(branch);
  if (hostOid === undefined) {
    return false;
  }
  return isAncestor(head, hostOid);
}

/** The host channel — the review host's merged-PR heads, the only proof
 *  that survives squash merges. cleanup owns the knowledge; groom just
 *  funnels its connector preferences through the same degradation
 *  contract (a broken config must not abort the ritual). */
function mergedPrHeads(prefer: Record<string, string> | undefined): Map<string, string> {
  return new Map(mergedPrEvidence(prefer));
}

/** The offline channel — local branches whose tips are provably inside
 *  the remote-tracking base. A stale host head (the branch advanced
 *  after the host saw it) is overwritten: the ancestry proof is the
 *  fresher fact, and planCleanup judges the tip against whatever head
 *  this map carries. The target branch is never evidence for itself. */
export function addAncestryEvidence(
  merged: Map<string, string>,
  target: string,
  proof: { remote: string; ref: string } | undefined
): void {
  if (proof === undefined) {
    return;
  }
  for (const { name, tip } of localBranches()) {
    if (name === target) {
      continue;
    }
    const hostOid = merged.get(name);
    if (hostOid !== undefined) {
      if (isAncestor(tip, hostOid)) {
        continue; // the host head already proves this tip
      }
    }
    if (!isAncestor(tip, proof.ref)) {
      continue;
    }
    merged.set(name, proof.ref);
  }
}

/** Connector preferences with cleanup's degradation contract. */
export function connectorPreferences(): Record<string, string> | undefined {
  try {
    return loadBroConfig().connectors;
  } catch (err) {
    console.error(
      `groom: bro config unreadable (${err instanceof Error ? err.message : String(err)}) — using default connectors`
    );
    return undefined;
  }
}

/** Clean-local leg: merged linked worktrees retire under
 *  removeMergedWorktree's occupancy guards; merged local branches retire
 *  through planCleanup — cleanup's shared safety core. */
function cleanLocalLeg(ctx: GroomCtx): void {
  if (ctx.proof === undefined) {
    console.log(`groom: no remote-tracking ${ctx.target} — ancestry channel off (host only)`);
  }
  const freed = retireMergedWorktrees(ctx);
  gitTry(['worktree', 'prune']);
  retireMergedBranches(ctx, freed);
}

/** The merged candidates off the live listing — each row re-reads the
 *  worktree's HEAD fresh (the listing's snapshot ages while legs run,
 *  and removeMergedWorktree rechecks cleanliness and occupancy but not
 *  HEAD); a worktree whose fresh head is unmerged is reported kept. */
function mergedWorktreeCandidates(ctx: GroomCtx): Array<{ w: WorktreeInfo; head: string }> {
  const worktrees = parseWorktreePorcelain(gitTry(['worktree', 'list', '--porcelain']).out);
  const candidates: Array<{ w: WorktreeInfo; head: string }> = [];
  for (const w of worktrees) {
    if (w.path === ctx.main.path) {
      continue;
    }
    if (w.bare) {
      continue;
    }
    const fresh = gitTry(['-C', w.path, 'rev-parse', 'HEAD']);
    const head = fresh.code === 0 ? fresh.out.trim() : w.head;
    if (headIsMerged(head, w.branch, ctx.proof, ctx.evidence)) {
      candidates.push({ w, head });
    } else {
      ctx.rep.keptWorktrees.push(w.path);
    }
  }
  return candidates;
}

/** Worktree half of the clean-local leg — the SAME headIsMerged
 *  predicate the branch and remote legs use, so a squash-merged
 *  worktree retires on host evidence too. Returns the branches whose
 *  worktrees were removed (or, in a dry run, are planned for removal) —
 *  the branch half must not count them as held (coderabbit #1853: the
 *  dry-run plan must match what a real run retires). The verdict reads
 *  the worktree's HEAD fresh — the listing's snapshot ages while legs
 *  run, and removeMergedWorktree rechecks cleanliness and occupancy but
 *  not HEAD. */
function retireMergedWorktrees(ctx: GroomCtx): Set<string> {
  const freed = new Set<string>();
  for (const { w } of mergedWorktreeCandidates(ctx)) {
    if (w.branch !== undefined) {
      freed.add(w.branch);
    }
    if (ctx.dryRun) {
      // the SAME keep-guards a real removal consults — a plan may
      // advertise only removals the real run would authorize (bro-dnu)
      const reason = worktreeKeepReason(w.path, w, ctx.main);
      if (reason !== undefined) {
        console.log(`groom: would keep worktree ${w.path} (${reason})`);
        ctx.rep.keptWorktrees.push(w.path);
        freed.delete(w.branch ?? '');
        continue;
      }
      console.log(`groom: would remove worktree ${w.path}`);
      ctx.rep.removedWorktrees.push(w.path);
      continue;
    }
    if (removeMergedWorktree(w.path, w, ctx.main)) {
      ctx.rep.removedWorktrees.push(w.path);
    } else {
      ctx.rep.keptWorktrees.push(w.path);
      freed.delete(w.branch ?? '');
    }
  }
  return freed;
}

/** Branch half of the clean-local leg — planCleanup owns the guards
 *  (current / protected / checked-out) and the tip-vs-merged-head
 *  proof; the ref's absence after the compare-and-delete is the truth.
 *  `freedBranches` are the branches whose worktrees this run removed or
 *  plans to remove — they stop counting as held so a dry run plans the
 *  same retirements a real run performs (coderabbit #1853). */
function retireMergedBranches(ctx: GroomCtx, freedBranches: Set<string>): void {
  const held = new Set([...checkedOutBranches()].filter(b => !freedBranches.has(b)));
  const candidates = localBranches().filter(({ name }) => name !== ctx.target);
  const plan = planCleanup(
    candidates,
    ctx.evidence,
    { current: currentBranch(), checkedOut: held },
    isAncestor
  );
  for (const { branch, reason } of plan.skip) {
    console.log(`groom: kept branch ${branch} (${reason})`);
    ctx.rep.keptBranches.push(branch);
  }
  for (const branch of plan.delete) {
    if (ctx.dryRun) {
      console.log(`groom: would retire branch ${branch}`);
      ctx.rep.retiredBranches.push(branch);
      continue;
    }
    // the PLANNED merged head — the sha the evidence proved — never a
    // fresh tip read: another process advancing the branch between plan
    // and delete must hit deleteMergedLocalBranch's compare-and-delete
    // guard, not ride in as the "merged head" itself
    const mergedHead = ctx.evidence.get(branch);
    if (mergedHead === undefined) {
      continue;
    }
    deleteMergedLocalBranch(branch, mergedHead);
    const gone = gitTry(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).code !== 0;
    if (gone) {
      ctx.rep.retiredBranches.push(branch);
    } else {
      ctx.rep.keptBranches.push(branch);
    }
  }
}

/** Raw parsed rows off the tracking remote's refs — parsing only: a row
 *  missing either field skips rather than crashes. */
function rawRemoteRows(remote: string): Array<{ name: string; sha: string }> {
  const prefix = `${remote}/`;
  const rows: Array<{ name: string; sha: string }> = [];
  const refs = gitTry([
    'for-each-ref',
    '--format=%(refname:short) %(objectname)',
    `refs/remotes/${remote}/`,
  ]);
  for (const line of refs.out.split('\n').filter(Boolean)) {
    const [ref = '', sha = ''] = line.split(' ');
    if (ref === '') {
      continue;
    }
    if (sha === '') {
      continue;
    }
    // for-each-ref only emits refnames under the queried prefix
    rows.push({ name: ref.slice(prefix.length), sha });
  }
  return rows;
}

/** Parsed remote branch rows on the target's tracking remote — the
 *  guard-only stage: HEAD, the target, the repo's default branch
 *  (independent of the chosen target — `groom dev` must never admit
 *  `main`), and branches still hosting a local worktree never become
 *  candidates. */
function remoteBranchRows(ctx: GroomCtx): Array<{ name: string; sha: string }> {
  if (ctx.proof === undefined) {
    return [];
  }
  const held = checkedOutBranches();
  const repoDefault = defaultBranchName();
  const rows: Array<{ name: string; sha: string }> = [];
  for (const { name, sha } of rawRemoteRows(ctx.proof.remote)) {
    if (name === 'HEAD') {
      continue;
    }
    if (name === ctx.target) {
      continue;
    }
    if (name === repoDefault) {
      continue;
    }
    if (held.has(name)) {
      continue;
    }
    rows.push({ name, sha });
  }
  return rows;
}

/** The per-branch retire step — dry-run announce, live-tip lease, then
 *  the delete. The delete only fires when the remote still holds the
 *  sha the proof judged; a concurrent push in between is kept, never
 *  deleted (coderabbit #1853: the cached sha is not a lease). */
function retireRemoteBranch(ctx: GroomCtx, name: string, sha: string): void {
  const proof = ctx.proof;
  if (proof === undefined) {
    return;
  }
  const prefix = `${proof.remote}/`;
  if (ctx.dryRun) {
    console.log(`groom: would delete ${prefix}${name}`);
    ctx.rep.deletedRemote.push(name);
    return;
  }
  const probe = gitTry(['ls-remote', proof.remote, `refs/heads/${name}`], 30_000);
  const live = probe.out.trim().split('\t')[0].trim();
  if (live !== sha) {
    console.log(
      `groom: kept ${prefix}${name} — the live tip moved past the proof (${live || 'gone'})`
    );
    ctx.rep.keptRemote.push(name);
    return;
  }
  const pushed = gitTry(['push', proof.remote, '--delete', name]);
  if (pushed.code === 0) {
    ctx.rep.deletedRemote.push(name);
  } else {
    ctx.rep.keptRemote.push(name);
  }
}

/** Clean-remote leg (opt-in): merged remote branches on the target's
 *  tracking remote retire under the shared predicate; a push mirror or
 *  a second host is never groomed by implication. Each delete re-reads
 *  the LIVE tip first — the delete only fires when the remote still
 *  holds the sha the proof judged; a concurrent push in between is kept,
 *  never deleted (coderabbit #1853: the cached sha is not a lease). */
function cleanRemoteLeg(ctx: GroomCtx): void {
  if (ctx.proof === undefined) {
    return;
  }
  const proof = ctx.proof;
  for (const { name, sha } of remoteBranchRows(ctx)) {
    if (!headIsMerged(sha, name, proof, ctx.evidence)) {
      ctx.rep.keptRemote.push(name);
      continue;
    }
    retireRemoteBranch(ctx, name, sha);
  }
  if (!ctx.dryRun) {
    gitTry(['fetch', proof.remote, '--prune', '--quiet']);
  }
}

/** The clean legs behind one gate — `clean: false` cleans nothing on
 *  any channel; `'all'` adds the remote leg. The evidence builds here,
 *  once: one host round-trip feeds both legs. */
export function cleanLegs(ctx: GroomCtx, clean: 'local' | 'all' | false): void {
  if (clean === false) {
    return;
  }
  ctx.evidence = mergedPrHeads(ctx.prefer);
  addAncestryEvidence(ctx.evidence, ctx.target, ctx.proof);
  cleanLocalLeg(ctx);
  if (clean === 'all') {
    cleanRemoteLeg(ctx);
  }
}
