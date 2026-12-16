/**
 * Dep-plane wait reads (specs/cross-repo/bro-y5zcw) — the state an
 * `external:<rig>:<id>` dep's watcher polls. Read-only by
 * construction: no claim, no close, no ship — a write into the peer
 * plane would be a sovereignty violation on top of the read contract.
 *
 * Three stores matter and they are deliberately not one path:
 *   posting store — where the transport put the request bead: the
 *     peer's live checkout on a `local` binding, the requester's own
 *     store on `beads-remote` (the peer pulls it; the replica never
 *     carries it)
 *   peer plane — the foreign store the dep names, where `bd ship`'s
 *     closed `provides:<capability>` lands: the same checkout on
 *     `local`, the dolt replica on `beads-remote`
 *   thread plane — `bro mesh wait`'s reduction, reused for the
 *     stage/turn annotation and the reject-verdict check
 */
import { join } from 'node:path';
import { taskStore } from '@broject/core';
import { formatRigUri, parseRigUri } from './identity.ts';
import { localCheckout, type MeshPeer } from './peers.ts';
import { storeFor } from './post.ts';
import {
  CAPABILITY_RE,
  replicaAgeMs,
  replicaDir,
  replicaSyncedAtMs,
  shippedIssues,
} from './pull.ts';

export interface ExternalRef {
  /** the dep's project slot — a canonical mesh:// rig uri */
  rig: string;
  /** the capability — the request bead id the dep names */
  id: string;
}

/** `external:<project>:<capability>` — the rig uri carries its own
 *  colon, so the split is on the LAST colon after the `external:`
 *  prefix and the project half must `parseRigUri`. Anything else is
 *  not an external dep ref — `bro mesh wait <thread>` is the
 *  thread-plane read the caller is holding instead. */
export function parseExternalRef(arg: string): ExternalRef | null {
  if (!arg.startsWith('external:')) {
    return null;
  }
  const rest = arg.slice('external:'.length);
  const colon = rest.lastIndexOf(':');
  if (colon <= 0 || colon === rest.length - 1) {
    return null;
  }
  const rig = parseRigUri(rest.slice(0, colon));
  const id = rest.slice(colon + 1);
  // the capability interpolates into replica SQL (shippedIssues) — a
  // token charset keeps the ref honest at the boundary: anything
  // wilder is a bad ref, not something a poll could ever settle
  if (rig === null || !CAPABILITY_RE.test(id)) {
    return null;
  }
  return { rig: formatRigUri(rig), id };
}

export interface WaitPlane {
  /** the binding the dep's rig resolved through */
  peer: MeshPeer;
  /** the directory the request bead is read from — the peer's
   *  checkout path on `local`, our own dir on `beads-remote` */
  postDir: string;
  /** true when postDir is a foreign checkout — the read must pin its
   *  `.beads` over any ambient BEADS_DIR (storeFor) */
  postForeign: boolean;
  /** the peer plane — the foreign store the dep's ship rule reads */
  peerDir: string;
  /** true when the peer plane is a dolt replica: best-effort (its
   *  verdicts carry the source and the replica's age), never synced
   *  here — sync is not the watcher's job */
  replica: boolean;
}

/** `file://` unwrap without localCheckout's existence check — a gone
 *  checkout is a poll-time read failure (unreadable), not a binding
 *  failure. */
function peerPath(remote: string): string {
  return remote.startsWith('file://') ? remote.slice('file://'.length) : remote;
}

/** The dep's rig → the plane it reads. No binding for the rig is a
 *  config error, not a wait: polling a plane that cannot exist would
 *  report "still waiting" forever — the caller exits 2 naming it. */
export function resolveWaitPlane(
  dir: string,
  peers: MeshPeer[],
  rig: string,
  gitCommon: string
): WaitPlane | undefined {
  const peer = peers.find(p => p.rig === rig);
  if (peer === undefined) {
    return undefined;
  }
  if (peer.transport === 'local') {
    const checkout = peerPath(peer.remote);
    return { peer, postDir: checkout, postForeign: true, peerDir: checkout, replica: false };
  }
  return {
    peer,
    postDir: dir,
    postForeign: false,
    peerDir: replicaDir({ gitCommon, alias: peer.alias }),
    replica: true,
  };
}

export interface DepRead {
  /** the request bead on the posting store: a row, `null` when absent
   *  (a bad ref — the transport says where it must land and it is not
   *  there), `undefined` when the store itself could not be read.
   *  `closed_at`/`updated_at` ride along when the store carries them —
   *  the watcher compares the replica's age against the close stamp */
  request?: {
    id: string;
    status?: string;
    labels?: string[];
    closed_at?: string;
    updated_at?: string;
  } | null;
  /** closed `provides:<id>` on the peer plane — undefined when the
   *  plane could not be read */
  shipped?: boolean;
  /** the replica's age — set only on replica planes, undefined when
   *  the replica is absent entirely */
  replicaAgeMs?: number;
  /** the replica materialization stamp captured by this read. Visibility
   *  comparisons use this fixed stamp; deriving it later from replicaAgeMs
   *  lets a slow read make a stale replica look freshly synced. */
  replicaSyncedAtMs?: number;
  /** every read failure this pass observed — transient by verdict:
   *  the wait tolerates consecutive failures before settling
   *  `unreadable` */
  errors: string[];
}

