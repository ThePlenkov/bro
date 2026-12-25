/**
 * Shared gate-state feed — one file-cached PrActState per PR that
 * every poller (loop, watch, drive, act wait, hook probes) reads
 * instead of each paying fetchPrActState's 5-7 host calls per pass
 * (bro-0tcrl). Entries live in `<git-common-dir>/bro/act-state/
 * <repo>-<pr>.json` — the common dir, so linked worktrees and every
 * bro process share them, same as the act-checks ledger and the
 * watch markers.
 *
 * Observe-only by contract: a read is at most `ttlMs` old, so the
 * callers that take it are pollers; decision points (act merge's
 * pre-merge gate, stack merge, drive's post-merge re-probe) never
 * pass a cache — they fetch the state they are about to act on.
 * Mutations (resolve/reply/merge/update-branch, webhook events)
 * invalidate so the next poll sees the change, not the cap.
 *
 * Fail-open throughout: no git dir, unreadable dir, corrupt file —
 * every read is a miss and every write a no-op. The cache is host-call
 * reduction, never a gate of its own.
 */
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  acquireFileLock,
  GIT_SYNC_PROBE_TIMEOUT_MS,
  LockTimeout,
  type PrTarget,
  stateCommonDir,
} from '@broject/core';
import type { PrActState } from './types.ts';

/** Under every poll interval (act wait/watch ~60s, drive ~300s): a
 *  lone poller still fetches each pass — the TTL only merges
 *  *overlapping* pollers into one fetch per window. */
export const ACT_STATE_TTL_MS = 30_000;
/** How long a contender waits on a peer's in-flight fetch before
 *  fetching itself — roughly one fetch's duration. */
export const ACT_STATE_LOCK_WAIT_MS = 15_000;
/** Entries past this are reaped on write — a settled PR's last state
 *  would otherwise sit in the dir forever. */
const STALE_MS = 6 * 3600_000;
/** One contention slice of acquireAsync — the file lock's wait is
 *  Atomics.wait on the calling thread, so a full waitMs block would
 *  freeze the event loop (timers, polls, signal handlers) for the
 *  whole contention window; slices keep any single stall this short. */
const ACQUIRE_SLICE_MS = 250;

export interface PrStateCache {
  /** A fresh cached state — null on miss, expiry, corruption, or a
   *  read failure. */
  read(target: PrTarget): PrActState | null;
  /** Completion time of the cached fetch, or null when it is absent. */
  fetchedAt?(target: PrTarget): number | null;
  /** Atomic publish (tmp write + rename); reaps stale siblings so a
   *  long-lived fleet dir stays bounded. */
  write(target: PrTarget, state: PrActState): void;
  /** Drop one target's entry — under its fetch lock where possible so
   *  an in-flight fetch's late write can't resurrect pre-mutation
   *  state. */
  invalidate(target: PrTarget): void;
  /** Drop every entry — thread mutations arrive by thread id with no
   *  PR attached, so their invalidation is the whole dir. */
  invalidateAll(): void;
  /** The read→fetch→write critical section for `target` — contenders
   *  that can't take it inside `waitMs` get null and proceed uncached:
   *  the lock is fetch dedup, never a gate of its own. Synchronous —
   *  the wait is Atomics.wait on the calling thread, so async callers
   *  take `acquireAsync` instead. */
  acquire(target: PrTarget, waitMs?: number): (() => void) | null;
  /** The async form of acquire — same contract, but contention is
   *  retried in ACQUIRE_SLICE_MS slices with an event-loop yield
   *  between them instead of one blocking wait. */
  acquireAsync(target: PrTarget, waitMs?: number): Promise<(() => void) | null>;
}

interface CacheRecord {
  fetchedAt: number;
  state: PrActState;
}

function fileFor(root: string, t: PrTarget): string {
  // injective on purpose — a sanitizing slug maps distinct valid
  // names together ('a-b/c' and 'a/b-c' both → 'a-b-c'), handing one
  // repo's gate state to the other at the same PR number
  const slug = encodeURIComponent(t.repo);
  return join(root, `${slug}-${t.pr}.json`);
}

function drop(file: string): void {
  try {
    rmSync(file, { force: true });
  } catch {
    // raced removal — nothing to drop
  }
}

/** Settled-PR garbage: entries whose mtime is past STALE_MS plus
 *  orphaned `*.tmp` writes the same age (a crash mid-publish). Runs
 *  inside a write — one readdir per publish keeps the dir bounded
 *  without a sweeper of its own. */
