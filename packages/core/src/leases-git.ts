/**
 * refs/bro/leases — the cross-host lease store.
 *
 * The local store (leases.ts) is per-host: two machines sharing one
 * origin can double-claim the same key because neither sees the
 * other's lease files. This store persists every lease on ONE git ref
 * at origin, so the CAS push is the single serialization point for
 * every host — an acquire that loses the race is rejected by the
 * remote, not discovered after the fact.
 *
 * Layout deviation from the spec's letter (refs/bro/leases/<enc(key)>
 * per-key refs), kept to its spirit: one ref, one file per key. A
 * per-key ref namespace cannot CAS-create atomically on every git
 * version (empty expect values in --force-with-lease are version-
 * dependent), cannot CAS-delete at all, and costs a remote round-trip
 * per read. Lease ops are rare (spawn/claim events), so contention on
 * the single ref is negligible, while read-your-key becomes one fetch.
 *
 * All writes are plumbing with a private GIT_INDEX_FILE-free object
 * pipeline (hash-object/mktree/commit-tree) — the worktree and the
 * user's index are never touched. Every mutation is a bounded
 * fetch→check→commit→CAS-push retry loop; a lost race re-reads and
 * re-decides, so a lease a winner took is never clobbered.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { pidAlive as systemPidAlive } from './proc.ts';
import type { Lease, LeaseAcquire, LeaseHolder, LeaseStore } from './leases.ts';

export const LEASES_REF = 'refs/bro/leases';

function g(root: string, args: string[], input?: string): string {
  return execFileSync('git', ['-C', root, ...args], {
    // NOSONAR — git PATH lookup is the contract (same as gh/bd)
    encoding: 'utf8',
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();
}

function gTry(root: string, args: string[], input?: string): { code: number; out: string } {
  try {
    return { code: 0, out: g(root, args, input) };
  } catch {
    return { code: 1, out: '' };
  }
}

export interface GitLeaseStoreOptions {
  remote?: string;
  now?: () => number;
  host?: string;
  pidAlive?: (pid: number) => boolean;
  retries?: number;
}

interface Deps {
  root: string;
  remote: string;
  now: () => number;
  host: string;
  pidAlive: (pid: number) => boolean;
  retries: number;
}

/** A lease is dead once it expires, or when its holder is a process on
 *  THIS host that no longer exists. A foreign-host pid is unverifiable
 *  from here — the expiry is the only cross-host liveness signal, which
 *  is why callers keep TTLs short and renew. */
function live(lease: Lease, deps: Deps, now: number): boolean {
  if (Date.parse(lease.expiresAt) <= now) {
    return false;
  }
  if (lease.holder.host === deps.host) {
    return deps.pidAlive(lease.holder.pid);
  }
  return true;
}

