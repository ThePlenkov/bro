/**
 * `bro groom` — the repo reset ritual (spec: specs/bro-zml.spec.md).
 * The repo analogue of a session `/clear`: one command returns the rig
 * to a clean, synced state on the default branch and sweeps the local
 * residue the landed work left behind.
 *
 *   bro groom [--remote] [--sweep] [--dry-run] [--force] [<branch>]
 *
 * Legs, in order: guard → checkout → clean local → clean remote
 * (opt-in) → bead sweep (opt-in) → report. Fail-closed everywhere:
 * every deletion is gated on merged evidence — the union of the review
 * host's merged-PR heads (the only proof that survives squash merges,
 * owned by `cleanup`) and an offline ancestry proof against the target's
 * remote-tracking base — `--force` bypasses only bro's liveness/dirty
 * pre-checks, and a diverged upstream is a loud refusal — never an
 * automatic rebase. The primitives are borrowed, never reimplemented:
 * worktree retention from `work.ts` (spec bro-dgp), merged-branch
 * retention from `cleanup.ts`'s `planCleanup`, bead outflow from
 * `sweep.ts`, the default branch from work.ts's remote-agnostic
 * `defaultBranchName()`. Groom composes facades and reports.
 */
import {
  type ExitCode,
  EXIT,
  CommandError,
  gitTry,
  groomSection,
  hasHelpFlag,
  loadConfig,
  positionals,
  printUsage,
} from '@broject/core';
import {
  defaultBranchName,
  deleteMergedLocalBranch,
  dirtyCount,
  isAncestor,
  parseWorktreePorcelain,
  removeMergedWorktree,
  type WorktreeInfo,
} from './work.ts';
import { checkedOutBranches, localBranches, mergedPrEvidence, planCleanup } from './cleanup.ts';
import { loadBroConfig } from '../plugins.ts';
import { runSweepCommand } from './sweep.ts';

const GROOM_USAGE = 'usage: bro groom [--remote] [--sweep] [--dry-run] [--force] [<branch>]';

