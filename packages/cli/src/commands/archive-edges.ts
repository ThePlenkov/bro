/**
 * The primitive shell/file edges behind `bro archive` — git argv probes,
 * the per-worktree review-host resolution, and the journal file reads
 * (bro-rzqz1). Everything here is a thin adapter over a subprocess or
 * the filesystem: strings in, primitives out. Domain logic (verdict
 * fusion, export planning, the prune ladder) lives in archive.ts so its
 * code-health metrics stay enabled; this module carries the narrow
 * Primitive Obsession / String Heavy Function Arguments waiver those
 * edge adapters genuinely need.
 */
import { readFile, stat as statAsync } from 'node:fs/promises';
import { resolve } from 'node:path';
import { eventsFile } from '@broject/acp-session';
import {
  GIT_SYNC_PROBE_TIMEOUT_MS,
  gitCommonDirAsync,
  gitTryAsync,
  firstOpenPrForBranchAsync,
  type MaybePromise,
  type ReviewFacade,
  reviewHostAsync,
} from '@broject/core';
import type { SessionJournalRow } from '@broject/session-store';
import { loadBroConfigAsync } from '../plugins-async.ts';
import type { ArchiveSession } from './archive.ts';

/** The git/review edges behind the verdict legs — `undefined` means
 *  UNVERIFIABLE, which every consumer must read as fail-closed. Branch is
 *  always the session-recorded branch, never whichever branch happens to be
 *  checked out now: mixing those identities would let a moved checkout
 *  launder the session branch's unpushed state. */
export interface ArchiveGitEdges {
  /** true — porcelain-empty worktree; false — dirty; undefined — unknown. */
  gitClean(cwd: string): MaybePromise<boolean | undefined>;
  /** false — everything on the session branch is pushed; true/undefined —
   *  unpushed or unverifiable (no upstream counts as unpushed). */
  hasUnpushed(cwd: string, branch: string): MaybePromise<boolean | undefined>;
  /** null — no open PR; number — the open PR; undefined — unverifiable. */
  openPr(cwd: string, branch: string): MaybePromise<number | null | undefined>;
  headSha(cwd: string, branch: string): MaybePromise<string | undefined>;
  baseSha(cwd: string, branch: string): MaybePromise<string | undefined>;
}

const gitOkAsync = async (args: string[]): Promise<string | undefined> => {
  const r = await gitTryAsync(args, GIT_SYNC_PROBE_TIMEOUT_MS);
  return r.code === 0 ? r.out.trim() : undefined;
};

const branchRef = (branch: string): string => `refs/heads/${branch}`;

async function upstreamRefAsync(cwd: string, branch: string): Promise<string | undefined> {
  return gitOkAsync(['-C', cwd, 'rev-parse', '--symbolic-full-name', `${branch}@{u}`]);
}

async function branchHeadAsync(cwd: string, branch: string): Promise<string | undefined> {
  return gitOkAsync(['-C', cwd, 'rev-parse', '--verify', `${branchRef(branch)}^{commit}`]);
}

/** Bounded per-cwd review-host resolution. The machine-wide ledger spans
 *  repositories, so the invoking directory's connector pin must never be
 *  applied to a foreign session; each exact worktree path resolves and
 *  caches its own config/auto-detection. The bounded LRU cap bounds connector
 *  fanout for pathological ledgers while keeping repeated session rows
 *  inside one worktree on one resolution. */
const ARCHIVE_REVIEW_HOST_CACHE_CAP = 16;