function parseLease(raw: string): Lease | undefined {
  try {
    const v = JSON.parse(raw) as Lease;
    if (typeof v?.key === 'string' && typeof v?.token === 'string' && typeof v?.expiresAt === 'string') {
      return v;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function enc(key: string): string {
  return encodeURIComponent(key);
}

/** Fetch the leases ref into FETCH_HEAD and return its sha, or null
 *  when the remote has no leases ref yet (or is unreachable — the
 *  caller cannot distinguish, so an unreachable remote reads as empty
 *  and writes fail at the CAS push, which is the honest degradation:
 *  no lease is ever faked as taken). */
function fetchHead(deps: Deps): string | null {
  const r = gTry(deps.root, ['fetch', '--', deps.remote, LEASES_REF]);
  if (r.code !== 0) {
    return null;
  }
  const v = gTry(deps.root, ['rev-parse', '--verify', '--quiet', 'FETCH_HEAD']);
  return v.code === 0 ? v.out : null;
}

/** Read every lease file in the tree at `sha` — empty for a null sha
 *  (no ref yet). Files that fail to parse are dropped: a torn lease
 *  must never masquerade as held, and the next writer overwrites it. */
function readTree(deps: Deps, sha: string | null): Map<string, Lease> {
  const out = new Map<string, Lease>();
  if (sha === null) {
    return out;
  }
  const list = gTry(deps.root, ['ls-tree', '-r', '--name-only', sha]);
  if (list.code !== 0 || list.out === '') {
    return out;
  }
  for (const path of list.out.split('\n')) {
    if (path === '') {
      continue;
    }
    const content = gTry(deps.root, ['show', `${sha}:${path}`]);
    if (content.code !== 0) {
      continue;
    }
    const lease = parseLease(content.out);
    if (lease !== undefined) {
      out.set(path, lease);
    }
  }
  return out;
}

/** Commit a full replacement tree: every lease file in `rows`. The
 *  parent chain is kept (sha) so history accretes — force-with-lease
 *  requires a fast-forward-ish expectation either way, and keeping the
 *  parent makes fetch cheap. Returns the new commit sha. */
function commitTree(deps: Deps, parent: string | null, rows: Map<string, Lease>): string {
  const entries: string[] = [];
  for (const [path, lease] of [...rows.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const blob = g(deps.root, ['hash-object', '-w', '--stdin'], `${JSON.stringify(lease)}\n`);
    entries.push(`100644 blob ${blob}\t${path}`);
  }
  const treeArgs = entries.length === 0 ? ['mktree'] : ['mktree'];
  const tree = g(deps.root, treeArgs, entries.length === 0 ? '' : `${entries.join('\n')}\n`);
  const commitArgs = ['commit-tree', tree];
  if (parent !== null) {
    commitArgs.push('-p', parent);
  }
  return g(deps.root, [...commitArgs, '-m', 'bro leases'], undefined);
}

/** CAS-push `sha` to the leases ref expecting `expected` (null = the
 *  ref must not exist — expressed as the zero sha, which git accepts
 *  as the expect value for a create). */
function casPush(deps: Deps, sha: string, expected: string | null): boolean {
  const expect = expected ?? '0000000000000000000000000000000000000000';
  const r = gTry(deps.root, [
    'push',
    `--force-with-lease=${LEASES_REF}:${expect}`,
    '--',
    deps.remote,
    `${sha}:${LEASES_REF}`,
  ]);
  return r.code === 0;
}

/** The mutation primitive every op shares: fetch, let `mutate` decide
 *  against the live view, commit and CAS-push, retry a lost race from
 *  a fresh read. `mutate` returns undefined to abort (no write). */
function transact(deps: Deps, mutate: (rows: Map<string, Lease>, sha: string | null) => Map<string, Lease> | undefined): boolean {
  for (let attempt = 0; attempt < deps.retries; attempt++) {
    const sha = fetchHead(deps);
    const rows = readTree(deps, sha);
    const next = mutate(rows, sha);
    if (next === undefined) {
      return false;
    }
    const commit = commitTree(deps, sha, next);
    if (casPush(deps, commit, sha)) {
      return true;
    }
  }
  return false;
}

function readLive(deps: Deps, key: string): Lease | undefined {
  const sha = fetchHead(deps);
  const rows = readTree(deps, sha);
  const lease = rows.get(enc(key));
  if (lease === undefined || !live(lease, deps, deps.now())) {
    return undefined;
  }
  return lease;
}

/** The origin-backed lease store. `root` is any worktree of the
 *  project — every op resolves through its origin remote. All
 *  operations are network-bound; callers that lease on hot paths
 *  belong on the local store instead. */
export function gitLeaseStore(root: string, options: GitLeaseStoreOptions = {}): LeaseStore {
  const deps: Deps = {
    root,
    remote: options.remote ?? 'origin',
    now: options.now ?? (() => Date.now()),
    host: options.host ?? hostname(),
    pidAlive: options.pidAlive ?? systemPidAlive,
    retries: options.retries ?? 3,
  };

  const fresh = (key: string, ttlMs: number, holder: LeaseHolder, token: string): Lease => ({
    key,
    token,
    holder,
    acquiredAt: new Date(deps.now()).toISOString(),
    expiresAt: new Date(deps.now() + ttlMs).toISOString(),
  });

  return {
    acquire(key, holder, ttlMs): LeaseAcquire {
      let outcome: LeaseAcquire | undefined;
      const token = randomUUID();
      const won = transact(deps, (rows) => {
        const path = enc(key);
        const cur = rows.get(path);
        if (cur !== undefined && live(cur, deps, deps.now())) {
          outcome = { ok: false, held: cur };
          return undefined;
        }
        const lease = fresh(key, ttlMs, holder, token);
        rows.set(path, lease);
        outcome = { ok: true, lease };
        return rows;
      });
      // A lost CAS race after the decision means the state moved —
      // re-read and answer from what actually won, never from what we
      // tried to write. Retry exhaustion with nobody holding the key
      // is not a lease outcome at all — the remote is unstable, and
      // faking either answer would be a silent lie, so it throws.
      if (!won) {
        if (outcome !== undefined && !outcome.ok) {
          return outcome;
        }
        const held = readLive(deps, key);
        if (held !== undefined) {
          return { ok: false, held };
        }
        throw new Error(
          `bro: lease acquire of '${key}' exhausted ${deps.retries} CAS retries against ${deps.remote} — remote unstable`
        );
      }
      return outcome as LeaseAcquire;
    },

    renew(lease, ttlMs): Lease | undefined {
      let next: Lease | undefined;
      transact(deps, (rows) => {
        const cur = rows.get(enc(lease.key));
        if (cur === undefined || cur.token !== lease.token) {
          return undefined;
        }
        next = { ...cur, expiresAt: new Date(deps.now() + ttlMs).toISOString() };
        rows.set(enc(lease.key), next);
        return rows;
      });
      return next;
    },

    release(lease): void {
      transact(deps, (rows) => {
        const cur = rows.get(enc(lease.key));
        if (cur === undefined || cur.token !== lease.token) {
          return undefined;
        }
        rows.delete(enc(lease.key));
        return rows;
      });
    },

    read(key): Lease | undefined {
      return readLive(deps, key);
    },

    rebind(lease, holderPatch): Lease | undefined {
      let next: Lease | undefined;
      transact(deps, (rows) => {
        const cur = rows.get(enc(lease.key));
        if (cur === undefined || cur.token !== lease.token) {
          return undefined;
        }
        next = { ...cur, holder: { ...cur.holder, ...holderPatch } };
        rows.set(enc(lease.key), next);
        return rows;
      });
      return next;
    },

    forceRelease(key): boolean {
      let existed = false;
      const won = transact(deps, (rows) => {
        if (!rows.delete(enc(key))) {
          return undefined;
        }
        existed = true;
        return rows;
      });
      return won && existed;
    },

    list(): Lease[] {
      const sha = fetchHead(deps);
      const rows = readTree(deps, sha);
      return [...rows.values()].filter((l) => live(l, deps, deps.now()));
    },
  };
}