function sweep(root: string): void {
  let names: string[];
  try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- cache-store paths derive from the git common dir plus an encoded repo slug; dynamic config-root paths are the design, same contract as bro/watches
    names = readdirSync(root);
  } catch {
    return;
  }
  for (const f of names) {
    if (!f.endsWith('.json') && !f.endsWith('.tmp')) {
      continue;
    }
    const p = join(root, f);
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- cache-store paths derive from the git common dir plus an encoded repo slug; dynamic config-root paths are the design, same contract as bro/watches
      if (Date.now() - statSync(p).mtimeMs > STALE_MS) {
        rmSync(p, { force: true });
      }
    } catch {
      // raced removal or a stat flake — the next write sweeps it
    }
  }
}

/** The repo-feed handle — `<git-common-dir>/bro/act-state`; null
 *  outside a repository (callers treat absent cache as "fetch every
 *  time", exactly like no cache passed). */
export function prStateCache(
  dir: string,
  opts?: { ttlMs?: number; lockWaitMs?: number }
): PrStateCache | null {
  const common = stateCommonDir(dir, GIT_SYNC_PROBE_TIMEOUT_MS);
  if (common === null) {
    return null;
  }
  const root = join(common, 'bro', 'act-state');
  const ttl = opts?.ttlMs ?? ACT_STATE_TTL_MS;
  const lockWait = opts?.lockWaitMs ?? ACT_STATE_LOCK_WAIT_MS;
  // 'timeout' keeps contention retryable for the sliced async wait —
  // a real fs failure means "proceed uncached", never a retry loop
  const tryAcquire = (t: PrTarget, waitMs: number): (() => void) | null | 'timeout' => {
    try {
      return acquireFileLock(`${fileFor(root, t)}.lock`, {
        waitMs,
        label: 'act-state fetch',
      });
    } catch (err) {
      return err instanceof LockTimeout ? 'timeout' : null;
    }
  };
  const acquire = (t: PrTarget, waitMs: number): (() => void) | null => {
    const r = tryAcquire(t, waitMs);
    return r === 'timeout' ? null : r;
  };
  return {
    read(t) {
      const file = fileFor(root, t);
      try {
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- cache-store paths derive from the git common dir plus an encoded repo slug; dynamic config-root paths are the design, same contract as bro/watches
        const rec = JSON.parse(readFileSync(file, 'utf8')) as Partial<CacheRecord>;
        if (
          typeof rec.fetchedAt !== 'number' ||
          !Number.isInteger(rec.fetchedAt) ||
          !Number.isFinite(rec.fetchedAt) ||
          rec.state?.pr !== t.pr
        ) {
          return null;
        }
        if (Date.now() - rec.fetchedAt > ttl) {
          // a terminal state is not freshness evidence — dropping the
          // file here would erase the only record that the PR landed,
          // and a failed refresh writes nothing (coderabbit on #1846).
          // Keep it for readCachedTerminalState; the freshness contract
          // still answers null.
          if (rec.state.state !== 'MERGED' && rec.state.state !== 'CLOSED') {
            drop(file);
          }
          return null;
        }
        return rec.state;
      } catch {
        return null;
      }
    },
    fetchedAt(t) {
      const file = fileFor(root, t);
      try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- cache-store paths derive from the git common dir plus an encoded repo slug; dynamic config-root paths are the design, same contract as bro/watches
        const rec = JSON.parse(readFileSync(file, 'utf8')) as Partial<CacheRecord>;
        return (
          typeof rec.fetchedAt === 'number' &&
          Number.isInteger(rec.fetchedAt) &&
          Number.isFinite(rec.fetchedAt)
        )
          ? rec.fetchedAt
          : null;
      } catch {
        return null;
      }
    },
    write(t, state) {
      try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- cache-store paths derive from the git common dir plus an encoded repo slug; dynamic config-root paths are the design, same contract as bro/watches
        mkdirSync(root, { recursive: true });
        const file = fileFor(root, t);
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- cache-store paths derive from the git common dir plus an encoded repo slug; dynamic config-root paths are the design, same contract as bro/watches
        writeFileSync(`${file}.tmp`, JSON.stringify({ fetchedAt: Date.now(), state }));
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- cache-store paths derive from the git common dir plus an encoded repo slug; dynamic config-root paths are the design, same contract as bro/watches
        renameSync(`${file}.tmp`, file);
        sweep(root);
      } catch {
        // an unwritable feed is an empty feed — publishing never throws
      }
    },
    invalidate(t) {
      const file = fileFor(root, t);
      // ordering vs an in-flight write is the lock's job — a timeout
      // still drops the OLD entry; a late-arriving stale write is
      // bounded by the ttl like any other
      const release = acquire(t, lockWait);
      try {
        drop(file);
      } finally {
        release?.();
      }
    },
    invalidateAll() {
      let names: string[];
      try {
          // eslint-disable-next-line security/detect-non-literal-fs-filename -- cache-store paths derive from the git common dir plus an encoded repo slug; dynamic config-root paths are the design, same contract as bro/watches
    names = readdirSync(root);
      } catch {
        return;
      }
      for (const f of names) {
        if (f.endsWith('.json')) {
          drop(join(root, f));
        }
      }
    },
    acquire(t, waitMs = lockWait) {
      return acquire(t, waitMs);
    },
    async acquireAsync(t, waitMs = lockWait) {
      const deadline = Date.now() + waitMs;
      for (;;) {
        const r = tryAcquire(t, Math.min(ACQUIRE_SLICE_MS, Math.max(0, deadline - Date.now())));
        if (r !== 'timeout') {
          return r;
        }
        if (Date.now() >= deadline) {
          return null;
        }
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    },
  };
}