/** The ship rule on a `local` peer: `bd -C <checkout>` answers the
 *  closed `provides:<id>` row the inbox scan structurally cannot
 *  return (it drops closed rows). localCheckout's null is the
 *  gone-checkout probe — a deleted dir is unreadable, not unshipped.
 *  The wait's remaining budget bounds the read via listWithTimeout;
 *  a store without the capability falls back to its own default. */
function shippedOnCheckout(
  peer: MeshPeer,
  id: string,
  timeoutMs?: number
): { shipped?: boolean; error?: string } {
  const checkout = localCheckout(peer.remote);
  if (checkout === null) {
    return { error: `local checkout ${peer.remote} does not resolve` };
  }
  try {
    const store = storeFor(checkout);
    const filter = { labels: [`provides:${id}`], all: true, limit: 0 };
    const rows =
      timeoutMs !== undefined && typeof store.listWithTimeout === 'function'
        ? store.listWithTimeout<{ id: string; status?: string }>(filter, timeoutMs)
        : store.list<{ id: string; status?: string }>(filter);
    return { shipped: rows.some(r => r.status === 'closed') };
  } catch (err) {
    return { error: `store list failed — ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** the posting-store leg — `getWithTimeout` when the store offers a
 *  bounded read, plain `get` otherwise; a throw is the caller's to
 *  record as `unreadable`, never a fake null row */
function readRequestRow(store: unknown, id: string, timeoutMs?: number): DepRead['request'] {
  const s = store as {
    get?<T>(id: string): T | null | undefined;
    getWithTimeout?<T>(id: string, timeoutMs: number): T | null;
  };
  if (typeof s.getWithTimeout === 'function' && timeoutMs !== undefined) {
    return s.getWithTimeout<NonNullable<DepRead['request']>>(id, timeoutMs);
  }
  if (typeof s.get === 'function') {
    return s.get<NonNullable<DepRead['request']>>(id) ?? null;
  }
  return null;
}

/** One poll over the dep's two stores — the posting store's request
 *  bead (status/labels) and the peer plane's ship predicate. Errors
 *  collect into `errors`; a failed read never fakes a row. */
export function readDepState(plane: WaitPlane, id: string, timeoutMs?: number): DepRead {
  const out: DepRead = { errors: [] };
  // one budget across the posting-store get and the ship read — a
  // slow first read shrinks what the second gets; never re-grant the
  // full slice. A sub-1ms remainder is NO read: the subprocess layer
  // clamps 0→1ms (spawnSync's timeout:0 means unbounded), so the leg
  // reports the spent budget instead of spawning only to be killed
  const t0 = performance.now();
  const left = (): number | undefined =>
    timeoutMs === undefined ? undefined : Math.max(0, timeoutMs - (performance.now() - t0));

  try {
    const store = plane.postForeign ? storeFor(plane.postDir) : taskStore(plane.postDir);
    const first = left();
    if (first !== undefined && first < 1) {
      out.errors.push(`${plane.peer.alias}: posting store read budget exhausted`);
    } else {
      out.request = readRequestRow(store, id, first);
    }
  } catch (err) {
    out.errors.push(
      `${plane.peer.alias}: posting store unreadable — ` +
        (err instanceof Error ? err.message : String(err))
    );
  }

  if (plane.replica) {
    // the replica answers its own presence — no manifest/.dolt/root
    // stamp means nothing materialized yet; `bro mesh pull` is the fix.
    // Capture the exact stamp for visibility; the age annotation re-reads
    // the same shallow filesystem stamp and never feeds the verdict.
    const syncedAt = replicaSyncedAtMs(plane.peerDir);
    out.replicaSyncedAtMs = syncedAt;
    out.replicaAgeMs = replicaAgeMs(plane.peerDir);
    const shipTimeout = left();
    const shipped =
      out.replicaAgeMs === undefined
        ? { error: `replica ${plane.peerDir} absent — \`bro mesh pull\` materializes it` }
        : shipTimeout !== undefined && shipTimeout < 1
          ? { error: 'ship read budget exhausted' }
          : shippedIssues({ dir: plane.peerDir, capability: id, timeoutMs: shipTimeout });
    if (shipped.error !== undefined) {
      out.errors.push(`${plane.peer.alias}: ${shipped.error}`);
    } else {
      out.shipped = shipped.shipped === true;
    }
    return out;
  }
  const checkoutTimeout = left();
  const shipped =
    checkoutTimeout !== undefined && checkoutTimeout < 1
      ? { error: 'ship read budget exhausted' }
      : shippedOnCheckout(plane.peer, id, checkoutTimeout);
  if (shipped.error !== undefined) {
    out.errors.push(`${plane.peer.alias}: ${shipped.error}`);
  } else {
    out.shipped = shipped.shipped === true;
  }
  return out;
}
