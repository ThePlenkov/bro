/** Parallel-mode clustering (spec bro-5z43f) — the disjointness proof
 *  a `--parallel K` pass claims with. affinityKeys in batch.ts glues
 *  same-domain beads into ONE clump; here the same keys are INVERTED:
 *  two beads sharing any key touch the same file domain and must never
 *  be in flight concurrently. Fail-conservative by construction — a
 *  bead with no keys cannot prove disjointness from anything, so it
 *  serializes: claimable only onto an empty fleet, and while it flies
 *  nothing else claims. Pure — the caller owns the stack, the claims,
 *  and the side effects. */
import { affinityKeys, type BatchableBead } from './batch.ts';

/** The file domains one clump touches — the union of its members'
 *  affinity keys. A clump's members share the lead's key by
 *  construction, but each may carry extra keys (a second area label,
 *  a path prefix) that widen the clump's footprint; the collision
 *  test must price the whole footprint, not just the binding key. */
export function clumpKeys(beads: readonly BatchableBead[]): Set<string> {
  const keys = new Set<string>();
  for (const b of beads) {
    for (const k of affinityKeys(b)) {
      keys.add(k);
    }
  }
  return keys;
}

/** The in-flight fleet's domain occupancy — what a parallel pass must
 *  not collide with. `keyless` marks an occupant that proved nothing:
 *  an unprovable domain already in the air serializes the whole fleet
 *  until it leaves. */
export interface InflightDomains {
  /** In-flight clumps — priced against the parallel cap. */
  count: number;
  /** Union of every in-flight clump's domain keys. */
  keys: Set<string>;
  /** An in-flight clump carries no keys — it can never be proven
   *  disjoint from a new claim, so everything holds. */
  keyless: boolean;
}

export function inflightDomains(clumps: readonly (readonly BatchableBead[])[]): InflightDomains {
  const keys = new Set<string>();
  let keyless = false;
  for (const clump of clumps) {
    const ck = clumpKeys(clump);
    if (ck.size === 0) {
      keyless = true;
    }
    for (const k of ck) {
      keys.add(k);
    }
  }
  return { count: clumps.length, keys, keyless };
}

/** The concurrent-clump cap a parallel pass answers to. `parallel` > 1
 *  is the operator declaring fan-out width — it lifts the gate-stack
 *  cap to at least K so the mode is not stillborn under the maxOpen:1
 *  default; a larger explicit maxOpen still wins. parallel ≤ 1 is the
 *  legacy serial shape — maxOpen alone. The fleet ceiling
 *  (maxOpenTotal) is orthogonal and uninvolved here. */
export function parallelCap(maxOpen: number, parallel: number): number {
  return parallel > 1 ? Math.max(maxOpen, parallel) : maxOpen;
}

/** The full admission verdict for a lead pick — the cap counts
 *  in-flight clumps first, then the domain proof decides. Members of
 *  the lead's own clump fill through `domainClear` instead: they ride
 *  the lead's slot, so the cap is not theirs to spend. */
export function parallelAdmit(
  bead: BatchableBead,
  inflight: InflightDomains,
  cap: number
): boolean {
  return inflight.count < cap && domainClear(bead, inflight);
}

/** Canonical-key collision. Exact keys collide for every kind; a
 *  `path:` key is a file-domain interval, so an ancestor directory
 *  collides with every descendant-or-equal path under it. The slash
 *  boundary keeps siblings distinct — `packages/cli` and
 *  `packages/cli2` overlap neither textually nor on disk. */
function keysCollide(a: string, b: string): boolean {
  if (a === b) {
    return true;
  }
  if (!a.startsWith('path:') || !b.startsWith('path:')) {
    return false;
  }
  const pa = a.slice('path:'.length);
  const pb = b.slice('path:'.length);
  return pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`);
}

function keyClear(key: string, inflight: Set<string>): boolean {
  for (const occupied of inflight) {
    if (keysCollide(key, occupied)) {
      return false;
    }
  }
  return true;
}

/** The per-bead disjointness verdict, cap-free — shared by the lead
 *  pick and the clump-member fill. A clump member never enlarges the
 *  fleet count, so the cap is the lead pick's concern; the domain
 *  proof is every bead's. */
export function domainClear(bead: BatchableBead, inflight: InflightDomains): boolean {
  if (inflight.keyless) {
    return false;
  }
  const keys = affinityKeys(bead);
  if (keys.length === 0) {
    // a keyless bead proves nothing — it claims only onto an empty
    // fleet and then serializes it (the serial fallback)
    return inflight.count === 0;
  }
  return keys.every(k => keyClear(k, inflight.keys));
}