/** A cached TERMINAL lifecycle state for `target` — 'MERGED'/'CLOSED'
 *  or null. Unlike the TTL'd `read`, a terminal observation never
 *  expires on the clock: a merged PR does not un-merge, and the
 *  coverage probe (spec bro-1623) needs an answer minutes-to-hours
 *  after the session's last act fetch, long past the 30s freshness
 *  TTL. The entry's own 6h sweep still bounds it, which is fine — a
 *  terminal observation older than that is no worse than no entry:
 *  the probe falls back to assume-open either way. An OPEN state is
 *  never a terminal answer and reads as null. */
function terminalOfRecord(file: string, pr: number): 'MERGED' | 'CLOSED' | null {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- cache-store paths derive from the git common dir plus an encoded repo slug; dynamic config-root paths are the design, same contract as bro/watches
    const rec = JSON.parse(readFileSync(file, 'utf8')) as Partial<CacheRecord>;
    const s = rec.state;
    if (s?.pr !== pr || typeof rec.fetchedAt !== 'number') {
      return null;
    }
    if (s.state === 'MERGED') {
      // a merge cannot un-happen — permanent evidence
      return 'MERGED';
    }
    if (s.state === 'CLOSED') {
      // a closed-unmerged PR can reopen, so CLOSED is freshness
      // evidence, not permanent truth. Past the TTL the answer degrades
      // to unknown → assume-open, whose false positive costs one
      // `bro act status` look; a stale CLOSED masking a reopened
      // uncovered PR recreates the bro-1623 incident
      return Date.now() - rec.fetchedAt > ACT_STATE_TTL_MS ? null : 'CLOSED';
    }
    return null;
  } catch {
    return null;
  }
}

export function readCachedTerminalState(dir: string, t: PrTarget): 'MERGED' | 'CLOSED' | null {
  const common = stateCommonDir(dir, GIT_SYNC_PROBE_TIMEOUT_MS);
  if (common === null) {
    return null;
  }
  return terminalOfRecord(fileFor(join(common, 'bro', 'act-state'), t), t.pr);
}

/** The host-free variant for hook paths: scan the cache files whose
 *  names end in this PR number, whatever repo they belong to. A hook
 *  must never wait on `gh repo view` — the 4s budget is for local
 *  evidence only (greptile on #1846). Repo collisions are theoretical:
 *  the scan answers for THIS repo's records in practice because the
 *  store lives in this repo's common dir. */
export function scanCachedTerminalState(dir: string, pr: number): 'MERGED' | 'CLOSED' | null {
  const common = stateCommonDir(dir, GIT_SYNC_PROBE_TIMEOUT_MS);
  if (common === null) {
    return null;
  }
  try {
    const root = join(common, 'bro', 'act-state');
    const suffix = `-${pr}.json`;
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- cache-store paths derive from the git common dir; dynamic config-root paths are the design, same contract as bro/watches
    for (const f of readdirSync(root)) {
      if (f.endsWith(suffix)) {
        const hit = terminalOfRecord(join(root, f), pr);
        if (hit !== null) {
          return hit;
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}
