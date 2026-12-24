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
 * every deletion is gated on a git merge proof (`merge-base
 * --is-ancestor` against origin/<target>), `--force` bypasses only
 * bro's liveness/dirty pre-checks, and a diverged upstream is a loud
 * refusal — never an automatic rebase. The merged-retention primitives
 * are `work.ts`/`act-land.ts`'s — groom composes and reports, it does
 * not reimplement deletion guards.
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
import { defaultBranch } from './act-land.ts';
import {
  deleteMergedLocalBranch,
  dirtyCount,
  isAncestor,
  parseWorktreePorcelain,
  removeMergedWorktree,
  type WorktreeInfo,
} from './work.ts';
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

function fail(msg: string, code: ExitCode = EXIT.error): never {
  throw new CommandError(`error: ${msg}`, code);
}

/** The remote-tracking proof ref every deletion is gated on. Missing
 *  proof ref → no deletions (fail-closed): `undefined` disables the
 *  clean legs with a note instead of guessing a base. */
function originTip(target: string): string | undefined {
  const res = gitTry(['rev-parse', '--verify', '--quiet', `origin/${target}`]);
  return res.code === 0 ? res.out.trim() : undefined;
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

/** Guard + resolution phase: refuse a dirty main checkout unless
 *  --force, then pin every target the legs share. Runs from any cwd —
 *  a groom started inside a linked worktree acts on the main checkout
 *  and says so. */
function resolveScope(force: boolean): { main: WorktreeInfo; target: string } {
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
  return { main, target: defaultBranch() };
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

/** Clean-local leg: merged linked worktrees retire under
 *  removeMergedWorktree's occupancy guards, merged local branches under
 *  deleteMergedLocalBranch's compare-and-delete tip guard. The target
 *  branch and the main checkout's current branch are never candidates;
 *  a missing proof ref disables the whole leg. */
function cleanLocalLeg(
  main: WorktreeInfo,
  target: string,
  tip: string | undefined,
  rep: GroomReport
): void {
  if (tip === undefined) {
    console.log(`groom: no origin/${target} — clean legs skipped (fail-closed)`);
    return;
  }
  const here = currentBranch();
  for (const w of parseWorktreePorcelain(gitTry(['worktree', 'list', '--porcelain']).out)) {
    if (w.path === main.path || w.bare) {
      continue;
    }
    if (!merged(w.head, tip)) {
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
  const refs = gitTry(['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads/']);
  for (const line of refs.out.split('\n').filter(Boolean)) {
    const [name, sha] = line.split(' ');
    if (name === target || name === here) {
      continue;
    }
    if (!merged(sha, tip)) {
      rep.keptBranches.push(name);
      continue;
    }
    if (rep.dryRun) {
      console.log(`groom: would retire branch ${name}`);
      rep.retiredBranches.push(name);
      continue;
    }
    deleteMergedLocalBranch(name, sha);
    // the delete is compare-and-delete — the ref's absence is the truth
    if (gitTry(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]).code !== 0) {
      rep.retiredBranches.push(name);
    } else {
      rep.keptBranches.push(name);
    }
  }
}

/** Clean-remote leg (opt-in): merged remote branches on origin retire;
 *  anything unmerged stays. Origin only — a push mirror or a second
 *  host is never groomed by implication. */
function cleanRemoteLeg(target: string, tip: string | undefined, rep: GroomReport): void {
  if (tip === undefined) {
    return;
  }
  const refs = gitTry([
    'for-each-ref',
    '--format=%(refname:short) %(objectname)',
    'refs/remotes/origin/',
  ]);
  for (const line of refs.out.split('\n').filter(Boolean)) {
    const [ref, sha] = line.split(' ');
    const name = ref.replace(/^origin\//, '');
    if (name === 'HEAD' || name === target) {
      continue;
    }
    if (!merged(sha, tip)) {
      rep.keptRemote.push(name);
      continue;
    }
    if (rep.dryRun) {
      console.log(`groom: would delete origin/${name}`);
      rep.deletedRemote.push(name);
      continue;
    }
    if (gitTry(['push', 'origin', '--delete', name]).code === 0) {
      rep.deletedRemote.push(name);
    } else {
      rep.keptRemote.push(name);
    }
  }
  if (!rep.dryRun) {
    gitTry(['fetch', '--prune', '--quiet']);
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

/** One line per decision — the run's whole effect, scannable. */
function printReport(rep: GroomReport): void {
  const say = (line: string): void => console.log(`groom: ${line}`);
  say(
    `${rep.dryRun ? 'plan' : 'done'} — worktrees ${rep.removedWorktrees.length} removed / ` +
      `${rep.keptWorktrees.length} kept, branches ${rep.retiredBranches.length} retired / ` +
      `${rep.keptBranches.length} kept, remote ${rep.deletedRemote.length} deleted / ` +
      `${rep.keptRemote.length} kept${rep.swept ? ', swept' : ''}`
  );
  for (const b of rep.keptBranches) {
    say(`kept branch ${b} (unmerged)`);
  }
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
  const { main, target } = resolveScope(force);
  // the proof ref exists before anything acts on it
  const tip = originTip(target);
  // checkout target: positional wins, then config; 'default' → the
  // resolved default branch. No positional + config false = skip the leg.
  const cfgCheckout = cfg.checkout;
  const posTarget = pos.at(0);
  const switchTo =
    posTarget !== undefined
      ? posTarget
      : cfgCheckout === false
        ? undefined
        : cfgCheckout === 'default'
          ? target
          : cfgCheckout;
  if (switchTo !== undefined && switchTo !== currentBranch()) {
    if (dryRun) {
      console.log(`groom: would switch the main checkout to ${switchTo}`);
    } else {
      checkoutLeg(main, switchTo, rep);
    }
  } else if (switchTo !== undefined && !dryRun) {
    checkoutLeg(main, switchTo, rep); // already there — the pull still runs
  }
  cleanLocalLeg(main, target, tip, rep);
  if (argv.includes('--remote') || cfg.clean === 'all') {
    cleanRemoteLeg(target, tip, rep);
  }
  if (argv.includes('--sweep') || cfg.sweep === true) {
    sweepLeg(rep);
  }
  printReport(rep);
}
