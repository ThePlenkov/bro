/**
 * The primitive shell/file edges behind guard's archive-eligible probe
 * (bro-rzqz1) — git argv probes, the review-host read, the session
 * liveness count, and the journal mtime scan. Everything here is a thin
 * adapter over a subprocess or the filesystem; the probe's domain logic
 * (the leg ladder, the idle-floor verdict) lives in guard-probes.ts so
 * its code-health metrics stay enabled, while this module carries the
 * narrow Primitive Obsession / String Heavy Function Arguments waiver
 * the edge adapters genuinely need.
 */
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  loadConfigAsync,
  firstOpenPrForBranchAsync,
  gitTryAsync as gitTryAsyncCore,
  GIT_SYNC_PROBE_TIMEOUT_MS as PROBE_TIMEOUT_MS,
  gitCommonDirAsync as gitCommonDirAsyncCore,
  reviewHostAsync,
} from '@broject/core';
import { defaultArchiveSessions } from './commands/archive.ts';

/** The edge contract the archive-eligible probe fuses — every leg is
 *  fail-closed: undefined anywhere means unverifiable, never healthy. */
export interface ArchiveEligibleEdges {
  gitClean(cwd: string): boolean | undefined | Promise<boolean | undefined>;
  hasUnpushed(cwd: string, branch: string): boolean | undefined | Promise<boolean | undefined>;
  openPr(
    cwd: string,
    branch: string
  ): number | null | undefined | Promise<number | null | undefined>;
  branch(cwd: string): string | undefined | Promise<string | undefined>;
  /** Count of active sessions exactly bound to this worktree; undefined
   *  means liveness could not be verified and the probe must refuse. */
  activeSessions(cwd: string): number | undefined | Promise<number | undefined>;
  /** Epoch-ms mtimes of the worktree project's session journals —
   *  the idle clock. Undefined means the scan itself is unverifiable;
   *  an empty list is verified absence of journal activity. */
  journalMtimes(cwd: string): number[] | undefined | Promise<number[] | undefined>;
  now(): number;
}

async function gitProbe(args: string[]): Promise<string | undefined> {
  const r = await gitTryAsyncCore(args, PROBE_TIMEOUT_MS);
  return r.code === 0 ? r.out.trim() : undefined;
}

async function branchUpstream(cwd: string, branch: string): Promise<string | undefined> {
  return gitProbe([
    '-C',
    cwd,
    'rev-parse',
    '--abbrev-ref',
    '--symbolic-full-name',
    `${branch}@{u}`,
  ]);
}

async function asyncGitClean(cwd: string): Promise<boolean | undefined> {
  const out = await gitProbe(['-C', cwd, 'status', '--porcelain', '--untracked-files=all']);
  return out === undefined ? undefined : out === '';
}

async function asyncHasUnpushed(cwd: string, branch: string): Promise<boolean | undefined> {
  const head = await gitProbe(['-C', cwd, 'rev-parse', '--verify', branch]);
  if (head === undefined) return true;
  const upstream = await branchUpstream(cwd, branch);
  if (upstream === undefined || upstream === '') return true;
  const ahead = await gitProbe(['-C', cwd, 'rev-list', '--count', `${upstream}..${branch}`]);
  return ahead === undefined ? undefined : ahead !== '0';
}

/** Review-host probe edge — genuinely async end to end: config discovery
 *  rides the async layer scan, connector selection rides the async remote
 *  probe, and the host read uses the facade's async twin. A sync-only facade
 *  is unverifiable; wrapping its blocking method in a promise would only move
 *  the stall, not remove it. The probe runs quiet — guard probes ride the hook
 *  path, where facade ambiguity diagnostics are noise against the silent-plane
 *  contract. */
async function openPrAsync(cwd: string, branch: string): Promise<number | null | undefined> {
  const config = await loadConfigAsync(cwd);
  const host = await reviewHostAsync(cwd, config.connectors, { quiet: true }).catch(
    () => undefined
  );
  return firstOpenPrForBranchAsync(host, branch);
}

async function asyncBranch(cwd: string): Promise<string | undefined> {
  const branch = await gitProbe(['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD']);
  return branch === undefined || branch === 'HEAD' ? undefined : branch;
}

async function activeSessionsIn(cwd: string): Promise<number | undefined> {
  // error-as-value at the boundary — rejection is unverifiability, and
  // the probe fails closed on undefined; matches the gitProbe idiom
  const sessions = await defaultArchiveSessions(cwd).catch(() => undefined);
  if (sessions === undefined) return undefined;
  return sessions.filter(session => session.cwd === cwd && session.active).length;
}

/** One journal entry's mtime — a vanished file carries no activity
 *  evidence (the journal is append-only and concurrently written). */
async function journalMtime(dir: string, name: string): Promise<number | undefined> {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- joins the journal root with one readdir entry filtered to the .events.jsonl suffix
  const stats = await stat(join(dir, name)).catch(() => undefined);
  if (stats === undefined) return undefined;
  return stats.mtimeMs;
}

function isMissingPath(error: unknown): boolean {
  if (typeof error !== 'object') return false;
  if (error === null) return false;
  return (error as { code?: unknown }).code === 'ENOENT';
}

/** The newest-activity clock the minIdle floor reads. A missing journal
 *  root is verified absence; a repo/readdir failure is undefined and the
 *  caller fails closed rather than treating unverifiability as infinite idle. */
async function scanJournalMtimes(cwd: string): Promise<number[] | undefined> {
  const common = await gitCommonDirAsyncCore(cwd, PROBE_TIMEOUT_MS);
  if (common === null) return undefined;
  const dir = join(common, 'bro', 'agents');
  let names: string[];
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- dir is the git-common-derived bro/agents journal root, never caller input
    names = await readdir(dir);
  } catch (error) {
    if (isMissingPath(error)) return [];
    return undefined;
  }
  const mtimes = await Promise.all(
    names.filter(name => name.endsWith('.events.jsonl')).map(name => journalMtime(dir, name))
  );
  return mtimes.filter((mtime): mtime is number => mtime !== undefined);
}

/** Production edge implementations. One object is constructed once and
 *  shared by every leg; its subprocess/filesystem legs use the async probe
 *  twins so the guard sweep's parallelism and timeout are not defeated. */
export function defaultArchiveEligibleEdges(): ArchiveEligibleEdges {
  return {
    gitClean: asyncGitClean,
    hasUnpushed: asyncHasUnpushed,
    openPr: openPrAsync,
    branch: asyncBranch,
    activeSessions: activeSessionsIn,
    journalMtimes: scanJournalMtimes,
    now: () => Date.now(),
  };
}