function archiveReviewHostResolver(): (cwd: string) => Promise<ReviewFacade> {
  const cache = new Map<string, Promise<ReviewFacade>>();
  return cwd => {
    const key = resolve(cwd);
    const hit = cache.get(key);
    if (hit !== undefined) {
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    if (cache.size >= ARCHIVE_REVIEW_HOST_CACHE_CAP) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    // config discovery rides the genuinely async twin (bro-olc46): the
    // sync loadBroConfig scan can block the event loop for the whole git
    // probe budget on a cold worktree cache, freezing every unrelated
    // probe in a machine-wide archive scan. The per-worktree connector
    // pin is unchanged — only the IO edge moved.
    const host = (async () => {
      const config = await loadBroConfigAsync(key);
      return reviewHostAsync(key, config.connectors);
    })();
    cache.set(key, host);
    // a rejected resolution is not a cacheable answer — without eviction
    // the rejection replays forever and one transient config/host failure
    // poisons every later probe for that worktree. The branch is observed
    // here so the eviction itself never raises an unhandled rejection;
    // callers still receive the original rejected promise.
    host.catch(() => {
      if (cache.get(key) === host) cache.delete(key);
    });
    return host;
  };
}

/** The production git/review edges — genuinely async probes bounded by
 *  the async git timeout. Review resolution is per session cwd; a failed
 *  host read is unverifiable, never "no PR", and a sync-only facade is
 *  unverifiable rather than wrapped in a promise at this boundary. */
export function defaultGitEdges(): ArchiveGitEdges {
  const hostFor = archiveReviewHostResolver();
  return {
    async gitClean(cwd) {
      const out = await gitOkAsync(['-C', cwd, 'status', '--porcelain', '--untracked-files=all']);
      return out === undefined ? undefined : out === '';
    },
    async hasUnpushed(cwd, branch) {
      if ((await branchHeadAsync(cwd, branch)) === undefined) return true;
      const upstream = await upstreamRefAsync(cwd, branch);
      if (upstream === undefined || upstream === '') return true;
      const ahead = await gitOkAsync([
        '-C',
        cwd,
        'rev-list',
        '--count',
        `${upstream}..${branchRef(branch)}`,
      ]);
      return ahead === undefined ? true : ahead !== '0';
    },
    async openPr(cwd, branch) {
      const host = await hostFor(cwd).catch(() => undefined);
      return firstOpenPrForBranchAsync(host, branch);
    },
    headSha(cwd, branch) {
      return branchHeadAsync(cwd, branch);
    },
    async baseSha(cwd, branch) {
      const upstream = await upstreamRefAsync(cwd, branch);
      if (upstream === undefined || upstream === '') return undefined;
      return gitOkAsync(['-C', cwd, 'merge-base', branchRef(branch), upstream]);
    },
  };
}

async function journalPath(session: ArchiveSession): Promise<string | undefined> {
  if (session.agentId === undefined) return undefined;
  if (session.cwd === null) return undefined;
  if (session.cwd === '') return undefined;
  const common = await gitCommonDirAsync(session.cwd, GIT_SYNC_PROBE_TIMEOUT_MS);
  if (common === null) return undefined;
  return eventsFile(common, session.agentId);
}

export interface RepoJournalScan {
  newest: number | undefined;
  unverifiable: boolean;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

async function readJournalRows(file: string): Promise<SessionJournalRow[] | undefined> {
  let text: string;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- file joins the git-common events dir with the encoded single-leaf journal name
    text = await readFile(file, 'utf8');
  } catch {
    return undefined;
  }
  const rows: SessionJournalRow[] = [];
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
    if (line.trim() === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Only an incomplete final line is tolerated: append-only concurrent
      // journals can expose that tail mid-write. Corruption with any newer
      // row behind it invalidates the whole read instead of dropping rows.
      if (lines.slice(index + 1).some(later => later.trim() !== '')) return undefined;
      break;
    }
    if (!isRecord(parsed)) return undefined;
    rows.push(parsed as SessionJournalRow);
  }
  return rows;
}

/** The bro events journal rows for one session — read in the session's
 *  own repository, never the invoking command's repository. */
export async function defaultJournalRows(
  _dir: string,
  session: ArchiveSession
): Promise<SessionJournalRow[] | undefined> {
  const file = await journalPath(session);
  return file === undefined ? undefined : readJournalRows(file);
}

/** The mtime of THIS session's own journal — sibling sessions' activity
 *  is not evidence against this archive. A session without an agent
 *  identity carries no journal to compare: verified absence, not
 *  unverifiability. Filesystem/read failures fail closed. */
export async function scanSessionJournalMtime(
  cwd: string,
  agentId: string | undefined
): Promise<RepoJournalScan> {
  if (agentId === undefined) return { newest: undefined, unverifiable: false };
  const common = await gitCommonDirAsync(cwd, GIT_SYNC_PROBE_TIMEOUT_MS);
  if (common === null) return { newest: undefined, unverifiable: false };
  const file = eventsFile(common, agentId);
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- file is eventsFile's git-common-derived journal path for the registry-issued agent id
    return { newest: (await statAsync(file)).mtimeMs, unverifiable: false };
  } catch (error) {
    const missing = isRecord(error) && error.code === 'ENOENT';
    return { newest: undefined, unverifiable: !missing };
  }
}
