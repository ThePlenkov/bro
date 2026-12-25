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
 * every deletion is gated on ONE shared predicate (see `groom-clean.ts`)
 * — `--force` bypasses only bro's liveness/dirty pre-checks, and a
 * diverged upstream is a loud refusal — never an automatic rebase. The
 * primitives are borrowed, never reimplemented: worktree retention from
 * `work.ts` (spec bro-dgp), merged-branch retention from `cleanup.ts`'s
 * `planCleanup`, bead outflow from `sweep.ts`, the default branch from
 * work.ts's remote-agnostic `defaultBranchName()`. Groom composes
 * facades and reports.
 */
import {
  EXIT,
  gitTry,
  groomSection,
  hasHelpFlag,
  loadConfig,
  positionals,
  printUsage,
} from '@broject/core';
import {
  defaultBranchName,
  dirtyCount,
  parseWorktreePorcelain,
  type WorktreeInfo,
} from './work.ts';
import { runSweepCommand } from './sweep.ts';
import {
  cleanLegs,
  connectorPreferences,
  currentBranch,
  fail,
  proofBase,
  type GroomConfig,
  type GroomCtx,
  type GroomReport,
} from './groom-clean.ts';

// eslint-disable-next-line xss/no-mixed-html -- <branch> is a CLI usage placeholder, not HTML
const GROOM_USAGE = 'usage: bro groom [--remote] [--sweep] [--dry-run] [--force] [<branch>]';

interface GroomFlags {
  dryRun: boolean;
  force: boolean;
  remoteLeg: boolean;
  sweepLeg: boolean;
}

/** Guard phase: refuse a dirty main checkout unless --force. Runs from
 *  any cwd — a groom started inside a linked worktree acts on the main
 *  checkout and says so (the comparison reads the cwd BEFORE it moves —
 *  after `chdir` the two are always equal). */
function resolveScope(force: boolean): WorktreeInfo {
  const all = parseWorktreePorcelain(gitTry(['worktree', 'list', '--porcelain']).out);
  const main = all.at(0);
  if (main === undefined) {
    fail('not inside a git repository');
  }
  const startedIn = process.cwd();
  process.chdir(main.path); // the clean primitives are cwd-relative
  if (!force && dirtyCount(main.path) > 0) {
    fail(`main worktree has uncommitted changes — commit, stash, or --force`);
  }
  if (main.path !== startedIn) {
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

/** Checkout decision, hoisted out of the dispatcher: a dry run only
 *  announces a switch that would move the main checkout; a real run
 *  always runs the leg — being on the target already still fast-forwards. */
function checkoutDecision(
  main: WorktreeInfo,
  switchTo: string | undefined,
  rep: GroomReport,
  dryRun: boolean
): void {
  if (switchTo === undefined) {
    return;
  }
  if (dryRun) {
    if (switchTo !== currentBranch()) {
      console.log(`groom: would switch the main checkout to ${switchTo}`);
    }
    return;
  }
  checkoutLeg(main, switchTo, rep);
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
  const sweptNote = rep.swept ? ', swept' : '';
  const mode = rep.dryRun ? 'plan' : 'done';
  console.log(
    `groom: ${mode} — worktrees ${rep.removedWorktrees.length} removed / ` +
      `${rep.keptWorktrees.length} kept, branches ${rep.retiredBranches.length} retired / ` +
      `${rep.keptBranches.length} kept, remote ${rep.deletedRemote.length} deleted / ` +
      `${rep.keptRemote.length} kept${sweptNote}`
  );
}

/** 'default' and absent resolve through the remote-agnostic
 *  defaultBranchName(); anything else is a literal branch name. */
function normalizeBranch(t: string | undefined): string | undefined {
  if (t === undefined) {
    return defaultBranchName();
  }
  if (t === 'default') {
    return defaultBranchName();
  }
  return t;
}

/** Branch names: a positional wins, then config. Config `checkout:
 *  false` skips the checkout leg but NOT the proof — the clean legs
 *  must still know what "merged" means, against the configured branch
 *  when one is set (greptile on #1853: the config target must reach the
 *  proof, not only the switch). */
function resolveTargets(
  posTarget: string | undefined,
  cfg: GroomConfig
): { switchTo?: string; proofTarget?: string } {
  const checkoutRequested = cfg.checkout !== false;
  let switchTo: string | undefined;
  if (posTarget !== undefined) {
    switchTo = normalizeBranch(posTarget);
  } else if (checkoutRequested) {
    switchTo = normalizeBranch(cfg.checkout === false ? undefined : cfg.checkout);
  }
  const cfgTarget = cfg.checkout === false ? 'default' : cfg.checkout;
  return {
    switchTo,
    proofTarget: normalizeBranch(posTarget ?? cfgTarget),
  };
}

function legFlags(argv: string[]): GroomFlags {
  return {
    dryRun: argv.includes('--dry-run'),
    force: argv.includes('--force'),
    remoteLeg: argv.includes('--remote'),
    sweepLeg: argv.includes('--sweep'),
  };
}

function initialReport(dryRun: boolean): GroomReport {
  return {
    dryRun,
    removedWorktrees: [],
    keptWorktrees: [],
    retiredBranches: [],
    keptBranches: [],
    deletedRemote: [],
    keptRemote: [],
    swept: false,
  };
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
  const flags = legFlags(argv);
  const cfg = loadConfig(process.cwd(), { groom: groomSection }).groom as GroomConfig;
  const rep = initialReport(flags.dryRun);
  const main = resolveScope(flags.force);
  const { switchTo, proofTarget } = resolveTargets(pos.at(0), cfg);
  checkoutDecision(main, switchTo, rep, flags.dryRun);
  // the proof base resolves AFTER the checkout/pull leg — a proof read
  // before the pull would judge the run's own freshly-landed merges
  // against a stale tracking ref (greptile on #1853)
  const proof = proofTarget === undefined ? undefined : proofBase(proofTarget);
  const ctx: GroomCtx = {
    rep,
    main,
    target: proofTarget ?? '',
    proof,
    evidence: new Map(),
    prefer: connectorPreferences(),
    dryRun: flags.dryRun,
  };
  cleanLegs(ctx, flags.remoteLeg ? 'all' : cfg.clean);
  if (flags.sweepLeg || cfg.sweep) {
    sweepLeg(rep);
  }
  printReport(rep);
}
