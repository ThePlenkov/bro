/**
 * refs/bro/leases/<enc(key)> — the cross-host lease store.
 *
 * The local store (leases.ts) is per-host: two machines sharing one
 * origin can double-claim the same key because neither sees the
 * other's lease files. This store persists every lease as ITS OWN ref
 * at origin — one ref per key, as the spec directs — so git's push
 * rules are the single serialization point across hosts: a create push
 * of an existing ref is rejected outright (plain pushes never
 * fast-forward-create over another writer), and every overwrite goes
 * through --force-with-lease with the sha the decision was made
 * against. An acquire that loses the race is rejected by the remote,
 * not discovered after the fact.
 *
 * Release never deletes: a ref deletion cannot be CAS-checked, so a
 * release writes the same lease with its expiry moved to now — a
 * tombstone the liveness rules already honor. Dead refs accumulate
 * until a sweep; list() filters them either way.
 *
 * All writes are plumbing (hash-object/mktree/commit-tree) — the
 * worktree and the user's index are never touched. Every mutation is a
 * bounded fetch→check→commit→CAS-push retry loop; a lost race re-reads
 * and re-decides, so a lease a winner took is never clobbered. Retry
 * exhaustion with no honest answer throws — a remote too unstable to
 * serialize on must not be faked as either held or free.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { hostname } from 'node:os';
import { pidAlive as systemPidAlive } from './proc.ts';
import type { Lease, LeaseAcquire, LeaseHolder, LeaseStore } from './leases.ts';

export const LEASES_REF_PREFIX = 'refs/bro/leases';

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
    const shaped = ['key', 'token', 'expiresAt'].every(
      (field) => typeof (v as unknown as Record<string, unknown>)?.[field] === 'string'
    );
    return shaped ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Token equality in constant time. Lease tokens are corruption
 *  guards, not credentials — but the comparison is the only check a
 *  foreign release/renew has to defeat, and timingSafeEqual costs
 *  nothing over ===. Length equality first: all tokens are uuid-shaped
 *  in practice, and a length mismatch leaks nothing a public format
 *  does not already say. */
