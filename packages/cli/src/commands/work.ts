import { exitFailure, runtimeFailure, usageFailure } from './command-failure.ts';
/**
 * `bro work` — parallel-friendly worktree lifecycle. One linked worktree
 * per task keeps concurrent agent sessions out of each other's working
 * tree; git itself refuses to check out the same branch twice, which is
 * the anti-collision guarantee.
 *
 *   bro work enter <slug> [--branch <name>] [--base <ref>] [--stack]
 *                       sibling checkout <repo>--<slug> on branch work/<slug>;
 *                       --stack (or stack.mode=auto) bases the branch on the
 *                       current worktree's branch — the session's stack head
 *   bro work leave [slug] [--force] [--delete-branch]
 *                       remove a worktree — current one by default
 *   bro work list       worktrees with branch, dirty state, the live
 *                       in-tree claim, disk usage
 *   bro work prune      drop admin entries for worktrees already gone;
 *                       --loop also reaps provably-done litter —
 *                       loop/*, stack/*, and the work//feat//fix//devin/
 *                       label namespaces plus detached HEADs — whose
 *                       bead closed or PR merged, releases in_progress
 *                       claims whose worker is dead, re-registers ghost
 *                       sibling dirs, and caps the parked resume cache —
 *                       --dry-run reports the verdicts
 *
 * Layout: worktrees are SIBLINGS of the main checkout (`<repo>--<slug>`),
 * never nested inside it — nothing to gitignore, and a wiped parent
 * doesn't strand children. Beads sessions still share one database: bd
 * discovers `.beads` through the git common dir regardless of how the
 * worktree was created.
 */

import { spawnSync } from 'node:child_process';
import { hostname } from 'node:os';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { type ListedWatch, listWatches } from '@broject/act';
import type { ExitCode } from '@broject/core';
import {
  type AgentRegistryEntry,
  acquireAgentRegistryLock,
  acquireFileLock,
  agentRegistryPath,
  type ClaimRow,
  type Connector,
  emitLifecycle,
  type LeaseHolder,
  type LeaseStore,
  leaseStoreFor,
  projectId,
  facade,
  GIT_SYNC_PROBE_TIMEOUT_MS,
  git,
  gitCommonDir,
  gitTry,
  hasHelpFlag,
  LockTimeout,
  loadConfig,
  printUsage,
  type ReviewFacade,
  readAgentRegistry,
  readAgentRegistryFile,
  reviewHost,
  sessionIdFromEnv,
  sessionProject,
  stackSection,
  type TaskRow,
  type TaskStore,
  worktreePathFor,
} from '@broject/core';
import { type LoopConfig, loopSection, loopSlug } from '@broject/loop';
import {
  agentOwner,
  checkoutOccupants,
  claimLockPath,
  hooksDirOf,
  isLinkedGitDir,
  LIVE_MARKER_MS,
  liveWorkDetails,
  ownerTag,
  processesRootedIn,
  registryEntryHoldsClaim,
  worktreeClaim,
  worktreeClaimInfo,
  worktreeGitDir,
  worktreeIdleMs,
  worktreeHasLiveSession,
} from '@broject/rig';
import { parseStackBranch } from '@broject/stack';
import { assertMutableConfig } from '../config-policy.ts';
import { alignWorktreeIdentity } from '../git-host-identity.ts';
import { flag, positionals } from './args.ts';
import { collectLoopRuns, type LoopRunView } from './loop-state.ts';
import { cleanupTmpDirs, workerTmpRoots } from './tmp-sweep.ts';
import { recoverGhost } from './work-litter-ghosts.ts';
import { reapStaleNxDaemons } from './work-litter-nx.ts';
import {
  litterBead,
  litterOccupants,
  releaseDeadClaim,
  sessionClaimOn,
} from './work-litter-owners.ts';

export type { WorktreeClaimInfo } from '@broject/rig';
// The worktree-claim reads moved to @broject/rig (bro-jamp7) — re-exported
// here so existing importers (status, herdr-projector, drive, tests)
// keep their `./work.ts` path until the policy slice retargets them.
export {
  claimLockPath,
  isLinkedGitDir,
  worktreeClaim,
  worktreeClaimInfo,
  worktreeGitDir,
  worktreeIdleMs,
} from '@broject/rig';
export { LIVE_MARKER_MS };

export interface WorktreeInfo {
  path: string;
  head: string;
  /** branch shortname; undefined when detached/bare */
  branch?: string;
  bare: boolean;
  detached: boolean;
  /** admin entry exists but the directory is gone — `git worktree prune` bait */
  prunable?: string;
  /** locked against removal — porcelain carries `locked` or `locked <reason>` */
  locked?: string;
}

/** Git C-quotes unusual paths in porcelain output — unwrap and unescape. */
export function unquoteGitPath(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"')) {
    return path;
  }
  return path.slice(1, -1).replace(/\\(.)/g, (_, c: string) => {
    if (c === 'n') return '\n';
    if (c === 't') return '\t';
    return c; // covers \\, \", and any other escape — take literally
  });
}

/** `git worktree list --porcelain` → entries. The first entry is always
 *  the main worktree — linked ones follow. */
export function parseWorktreePorcelain(text: string): WorktreeInfo[] {
  const out: WorktreeInfo[] = [];
  let cur: WorktreeInfo | undefined;
  for (const line of text.split('\n')) {
    if (line.startsWith('worktree ')) {
      cur = {
        path: unquoteGitPath(line.slice('worktree '.length)),
        head: '',
        bare: false,
        detached: false,
      };
      out.push(cur);
    } else if (!cur) {
    } else if (line.startsWith('HEAD ')) {
      cur.head = line.slice('HEAD '.length);
    } else if (line.startsWith('branch refs/heads/')) {
      cur.branch = line.slice('branch refs/heads/'.length);
    } else if (line === 'bare') {
      cur.bare = true;
    } else if (line === 'detached') {
      cur.detached = true;
    } else if (line.startsWith('prunable ')) {
      cur.prunable = line.slice('prunable '.length);
    } else if (line === 'locked') {
      cur.locked = '';
    } else if (line.startsWith('locked ')) {
      cur.locked = line.slice('locked '.length);
    }
  }
  return out;
}

// worktreePathFor lives in @broject/core next to mainWorktreeRoot —
// the sibling-checkout convention is git-plane plumbing (bro-jamp7).
export { worktreePathFor };

// isLinkedGitDir / worktreeGitDir / claimLockPath / WorktreeClaimInfo /
// worktreeClaimInfo / worktreeClaim moved to @broject/rig
// (worktree-claim.ts) in the fleet-lifecycle extraction (bro-jamp7) —
// re-exported above so this module's surface is unchanged.

/** The worktree's own claim marker — `<gitdir>/bro/work`, the in-tree
 *  counterpart of the hooks `.work` markers (bro-pywx). `bro drive`
 *  reads it as occupancy: presence inside THIS worktree is the claim,
 *  no detail-name matching needed — so an owner session is seen even
 *  when its armed detail never named this branch. Advisory: a failed
 *  write must not break enter; the other occupancy planes still apply.
 *  The stamp runs under claimLockPath so `bro drive` can't remove the
 *  tree mid-claim. Returns 'gone' when the tree was retired before the
 *  stamp (callers must not report the dead path as ready),
 *  'lock-timeout' when a live holder outlasted the lock wait (a driver
 *  may still be mid-retire — not ready either), 'skipped' on an
 *  advisory write failure. */
export function claimWorktree(
  path: string,
  detail: string,
  opts: { waitMs?: number; preLocked?: boolean } = {}
): 'stamped' | 'gone' | 'lock-timeout' | 'skipped' {
  try {
    const lock = claimLockPath(path);
    if (lock === null) {
      // a missing .git means the tree is gone; a present but
      // unresolvable one is just an unclaimable checkout
      return existsSync(join(path, '.git')) ? 'skipped' : 'gone';
    }
    // The stamp also takes the shared occupancy lock — `bro drive`
    // holds the registry lock across its occupancy-check→spawn/remove
    // sections, so this claim lands before the driver's probe or after
    // the action, never between (bro-qry9). Registry first, claim
    // second — the driver's order. A non-contention failure degrades
    // to claim-lock-only: the stamp is still the occupancy record.
    // preLocked = the caller already holds that lock (the spawn
    // transition) — reacquiring a file lock in-process never lands.
    let releaseShared: () => void = () => {};
    if (opts.preLocked !== true) {
      try {
        releaseShared = acquireAgentRegistryLock(path, { waitMs: opts.waitMs });
      } catch (err) {
        if (err instanceof LockTimeout) {
          return 'lock-timeout';
        }
      }
    }
    try {
      const release = acquireFileLock(lock, {
        label: `${basename(path)} claim lock`,
        waitMs: opts.waitMs,
      });
      try {
        // a driver holding the lock just retired the tree — stamping a
        // claim now would resurrect a dead checkout's marker
        if (!existsSync(join(path, '.git'))) {
          return 'gone';
        }
        const gd = worktreeGitDir(path);
        if (gd === null) {
          return 'skipped';
        }
        const dir = join(gd, 'bro');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'work'), `${Date.now()}${ownerTag()}\n${detail}\n`);
        return 'stamped';
      } finally {
        release();
      }
    } finally {
      releaseShared();
    }
  } catch (err) {
    // contention is not advisory — a driver holding the claim lock may
    // still retire the tree after we report ready
    if (err instanceof LockTimeout) {
      return 'lock-timeout';
    }
    // advisory — occupancy falls back to the other planes
    return 'skipped';
  }
}

const SLUG_RE = /^\w[\w.-]*$/;

function usage(exitCode: ExitCode = 2): never {
  printUsage(
    `usage:
  bro work enter <slug> [--branch <name>] [--base <ref>] [--stack]
  bro work leave [slug] [--force] [--delete-branch]
  bro work list [--sizes]
  bro work prune [--loop] [--dry-run]`,
    exitCode
  );
}

export function mainWorktree(): WorktreeInfo {
  const all = parseWorktreePorcelain(git(['worktree', 'list', '--porcelain']));
  const main = all[0];
  if (!main) {
    console.error('bro work: not inside a git worktree');
    runtimeFailure();
  }
  return main;
}

function currentRoot(): string {
  return git(['rev-parse', '--show-toplevel']).trim();
}

/** Dirty-file count in a worktree, or -1 when the path is gone. */
export function dirtyCount(path: string): number {
  const res = gitTry(['-C', path, 'status', '--porcelain']);
  if (res.code !== 0) {
    return -1;
  }
  return res.out.split('\n').filter(Boolean).length;
}

/** The hands-off warning for mutating a dirty shared checkout (bro-bswx5):
 *  live foreign session markers resolving to `root` mean its uncommitted
 *  state may be another session's WIP — a stale or crashed marker does
 *  not warn, and file mtime is never read as ownership. Warns, never
 *  blocks. */
function warnOccupiedDirtyCheckout(root: string): void {
  if (dirtyCount(root) <= 0) {
    return;
  }
  const hooks = hooksDirOf(root);
  if (hooks === null) {
    return;
  }
  const self = sessionIdFromEnv()?.replace(/[^\w.-]/g, '_');
  const who = [
    ...new Set(
      checkoutOccupants(hooks, root)
        .map(e => e.session ?? '')
        .filter(s => s !== '' && s !== self)
    ),
  ];
  if (who.length > 0) {
    console.error(
      `warning: ${root} is dirty and live session(s) ${who.join(', ')} own it — hands off their WIP`
    );
  }
}

function diskUsage(path: string): string {
  const du = spawnSync('du', ['-sh', path], { encoding: 'utf8' }); // NOSONAR — fixed args, path is a string arg not a shell fragment
  return du.status === 0 ? (du.stdout ?? '').split('\t')[0]!.trim() : '?';
}

/** The repo declares submodules — git worktree add does NOT populate them,
 *  and `worktree remove` refuses a tree that still contains one. */
export function hasSubmodules(worktreePath: string): boolean {
  return existsSync(join(worktreePath, '.gitmodules'));
}

/** Best-effort claim: when the slug names a real bead, mark it in_progress
 *  for this actor so parallel sessions see it taken. Beads-less repos and
 *  non-bead slugs pass silently; a refused claim (another actor holds the
 *  bead) is reported — the worktree still stands, but the bead isn't ours
 *  and the session's `.task` marker must not read as ownership. */
export interface BeadClaimOutcome {
  claimed?: string;
  refused?: boolean;
  leaseWarning?: string;
}

export function claimBead(slug: string): BeadClaimOutcome {
  // resolve through the configured tasks backend — connectors.tasks
  // pins a non-beads store; the anchor is the git root so a linked
  // worktree or subdirectory resolves the same backend
  const root = gitTry(['rev-parse', '--show-toplevel']).out.trim() || process.cwd();
  // the same gate prepareSpawn enforces: a bead claim is an
  // authoritative mutation — invalid policy config refuses BEFORE the
  // claim lands, not after a refused spawn strands it (spec: bro-d9dmx)
  assertMutableConfig(root);
  let store: TaskStore;
  try {
    store = facade('tasks', { dir: root }, { prefer: loadConfig(root).connectors });
    if (!store.get(slug)) {
      return {};
    }
  } catch {
    return {}; // task-store-less repo or a dead store — nothing to say
  }
  // the soft lease dance (spec bro-r8y77 §C phase 2): an interactive
  // claim must be VISIBLE to the fleet spawn path (which skips leased
  // beads), and a claim over somebody else's live lease warns — never
  // blocks. Soft means soft: every lease step is best-effort, a store
  // failure silently degrades to the pre-lease behavior because the
  // human's checkout is never lease-gated.
  const leases = softLeaseStore(root);
  const leaseWarning = leaseCollision(leases, slug);
  try {
    store.claim(slug);
  } catch {
    return { refused: true };
  }
  acquireSoftLease(leases, root, slug);
  emitLifecycle(root, {
    kind: 'claim',
    bead: slug,
    from: 'open',
    to: 'in_progress',
    detail: { via: 'work' },
  });
  return { claimed: slug, ...(leaseWarning === undefined ? {} : { leaseWarning }) };
}

