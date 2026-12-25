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
 * every deletion is gated on ONE shared predicate — the union of the
 * review host's merged-PR heads (the only proof that survives squash
 * merges, owned by `cleanup`) and an offline ancestry proof against the
 * target's remote-tracking base — `--force` bypasses only bro's
 * liveness/dirty pre-checks, and a diverged upstream is a loud refusal
 * — never an automatic rebase. The primitives are borrowed, never
 * reimplemented: worktree retention from `work.ts` (spec bro-dgp),
 * merged-branch retention from `cleanup.ts`'s `planCleanup`, bead
 * outflow from `sweep.ts`, the default branch from work.ts's
 * remote-agnostic `defaultBranchName()`. Groom composes facades and
 * reports.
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

/** Everything a leg needs — one object keeps every leg at ≤3 args. */
interface GroomCtx {
  rep: GroomReport;
  main: WorktreeInfo;
  target: string;
  proof: { remote: string; ref: string } | undefined;
  evidence: Map<string, string>;
  prefer: Record<string, string> | undefined;
  dryRun: boolean;
}

interface GroomFlags {
  dryRun: boolean;
  force: boolean;
  remoteLeg: boolean;
  sweepLeg: boolean;
}

interface GroomConfig {
  checkout: false | string;
  clean: 'local' | 'all' | false;
  sweep: boolean;
}

function fail(msg: string, code: ExitCode = EXIT.error): never {
  throw new CommandError(`error: ${msg}`, code);
}

/** The remote-tracking base every deletion is gated on, resolved as
 *  `<remote>/<branch>` — the remote is the one the target branch tracks
 *  (`branch.<name>.remote`, git's own facade), falling back to the first
 *  configured remote (the same origin-first order defaultBranchName
 *  probes). `undefined` = no proof ref: the offline ancestry channel is
 *  off and the host channel plans alone. */