/** One groom run's decisions — the legs fill it, one printer emits it. */
interface GroomReport {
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

/** The remote-tracking base every deletion is gated on, resolved as
 *  `<remote>/<branch>` — the remote is the one the target branch tracks
 *  (`branch.<name>.remote`, git's own facade), falling back to the first
 *  configured remote (the same origin-first order defaultBranchName
 *  probes). `undefined` = no proof ref: the clean legs fail closed with
 *  a note instead of guessing a base. */
function proofBase(target: string): { remote: string; ref: string } | undefined {
  const remote =
    gitTry(['config', '--get', `branch.${target}.remote`]).out.trim() ||
    gitTry(['remote']).out.split('\n').filter(Boolean).at(0) ||
    'origin';
  const res = gitTry(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${target}`]);
  return res.code === 0 ? { remote, ref: res.out.trim() } : undefined;
}

function fail(msg: string, code: ExitCode = EXIT.error): never {
  throw new CommandError(`error: ${msg}`, code);
}

/** The main checkout's current branch — the never-delete floor. */
function currentBranch(): string | undefined {
  const res = gitTry(['symbolic-ref', '--short', 'HEAD']);
  return res.code === 0 ? res.out.trim() : undefined;
}

/** Merge-proof helper — the ONLY evidence a deletion may rest on. */
function merged(ref: string, tip: string | undefined): boolean {
  return tip !== undefined && isAncestor(ref, tip);
}

/** Guard phase: refuse a dirty main checkout unless --force. Runs from
 *  any cwd — a groom started inside a linked worktree acts on the main
 *  checkout and says so. */
function resolveScope(force: boolean): WorktreeInfo {
  const all = parseWorktreePorcelain(gitTry(['worktree', 'list', '--porcelain']).out);
  const main = all.at(0);
  if (main === undefined) {
    fail('not inside a git repository');
  }
  process.chdir(main.path); // the clean primitives are cwd-relative
  if (!force && dirtyCount(main.path) > 0) {
    fail(`main worktree has uncommitted changes — commit, stash, or --force`);
  }
  if (main.path !== process.cwd()) {
    console.log(`groom: acting on the main checkout ${main.path}`);
  }
  return main;
}

/** Checkout + pull leg — switch the MAIN checkout, then fast-forward.
 *  No upstream is a skip-with-note; a failed pull is a loud refusal:
 *  diverged history is a hand-fix, never an automatic rebase. */
function checkoutLeg(main: WorktreeInfo, switchTo: string, rep: GroomReport): void {
  const sw = gitTry(['-C', main.path, 'switch', switchTo]);
  if (sw.code !== 0) {
    fail(`could not switch the main checkout to ${switchTo} — ${sw.err}`);
  }
  rep.switchTo = switchTo;
  console.log(`groom: main checkout on ${switchTo}`);
  const upstream = gitTry(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  if (upstream.code !== 0) {
    console.log('groom: no upstream — pull skipped');
    return;
  }
  const pull = gitTry(['pull', '--ff-only']);
  if (pull.code !== 0) {
    fail(
      `pull --ff-only failed — resolve the divergence by hand (rebase/merge) and re-run — ${pull.err}`
    );
  }
  rep.pulled = upstream.out.trim();
  console.log(`groom: fast-forwarded to ${rep.pulled}`);
}

/** The merged evidence BOTH deletion channels rest on — the union of
 *  the review host's merged-PR heads (the only proof that survives
 *  squash merges — cleanup owns that knowledge) and groom's offline
 *  ancestry proof against the remote-tracking base, keyed by branch
 *  name. Empty map offline: the ancestry channel still plans, the host
 *  channel keeps everything (fail-closed on absent evidence). Computed
 *  once per run — one host round-trip feeds both clean legs. */
function mergedEvidence(
  target: string,
  proof: { remote: string; ref: string } | undefined,
  prefer: Record<string, string> | undefined
): Map<string, string> {
  const merged = new Map(mergedPrEvidence(prefer));
  if (proof !== undefined) {
    for (const { name, tip } of localBranches()) {
      if (name !== target && !merged.has(name) && isAncestor(tip, proof.ref)) {
        merged.set(name, proof.ref);
      }
    }
  }
  return merged;
}

/** Connector preferences with cleanup's degradation contract — a broken
 *  config must not abort the ritual before the keep-all fallback. */
function connectorPreferences(): Record<string, string> | undefined {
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
 *  through planCleanup — cleanup's shared safety core (current /
 *  protected / checked-out guards, tip-vs-merged-head proof). The
 *  target branch is never a candidate; a missing proof ref only removes
 *  the offline ancestry channel — the host channel still plans. */
function cleanLocalLeg(
  main: WorktreeInfo,
  target: string,
  proof: { remote: string; ref: string } | undefined,
  evidence: Map<string, string>,
  rep: GroomReport
): void {
  if (proof === undefined) {
    console.log(`groom: no remote-tracking ${target} — ancestry channel off (host evidence only)`);
  }
  const here = currentBranch();
  for (const w of parseWorktreePorcelain(gitTry(['worktree', 'list', '--porcelain']).out)) {
    if (w.path === main.path || w.bare) {
      continue;
    }
    if (!merged(w.head, proof?.ref)) {
      rep.keptWorktrees.push(w.path);
      continue;
    }
    if (rep.dryRun) {
      console.log(`groom: would remove worktree ${w.path}`);
      rep.removedWorktrees.push(w.path);
      continue;
    }
    if (removeMergedWorktree(w.path, w, main)) {
      rep.removedWorktrees.push(w.path);
    } else {
      rep.keptWorktrees.push(w.path);
    }
  }
  gitTry(['worktree', 'prune']);
  const plan = planCleanup(
    localBranches().filter(({ name }) => name !== target),
    evidence,
    { current: here, checkedOut: checkedOutBranches() },
    isAncestor
  );
  for (const { branch, reason } of plan.skip) {
    console.log(`groom: kept branch ${branch} (${reason})`);
    rep.keptBranches.push(branch);
  }
  for (const branch of plan.delete) {
    if (rep.dryRun) {
      console.log(`groom: would retire branch ${branch}`);
      rep.retiredBranches.push(branch);
      continue;
    }
    const tip = gitTry(['rev-parse', '--verify', `refs/heads/${branch}`]).out.trim();
    deleteMergedLocalBranch(branch, tip);
    // the delete is compare-and-delete — the ref's absence is the truth
    if (gitTry(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).code !== 0) {
      rep.retiredBranches.push(branch);
    } else {
      rep.keptBranches.push(branch);
    }
  }
}

/** Clean-remote leg (opt-in): merged remote branches on the target's
 *  tracking remote retire — a remote branch's tip proves itself against
 *  the tracking base directly (its local twin may already be retired),
 *  and the host's merged-PR heads add the squash-merge channel.
 *  Anything unmerged — or still hosting a local worktree — stays. That
 *  one remote only; a push mirror or a second host is never groomed by
 *  implication. */
function cleanRemoteLeg(
  target: string,
  proof: { remote: string; ref: string } | undefined,
  evidence: Map<string, string>,
  rep: GroomReport
): void {
  if (proof === undefined) {
    return;
  }
  const prefix = `${proof.remote}/`;
  const held = checkedOutBranches();
  const refs = gitTry([
    'for-each-ref',
    '--format=%(refname:short) %(objectname)',
    `refs/remotes/${proof.remote}/`,
  ]);
  for (const line of refs.out.split('\n').filter(Boolean)) {
    const [ref, sha] = line.split(' ');
    const name = ref.startsWith(prefix) ? ref.slice(prefix.length) : ref;
    if (name === 'HEAD' || name === target || held.has(name)) {
      continue;
    }
    const hostOid = evidence.get(name);
    const mergedIntoBase = isAncestor(sha, proof.ref);
    const mergedIntoHost = hostOid !== undefined && (sha === hostOid || isAncestor(sha, hostOid));
    if (!mergedIntoBase && !mergedIntoHost) {
      rep.keptRemote.push(name);
      continue;
    }
    if (rep.dryRun) {
      console.log(`groom: would delete ${prefix}${name}`);
      rep.deletedRemote.push(name);
      continue;
    }
    if (gitTry(['push', proof.remote, '--delete', name]).code === 0) {
      rep.deletedRemote.push(name);
    } else {
      rep.keptRemote.push(name);
    }
  }
  if (!rep.dryRun) {
    gitTry(['fetch', proof.remote, '--prune', '--quiet']);
  }
}

/** Sweep leg (opt-in) — the bead outflow, best-effort: a sweep gate
 *  refusal (or an absent store) is reported and never fails groom;
 *  the refusal is sweep's own feature. */
function sweepLeg(rep: GroomReport): void {
  if (rep.dryRun) {
    console.log('groom: would run `bro sweep run`');
    return;
  }
  try {
    runSweepCommand(['run']);
    rep.swept = true;
  } catch (err) {
    console.log(`groom: sweep skipped — ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** One line per decision — the run's whole effect, scannable. Kept
 *  branches print inline at the leg (planCleanup's reasons travel with
 *  them). */
function printReport(rep: GroomReport): void {
  console.log(
    `groom: ${rep.dryRun ? 'plan' : 'done'} — worktrees ${rep.removedWorktrees.length} removed / ` +
      `${rep.keptWorktrees.length} kept, branches ${rep.retiredBranches.length} retired / ` +
      `${rep.keptBranches.length} kept, remote ${rep.deletedRemote.length} deleted / ` +
      `${rep.keptRemote.length} kept${rep.swept ? ', swept' : ''}`
  );
}

export function runGroomCommand(argv: string[]): void {
  if (hasHelpFlag(argv)) {
    printUsage(GROOM_USAGE, EXIT.ok);
  }
  const pos = positionals(argv, new Set(), {
    boolFlags: new Set(['--remote', '--sweep', '--dry-run', '--force']),
    strict: true,
  });
  if (pos.length > 1) {
    fail(`unexpected args: ${pos.slice(1).join(' ')}`, EXIT.usage);
  }
  const dryRun = argv.includes('--dry-run');
  const force = argv.includes('--force');
  const cfg = loadConfig(process.cwd(), { groom: groomSection }).groom as {
    checkout: false | string;
    clean: 'local' | 'all' | false;
    sweep: boolean;
  };
  const rep: GroomReport = {
    dryRun,
    removedWorktrees: [],
    keptWorktrees: [],
    retiredBranches: [],
    keptBranches: [],
    deletedRemote: [],
    keptRemote: [],
    swept: false,
  };
  const main = resolveScope(force);
  // branch names: a positional wins, then config; 'default' and absent
  // resolve through the remote-agnostic defaultBranchName(). Config
  // `checkout: false` skips the checkout leg but NOT the proof — the
  // clean legs must still know what "merged" means.
  const posTarget = pos.at(0);
  const named = (t: string | undefined): string | undefined =>
    t === undefined || t === 'default' ? defaultBranchName() : t;
  const switchTo =
    posTarget !== undefined
      ? named(posTarget)
      : cfg.checkout === false
        ? undefined
        : named(cfg.checkout);
  const proofTarget = named(posTarget ?? (cfg.checkout === false ? 'default' : cfg.checkout));
  const proof = proofTarget === undefined ? undefined : proofBase(proofTarget);
  if (switchTo !== undefined && switchTo !== currentBranch()) {
    if (dryRun) {
      console.log(`groom: would switch the main checkout to ${switchTo}`);
    } else {
      checkoutLeg(main, switchTo, rep);
    }
  } else if (switchTo !== undefined && !dryRun) {
    checkoutLeg(main, switchTo, rep); // already there — the pull still runs
  }
  // one evidence build feeds both clean legs — one host round-trip
  const prefer = connectorPreferences();
  const evidence = mergedEvidence(proofTarget ?? '', proof, prefer);
  cleanLocalLeg(main, proofTarget ?? '', proof, evidence, rep);
  if (argv.includes('--remote') || cfg.clean === 'all') {
    cleanRemoteLeg(proofTarget ?? '', proof, evidence, rep);
  }
  if (argv.includes('--sweep') || cfg.sweep === true) {
    sweepLeg(rep);
  }
  printReport(rep);
}