/** The store behind soft bead leases — the config-selected seam, or
 *  null when the project resolves none (config failure is advisory,
 *  never a claim blocker). */
function softLeaseStore(root: string): LeaseStore | null {
  try {
    return leaseStoreFor(root);
  } catch {
    return null;
  }
}

/** The collision half: a live lease held by a DIFFERENT rig or host or
 *  session is worth one warning line. Same-holder overlap is the human
 *  re-entering their own work — silent. */
function leaseCollision(store: LeaseStore | null, slug: string): string | undefined {
  if (store === null) {
    return undefined;
  }
  try {
    const lease = store.read(`bead/${slug}`);
    if (lease === undefined) {
      return undefined;
    }
    const self = softLeaseHolder();
    const own =
      lease.holder.host === self.host &&
      lease.holder.pid === self.pid &&
      lease.holder.sessionId === self.sessionId;
    if (own) {
      return undefined;
    }
    const who = `${lease.holder.rig}@${lease.holder.host}`;
    return `bead ${slug} is soft-leased by ${who} until ${lease.expiresAt} — proceeding anyway (soft lease, never a block)`;
  } catch {
    return undefined;
  }
}

/** The interactive holder identity. pid is the PARENT process: the
 *  CLI exits the moment the claim lands, so its own pid would make
 *  every lease instantly dead on the host that wrote it. The parent
 *  is the shell or agent host that invoked the claim — the closest
 *  liveness proxy an interactive session has. SOFT leases tolerate
 *  the approximation: worst case either way is a wrong warning,
 *  never a block. */
function softLeaseHolder(): LeaseHolder {
  return {
    host: hostname(),
    pid: process.ppid,
    rig: projectId(process.cwd()),
    ...(sessionIdFromEnv() === undefined ? {} : { sessionId: sessionIdFromEnv() }),
  };
}

/** The acquire half — after the claim landed, never before: a refused
 *  claim must not leak a lease. Best-effort throughout. */
function acquireSoftLease(store: LeaseStore | null, root: string, slug: string): void {
  if (store === null) {
    return;
  }
  try {
    const ttlMs = loadConfig(root).fleet.leases.workTtlMinutes * 60_000;
    store.acquire(`bead/${slug}`, softLeaseHolder(), ttlMs);
  } catch {
    // soft means soft — the claim stands either way
  }
}

/** Base ref for a new worktree's branch. `git worktree add` alone would
 *  fork at HEAD — that is accidental stacking whenever enter runs from
 *  a linked worktree. So the base is always explicit: --base wins
 *  outright; --stack (or stack.mode=auto) uses the current worktree's
 *  branch — the session's stack head; otherwise the main checkout's
 *  branch. Nothing to stack on (default branch / detached): auto falls
 *  back to main, an explicit --stack errors. */
export function resolveEnterBase(
  explicit: string | undefined,
  stack: boolean,
  auto: boolean,
  current: string | undefined,
  /** What the main checkout points at — branch name, or its commit sha
   *  when detached. Either way the default base, never ambient HEAD. */
  mainRef: string | undefined,
  /** The repo's default branch name — on a detached main `mainRef` is a
   *  sha, so `current === 'main'` would slip through the check above
   *  and let --stack treat the default branch as a stack head. */
  defaultRef?: string | undefined
): { base?: string; err?: string } {
  if (explicit !== undefined) {
    return { base: explicit };
  }
  if (!current || current === mainRef || current === defaultRef) {
    return stack
      ? {
          err: '--stack needs a checked-out work branch — detached HEAD and the default branch are not stack heads',
        }
      : { base: mainRef };
  }
  return stack || auto ? { base: current } : { base: mainRef };
}

/** `<common-git-dir>/bro/stack` — the stack edge dir, shared across every
 *  linked worktree. Null when git can't name the common dir. */
export function stackEdgeDir(): string | null {
  const res = gitTry(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const common = res.code === 0 ? res.out.trim() : '';
  return common ? join(common, 'bro', 'stack') : null;
}

/** `<common-git-dir>/bro/stack-<name>.lock` — the `stack push`
 *  serialization point, held across the plan→create window so two
 *  concurrent pushes can't read the same tip and both mint position n.
 *  Sibling of the edge dir, NOT inside it: readStackEdges maps every
 *  file in bro/stack/ to a branch edge, so a lockfile there would read
 *  as a bogus edge. Null when git can't name the common dir. */
export function stackPushLockPath(name: string): string | null {
  const dir = stackEdgeDir();
  return dir === null ? null : join(dirname(dir), `stack-${encodeURIComponent(name)}.lock`);
}

/** Stacked branches record their base so stack sync / cleanup can derive
 *  merge order bottom-up. The edge lives in the common git dir —
 *  visible from every linked worktree. One file per branch,
 *  create-only, advisory. */
export function recordStackEdge(branch: string, base: string): void {
  const dir = stackEdgeDir();
  if (!dir) {
    return;
  }
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, encodeURIComponent(branch)), `${base}\n`);
  } catch {
    // advisory record — a failed write must not break enter
  }
}

/** Every recorded edge, branch → base. Stale entries (dead branches) are
 *  the reader's call — the file is advisory, reconciliation lives in
 *  `bro stack list`/`sync`. */
export function readStackEdges(): Map<string, string> {
  const out = new Map<string, string>();
  const dir = stackEdgeDir();
  if (!dir) {
    return out;
  }
  try {
    for (const f of readdirSync(dir)) {
      const base = readFileSync(join(dir, f), 'utf8').trim();
      if (base !== '') {
        out.set(decodeURIComponent(f), base);
      }
    }
  } catch {
    // no edge dir yet, or unreadable — same answer: no edges
  }
  return out;
}

/** Stack sync retargets a member onto the default branch — the edge is
 *  absence, so a stale file must go or the member reads as still-stacked. */
export function removeStackEdge(branch: string): void {
  const dir = stackEdgeDir();
  if (!dir) {
    return;
  }
  try {
    rmSync(join(dir, encodeURIComponent(branch)), { force: true });
  } catch {
    // advisory — a failed remove must not break sync
  }
}

function stackMode(): 'auto' | 'manual' {
  try {
    const cfg = loadConfig(process.cwd(), { stack: stackSection }) as {
      stack?: { mode?: string };
    };
    return cfg.stack?.mode === 'auto' ? 'auto' : 'manual';
  } catch {
    return 'manual';
  }
}

// submodules are not populated by worktree add — a fresh tree without
// them builds stale or fails; init is best-effort (network may be down)
export function initSubmodules(path: string): void {
  if (!hasSubmodules(path)) {
    return;
  }
  const sub = gitTry(['-C', path, 'submodule', 'update', '--init', '--recursive']);
  console.log(
    sub.code === 0
      ? 'submodules initialized'
      : `warning: submodule init failed — ${sub.err || 'check .gitmodules'}`
  );
}

/** Everything that decides where the new branch forks from. */
function enterBase(argv: string[], main: WorktreeInfo): { base?: string } {
  const defaultRef = defaultBranchName();
  const defaultBase =
    defaultRef !== undefined &&
    gitTry(['rev-parse', '--verify', '--quiet', `origin/${defaultRef}`]).code === 0
      ? `origin/${defaultRef}`
      : defaultRef !== undefined
        ? defaultRef
        : 'main';
  const current = gitTry(['branch', '--show-current']).out.trim() || undefined;
  const { base, err } = resolveEnterBase(
    flag(argv, '--base'),
    argv.includes('--stack'),
    stackMode() === 'auto',
    current,
    defaultBase,
    defaultRef
  );
  if (err) {
    console.error(`error: ${err}`);
    runtimeFailure();
  }
  const warnAboutBase = [
    flag(argv, '--base') === undefined,
    !argv.includes('--stack'),
    current !== undefined,
    defaultRef !== undefined,
    current !== defaultRef,
    base === defaultBase,
  ].every(Boolean);
  if (warnAboutBase) {
    console.error(
      `warning: current checkout is on ${current}; using ${base} (the default branch) as the worktree base`
    );
  }
  return { base };
}

/** The default branch name regardless of the main checkout's attachment
 *  — a detached main reports `mainRef` as a sha, which must not make an
 *  explicit `--base main` record a stack edge an attached main wouldn't.
 *  Remote-agnostic: origin/HEAD is asked first, then any other remote's
 *  HEAD — a repo whose primary remote isn't 'origin' gets the same
 *  protection. */