function proofBase(target: string): { remote: string; ref: string } | undefined {
  const remote =
    gitTry(['config', '--get', `branch.${target}.remote`]).out.trim() ||
    gitTry(['remote']).out.split('\n').filter(Boolean).at(0) ||
    'origin';
  const res = gitTry(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${target}`]);
  return res.code === 0 ? { remote, ref: res.out.trim() } : undefined;
}

/** The main checkout's current branch — the never-delete floor. */
function currentBranch(): string | undefined {
  const res = gitTry(['symbolic-ref', '--short', 'HEAD']);
  return res.code === 0 ? res.out.trim() : undefined;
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
  if (proof !== undefined && isAncestor(head, proof.ref)) {
    return true;
  }
  const hostOid = branch === undefined ? undefined : evidence.get(branch);
  return hostOid !== undefined && isAncestor(head, hostOid);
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

/** The host channel — the review host's merged-PR heads, the only proof
 *  that survives squash merges. cleanup owns the knowledge; groom just
 *  funnels its connector preferences through the same degradation
 *  contract (a broken config must not abort the ritual). */
function mergedPrHeads(prefer: Record<string, string> | undefined): Map<string, string> {
  return new Map(mergedPrEvidence(prefer));
}

/** The offline channel — local branches whose tips are provably inside
 *  the remote-tracking base. Single-condition guards keep the loop
 *  flat; the target branch is never evidence for itself. */
function addAncestryEvidence(
  merged: Map<string, string>,
  target: string,
  proof: { remote: string; ref: string } | undefined
): void {
  if (proof === undefined) {
    return;
  }
  for (const { name, tip } of localBranches()) {
    if (name === target || merged.has(name)) {
      continue;
    }
    if (!isAncestor(tip, proof.ref)) {
      continue;
    }
    merged.set(name, proof.ref);
  }
}

/** Connector preferences with cleanup's degradation contract. */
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
 *  through planCleanup — cleanup's shared safety core. */
function cleanLocalLeg(ctx: GroomCtx): void {
  if (ctx.proof === undefined) {
    console.log(`groom: no remote-tracking ${ctx.target} — ancestry channel off (host only)`);
  }
  retireMergedWorktrees(ctx);
  gitTry(['worktree', 'prune']);
  retireMergedBranches(ctx);
}

/** Worktree half of the clean-local leg — the SAME headIsMerged
 *  predicate the branch and remote legs use, so a squash-merged
 *  worktree retires on host evidence too. */
function retireMergedWorktrees(ctx: GroomCtx): void {
  const worktrees = parseWorktreePorcelain(gitTry(['worktree', 'list', '--porcelain']).out);
  for (const w of worktrees) {
    if (w.path === ctx.main.path || w.bare) {
      continue;
    }
    if (!headIsMerged(w.head, w.branch, ctx.proof, ctx.evidence)) {
      ctx.rep.keptWorktrees.push(w.path);
      continue;
    }
    if (ctx.dryRun) {
      console.log(`groom: would remove worktree ${w.path}`);
      ctx.rep.removedWorktrees.push(w.path);
      continue;
    }
    if (removeMergedWorktree(w.path, w, ctx.main)) {
      ctx.rep.removedWorktrees.push(w.path);
    } else {
      ctx.rep.keptWorktrees.push(w.path);
    }
  }
}

/** Branch half of the clean-local leg — planCleanup owns the guards
 *  (current / protected / checked-out) and the tip-vs-merged-head
 *  proof; the ref's absence after the compare-and-delete is the truth. */
function retireMergedBranches(ctx: GroomCtx): void {
  const plan = planCleanup(
    localBranches().filter(({ name }) => name !== ctx.target),
    ctx.evidence,
    { current: currentBranch(), checkedOut: checkedOutBranches() },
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
    if (gitTry(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).code !== 0) {
      ctx.rep.retiredBranches.push(branch);
    } else {
      ctx.rep.keptBranches.push(branch);
    }
  }
}

/** Parsed remote branch rows on the target's tracking remote — the
 *  guard-only stage: HEAD, the target, and branches still hosting a
 *  local worktree never become candidates. Unparseable rows skip
 *  rather than crash. */
function remoteBranchRows(ctx: GroomCtx): Array<{ name: string; sha: string }> {
  if (ctx.proof === undefined) {
    return [];
  }
  const prefix = `${ctx.proof.remote}/`;
  const held = checkedOutBranches();
  const rows: Array<{ name: string; sha: string }> = [];
  const refs = gitTry([
    'for-each-ref',
    '--format=%(refname:short) %(objectname)',
    `refs/remotes/${ctx.proof.remote}/`,
  ]);
  for (const line of refs.out.split('\n').filter(Boolean)) {
    const [ref = '', sha = ''] = line.split(' ');
    if (ref === '' || sha === '') {
      continue;
    }
    // for-each-ref only emits refnames under the queried prefix
    const name = ref.slice(prefix.length);
    if (name === 'HEAD' || name === ctx.target) {
      continue;
    }
    if (held.has(name)) {
      continue;
    }
    rows.push({ name, sha });
  }
  return rows;
}

/** Clean-remote leg (opt-in): merged remote branches on the target's
 *  tracking remote retire under the shared predicate; a push mirror or
 *  a second host is never groomed by implication. */
function cleanRemoteLeg(ctx: GroomCtx): void {
  if (ctx.proof === undefined) {
    return;
  }
  const prefix = `${ctx.proof.remote}/`;
  for (const { name, sha } of remoteBranchRows(ctx)) {
    if (!headIsMerged(sha, name, ctx.proof, ctx.evidence)) {
      ctx.rep.keptRemote.push(name);
      continue;
    }
    if (ctx.dryRun) {
      console.log(`groom: would delete ${prefix}${name}`);
      ctx.rep.deletedRemote.push(name);
      continue;
    }
    if (gitTry(['push', ctx.proof.remote, '--delete', name]).code === 0) {
      ctx.rep.deletedRemote.push(name);
    } else {
      ctx.rep.keptRemote.push(name);
    }
  }
  if (!ctx.dryRun) {
    gitTry(['fetch', ctx.proof.remote, '--prune', '--quiet']);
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

/** The clean legs behind one gate — `clean: false` cleans nothing on
 *  any channel; `'all'` adds the remote leg. The evidence builds here,
 *  once: one host round-trip feeds both legs. */
/** The clean legs behind one gate — `clean: false` cleans nothing on
 *  any channel; `'all'` adds the remote leg. The evidence builds here,
 *  once: one host round-trip feeds both legs. */
function cleanLegs(ctx: GroomCtx, clean: 'local' | 'all' | false): void {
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

/** Branch names: a positional wins, then config; 'default' and absent
 *  resolve through the remote-agnostic defaultBranchName(). Config
 *  `checkout: false` skips the checkout leg but NOT the proof — the
 *  clean legs must still know what "merged" means. */
function resolveTargets(
  posTarget: string | undefined,
  cfg: GroomConfig
): { switchTo?: string; proofTarget?: string } {
  const named = (t: string | undefined): string | undefined =>
    t === undefined || t === 'default' ? defaultBranchName() : t;
  return {
    switchTo:
      posTarget !== undefined
        ? named(posTarget)
        : cfg.checkout === false
          ? undefined
          : named(cfg.checkout),
    proofTarget: named(posTarget ?? (cfg.checkout === false ? 'default' : cfg.checkout)),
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
  const rep: GroomReport = {
    dryRun: flags.dryRun,
    removedWorktrees: [],
    keptWorktrees: [],
    retiredBranches: [],
    keptBranches: [],
    deletedRemote: [],
    keptRemote: [],
    swept: false,
  };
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
  if (flags.sweepLeg || cfg.sweep === true) {
    sweepLeg(rep);
  }
  printReport(rep);
}