function tokenEq(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/** Does this row carry exactly this attempt's token — the ownership
 *  question every token-checked op asks, narrowable so the caller's
 *  post-guard use typechecks. */
function ownsToken(cur: Lease | undefined, token: string): cur is Lease {
  return cur !== undefined && tokenEq(cur.token, token);
}

function refOf(key: string): string {
  return `${LEASES_REF_PREFIX}/${encodeURIComponent(key)}`;
}

interface Remote {
  sha: string | null;
  lease: Lease | undefined;
}

/** Fetch one lease ref and read its content. sha null = the remote has
 *  no such ref (or is unreachable — writes then fail at the push,
 *  which is the honest degradation: nothing is ever faked as held). A
 *  sha with an unparseable lease is a torn write — treated as no
 *  lease, because a torn lease must never masquerade as held, but the
 *  sha still anchors the overwrite CAS. */
function fetchLease(deps: Deps, key: string): Remote {
  const ref = refOf(key);
  const r = gTry(deps.root, ['fetch', '--', deps.remote, ref]);
  if (r.code !== 0) {
    return { sha: null, lease: undefined };
  }
  const v = gTry(deps.root, ['rev-parse', '--verify', '--quiet', 'FETCH_HEAD']);
  if (v.code !== 0) {
    return { sha: null, lease: undefined };
  }
  const content = gTry(deps.root, ['show', `${v.out}:lease.json`]);
  return { sha: v.out, lease: content.code === 0 ? parseLease(content.out) : undefined };
}

/** Build the one-file commit carrying `lease` (or a tombstone-shaped
 *  row) on top of `parent`. */
function commitLease(deps: Deps, parent: string | null, lease: Lease): string {
  const blob = g(deps.root, ['hash-object', '-w', '--stdin'], `${JSON.stringify(lease)}\n`);
  const tree = g(deps.root, ['mktree'], `100644 blob ${blob}\tlease.json\n`);
  const args = ['commit-tree', tree];
  if (parent !== null) {
    args.push('-p', parent);
  }
  return g(deps.root, [...args, '-m', `bro lease ${lease.key}`]);
}

/** Push `sha` to the key's ref. expected null = create semantics: a
 *  plain push, which the remote rejects if the ref already exists —
 *  no force flag needed, creation is inherently compare-and-set.
 *  Otherwise force-with-lease pins the sha the decision was made
 *  against. */
function pushLease(deps: Deps, key: string, sha: string, expected: string | null): boolean {
  const ref = refOf(key);
  const args =
    expected === null
      ? ['push', '--', deps.remote, `${sha}:${ref}`]
      : ['push', `--force-with-lease=${ref}:${expected}`, '--', deps.remote, `${sha}:${ref}`];
  return gTry(deps.root, args).code === 0;
}

/** The mutation primitive every single-key op shares: fetch the key,
 *  let `decide` judge the live view (returning the lease row to write,
 *  or undefined to abort), commit and push with create-CAS when the
 *  ref is absent or overwrite-CAS when present, retry a lost race from
 *  a fresh read. Returns true when a write landed. */
function transactKey(
  deps: Deps,
  key: string,
  decide: (cur: Lease | undefined, remote: Remote) => Lease | undefined
): boolean {
  for (let attempt = 0; attempt < deps.retries; attempt++) {
    const remote = fetchLease(deps, key);
    const next = decide(remote.lease, remote);
    if (next === undefined) {
      return false;
    }
    const commit = commitLease(deps, remote.sha, next);
    if (pushLease(deps, key, commit, remote.sha)) {
      return true;
    }
  }
  return false;
}

function readLive(deps: Deps, key: string): Lease | undefined {
  const remote = fetchLease(deps, key);
  if (remote.lease === undefined || !live(remote.lease, deps, deps.now())) {
    return undefined;
  }
  return remote.lease;
}

/** The release gate, one question per line: there is no row to
 *  release when nothing is committed, when the token is not ours, or
 *  when the row is already dead — a dead row is nothing to release. */
function releasable(cur: Lease | undefined, token: string, deps: Deps): cur is Lease {
  if (!ownsToken(cur, token)) {
    return false;
  }
  return live(cur, deps, deps.now());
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
      const won = transactKey(deps, key, (cur) => {
        if (cur !== undefined && live(cur, deps, deps.now())) {
          outcome = { ok: false, held: cur };
          return undefined;
        }
        const lease = fresh(key, ttlMs, holder, token);
        outcome = { ok: true, lease };
        return lease;
      });
      // A lost CAS race after the decision means the state moved —
      // re-read and answer from what actually won, never from what we
      // tried to write. Retry exhaustion with nobody holding the key
      // is not a lease outcome at all — the remote is unstable, and
      // faking either answer would be a silent lie, so it throws.
      if (!won) {
        if (outcome?.ok === false) {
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
      const won = transactKey(deps, lease.key, (cur) => {
        if (!ownsToken(cur, lease.token)) {
          return undefined;
        }
        next = { ...cur, expiresAt: new Date(deps.now() + ttlMs).toISOString() };
        return next;
      });
      return won ? next : undefined;
    },

    release(lease): void {
      // Never delete — a ref deletion cannot be CAS-checked. The
      // release writes the lease back with its expiry moved to now:
      // a tombstone the liveness rules already honor, token-checked
      // and idempotent like every other overwrite. An already-dead
      // row is not re-tombstoned — there is nothing to release.
      transactKey(deps, lease.key, (cur) => {
        if (!releasable(cur, lease.token, deps)) {
          return undefined;
        }
        return { ...cur, expiresAt: new Date(deps.now()).toISOString() };
      });
    },

    read(key): Lease | undefined {
      return readLive(deps, key);
    },

    rebind(lease, holderPatch): Lease | undefined {
      let next: Lease | undefined;
      const won = transactKey(deps, lease.key, (cur) => {
        if (!ownsToken(cur, lease.token)) {
          return undefined;
        }
        // same expiry — a rebind annotates the holder, it is not a
        // renew in disguise
        next = { ...cur, holder: { ...cur.holder, ...holderPatch } };
        return next;
      });
      return won ? next : undefined;
    },

    forceRelease(key): boolean {
      // "Whether a row existed" reads as whether a LIVE lease existed:
      // rows are tombstones, they physically persist forever, so the
      // literal reading would make every repeat call a lie. A dead row
      // is nothing to release — same verdict as an absent one.
      let existed = false;
      const won = transactKey(deps, key, (cur) => {
        if (cur === undefined) {
          return undefined;
        }
        if (!live(cur, deps, deps.now())) {
          return undefined;
        }
        existed = true;
        return { ...cur, expiresAt: new Date(deps.now()).toISOString() };
      });
      return won && existed;
    },

    list(): Lease[] {
      // One batch fetch mirrors every lease ref into the local
      // namespace, then each row reads locally — no per-key round
      // trips. Refs whose objects fail to parse are skipped: torn
      // rows never masquerade as held.
      const mirror = `${LEASES_REF_PREFIX}-mirror`;
      gTry(deps.root, [
        'fetch',
        '--',
        deps.remote,
        `+${LEASES_REF_PREFIX}/*:${mirror}/*`,
      ]);
      const refs = gTry(deps.root, ['for-each-ref', '--format=%(refname)', mirror]);
      if (refs.code !== 0 || refs.out === '') {
        return [];
      }
      const now = deps.now();
      const out: Lease[] = [];
      for (const ref of refs.out.split('\n')) {
        if (ref === '') {
          continue;
        }
        const content = gTry(deps.root, ['show', `${ref}:lease.json`]);
        if (content.code !== 0) {
          continue;
        }
        const lease = parseLease(content.out);
        if (lease !== undefined && live(lease, deps, now)) {
          out.push(lease);
        }
      }
      return out;
    },
  };
}