export function defaultBranchName(): string | undefined {
  const remotes = ['origin', ...gitTry(['remote']).out.split('\n').filter(Boolean)];
  for (const r of new Set(remotes)) {
    const head = gitTry(['symbolic-ref', '--short', `refs/remotes/${r}/HEAD`]);
    if (head.code === 0) {
      return head.out.trim().replace(/^[^/]+\//, '');
    }
  }
  const shown = gitTry(['remote', 'show', 'origin']);
  const advertised = shown.out.match(/^\s*HEAD branch:\s*(\S+)/m)?.[1];
  const unusableAdvertised = [undefined, '', '(unknown)'];
  if (!unusableAdvertised.includes(advertised)) {
    return advertised;
  }
  const local = gitTry(['branch', '--format=%(refname:short)'])
    .out.split('\n')
    .map(s => s.trim())
    .find(branch => branch === 'main' || branch === 'master');
  if (local !== undefined) {
    return local;
  }
  return undefined;
}

export interface EnterWorktreeResult {
  path: string;
  branch: string;
  base?: string;
  /** base is a real local branch other than main — a stack edge was
   *  recorded for bottom-up merge order */
  stacked: boolean;
  claim: BeadClaimOutcome;
  /** the worktree vanished between `worktree add` and the claim stamp —
   *  a `bro drive` retire won the claim lock. Callers must abort rather
   *  than report the dead path as ready */
  gone?: boolean;
  /** the claim-lock wait expired on a live holder — a driver may still
   *  be mid-retire, so callers must abort rather than report ready */
  claimLockTimedOut?: boolean;
  /** set with claimLockTimedOut: the just-added tree was retired so a
   *  retry doesn't die on 'path already exists' (bro-0fiq). Absent/false
   *  means the tree is still there — occupied, or removal failed. */
  partialRemoved?: boolean;
}

export interface EnterWorktreeOpts {
  slug: string;
  branch: string;
  base?: string;
  main: WorktreeInfo;
  defaultRef?: string;
  allowExisting?: boolean;
  reusePath?: boolean;
  /** claim-stamp lock wait — tests bound it; production uses the
   *  default (the 20s shared-lock/claim-lock bound). */
  claimWaitMs?: number;
  /** throw on create failure instead of console.error + process.exit —
   *  library callers (the spawn transition) render errors themselves
   *  and a `bro serve` host must not die on a git error. */
  throws?: boolean;
  /** false = the caller owns the bead claim (spawn's claimStep lands it
   *  under the registry lock as the worker's, never the session's). */
  beadClaim?: boolean;
  /** the caller already holds the agents.json registry lock — the
   *  claim stamp skips its inner acquireAgentRegistryLock (nesting a
   *  file lock would deadlock). The in-tree claim lock still runs. */
  preLocked?: boolean;
}

export interface WorktreeCreateResult {
  path: string;
  branch: string;
  branchExists: boolean;
  /** The target dir already stood on the target branch — stack push's
   *  idempotent re-enter; no `worktree add` ran. */
  reused: boolean;
  /** base is a real local branch other than main — a stack edge was
   *  recorded for bottom-up merge order. Recorded HERE, not in
   *  finishWorktreeEnter, so a same-slug re-push entering under the push
   *  lock always observes the edge the first push minted. */
  stacked: boolean;
}

/** The create half of `enterWorktree` — split out so `stack push` holds
 *  its push lock across exactly the plan→create window and runs the
 *  slower post-add steps outside it. Adds the sibling worktree (or
 *  checks out an existing branch); `allowExisting` gates whether an
 *  already-existing target branch is checked out or refused;
 *  `reusePath` additionally lets an existing worktree dir be reused —
 *  only when it is checked out on the target branch AND is this repo's
 *  (same common git dir — an unrelated checkout that happens to sit on
 *  the same branch name is not this stack's member). */
export function createWorktree(opts: EnterWorktreeOpts): WorktreeCreateResult {
  const { slug, branch, base, main, defaultRef, allowExisting = true, reusePath = false } = opts;
  const fail = (msg: string): never => {
    if (opts.throws === true) {
      throw new Error(msg);
    }
    console.error(`error: ${msg}`);
    runtimeFailure();
  };
  const path = worktreePathFor(main.path, slug);
  const existing = existingTreeVerdict(path, branch, main.path, reusePath);
  if (existing === 'reused') {
    return { path, branch, branchExists: true, reused: true, stacked: false };
  }
  if (existing === 'present') {
    fail(`${path} already exists`);
  }
  // an existing branch under the target name means the slug names an
  // in-flight task — check it out rather than failing on -b. The
  // resolved default base is irrelevant here.
  const branchExists =
    gitTry(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).code === 0;
  if (branchExists && !allowExisting) {
    fail(`${branch} already exists`);
  }
  // a local base ahead of its upstream means the new tree inherits
  // commits no remote knows — another session's unpushed work rides
  // into this PR silently (bro-9cxhp). Warn, never block: stacking on
  // a local branch is sometimes exactly the intent.
  if (!branchExists && base !== undefined) {
    const up = gitTry(['rev-parse', '--abbrev-ref', `${base}@{upstream}`]);
    const upstream = up.out.trim();
    if (up.code === 0 && upstream !== '') {
      const ahead = gitTry(['rev-list', '--count', `${upstream}..${base}`]);
      const n = Number(ahead.out.trim());
      if (ahead.code === 0 && Number.isInteger(n) && n > 0) {
        console.error(
          `work: note — base ${base} is ${n} commit(s) ahead of ${upstream}; ` +
            'unpushed work rides into this worktree — push the base or pick another --base'
        );
      }
    }
  }
  const res = gitTry(worktreeAddArgs(path, branch, base, branchExists));
  if (res.code !== 0) {
    fail(`git worktree add failed — ${res.err}`);
  }
  // the mint is the hazard window — git may have planted the base's
  // tracking config on the new branch (bro-48j); clear it before anything
  // else reads the branch as pushable
  if (!branchExists) {
    clearInheritedUpstream(branch);
  }
  // a stack edge is only a real edge when the base is a local branch —
  // a raw commit-ish (--base abc123 / origin/main) yields no merge order.
  // The edge records HERE, right after the add: it is part of the
  // plan→create window — a re-push of the same slug holds the push lock
  // until it lands, and must observe the member as stacked.
  const stackBase = stackEdgeBase(base, main, defaultRef);
  if (stackBase !== undefined && !branchExists) {
    recordStackEdge(branch, stackBase);
  }
  return { path, branch, branchExists, reused: false, stacked: stackBase !== undefined };
}

/** An existing target dir re-enters only when reusePath AND it stands
 *  on the target branch AND it is this repo's (same common git dir —
 *  an unrelated checkout that happens to sit on the same branch name
 *  is not this stack's member); any other present dir fails. */
function existingTreeVerdict(
  path: string,
  branch: string,
  mainPath: string,
  reusePath: boolean
): 'reused' | 'present' | 'absent' {
  if (!existsSync(path)) {
    return 'absent';
  }
  return reusePath && checkoutMatches(path, branch, mainPath) ? 'reused' : 'present';
}

/** The reuse probes — current branch, then the shared common-dir
 *  comparison (an unresolvable common dir can never be the same repo). */
function checkoutMatches(path: string, branch: string, mainPath: string): boolean {
  if (gitTry(['-C', path, 'branch', '--show-current']).out.trim() !== branch) {
    return false;
  }
  const commonOf = (dir: string) =>
    gitTry(['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir']).out.trim();
  const common = commonOf(path);
  return common !== '' && common === commonOf(mainPath);
}

/** The `worktree add` argv — an existing branch checks out by name, a
 *  new one mints -b off the base. */
function worktreeAddArgs(
  path: string,
  branch: string,
  base: string | undefined,
  branchExists: boolean
): string[] {
  const args = ['worktree', 'add', path];
  if (branchExists) {
    return [...args, branch];
  }
  args.push('-b', branch);
  if (base) {
    args.push(base);
  }
  return args;
}

/** bro-48j — a fresh work branch must not inherit the base branch's
 *  tracking config. git auto-plants `branch.<branch>.remote`/`.merge`
 *  off the start point: a remote-tracking base (origin/main — the enter
 *  default since bro-k0kzv) under the stock autoSetupMerge=true, or a
 *  local base under inherit/always. With push.default=upstream a bare
 *  `git push` then follows that merge target and lands the work branch
 *  ONTO the base branch. A work branch has no remote life of its own
 *  until its first explicit `push -u`, so both keys go: the inherited
 *  base target is removed, and the push.default modes that require an
 *  upstream (upstream/simple without push.autoSetupRemote) then fail
 *  loudly with "no upstream branch" instead of silently targeting the
 *  base — current/matching follow their own branch-name rules and never
 *  inherit the base. Fresh mints only — an existing branch checked out
 *  by name may legitimately track its own remote ref. Best-effort, like
 *  the stack edge: a failed unset must not break enter, but the note
 *  must not claim a clear that did not land — a surviving merge target
 *  still routes upstream-mode pushes onto the base. */
function clearInheritedUpstream(branch: string): void {
  const merge = gitTry(['config', '--get', `branch.${branch}.merge`]);
  if (merge.code !== 0) {
    return;
  }
  if (merge.out.trim() === `refs/heads/${branch}`) {
    return; // tracks its own remote ref — a legit upstream, keep it
  }
  const cleared = gitTry(['config', '--unset', `branch.${branch}.merge`]);
  gitTry(['config', '--unset', `branch.${branch}.remote`]);
  if (cleared.code === 0) {
    console.error(
      `work: note — cleared inherited tracking for ${branch}; ` +
        'a bare push must not target the base branch — set its own upstream with git push -u REMOTE HEAD'
    );
    return;
  }
  console.error(
    `work: warning — could not clear inherited tracking for ${branch} (${cleared.err.trim()}); ` +
      'a bare push may still target the base branch — set its own upstream with git push -u REMOTE HEAD'
  );
}

/** The base ref when it records a real stack edge — a local branch
 *  other than the main checkout's own or the default ref; a raw
 *  commit-ish and missing branches yield no merge order. */
function stackEdgeBase(
  base: string | undefined,
  main: WorktreeInfo,
  defaultRef: string | undefined
): string | undefined {
  if (base === undefined) {
    return undefined;
  }
  if (base === (main.branch ?? main.head)) {
    return undefined;
  }
  if (base === defaultRef) {
    return undefined;
  }
  return gitTry(['rev-parse', '--verify', '--quiet', `refs/heads/${base}`]).code === 0
    ? base
    : undefined;
}

/** The post-add half of `enterWorktree` — claim marker, submodule init,
 *  bead claim. Safe outside the push lock: the branch AND its stack
 *  edge exist once createWorktree returns, so a racing push already
 *  sees the fully-minted position. */
export function finishWorktreeEnter(
  opts: EnterWorktreeOpts,
  created: WorktreeCreateResult
): EnterWorktreeResult {
  const { slug, branch, base } = opts;
  const { path } = created;
  const claimBeadFor = (): BeadClaimOutcome => (opts.beadClaim === false ? {} : claimBead(slug));
  const stamp = claimWorktree(path, slug, {
    waitMs: opts.claimWaitMs,
    preLocked: opts.preLocked,
  });
  if (stamp === 'gone') {
    // a driver retired the tree between the add and the stamp — claiming
    // the bead and reporting success would strand both on a dead path
    return { path, branch, stacked: false, claim: {}, gone: true };
  }
  if (stamp === 'lock-timeout') {
    // a fresh tree left behind dies the retry on 'path already exists'
    // (bro-0fiq) — retire it unless an agent provably moved in during
    // the lock wait (its registry entry pins this path as worktree);
    // evicting a live fixer is worse than leaving the dir. A reused
    // tree is never ours to remove. The check→remove runs under the
    // shared occupancy lock — without it a claimant could pin this path
    // after the check and lose its live tree to the remove. A holder
    // past the bound is itself a claimant mid-act → keep the tree.
    let partialRemoved = false;
    if (!created.reused) {
      try {
        const releaseOcc = acquireAgentRegistryLock(opts.main.path);
        try {
          // the registry pins agent occupants; the in-tree claim marker
          // pins a session that won a `work enter`/`stack push` stamp
          // during our wait — neither is visible in the other plane; a
          // non-agent process rooted in the tree (a serve, a watcher)
          // is visible only in /proc (bro-1usa8)
          const movedIn =
            Object.values(readAgentRegistry(opts.main.path)).some(
              e => typeof e.worktree === 'string' && resolve(e.worktree) === resolve(path)
            ) ||
            worktreeClaim(path) !== undefined ||
            worktreeHasLiveSession(path);
          partialRemoved =
            !movedIn &&
            gitTry(['-C', opts.main.path, 'worktree', 'remove', '--force', path]).code === 0;
        } finally {
          releaseOcc();
        }
      } catch {
        // occupancy lock contended past the bound — keep the tree
      }
    }
    return { path, branch, stacked: false, claim: {}, claimLockTimedOut: true, partialRemoved };
  }
  if (created.reused) {
    const edgeBase = readStackEdges().get(branch);
    emitLifecycle(opts.main.path, {
      kind: 'worktree',
      bead: slug,
      to: 'reused',
      detail: {
        via: 'work',
        worktree: path,
        branch,
        ...(edgeBase !== undefined ? { base: edgeBase, stacked: true } : {}),
      },
    });
    return { path, branch, base: edgeBase, stacked: edgeBase !== undefined, claim: claimBeadFor() };
  }
  initSubmodules(path);
  emitLifecycle(opts.main.path, {
    kind: 'worktree',
    bead: slug,
    to: 'created',
    detail: {
      via: 'work',
      worktree: path,
      branch,
      ...(base !== undefined ? { base } : {}),
      ...(created.stacked ? { stacked: true } : {}),
    },
  });
  return { path, branch, base, stacked: created.stacked, claim: claimBeadFor() };
}

/** The worktree-add core shared by `work enter` and `stack push` — the
 *  caller resolves branch/base; this adds the sibling worktree (or
 *  checks out an existing branch), inits submodules, claims a bead-named
 *  slug, and records the stack edge last so a failure mid-way never
 *  leaves a half-registered member. */
export function enterWorktree(opts: EnterWorktreeOpts): EnterWorktreeResult {
  return finishWorktreeEnter(opts, createWorktree(opts));
}

/** The enter-time identity alignment's one output line — warnings go to
 *  stderr, everything else to stdout (bro-16l). */
function printIdentityOutcome(line: string | undefined): void {
  if (line === undefined) {
    return;
  }
  if (line.startsWith('warning:')) {
    console.error(line);
    return;
  }
  console.log(line);
}

function cmdEnter(argv: string[]): void {
  const pos = positionals(argv, new Set(['--branch', '--base']));
  const slug = pos[0];
  if (!slug || !SLUG_RE.test(slug)) {
    console.error('error: enter needs a slug ([a-z0-9_.-], not starting with -)');
    usage();
  }
  const branch = flag(argv, '--branch') ?? `work/${slug}`;
  const main = mainWorktree();
  // the checkout enter runs in may hold another session's uncommitted
  // WIP — name its owner before git-mutating shared state (bro-bswx5)
  warnOccupiedDirtyCheckout(currentRoot());
  const defaultRef = defaultBranchName();
  const { base } = enterBase(argv, main);
  const branchExists =
    gitTry(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).code === 0;
  if (branchExists && (flag(argv, '--base') !== undefined || argv.includes('--stack'))) {
    console.error(
      `error: --base/--stack only apply when creating the branch; ${branch} already exists`
    );
    runtimeFailure();
  }
  const r = enterWorktree({ slug, branch, base, main, defaultRef });
  if (r.claimLockTimedOut) {
    console.error(
      `error: claim lock for ${r.path} timed out — ` +
        (r.partialRemoved === true
          ? 'removed the partial worktree; retry enter'
          : `worktree left at ${r.path} — inspect it before retrying`)
    );
    runtimeFailure();
  }
  if (r.gone) {
    console.error(`error: ${r.path} was retired before the claim could land — nothing to enter`);
    runtimeFailure();
  }
  console.log(`worktree ready: ${r.path}  (branch ${r.branch})
  cd ${r.path}
note: gitignored dirs (node_modules, dist) are not shared — install deps there`);
  if (r.stacked) {
    console.log(`stacked on ${base} — merge order runs bottom-up`);
  }
  // bro-16l — the first commit is the cheapest place to carry the right
  // identity; the alignment is best-effort and skips silently when the
  // remote does not classify
  printIdentityOutcome(alignWorktreeIdentity(r.path, 'origin'));
  if (r.claim.claimed) {
    console.log(`claimed bead ${r.claim.claimed} for this session`);
    if (r.claim.leaseWarning !== undefined) {
      console.error(`warning: ${r.claim.leaseWarning}`);
    }
  } else if (r.claim.refused) {
    console.error(`note: could not claim bead ${slug} — another actor may hold it`);
  }
}

/** A positional can be a path, a basename, or a bare slug. Resolving the
 *  current root must happen before removal — afterwards `rev-parse` can't
 *  run in the deleted cwd. */
function resolveLeaveTarget(
  all: WorktreeInfo[],
  main: WorktreeInfo,
  selector: string | undefined
): { target: WorktreeInfo; wasCurrent: boolean } {
  const cur = selector ? undefined : currentRoot();
  const target = selector
    ? all.find(
        w =>
          w.path === resolve(selector) ||
          basename(w.path) === selector ||
          w.path === worktreePathFor(main.path, selector)
      )
    : all.find(w => w.path === cur);
  if (!target) {
    const what = selector ? `matching "${selector}"` : 'at the current directory';
    console.error(`error: no worktree ${what}`);
    runtimeFailure();
  }
  if (target.path === main.path) {
    console.error('error: refusing to remove the main worktree');
    runtimeFailure();
  }
  return { target, wasCurrent: target.path === cur };
}

/** Pre-remove guards git can no longer provide once we stack --force for
 *  submodule trees: locked is explicit human intent (unlock first), and
 *  an on-disk tree that can't be verified clean is NOT clean. */
function assertRemovable(target: WorktreeInfo, force: boolean): void {
  if (target.locked !== undefined) {
    const why = target.locked ? ` (${target.locked})` : '';
    console.error(`error: ${target.path} is locked${why} — run \`git worktree unlock\` first`);
    runtimeFailure();
  }
  const dirty = dirtyCount(target.path);
  if (!force && (dirty > 0 || (dirty < 0 && existsSync(target.path)))) {
    const why = dirty > 0 ? 'has uncommitted changes' : 'could not be verified clean';
    console.error(`error: ${target.path} ${why} (use --force to override)`);
    runtimeFailure();
  }
}

function cmdLeave(argv: string[]): void {
  const pos = positionals(argv, new Set());
  const force = argv.includes('--force');
  const deleteBranch = argv.includes('--delete-branch');
  const all = parseWorktreePorcelain(git(['worktree', 'list', '--porcelain']));
  const main = all[0];
  if (!main) {
    console.error('bro work: not inside a git worktree');
    runtimeFailure();
  }
  const { target, wasCurrent } = resolveLeaveTarget(all, main, pos[0]);
  assertRemovable(target, force);
  // --force already overrode the dirty refusal — a live foreign marker
  // means the dirt is a session's WIP, so name the owner (bro-bswx5)
  warnOccupiedDirtyCheckout(target.path);
  const args = ['-C', main.path, 'worktree', 'remove', target.path];
  if (force) {
    args.push('--force');
  }
  // submodule config is shared across worktrees — deinit here would
  // unregister them for everyone. git's documented escape is a second
  // --force; safe to stack now that locked trees are refused above.
  if (hasSubmodules(target.path)) {
    args.push('--force');
  }
  const res = gitTry(args);
  if (res.code !== 0) {
    console.error(`error: git worktree remove failed — ${res.err} (use --force to override)`);
    runtimeFailure();
  }
  emitLifecycle(main.path, {
    kind: 'worktree',
    to: 'removed',
    detail: {
      via: 'work',
      worktree: target.path,
      ...(target.branch !== undefined ? { branch: target.branch } : {}),
      ...(force ? { force: true } : {}),
    },
  });
  const gone = wasCurrent ? ` — this directory is gone; cd ${main.path}` : '';
  console.log(`removed worktree ${target.path}${gone}`);
  if (deleteBranch && target.branch) {
    const del = gitTry(['-C', main.path, 'branch', '-d', target.branch]);
    console.log(
      del.code === 0
        ? `deleted branch ${target.branch}`
        : `kept branch ${target.branch} (${del.err || 'not merged'})`
    );
  }
}

export function stateOfWorktree(w: WorktreeInfo): string {
  if (w.locked !== undefined) {
    return 'LOCKED';
  }
  if (w.prunable) {
    return 'PRUNABLE';
  }
  const dirty = existsSync(w.path) ? dirtyCount(w.path) : -1;
  if (dirty < 0) {
    return 'gone';
  }
  return dirty === 0 ? 'clean' : `dirty(${dirty})`;
}

function refLabel(w: WorktreeInfo): string {
  if (w.branch) {
    return w.branch;
  }
  const head = w.head.slice(0, 8);
  return w.detached ? `detached@${head}` : head;
}

function cmdList(argv: string[]): void {
  const withSizes = argv.includes('--sizes');
  const all = parseWorktreePorcelain(git(['worktree', 'list', '--porcelain']));
  const main = all[0];
  for (const [i, w] of all.entries()) {
    const parts = [i === 0 ? 'main' : 'linked', w.path, refLabel(w), stateOfWorktree(w)];
    // the live in-tree claim — the 'claimed live work' read `bro status`
    // surfaces too (bro-0vj14); absent markers and stale ones print nothing
    const claim = worktreeClaim(w.path);
    if (claim !== undefined) {
      parts.push(claim === '' ? 'claimed' : `claim:${claim}`);
    }
    if (withSizes && existsSync(w.path)) {
      parts.push(diskUsage(w.path));
    }
    if (i === 0) {
      parts.push(`[${basename(main.path)}]`);
    }
    console.log(parts.join('  '));
  }
}

/** git's own stale-admin prune — missing-dir entries whose metadata
 *  alone is litter. A failed prune is fatal: the report would be fiction. */
function pruneStaleEntries(): void {
  const before = parseWorktreePorcelain(git(['worktree', 'list', '--porcelain']));
  const prunable = before.filter(w => w.prunable);
  const res = gitTry(['worktree', 'prune', '--verbose']);
  for (const line of res.out.split('\n').filter(Boolean)) {
    console.log(line);
  }
  if (res.code !== 0) {
    console.error(`error: git worktree prune failed — ${res.err}`);
    runtimeFailure();
  }
  if (prunable.length > 0) {
    const plural = prunable.length === 1 ? 'y' : 'ies';
    console.log(`pruned ${prunable.length} stale entr${plural}`);
  } else {
    console.log('nothing stale — all worktrees present on disk');
  }
}

/** tasks + review facades for the litter sweep — either may be absent.
 *  The sweep degrades on a missing review host (closed-bead + clean
 *  still reaps and branches fall back to git's own merged check); a
 *  missing task store means no verdict record, so nothing is provably
 *  done and the sweep is skipped outright. */
function litterFacades(root: string): {
  tasks?: TaskStore;
  rev?: { repo: string; facade: ReviewFacade };
} {
  // core loadConfig, not loadBroConfig: this file is imported by
  // plugins.ts for workConnector — importing back would TDZ-crash any
  // entry that evaluates work.ts first (unit tests do)
  const prefer = loadConfig(root).connectors;
  let tasks: TaskStore | undefined;
  try {
    tasks = facade('tasks', { dir: root }, { prefer });
  } catch (err) {
    console.error(
      `work prune --loop: no task store (${err instanceof Error ? err.message : err}) — bead state unverifiable`
    );
  }
  let rev: { repo: string; facade: ReviewFacade } | undefined;
  try {
    const f = reviewHost(root, prefer);
    rev = { repo: f.resolveRepo([]), facade: f };
  } catch {
    // no review host — the PR pass is skipped
  }
  return { tasks, rev };
}

/** The litter keep-plane's claims leg (bro-izpyk.10) — this project's
 *  live ledger claims, prefetched once for the sweep. Undefined on any
 *  failure: the marker/registry/plane verdicts still run — a dead
 *  claims store must not make the sweep trust dead sessions LESS, it
 *  just loses the union leg. Exported for the loop closeout's own
 *  in-process sweep — the same leg `work prune --loop` threads. */
export async function litterClaims(root: string): Promise<ClaimRow[] | undefined> {
  try {
    const project = sessionProject(root);
    return await facade('claims', { dir: root }, { prefer: loadConfig(root).connectors }).list(
      project === undefined ? {} : { project }
    );
  } catch {
    return undefined;
  }
}

/** The sweep's human report — released/repaired/reaped/deleted/kept
 *  lines, errors to stderr, and the count summary. */
function printLitterReport(rep: LitterReap, dry: boolean): void {
  for (const r of rep.released) {
    console.log(`  ${dry ? 'would release' : 'released'} claim ${r}`);
  }
  for (const g of rep.repaired) {
    console.log(`  ${dry ? 'would re-register' : 're-registered'} ${g}`);
  }
  for (const k of rep.killed) {
    console.log(`  ${dry ? 'would kill' : 'killed'} ${k}`);
  }
  for (const r of rep.reaped) {
    console.log(`  ${dry ? 'would reap' : 'reaped'} ${r}`);
  }
  for (const b of rep.branches) {
    console.log(`  ${dry ? 'would delete' : 'deleted'} branch ${b}`);
  }
  for (const k of rep.kept) {
    console.log(`  kept ${k}`);
  }
  for (const e of rep.errors) {
    console.error(`  error: ${e}`);
  }
  console.log(
    `  loop litter: ${rep.reaped.length} ${dry ? 'would be ' : ''}reaped, ${rep.kept.length} kept`
  );
}

async function cmdPrune(argv: string[]): Promise<void> {
  const pos = positionals(argv, new Set(), {
    boolFlags: new Set(['--loop', '--dry-run']),
    strict: true,
  });
  if (pos.length > 0) {
    usage();
  }
  pruneStaleEntries();
  // stale OS temp dirs ride the same prune — `drive`'s periodic
  // `work prune --loop` child is the sweeper's cadence (spec bro-d9znu).
  // quietKeeps: kept lines are the sweep's noise floor at pass cadence.
  // extraRoots: the per-worker `bro-tmp` dirs under the git dirs, where
  // the connector's TMPDIR pin moved this litter (spec bro-v96mp).
  cleanupTmpDirs(argv.includes('--dry-run'), {
    quietKeeps: true,
    extraRoots: workerTmpRoots(process.cwd()),
  });
  if (!argv.includes('--loop')) {
    return;
  }
  // the litter sweep — same predicate the loop audit reaps on: bead
  // closed (or a merged PR names the branch) + verifiably clean
  const dry = argv.includes('--dry-run');
  const main = mainWorktree();
  const { tasks, rev } = litterFacades(main.path);
  if (tasks === undefined) {
    return;
  }
  // the session-claims keep leg (bro-izpyk.10) — prefetched beside the
  // facades; a failed read just runs the sweep marker-only
  const sessionClaims = await litterClaims(main.path);
  // core loadConfig (see litterFacades) — the parked-cache knobs ride
  // the loop section
  const loop = loadConfig(main.path, { loop: loopSection }).loop as LoopConfig | undefined;
  printLitterReport(
    reapLoopLitter({
      root: main.path,
      tasks,
      rev,
      stackPrefix: 'stack/',
      dryRun: dry,
      parkedKeep: loop?.parkedKeep,
      parkedTtlDays: loop?.parkedTtlDays,
      sessionClaims,
    }),
    dry
  );
}

// --- merged-work retirement ---------------------------------------------------
//
// The guards for retiring local work the host says landed: a worktree
// only goes when verifiably clean, a branch only when its tip is provably
// inside the merged head. `act merge --cleanup`, `bro drive`'s post-merge
// retirement, and the loop-litter sweep all share them — `bro work` owns
// the worktree lifecycle (spec bro-dgp), so the primitives live here.

/** `tip` reachable from `oid` — only meaningful when the oid object is
 *  present locally (merged heads on deleted remote branches may not be). */
export function isAncestor(tip: string, oid: string): boolean {
  if (gitTry(['cat-file', '-e', oid]).code !== 0) {
    return false;
  }
  return gitTry(['merge-base', '--is-ancestor', tip, oid]).code === 0;
}

/** Test-only process-table override for fixture isolation. Production
 *  callers omit it and scan the host table; a test can point at an empty
 *  fixture root so an external editor/watch process inspecting the
 *  fixture cannot veto the behavior under test. */
export interface ProcRootOverride {
  procDir?: string;
}

/** Every live-occupant veto for a merged worktree, reported at the
 *  point of refusal. A process rooted in the tree — cwd inside it, or
 *  argv executing its files (a `node <wt>/dist serve` runs deleted code
 *  after removal; bro-1usa8's zombie serve) — and a hook/registry claim
 *  both outrank the merge verdict on the PR: it says nothing about what
 *  the worktree is still HOSTING. */
function worktreeOccupied(root: string, main: WorktreeInfo, probe: ProcRootOverride): boolean {
  const rooted = processesRootedIn(root, probe.procDir);
  if (rooted.length > 0) {
    const who = rooted.map(h => `${h.pid} (${h.cmd.slice(0, 80)})`).join(', ');
    console.error(`cleanup: ${root} hosts live process(es): ${who} — worktree kept`);
    return true;
  }
  if (worktreeHasLiveSession(root, probe.procDir)) {
    console.error(`cleanup: ${root} is a live session's worktree — worktree kept`);
    return true;
  }
  // a registry-pinned agent occupant whose process runs OUTSIDE the
  // tree (a herdr/tmux pane keeps its own cwd) is invisible to /proc —
  // the registry is the only witness (bro-giznr). The row is a claim,
  // not proof of life: fuse it with the same pid/pidStart/.exit/handle
  // evidence the litter sweep reads, or a dead worker vetoes forever.
  const registryPath = agentRegistryPath(main.path);
  if (registryPath === null) {
    console.error(`cleanup: agent registry path unverifiable — worktree kept`);
    return true;
  }
  let registry: Record<string, AgentRegistryEntry>;
  try {
    registry = readAgentRegistryFile(registryPath);
  } catch {
    console.error(`cleanup: agent registry unreadable — worktree kept`);
    return true;
  }
  const agentsHome = join(dirname(registryPath), 'agents');
  const occupants = Object.entries(registry).filter(
    ([, e]) =>
      typeof e.worktree === 'string' &&
      resolve(e.worktree) === resolve(root) &&
      registryEntryHoldsClaim(agentsHome, e)
  );
  if (occupants.length > 0) {
    const who = occupants.map(([, e]) => e.agentId).join(', ');
    console.error(`cleanup: ${root} hosts registry agent(s): ${who} — worktree kept`);
    return true;
  }
  return false;
}

/** A detached worktree holds no branch ref — its commits survive removal
 *  only while some ref reaches them; an unreachable tip would be orphaned
 *  the moment the tree is deleted. Exported for tests — the invariant it
 *  pins: a tip that cannot be attributed at decision time keeps the tree
 *  (fail-closed, never fail-open). */
export function detachedHeadUnreachable(root: string, here: WorktreeInfo): boolean {
  if (!here.detached) {
    return false; // a branch-co-checked-out tree keeps its commits via the branch ref
  }
  const head = gitTry(['-C', root, 'rev-parse', 'HEAD']);
  if (head.code !== 0) {
    // no verified tip — a stale listing snapshot must not stand in for it:
    // the real HEAD may have moved to a commit the snapshot cannot see
    return true;
  }
  return (
    gitTry([
      '-C',
      root,
      'for-each-ref',
      '--format=%(refname)',
      '--contains',
      head.out.trim(),
    ]).out.trim() === ''
  );
}

/** The keep-verdict with the detail the real run's keep message carries —
 *  `err` is git's own stderr when the cleanliness probe itself failed;
 *  the dry-run plan travels on the bare reason string (below). */
interface WorktreeKeepVerdict {
  reason: string;
  err?: string;
}

function worktreeKeepVerdict(
  root: string,
  here: WorktreeInfo,
  main: WorktreeInfo,
  probe: ProcRootOverride = {}
): WorktreeKeepVerdict | undefined {
  if (here.locked !== undefined) {
    return { reason: here.locked === '' ? 'locked' : `locked (${here.locked})` };
  }
  if (worktreeOccupied(root, main, probe)) {
    return { reason: 'occupied' };
  }
  const status = gitTry([
    '-c',
    'status.showUntrackedFiles=all',
    '-C',
    root,
    'status',
    '--porcelain',
  ]);
  if (status.code !== 0) {
    return { reason: 'unverifiable', err: status.err };
  }
  const dirty = status.out.split('\n').filter(Boolean).length;
  if (dirty > 0) {
    return { reason: `dirty(${dirty})` };
  }
  if (detachedHeadUnreachable(root, here)) {
    return { reason: 'detached-unreachable' };
  }
  return undefined;
}

/** The ONE keep-guard verdict for a merged worktree — the dry-run plan
 *  and the real removal decide from this same predicate, so a plan is a
 *  projection of the run's decisions (bro-dnu: the old dry-run consulted
 *  none of these guards and advertised removals a real run refused).
 *  Returns undefined when the tree may retire, else the reason it is
 *  kept: `locked`, `occupied`, `dirty(<n>)`, `unverifiable`,
 *  `detached-unreachable`. Exported for tests — the invariant it pins: a
 *  dry run consults the same guard set a real removal runs, never a
 *  weaker one. */
export function worktreeKeepReason(
  root: string,
  here: WorktreeInfo,
  main: WorktreeInfo,
  probe: ProcRootOverride = {}
): string | undefined {
  return worktreeKeepVerdict(root, here, main, probe)?.reason;
}

/** The real run's keep message per reason — the dry-run plan prints its
 *  own `would keep` line; the removal's stderr carries the operator
 *  detail (the lock remedy, the cleanliness probe's git stderr). */
function logWorktreeKeep(root: string, here: WorktreeInfo, verdict: WorktreeKeepVerdict): void {
  const reason = verdict.reason;
  if (reason.startsWith('locked')) {
    const why = here.locked ? ` (${here.locked})` : '';
    console.error(
      `cleanup: ${root} is locked${why} — worktree kept; unlock with \`git worktree unlock\``
    );
  } else if (reason.startsWith('dirty(')) {
    console.error(`cleanup: ${root} has uncommitted changes — worktree kept`);
  } else if (reason === 'unverifiable') {
    console.error(
      `cleanup: cannot verify ${root} is clean${verdict.err ? ` (${verdict.err})` : ''} — worktree kept`
    );
  } else if (reason === 'detached-unreachable') {
    console.error(`cleanup: ${root}'s detached HEAD is unreachable from any ref — worktree kept`);
  }
  // 'occupied': worktreeOccupied already printed the live detail
}

/** Remove the linked worktree the merged branch was checked out in,
 *  via the main checkout. Returns false when the tree must be kept —
 *  locked (explicit human intent; `work leave` holds the same line even
 *  under --force), dirty/unverifiable, or the removal itself failed.
 *  `worktree remove` refuses trees with ANY extra files (even ignored
 *  ones like node_modules), so a clean porcelain status — no tracked
 *  modifications, no untracked files — is the guard for --force being
 *  safe: only ignored debris remains. The check is config-independent
 *  (`-c status.showUntrackedFiles=all` overrides a user config that
 *  would hide untracked files) and fail-closed. */
export function removeMergedWorktree(
  root: string,
  here: WorktreeInfo,
  main: WorktreeInfo,
  probe: ProcRootOverride = {}
): boolean {
  const verdict = worktreeKeepVerdict(root, here, main, probe);
  if (verdict !== undefined) {
    logWorktreeKeep(root, here, verdict);
    return false;
  }
  // deletion-time revalidation: a concurrent respawn can publish a live
  // claim AFTER the first occupancy verdict but before removal — re-read
  // the evidence at the last possible moment so the window shrinks to the
  // remove syscall itself. The double scan is cheap; the alternative is a
  // deleted checkout under a starting worker. Full fencing against a claim
  // landing DURING the syscall needs registry write locking — beyond a
  // bugfix bead's scope.
  if (worktreeOccupied(root, main, probe)) {
    return false;
  }
  return executeMergedRemoval(root, here, main);
}

/** The removal proper, once every guard has passed — initialized
 *  submodules need a second --force to override. */
function executeMergedRemoval(root: string, here: WorktreeInfo, main: WorktreeInfo): boolean {
  const force = hasSubmodules(root) ? ['--force', '--force'] : ['--force'];
  const res = gitTry(['-C', main.path, 'worktree', 'remove', ...force, root]);
  if (res.code !== 0) {
    console.error(`cleanup: worktree ${root} not removed (${res.err})`);
    return false;
  }
  process.chdir(main.path); // cwd is gone — git ops below need a live dir
  emitLifecycle(main.path, {
    kind: 'worktree',
    to: 'removed',
    detail: {
      via: 'cleanup',
      worktree: root,
      ...(here.branch !== undefined ? { branch: here.branch } : {}),
      reason: 'merged',
    },
  });
  console.log(`cleanup: removed worktree ${root}`);
  console.log(`cleanup: cd ${main.path}`);
  return true;
}

/** Best-effort local-side branch retire after a merge — deletes only
 *  when the local tip IS the merged head (or its ancestor): a same-named
 *  branch with extra commits is kept. `update-ref -d <ref> <tip>` is a
 *  compare-and-delete — commits landing between the check and the delete
 *  can't be silently dropped. */
export function deleteMergedLocalBranch(headRef: string, headSha: string): void {
  // a prunable entry (directory already gone) still lists its branch —
  // it must not count as checked out or the branch is never deleted
  const checkedOut = parseWorktreePorcelain(gitTry(['worktree', 'list', '--porcelain']).out).some(
    w => w.branch === headRef && w.prunable === undefined && existsSync(w.path)
  );
  if (checkedOut) {
    console.error(`cleanup: ${headRef} is checked out — delete it after switching`);
    return;
  }
  const tipRes = gitTry(['rev-parse', '--verify', `refs/heads/${headRef}`]);
  if (tipRes.code !== 0) {
    return; // no local branch — nothing to do
  }
  const tip = tipRes.out.trim();
  if (tip !== headSha && !isAncestor(tip, headSha)) {
    console.error(`cleanup: ${headRef} has commits beyond the merged head — kept`);
    return;
  }
  const res = gitTry(['update-ref', '-d', `refs/heads/${headRef}`, tip]);
  if (res.code === 0) {
    console.log(`cleanup: deleted local branch ${headRef}`);
  } else if (/checked out/i.test(res.err)) {
    console.error(`cleanup: ${headRef} is checked out — delete it after switching`);
  } else if (/cannot lock ref/i.test(res.err)) {
    console.error(`cleanup: ${headRef} moved past the verified tip — kept`);
  } else {
    console.error(`cleanup: local branch ${headRef} not deleted (${res.err})`);
  }
}

/** A non-merged cleanup path may delete a branch only when its final tree is
 * identical to origin/main.  This is deliberately fail-closed: a missing
 * base or branch tip is not evidence that unpublished work is disposable. */
export function branchHasEmptyDiff(root: string, branch: string): boolean {
  const base = gitTry(['-C', root, 'rev-parse', '--verify', 'origin/main']);
  const tip = gitTry(['-C', root, 'rev-parse', '--verify', `refs/heads/${branch}`]);
  if (base.code !== 0 || tip.code !== 0) {
    return false;
  }
  return gitTry(['-C', root, 'diff', '--quiet', base.out.trim(), tip.out.trim()]).code === 0;
}

// --- litter sweep ---------------------------------------------------------------
//
// Litter worktrees are disposable by design: the bead's status is the
// verdict record (closed = landed or verdict-closed), the worktree just
// the scratch dir it happened in. A completed loop used to audit its
// tails without removing them — orphaned bro--bro-* dirs accumulated,
// and the same tails on work//feat//fix//devin/ branches and detached
// HEADs were invisible to the prefix-scoped candidate filter
// (bro-imvu3). The sweep reaps what is provably done and keeps
// everything else: a dirty tree, a live claimant, an open PR, or an
// unverifiable bead all read as "unmerged work" — litter a human must
// triage by hand.

export interface LitterReap {
  /** worktrees removed — '<path> [<branch>]' ('(detached)' when no
   *  branch attributed; 'would' list under dryRun) */
  reaped: string[];
  /** branches deleted ('would' list under dryRun) */
  branches: string[];
  /** bead claims released — '<id> (<why>)' ('would' list under dryRun) */
  released: string[];
  /** ghost dirs re-registered as worktrees ('would' list under dryRun) */
  repaired: string[];
  /** stale nx daemons signalled — 'nx daemon pid <n> (<worktree>)'
   *  ('would' list under dryRun) */
  killed: string[];
  /** candidates kept — '<path|branch> (<why>)' */
  kept: string[];
  errors: string[];
}

export interface LitterReapOpts {
  /** repo anchor — any worktree of the repo works; every git op pins -C */
  root: string;
  /** the verdict store — loopSlug(id) maps a litter branch onto a row */
  tasks: TaskStore;
  /** review-host evidence — an open PR vetoes, a merged head pins the
   *  branch delete (squash merges make git's own --merged blind).
   *  Undefined skips the pass: closed-bead + clean still reaps and
   *  branches fall back to `branch -d`. */
  rev?: { repo: string; facade: ReviewFacade };
  /** the stack namespace counted as litter — 'stack/' sweeps every
   *  stack's members, 'stack/<name>/' scopes to one run's chain;
   *  undefined = no stack members (loop/* and the label namespaces
   *  sweep either way) */
  stackPrefix?: string;
  /** parked resume-cache cap — newest N clean open-bead trees survive,
   *  extras reap; 0/undefined = uncapped (spec bro-ho09d) */
  parkedKeep?: number;
  /** parked trees idle past this many days reap regardless of the cap;
   *  0/undefined = no age bound */
  parkedTtlDays?: number;
  /** bead ids the caller vouches for — `bro loop` passes the claims it
   *  deliberately parked THIS run (a park is intent, not an orphan):
   *  they skip claim release but their trees still pool. A later sweep
   *  judges them fresh — the loop that parked them is gone by then. */
  keepClaims?: ReadonlySet<string>;
  /** forwarded to reapStaleNxDaemons — 0 means signal-and-go (the
   *  daemon tick: never block the event loop, next sweep reaps);
   *  undefined = the interactive same-pass bound */
  nxKillWaitMs?: number;
  /** This project's live ledger claims, prefetched by the caller
   *  (bro-izpyk.10) — the `sessionOwner` keep-plane unions them with
   *  the .work/.task marker details. Undefined/absent = marker-only,
   *  the pre-migration read. */
  sessionClaims?: ClaimRow[];
  dryRun?: boolean;
  now?: number;
  /** Optional two-observation grace for the fleet worktree reaper. When
   * supplied, the first eligible observation is stamped and kept. */
  graceMs?: number;
  /** Fleet reaping keeps branch refs; callers may opt into that policy
   * without changing the historical loop-litter cleanup contract. */
  keepBranches?: boolean;
  /** Push a non-empty committed tree to origin before removing its checkout. */
  backupNonEmptyDiff?: boolean;
}

/** Branch prefixes whose tail is a human/agent label, not a
 *  deterministic bead slug — `bro work enter` trees, drive fixers, and
 *  ad-hoc heads all land here (bro-imvu3). The bead verdict resolves
 *  them through beadForHead's prefix match plus the store-prefix short
 *  form; a merged PR's headRef is the land proof either way. */
const LITTER_LABEL_PREFIXES = ['work/', 'feat/', 'fix/', 'devin/'] as const;

/** Litter branch → bead slug + namespace kind: 'loop/<slug>' verbatim;
 *  stack members carry '<n>-<slug>' — parseStackBranch validates the
 *  shape; label prefixes carry their tail with `label: true` (the tail
 *  names a bead only by matching, never by contract). */
function litterSlug(
  branch: string,
  stackPrefix?: string
): { slug: string; label: boolean } | undefined {
  if (branch.startsWith('loop/')) {
    return { slug: branch.slice('loop/'.length), label: false };
  }
  if (stackPrefix !== undefined && branch.startsWith(stackPrefix)) {
    const m = parseStackBranch(branch);
    return m === undefined ? undefined : { slug: m.slug, label: false };
  }
  for (const p of LITTER_LABEL_PREFIXES) {
    if (branch.startsWith(p)) {
      const tail = branch.slice(p.length);
      // a '/' tail is a nested ref name (`work/foo/bar`), never a bead
      // slug — loopSlug sanitizes '/' away, so no lookup rung can ever
      // resolve it; not litter-shaped, skip rather than report a
      // permanent 'no bead' keep every sweep
      return tail.includes('/') ? undefined : { slug: tail, label: true };
    }
  }
  return undefined;
}

/** Exported for the work-litter-owners.ts sibling — the sweep's own
 *  modules share the same candidate shape. */
export interface LitterCandidate {
  /** the live linked worktree the litter branch is checked out in —
   *  undefined for a bare branch */
  w?: WorktreeInfo;
  /** the litter branch — '' for a detached worktree no branch tip
   *  could be attributed to (PR evidence and branch retire skip it) */
  branch: string;
  slug: string;
  /** label-namespace tail (work/feat/fix/devin or a detached dir/claim
   *  slug) — bead lookup goes through litterBead's matching ladder,
   *  not the deterministic exact read alone */
  label?: boolean;
}

/** Everything one candidate's verdict and reap need that is not the
 *  candidate itself — shared state read once for the whole sweep.
 *  Exported for the work-litter-owners.ts sibling. */
export interface LitterCtx {
  opts: LitterReapOpts;
  rep: LitterReap;
  main: WorktreeInfo;
  bySlug: Map<string, TaskRow>;
  /** the store's id prefix ('bro', …) — label-namespace short slugs
   *  resolve through the '<prefix>-<slug>' bead-id form; undefined when
   *  the backend can't name one (that rung just skips) */
  prefix?: string;
  /** claim-liveness planes — who owns an in_progress bead's claim
   *  (spec bro-ho09d). Snapshotted once; the release re-reads the
   *  registry inside the lock so a respawn landing during the wait
   *  still wins. */
  claims: {
    /** loop run records — state already liveness-judged by
     *  collectLoopRuns (pid + pidStart) */
    runs: LoopRunView[];
    /** agents.json snapshot — undefined when unreadable, which fails
     *  CLOSED: an unknowable ownership plane answers "live" */
    registry: Record<string, AgentRegistryEntry> | undefined;
    /** `<common>/bro/agents` — .exit death-proof files live here */
    agentsHome: string | null;
    /** live .work/.task marker details — a session claiming the bead */
    sessionDetails: string[];
    /** live ledger claims on this project — the marker leg's
     *  cross-session twin (bro-izpyk.10); `bro work prune` prefetches
     *  `claims.list({project})` once, a failed read just costs the leg */
    sessionClaims: ClaimRow[];
    /** live act-wait markers — a gate-stack member's claim survives its
     *  worker's exit: the loop (or a rearmed wait) still services it.
     *  `bead`/`workdir` are the match keys (bro-ho09d) */
    watches: ListedWatch[];
  };
}

/** Exported for the work-litter-owners.ts sibling. */
export interface PrEvidence {
  /** false when the host lookup threw — the candidate stays, the PR
   *  state is unknowable */
  known: boolean;
  open: boolean;
  /** a merged PR's head — the land proof AND the pin the branch delete
   *  compares against */
  mergedSha?: string;
}

/** Admin debris + the worktree scan → worktree'd candidates. A failed
 *  list kills the sweep (the candidate set would be fiction); a failed
 *  prune only reports — the sweep still applies. Ghost dirs — siblings
 *  with no registration at all — are recovered BEFORE the candidate
 *  list so they re-enter through the normal verdicts. */
function litterCandidates(
  opts: LitterReapOpts,
  rep: LitterReap
): { main: WorktreeInfo; cands: LitterCandidate[] } | undefined {
  const pr = gitTry(['-C', opts.root, 'worktree', 'prune']);
  if (pr.code !== 0) {
    rep.errors.push(`worktree prune failed — ${pr.err || 'git error'}`);
  }
  const first = listWorktrees(opts.root, rep);
  if (first === undefined) {
    return undefined;
  }
  const main = first[0];
  if (main === undefined) {
    rep.errors.push('worktree list returned no main entry');
    return undefined;
  }
  recoverGhosts(opts, main, rep);
  // a recovered ghost is only visible to a fresh listing — re-read
  const all = listWorktrees(opts.root, rep);
  if (all === undefined) {
    return undefined;
  }
  const cands: LitterCandidate[] = [];
  const onTree = new Set<string>();
  // the main checkout's own branch is never bare litter — a fix/… or
  // feat/… main must not read as a worktree-less candidate
  if (main.branch !== undefined) {
    onTree.add(main.branch);
  }
  const sink: CandSink = { opts, rep, main, onTree, cands, tipIndex: lazyTipIndex(opts, rep) };
  for (const w of all.slice(1)) {
    opts.graceMs === undefined ? treeCand(w, sink) : fleetTreeCand(w, sink);
  }
  litterBranches(opts, rep, onTree, cands);
  return { main, cands };
}

/** Fleet cleanup is deliberately broader than loop litter: a completed bead
 * can leave a checkout on any branch name. The branch itself is retained by
 * the fleet policy, so this pass only needs to attribute the worktree. */
function fleetTreeCand(w: WorktreeInfo, sink: CandSink): void {
  if (w.prunable !== undefined || !existsSync(w.path)) {
    return;
  }
  const branch = w.branch;
  if (branch !== undefined) {
    sink.onTree.add(branch);
    sink.cands.push({
      w,
      branch,
      slug: branch.split('/').at(-1) ?? branch,
      label: true,
    });
    return;
  }
  if (w.detached === true) {
    detachedTreeCand(w, sink);
  }
}

/** `worktree list --porcelain`, parsed — undefined (and reported)
 *  when git can't answer; the candidate set would be fiction. */
function listWorktrees(root: string, rep: LitterReap): WorktreeInfo[] | undefined {
  const wt = gitTry(['-C', root, 'worktree', 'list', '--porcelain']);
  if (wt.code !== 0) {
    rep.errors.push(`worktree list failed — ${wt.err || 'git error'}`);
    return undefined;
  }
  return parseWorktreePorcelain(wt.out);
}

/** The detached-attribution index, read once and only when a detached
 *  tree actually exists — one for-each-ref per sweep, lazily. */
function lazyTipIndex(
  opts: LitterReapOpts,
  rep: LitterReap
): () => Map<string, string[]> | undefined {
  let tips: Map<string, string[]> | undefined;
  let read = false;
  return () => {
    if (!read) {
      read = true;
      tips = litterBranchTips(opts.root, opts.stackPrefix, rep);
    }
    return tips;
  };
}

/** Everything one worktree's litter classification reads or feeds —
 *  the shared sweep state plus the sink the candidates land in. */
interface CandSink {
  opts: LitterReapOpts;
  rep: LitterReap;
  main: WorktreeInfo;
  onTree: Set<string>;
  cands: LitterCandidate[];
  tipIndex: () => Map<string, string[]> | undefined;
}

/** One worktree → a litter candidate when it is litter-shaped:
 *  prunable/missing trees aren't entries, branched trees read by
 *  their branch, detached trees by tip attribution or the dir/claim
 *  slug. */
function treeCand(w: WorktreeInfo, sink: CandSink): void {
  if (w.prunable !== undefined || !existsSync(w.path)) {
    return;
  }
  if (w.branch !== undefined) {
    branchedTreeCand(w, w.branch, sink);
    return;
  }
  if (w.detached === true) {
    detachedTreeCand(w, sink);
  }
}

/** A branched tree is a candidate when its branch is litter-shaped —
 *  the branch also joins onTree so the bare-branch pass skips it. */
function branchedTreeCand(w: WorktreeInfo, branch: string, sink: CandSink): void {
  const s = litterSlug(branch, sink.opts.stackPrefix);
  if (s === undefined) {
    return;
  }
  sink.onTree.add(branch);
  sink.cands.push({ w, branch, slug: s.slug, label: s.label });
}

/** A detached tree's name: exactly one candidate-eligible branch
 *  sitting on this HEAD names the tree — PR evidence and branch retire
 *  ride it. Zero or several matches stay unattributed (branch ''):
 *  the dir/claim slug alone feeds the bead verdict. An unreadable
 *  index keeps every detached tree — attribution is off, so an open
 *  PR on the branch that WOULD have claimed this tip is invisible to
 *  the bead-only verdict; never a silent reap on a failed probe. */
function detachedTreeCand(w: WorktreeInfo, sink: CandSink): void {
  const tips = sink.tipIndex();
  if (tips === undefined) {
    sink.rep.kept.push(`${w.path} (tip index unavailable)`);
    return;
  }
  const atTip = tips.get(w.head) ?? [];
  if (atTip.length === 1 && attributedTreeCand(w, atTip[0], sink)) {
    return;
  }
  const slug = detachedLitterSlug(w, sink.main, sink.opts.now);
  if (slug === undefined) {
    return;
  }
  sink.cands.push({ w, branch: '', slug, label: true });
}

/** The tip's own branch names the tree when it is litter-shaped —
 *  false leaves the dir/claim slug verdict in play. */
function attributedTreeCand(w: WorktreeInfo, branch: string, sink: CandSink): boolean {
  const s = litterSlug(branch, sink.opts.stackPrefix);
  if (s === undefined) {
    return false;
  }
  sink.onTree.add(branch);
  sink.cands.push({ w, branch, slug: s.slug, label: s.label });
  return true;
}

/** Local branch tip → candidate-eligible branch names — the detached
 *  HEAD attribution index. Eligibility is the same litterSlug the
 *  candidate loop applies, so an attributed branch can never name a
 *  namespace the sweep wouldn't have swept anyway. Undefined when the
 *  ref listing fails — the error is reported and every detached tree
 *  keeps until attribution works again (fail closed). */
function litterBranchTips(
  root: string,
  stackPrefix: string | undefined,
  rep: LitterReap
): Map<string, string[]> | undefined {
  const res = gitTry([
    '-C',
    root,
    'for-each-ref',
    '--format=%(refname:short) %(objectname)',
    'refs/heads/',
  ]);
  if (res.code !== 0) {
    rep.errors.push(`branch tip index failed — ${res.err || 'git error'}`);
    return undefined;
  }
  const map = new Map<string, string[]>();
  for (const line of res.out.split('\n')) {
    const sp = line.indexOf(' ');
    if (sp <= 0) {
      continue;
    }
    const branch = line.slice(0, sp);
    if (litterSlug(branch, stackPrefix) === undefined) {
      continue;
    }
    const sha = line.slice(sp + 1).trim();
    const list = map.get(sha) ?? [];
    list.push(branch);
    map.set(sha, list);
  }
  return map;
}

/** A detached worktree's slug — the in-tree claim marker first (the
 *  enter-time record), then the `<main>--<slug>` sibling-dir
 *  convention. Undefined when neither names one: not litter-shaped,
 *  the tree is skipped rather than reported. */
function detachedLitterSlug(w: WorktreeInfo, main: WorktreeInfo, now?: number): string | undefined {
  const claim = worktreeClaim(w.path, now);
  if (claim !== undefined && claim !== '') {
    return claim;
  }
  const prefix = `${basename(main.path)}--`;
  const name = basename(w.path);
  return name.startsWith(prefix) && name.length > prefix.length
    ? name.slice(prefix.length)
    : undefined;
}

/** Ghost sibling dirs — `<main>--*` on disk but absent from `worktree
 *  list`, invisible to git's own prune (bro-ho09d). The sweep never
 *  guesses deletion: a `.git` file pointing into THIS repo's
 *  `worktrees/<name>` admin space is proof of origin — the admin dir is
 *  recreated (gitdir/commondir/HEAD bound to the branch the name
 *  implies) so the dir re-enters the sweep as a normal candidate.
 *  Everything else is kept and reported: a `.git` directory is a
 *  foreign clone, a pointer outside our admin space is foreign, a
 *  missing `.git` is only removal-safe when the dir is empty, and a
 *  ghost with no matching branch is human triage. */
function recoverGhosts(opts: LitterReapOpts, main: WorktreeInfo, rep: LitterReap): void {
  const reg = agentRegistryPath(opts.root);
  const common = reg === null ? null : dirname(dirname(reg));
  if (common === null) {
    return;
  }
  const adminBase = join(common, 'worktrees');
  const parent = dirname(main.path);
  const prefix = `${basename(main.path)}--`;
  const listed = new Set(
    parseWorktreePorcelain(gitTry(['-C', opts.root, 'worktree', 'list', '--porcelain']).out).map(
      w => resolve(w.path)
    )
  );
  let sibs: string[];
  try {
    sibs = readdirSync(parent);
  } catch {
    return;
  }
  for (const name of sibs) {
    if (!name.startsWith(prefix)) {
      continue;
    }
    const path = join(parent, name);
    if (listed.has(resolve(path))) {
      continue;
    }
    try {
      if (!statSync(path).isDirectory()) {
        continue;
      }
    } catch {
      continue;
    }
    recoverGhost(
      { root: opts.root, adminBase, dryRun: opts.dryRun === true, rep },
      { path, slug: name.slice(prefix.length) }
    );
  }
}

/** Bare litter branches — a worktree-less loop/* (or label-namespace
 *  work//feat//fix//devin/) is the same tail class. */
function litterBranches(
  opts: LitterReapOpts,
  rep: LitterReap,
  onTree: Set<string>,
  cands: LitterCandidate[]
): void {
  const sink: BranchSink = { onTree, cands };
  for (const pat of ['loop/', opts.stackPrefix, ...LITTER_LABEL_PREFIXES]) {
    if (pat !== undefined) {
      bareBranchesUnder(opts, rep, pat, sink);
    }
  }
}

/** The two collections a bare-branch sweep feeds — branches already
 *  on a tree (skipped) and the candidates it discovers. */
interface BranchSink {
  onTree: Set<string>;
  cands: LitterCandidate[];
}

/** One namespace's bare branches — worktree-less tails become
 *  candidates; a failed list only reports, the sweep still applies. */
function bareBranchesUnder(
  opts: LitterReapOpts,
  rep: LitterReap,
  pat: string,
  sink: BranchSink
): void {
  const bl = gitTry(['-C', opts.root, 'branch', '--list', `${pat}*`, '--format=%(refname:short)']);
  if (bl.code !== 0) {
    rep.errors.push(`branch list ${pat}* failed — ${bl.err || 'git error'}`);
    return;
  }
  for (const b of bl.out.split('\n').filter(s => s !== '' && !sink.onTree.has(s))) {
    const s = litterSlug(b, opts.stackPrefix);
    if (s !== undefined) {
      sink.cands.push({ branch: b, slug: s.slug, label: s.label });
    }
  }
}

/** slug → bead row over the whole store, closed rows included — the
 *  verdict record. An unreachable store leaves nothing provably done. */
function litterBeads(opts: LitterReapOpts, rep: LitterReap): Map<string, TaskRow> | undefined {
  try {
    return new Map(opts.tasks.list({ all: true }).map(r => [loopSlug(r.id), r]));
  } catch (err) {
    rep.errors.push(`bead list failed — ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

/** An open PR vetoes outright; a merged one is the land proof AND the
 *  head pin the branch delete compares against. A '' branch (unattributed
 *  detached HEAD) has nothing to ask about — known-clean absence, not a
 *  lookup failure. */
function litterPrEvidence(opts: LitterReapOpts, branch: string): PrEvidence {
  const ev: PrEvidence = { known: true, open: false };
  if (branch === '' || opts.rev === undefined) {
    return ev;
  }
  try {
    for (const pr of opts.rev.facade.prsForBranch(branch, 'all')) {
      const meta = opts.rev.facade.prMeta({ repo: opts.rev.repo, pr });
      if (meta.state === 'OPEN') {
        ev.open = true;
      } else if (meta.state === 'MERGED' && ev.mergedSha === undefined) {
        ev.mergedSha = meta.headSha;
      }
    }
  } catch {
    ev.known = false;
  }
  return ev;
}

/** Worktree-side keep reasons, called under the occupancy lock — the
 *  check and the removal must be one section or a claimant pinning the
 *  path after the check loses its live tree (bro-qry9, bro-0fiq). Only
 *  read after the candidate proved done and veto-free; undefined means
 *  the tree is safe to reap. */
function litterTreeVerdict(c: LitterCandidate, ctx: LitterCtx): string | undefined {
  const w = c.w;
  if (w === undefined) {
    return undefined;
  }
  if (w.locked !== undefined) {
    return w.locked === '' ? 'locked' : `locked (${w.locked})`;
  }
  const occupied = litterOccupants(ctx.opts.root);
  if (occupied === undefined) {
    return 'agent registry unreadable';
  }
  const occupant = occupied.get(resolve(w.path));
  if (occupant !== undefined) {
    return `agent ${occupant} live`;
  }
  if (worktreeClaim(w.path, ctx.opts.now) !== undefined) {
    return 'claimed';
  }
  // the ledger twin of that in-tree claim file (bro-izpyk.10): a live
  // `worktree:`/`branch:` lease on this tree or its branch is the same
  // keep, machine-wide — it survives the session rotating off the box
  const ledgerClaim = sessionClaimOn(ctx.claims.sessionClaims, c);
  if (ledgerClaim !== undefined) {
    return `session ${ledgerClaim.sid.slice(0, 8)} claims ${ledgerClaim.resource}`;
  }
  // the same cleanliness bar removeMergedWorktree enforces, read ahead
  // so kept candidates report a reason
  const st = gitTry(['-c', 'status.showUntrackedFiles=all', '-C', w.path, 'status', '--porcelain']);
  if (st.code !== 0) {
    return 'cleanliness unverifiable';
  }
  if (st.out.trim() !== '') {
    return 'dirty';
  }
  // '' branch = unattributed detached HEAD — the tree's own HEAD is the
  // commits' only ref, and `worktree remove` drops the admin dir that
  // holds it: commits no other ref reaches become gc fodder. The bead
  // verdict proved the WORK done, not that THIS tip landed anywhere —
  // keep unless some ref still holds it (attributed trees and branches
  // are covered by their own ref + the branch-retire guards)
  if (c.branch === '' && !detachedTipReachable(ctx.opts.root, w.path)) {
    return 'detached HEAD unreachable — no ref keeps its commits';
  }
  return undefined;
}

/** Does any ref still reach this tree's HEAD? An unattributed detached
 *  worktree's own HEAD is not a ref — once the worktree is removed,
 *  commits nothing else names are unreachable and gc fodder. Fail
 *  closed: an unverifiable probe keeps the tree. */
function detachedTipReachable(root: string, wtPath: string): boolean {
  const head = gitTry(['-C', wtPath, 'rev-parse', '--verify', 'HEAD']);
  if (head.code !== 0) {
    return false;
  }
  const refs = gitTry([
    '-C',
    root,
    'for-each-ref',
    '--contains',
    head.out.trim(),
    '--format=%(refname)',
  ]);
  return refs.code === 0 && refs.out.trim() !== '';
}

/** The evidence-plane keep reason — bead verdict + PR state. undefined
 *  means provably done (the bead closed — the loop's land/verdict
 *  record — or a merged PR names the branch; either proves the work
 *  left) and veto-free; the tree plane is judged separately, under the
 *  occupancy lock. */
function litterDoneVerdict(c: LitterCandidate, ctx: LitterCtx, pr: PrEvidence): string | undefined {
  const bead = litterBead(ctx, c);
  if (bead?.status !== 'closed' && pr.mergedSha === undefined) {
    return bead === undefined ? 'no bead — unverifiable' : `bead ${bead.status ?? 'open'}`;
  }
  if (!pr.known) {
    return 'PR lookup failed';
  }
  if (pr.open) {
    return 'open PR — unmerged';
  }
  return undefined;
}

/** Branch-side retire — a removed/absent worktree frees the branch, so
 *  reaching this code means it is never checked out. A merged PR's head
 *  pins the delete (a squash merge makes git's own --merged blind; only
 *  the host knows the landing). A closed-bead verdict with no merged PR
 *  in reach falls back to git's own merged check: `branch -d` refuses a
 *  tip holding commits past the checked-out base — unlanded work keeps
 *  its branch, whatever the bead says. */
function retireLitterBranch(c: LitterCandidate, ctx: LitterCtx, pr: PrEvidence): void {
  const { opts, rep } = ctx;
  // '' = unattributed detached HEAD — there is no branch to retire
  if (c.branch === '') {
    return;
  }
  if (opts.dryRun === true) {
    rep.branches.push(c.branch);
    return;
  }
  if (pr.mergedSha === undefined) {
    if (!branchHasEmptyDiff(opts.root, c.branch)) {
      rep.kept.push(`${c.branch} (unpublished commits)`);
      return;
    }
    const del = gitTry(['-C', opts.root, 'branch', '-d', c.branch]);
    if (del.code === 0) {
      rep.branches.push(c.branch);
    } else {
      rep.kept.push(`${c.branch} (unpublished commits)`);
    }
    return;
  }
  deleteMergedLocalBranch(c.branch, pr.mergedSha);
  if (
    gitTry(['-C', opts.root, 'rev-parse', '--verify', '--quiet', `refs/heads/${c.branch}`]).code !==
    0
  ) {
    rep.branches.push(c.branch);
  } else {
    rep.kept.push(`${c.branch} (branch delete refused)`);
  }
}

// --- claim liveness + release (spec bro-ho09d) ----------------------------------
//
// A claim is only as real as its worker: `in_progress` with every
// ownership plane dead is an orphan — release the claim so the bead
// re-queues, then the tree flows through the same verdicts as any
// open-bead litter. Every plane fails CLOSED (unverifiable = live):
// releasing a live worker's claim is the worst outcome this code can
// produce.

/** One candidate: claim liveness first (an in_progress bead with a dead
 *  worker is an orphan — released, then judged as open-bead litter),
 *  then the evidence verdict, then — for a worktree'd branch — the
 *  tree guards and the removal as ONE locked section. The shared
 *  registry lock is the same one claimWorktree and finishWorktreeEnter
 *  hold across their claim→stamp / check→remove spans: without it a
 *  claimant or respawned fixer can pin the path after the check and
 *  lose its live tree to the removal (bro-qry9, bro-0fiq). A lock
 *  contended past the bound is itself a claimant mid-act → keep. A
 *  failed removal keeps the branch too — it is still checked out there. */
function reapCandidate(c: LitterCandidate, ctx: LitterCtx, parked: ParkedCand[]): void {
  const { opts, rep } = ctx;
  const pr = litterPrEvidence(opts, c.branch);
  const label = c.w?.path ?? c.branch;
  const bead = litterBead(ctx, c);
  const orphan = orphanClaimKeep(ctx, c, bead);
  if (orphan !== undefined) {
    rep.kept.push(`${label} (${orphan})`);
    return;
  }
  const done = litterDoneVerdict(c, ctx, pr);
  if (done !== undefined) {
    // open/non-terminal beads keep their tree only as resume cache —
    // they pool; every other keep reason is unconditional. A PR veto
    // (open or unreadable) never pools — the work is visibly in flight
    if (
      c.w !== undefined &&
      bead !== undefined &&
      bead.status !== 'closed' &&
      pr.known &&
      !pr.open
    ) {
      parked.push({ c, pr, done });
      return;
    }
    rep.kept.push(`${label} (${done})`);
    return;
  }
  if (c.w === undefined) {
    retireLitterBranch(c, ctx, pr);
    return;
  }
  // the branch retires only when the tree is gone (or, under dry-run,
  // would be): a kept tree keeps its branch — it is still checked out
  // there, and a dry-run 'would delete' line on a kept tree is a lie
  reapWorktreeCandidate(c, ctx, label, pr);
}

function reapWorktreeCandidate(
  c: LitterCandidate,
  ctx: LitterCtx,
  label: string,
  pr: PrEvidence
): void {
  if (!reapTreeUnderLock(c.w!, c, ctx, label)) {
    return;
  }
  if (ctx.opts.keepBranches !== true) {
    retireLitterBranch(c, ctx, pr);
  }
}

/** The orphan-claim leg: an in_progress bead whose every liveness
 *  plane is dead gets its claim released so it re-queues — the bead
 *  then reads open for the verdicts below. Returns the keep reason
 *  when the claim survives (a live owner, a contended lock), undefined
 *  when the bead is no live orphan — released, or never in_progress. */
function orphanClaimKeep(
  ctx: LitterCtx,
  c: LitterCandidate,
  bead: TaskRow | undefined
): string | undefined {
  if (bead?.status !== 'in_progress' || ctx.opts.keepClaims?.has(bead.id) === true) {
    return undefined;
  }
  const owner = releaseDeadClaim(ctx, c, bead);
  return owner === undefined ? undefined : `bead in_progress — ${owner}`;
}

/** The tree verdict + the removal as ONE locked section — the shared
 *  registry lock is the same one claimWorktree and finishWorktreeEnter
 *  hold across their claim→stamp / check→remove spans: without it a
 *  claimant or respawned fixer can pin the path after the check and
 *  lose its live tree to the removal (bro-qry9, bro-0fiq). A lock
 *  contended past the bound is itself a claimant mid-act → keep.
 *  Returns true only when the tree is gone (or, under dry-run, would
 *  be) — the caller retires the branch on that verdict alone: a kept
 *  tree keeps its branch, it is still checked out there, and an
 *  attributed branch on a kept detached tree is not the removal's to
 *  retire. */
function reapTreeUnderLock(
  w: WorktreeInfo,
  c: LitterCandidate,
  ctx: LitterCtx,
  label: string
): boolean {
  const { opts, rep, main } = ctx;
  let release: () => void;
  try {
    release = acquireAgentRegistryLock(main.path);
  } catch {
    rep.kept.push(`${label} (occupancy lock contended)`);
    return false;
  }
  try {
    return reapTreeLocked(w, c, ctx, label);
  } finally {
    release();
  }
}

function reapTreeLocked(
  w: WorktreeInfo,
  c: LitterCandidate,
  ctx: LitterCtx,
  label: string
): boolean {
  const { opts, rep, main } = ctx;
  const why = litterTreeVerdict(c, ctx);
  if (why !== undefined) {
    rep.kept.push(`${label} (${why})`);
    return false;
  }
  if (!fleetGraceSatisfied(c.w!.path, ctx.opts)) {
    rep.kept.push(`${label} (grace window)`);
    return false;
  }
  if (!backupFleetDiff(c, ctx, label)) {
    return false;
  }
  if (opts.dryRun !== true && !removeMergedWorktree(w.path, w, main)) {
    rep.errors.push(`worktree ${w.path} not removed`);
    return false;
  }
  rep.reaped.push(litterReapedLabel(c));
  return true;
}

function backupFleetDiff(c: LitterCandidate, ctx: LitterCtx, label: string): boolean {
  if (ctx.opts.backupNonEmptyDiff !== true || c.branch === '') {
    return true;
  }
  const diff = gitTry(['-C', c.w!.path, 'diff', '--quiet', 'origin/main...HEAD']);
  if (diff.code > 1) {
    ctx.rep.kept.push(`${label} (base diff unverifiable)`);
    return false;
  }
  if (diff.code !== 1) {
    return true;
  }
  const push = gitTry(['-C', c.w!.path, 'push', 'origin', `HEAD:${c.branch}`]);
  if (push.code === 0) {
    return true;
  }
  ctx.rep.errors.push(`worktree ${c.w!.path} backup push failed — ${push.err || 'git error'}`);
  return false;
}

/** Persist the first eligible observation in the shared git dir. A file in
 * the worktree would disappear with the checkout and could not provide the
 * second-sighting guarantee. Corrupt state is discarded conservatively. */
function fleetGraceSatisfied(path: string, opts: LitterReapOpts): boolean {
  if (opts.graceMs === undefined || opts.dryRun === true) {
    return true;
  }
  const common = gitCommonDir(opts.root);
  if (common === null) {
    return false;
  }
  const file = join(common, 'bro', 'worktree-reaper.json');
  let stamps: Record<string, number> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof parsed === 'object' && parsed !== null) {
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === 'number' && Number.isFinite(value)) {
          stamps[key] = value;
        }
      }
    }
  } catch {
    // Missing/corrupt state is equivalent to a first sighting.
  }
  const key = resolve(path);
  const now = opts.now ?? Date.now();
  const since = stamps[key];
  if (since === undefined) {
    stamps[key] = now;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(stamps)}\n`, 'utf8');
    return false;
  }
  if (now - since < opts.graceMs) {
    return false;
  }
  delete stamps[key];
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(stamps)}\n`, 'utf8');
  return true;
}

interface ParkedCand {
  c: LitterCandidate;
  pr: PrEvidence;
  /** the keep reason the candidate earned — reported for survivors */
  done: string;
}

/** The reaped-line label — '<path> [<branch>]', or '(detached)' when no
 *  branch could be attributed to the tree. */
function litterReapedLabel(c: LitterCandidate): string {
  return c.branch === '' ? `${c.w?.path ?? c.slug} (detached)` : `${c.w?.path} [${c.branch}]`;
}

/** The parked pool pass — open-bead trees kept only as a resume cache,
 *  bounded by `parkedKeep`/`parkedTtlDays` (spec bro-ho09d). Newest
 *  first; a dirty/locked/claimed/occupied tree keeps outright and never
 *  consumes a pool slot — it is data, not cache. Evictions keep the
 *  branch (cheap) via the same retire rule done litter uses. */
function reapParkedPool(parked: ParkedCand[], ctx: LitterCtx): void {
  const { opts } = ctx;
  if (parked.length === 0) {
    return;
  }
  const now = opts.now ?? Date.now();
  const keepN = opts.parkedKeep ?? 0;
  const ttlMs = (opts.parkedTtlDays ?? 0) * 24 * 60 * 60 * 1000;
  const scored = parked
    .map(p => ({ ...p, idle: worktreeIdleMs(p.c.w!.path, now) }))
    .sort((a, b) => a.idle - b.idle);
  let kept = 0;
  for (const { c, pr, done, idle } of scored) {
    kept += reapParkedCand({ c, pr, done, idle }, kept, keepN, ttlMs, ctx);
  }
}

/** One parked candidate's verdict under the registry lock — returns the
 *  pool-slot delta: 1 when the tree survives on cache merit (it counts
 *  against `parkedKeep`), 0 when it was reaped or kept outright. */
function reapParkedCand(
  p: ParkedCand & { idle: number },
  kept: number,
  keepN: number,
  ttlMs: number,
  ctx: LitterCtx
): number {
  const { opts, rep, main } = ctx;
  const { c, pr, done, idle } = p;
  const label = c.w!.path;
  let release: () => void;
  try {
    release = acquireAgentRegistryLock(main.path);
  } catch {
    rep.kept.push(`${label} (occupancy lock contended)`);
    return 0;
  }
  try {
    const held = litterTreeVerdict(c, ctx);
    if (held !== undefined) {
      rep.kept.push(`${label} (${held})`);
      return 0;
    }
    const overCap = keepN > 0 && kept >= keepN;
    const stale = ttlMs > 0 && idle > ttlMs;
    if (!overCap && !stale) {
      rep.kept.push(`${label} (${done})`);
      return 1;
    }
    if (opts.dryRun !== true && !removeMergedWorktree(c.w!.path, c.w!, main)) {
      rep.errors.push(`worktree ${c.w!.path} not removed`);
      return 0;
    }
    const verdict = stale ? 'idle past TTL' : `over cap ${keepN}`;
    rep.reaped.push(`${litterReapedLabel(c)} — parked pool ${verdict}`);
  } finally {
    release();
  }
  if (opts.keepBranches !== true) {
    retireLitterBranch(c, ctx, pr);
  }
  return 0;
}

export type { NxDaemonReapOpts } from './work-litter-nx.ts';
// The stale-nx-daemon reap moved to work-litter-nx.ts (bro-fnkj4
// wave-2c) — re-exported so importers keep their `./work.ts` path.
export { isNxDaemonCmd, reapStaleNxDaemons } from './work-litter-nx.ts';

export function reapLoopLitter(opts: LitterReapOpts): LitterReap {
  const rep: LitterReap = {
    reaped: [],
    branches: [],
    released: [],
    repaired: [],
    killed: [],
    kept: [],
    errors: [],
  };
  const found = litterCandidates(opts, rep);
  if (found === undefined) {
    return rep;
  }
  // stale nx daemons pin candidate trees on every /proc plane — kill
  // them before the claim and verdict scans read ghosts as occupants
  rep.killed.push(
    ...reapStaleNxDaemons(
      found.cands.flatMap(c => (c.w === undefined ? [] : [c.w.path])),
      { dryRun: opts.dryRun, waitMs: opts.nxKillWaitMs }
    )
  );
  const bySlug = litterBeads(opts, rep);
  if (bySlug === undefined) {
    return rep;
  }
  // the store's id prefix — label short slugs resolve through the
  // '<prefix>-<slug>' form; a probe failure stays fail-closed (that
  // rung just skips) but the store error belongs in the report —
  // short slugs left unresolved otherwise read as plain 'no bead'
  let prefix: string | undefined;
  try {
    prefix = opts.tasks.prefix();
  } catch (err) {
    rep.errors.push(
      `task store prefix probe failed — ${err instanceof Error ? err.message : String(err)}`
    );
    prefix = undefined;
  }
  // claim-liveness planes — snapshotted once for the sweep; the release
  // re-reads the registry inside the lock before writing
  const regPath = agentRegistryPath(opts.root);
  const hooks = hooksDirOf(opts.root);
  let registry: Record<string, AgentRegistryEntry> | undefined;
  try {
    registry = readAgentRegistry(opts.root);
  } catch {
    registry = undefined;
  }
  const ctx: LitterCtx = {
    opts,
    rep,
    main: found.main,
    bySlug,
    prefix,
    claims: {
      runs: collectLoopRuns(opts.root, opts.now ?? Date.now()),
      registry,
      agentsHome: regPath === null ? null : join(dirname(regPath), 'agents'),
      sessionDetails:
        hooks === null ? [] : liveWorkDetails(hooks, ['.work', '.task'], opts.now ?? Date.now()),
      sessionClaims: opts.sessionClaims ?? [],
      watches: listWatches(opts.root),
    },
  };
  const parked: ParkedCand[] = [];
  for (const c of found.cands) {
    reapCandidate(c, ctx, parked);
  }
  reapParkedPool(parked, ctx);
  releaseOrphanedRuns(found.cands, ctx);
  return rep;
}

/** Dead run records whose beads still read in_progress — litter may
 *  have been hand-cleaned already; the claim is still orphaned. A
 *  record's beadIds covers every clump member, not only the lead. */
function releaseOrphanedRuns(cands: LitterCandidate[], ctx: LitterCtx): void {
  const handled = new Set(cands.map(c => litterBead(ctx, c)?.id).filter(Boolean));
  for (const v of ctx.claims.runs) {
    if (v.state === 'dead') {
      releaseDeadRunBeads(ctx, v, handled);
    }
  }
}

/** One dead run record's bead ids — a record's beadIds covers every
 *  clump member, not only the lead. */
function releaseDeadRunBeads(
  ctx: LitterCtx,
  v: LoopRunView,
  handled: Set<string | undefined>
): void {
  const ids = [...new Set([v.beadId, ...(v.beadIds ?? [])])];
  for (const id of ids) {
    releaseRunBeadClaim(ctx, v, id, handled);
  }
}

/** One dead-record bead id → a claim release when the bead is still
 *  in_progress and nothing else claimed it this pass. */
function releaseRunBeadClaim(
  ctx: LitterCtx,
  v: LoopRunView,
  id: string,
  handled: Set<string | undefined>
): void {
  const bead = ctx.bySlug.get(loopSlug(id)) ?? ctx.bySlug.get(v.slug);
  if (bead === undefined || bead.status !== 'in_progress') {
    return;
  }
  if (handled.has(bead.id) || ctx.opts.keepClaims?.has(bead.id) === true) {
    return;
  }
  // the record's worktree still narrows the owner check — a live
  // process inside it (or a marker naming it) keeps the claim even
  // with the tree already hand-cleaned to a bare path
  releaseDeadClaim(
    ctx,
    {
      branch: '',
      slug: loopSlug(bead.id),
      w:
        v.worktree === undefined
          ? undefined
          : { path: v.worktree, head: '', bare: false, detached: false },
    },
    bead
  );
}

export function runWorkCommand(argv: string[]): void | Promise<void> {
  const [sub, ...rest] = argv;
  if (sub === '--help' || sub === '-h' || hasHelpFlag(rest)) {
    usage(0);
  }
  switch (sub) {
    case 'enter':
      return cmdEnter(rest);
    case 'leave':
      return cmdLeave(rest);
    case 'list':
      return cmdList(rest);
    case 'prune':
      return cmdPrune(rest);
    default:
      usage();
  }
}

/** Absolute git dir for cwd — used by hooks to tell linked worktrees from
 *  the primary checkout without re-parsing `worktree list`. */
export function gitDirOf(cwd: string): string | null {
  const res = gitTry(['-C', cwd, 'rev-parse', '--absolute-git-dir'], GIT_SYNC_PROBE_TIMEOUT_MS);
  if (res.code !== 0) {
    return null;
  }
  const dir = res.out.trim();
  return dir ? resolve(dir) : null;
}

/** The work connector — git worktrees as lifecycle state: a session in
 *  the primary checkout gets the parallel-friendly nudge, sibling
 *  worktrees surface under parallel work, and an armed session stopping
 *  inside a dirty linked worktree blocks until it's clean or left. */
export const workConnector: Connector = {
  name: 'work',
  hooks: () => ({
    sessionStart(ctx) {
      try {
        const gd = gitDirOf(ctx.dir);
        if (!gd || isLinkedGitDir(gd)) {
          return [];
        }
        return [
          'parallel-friendly: run work in a linked worktree — `bro work enter <slug>`; finish with `bro work leave`; `bro work list` shows siblings',
        ];
      } catch {
        return [];
      }
    },
    parallelWork(ctx) {
      try {
        const cur = gitTry(
          ['-C', ctx.dir, 'rev-parse', '--show-toplevel'],
          GIT_SYNC_PROBE_TIMEOUT_MS
        ).out.trim();
        // ctx.owner is the dispatched owner; undefined means the caller
        // never resolved one — resolve lazily. An explicit null stays
        // ownerless: no suppression, every claim reports as foreign
        const self = ctx.owner === undefined ? agentOwner() : ctx.owner;
        return parseWorktreePorcelain(
          gitTry(['-C', ctx.dir, 'worktree', 'list', '--porcelain'], GIT_SYNC_PROBE_TIMEOUT_MS).out
        )
          .slice(1)
          .filter(w => !w.prunable && w.path !== cur)
          .filter(w => {
            const claimOwner = worktreeClaimInfo(w.path)?.owner;
            return (
              self === null ||
              claimOwner == null ||
              claimOwner.pid !== self.pid ||
              claimOwner.start !== self.start
            );
          })
          .slice(0, 5)
          .map(w => `worktree ${basename(w.path)} [${w.branch ?? 'detached'}]`);
      } catch {
        return [];
      }
    },
    stopGate(ctx) {
      try {
        const gd = gitDirOf(ctx.dir);
        if (!gd || !isLinkedGitDir(gd)) {
          return [];
        }
        const res = gitTry(['-C', ctx.dir, 'status', '--porcelain'], GIT_SYNC_PROBE_TIMEOUT_MS);
        if (res.code !== 0) {
          return [
            {
              aspect: 'work',
              block:
                'bro: could not verify clean state in linked worktree (status timed out or failed) — ' +
                'commit/push the work or discard deliberately, then `bro work leave`',
              armedHint: 'bro: still inside a linked worktree — `bro work leave` when done',
            },
          ];
        }
        const dirty = res.out.split('\n').filter(Boolean).length;
        return [
          {
            aspect: 'work',
            block:
              dirty > 0
                ? `bro: linked worktree has ${dirty} uncommitted file(s) — ` +
                  'commit/push the work or discard deliberately, then `bro work leave`'
                : undefined,
            armedHint: 'bro: still inside a linked worktree — `bro work leave` when done',
          },
        ];
      } catch {
        return [];
      }
    },
  }),
  // mode gating (specs/bro-izpyk.2.md): worktree nudges and the dirty-
  // worktree stop gate are code-plane behavior — orchestrate descends
  // too; plan/review/observe stay passive.
  activeIn: {
    sessionStart: ['code', 'orchestrate'],
    parallelWork: ['code', 'orchestrate'],
    stopGate: ['code', 'orchestrate'],
  },
};
