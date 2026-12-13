import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { clumpKeys, domainClear, inflightDomains, parallelAdmit, parallelCap } from './parallel.ts';
import type { BatchableBead } from './batch.ts';

const bead = (over: Partial<BatchableBead>): BatchableBead => ({
  id: 'bro-x1',
  title: 'do the thing',
  priority: 3,
  issue_type: 'task',
  ...over,
});

const EMPTY = inflightDomains([]);

describe('clumpKeys', () => {
  test('the union prices every member footprint, not just the lead key', () => {
    const keys = clumpKeys([
      bead({ id: 'a', labels: ['area:cli'], title: 'packages/cli: lint' }),
      bead({ id: 'b', labels: ['area:cli', 'area:core'], title: 'x' }),
    ]);
    assert.ok(keys.has('area:cli'));
    assert.ok(keys.has('area:core'));
    assert.ok(keys.has('path:packages/cli'));
  });

  test('a keyless clump is the empty set — the serial signal', () => {
    assert.equal(clumpKeys([bead({ title: 'misc chore' })]).size, 0);
  });
});

describe('inflightDomains', () => {
  test('empty fleet — count 0, no keys, not keyless', () => {
    assert.deepEqual(EMPTY, { count: 0, keys: new Set(), keyless: false });
  });

  test('a keyless occupant marks the fleet serialized', () => {
    const inf = inflightDomains([[bead({ title: 'misc chore' })]]);
    assert.equal(inf.keyless, true);
    assert.equal(inf.count, 1);
  });

  test('keys union across occupants', () => {
    const inf = inflightDomains([[bead({ labels: ['area:cli'] })], [bead({ parent: 'bro-e1' })]]);
    assert.equal(inf.count, 2);
    assert.ok(inf.keys.has('area:cli'));
    assert.ok(inf.keys.has('epic:bro-e1'));
    assert.equal(inf.keyless, false);
  });
});

describe('parallelCap', () => {
  test('legacy serial shape — parallel ≤ 1 leaves maxOpen alone', () => {
    assert.equal(parallelCap(1, 1), 1);
    assert.equal(parallelCap(3, 0), 3);
  });

  test('parallel K lifts the default maxOpen:1 — the mode is not stillborn', () => {
    assert.equal(parallelCap(1, 4), 4);
  });

  test('a larger explicit maxOpen still wins', () => {
    assert.equal(parallelCap(8, 4), 8);
  });
});

describe('clustering correctness — same-domain beads never co-scheduled', () => {
  const flying = inflightDomains([[bead({ labels: ['area:cli'] })]]);

  test('a bead sharing ANY key with an occupant is refused', () => {
    assert.equal(domainClear(bead({ labels: ['area:cli'] }), flying), false);
    // even when the binding key differs — a shared secondary key collides
    assert.equal(domainClear(bead({ parent: 'bro-e9', labels: ['area:cli'] }), flying), false);
  });

  test('a bead sharing the epic domain is refused', () => {
    const inf = inflightDomains([[bead({ parent: 'bro-e1' })]]);
    assert.equal(domainClear(bead({ parent: 'bro-e1' }), inf), false);
  });

  test('a bead sharing the path domain is refused', () => {
    const inf = inflightDomains([[bead({ title: 'work.ts: fix nil' })]]);
    assert.equal(domainClear(bead({ title: 'work.ts: other fix' }), inf), false);
  });

  test('a directory path collides with descendant-or-equal path keys', () => {
    const inf = inflightDomains([[bead({ title: 'packages/cli: tighten the flag' })]]);
    assert.equal(domainClear(bead({ title: 'packages/cli/src/foo.ts: fix nil' }), inf), false);
    assert.equal(domainClear(bead({ title: 'packages/cli: another fix' }), inf), false);
    // the inverse direction prices the same overlap — an occupant's
    // file inside a candidate's directory scope still collides
    const fileInflight = inflightDomains([[bead({ title: 'packages/cli/src/foo.ts: fix nil' })]]);
    assert.equal(
      domainClear(bead({ title: 'packages/cli: tighten the flag' }), fileInflight),
      false
    );
  });

  test('path prefixes do not overreach across sibling names or non-path kinds', () => {
    const inf = inflightDomains([[bead({ title: 'packages/cli: tighten the flag' })]]);
    assert.equal(domainClear(bead({ title: 'packages/cli2/src/foo.ts: fix nil' }), inf), true);
    assert.equal(domainClear(bead({ labels: ['area:cli'] }), inf), true);
  });

  test('a spec-keyed bead collides with a clump MEMBER key, not just the lead', () => {
    // the flying clump's member carries area:core as a secondary key —
    // the whole footprint prices the collision
    const inf = inflightDomains([
      [bead({ labels: ['area:cli'] }), bead({ labels: ['area:cli', 'area:core'] })],
    ]);
    assert.equal(domainClear(bead({ labels: ['area:core'] }), inf), false);
  });

  test('a provably disjoint bead is admitted', () => {
    assert.equal(domainClear(bead({ labels: ['area:web'] }), flying), true);
    assert.equal(domainClear(bead({ parent: 'bro-e2' }), flying), true);
  });

  test('an empty fleet admits any keyed bead', () => {
    assert.equal(domainClear(bead({ labels: ['area:cli'] }), EMPTY), true);
  });
});

describe('cap enforcement', () => {
  test('a full fleet admits nothing, however disjoint', () => {
    const inf = inflightDomains([[bead({ labels: ['area:cli'] })]]);
    assert.equal(parallelAdmit(bead({ labels: ['area:web'] }), inf, 1), false);
  });

  test('under the cap a disjoint bead claims', () => {
    const inf = inflightDomains([[bead({ labels: ['area:cli'] })]]);
    assert.equal(parallelAdmit(bead({ labels: ['area:web'] }), inf, 2), true);
  });

  test('the cap counts clumps, not beads — a batched clump is one slot', () => {
    const inf = inflightDomains([[bead({ labels: ['area:cli'] }), bead({ labels: ['area:cli'] })]]);
    assert.equal(inf.count, 1);
    assert.equal(parallelAdmit(bead({ labels: ['area:web'] }), inf, 2), true);
  });

  test('cap enforcement never overrides the domain proof', () => {
    assert.equal(
      parallelAdmit(
        bead({ labels: ['area:cli'] }),
        inflightDomains([[bead({ labels: ['area:cli'] })]]),
        8
      ),
      false
    );
  });
});

describe('serial fallback — unprovable domains serialize', () => {
  test('a keyless bead claims only onto an empty fleet', () => {
    assert.equal(domainClear(bead({ title: 'misc chore' }), EMPTY), true);
    const flying = inflightDomains([[bead({ labels: ['area:cli'] })]]);
    assert.equal(domainClear(bead({ title: 'misc chore' }), flying), false);
  });

  test('a keyless occupant blocks everything, keyed or not', () => {
    const inf = inflightDomains([[bead({ title: 'misc chore' })]]);
    assert.equal(domainClear(bead({ labels: ['area:cli'] }), inf), false);
    assert.equal(domainClear(bead({ title: 'another chore' }), inf), false);
  });

  test('keyless beads never fly together', () => {
    const inf = inflightDomains([[bead({ title: 'misc chore' })]]);
    assert.equal(parallelAdmit(bead({ title: 'misc too' }), inf, 4), false);
  });
});
