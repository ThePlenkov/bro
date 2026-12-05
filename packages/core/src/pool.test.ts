import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { pooled } from './pool.ts';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('pooled', () => {
  test('processes every item exactly once', async () => {
    const seen: number[] = [];
    await pooled([1, 2, 3, 4, 5, 6, 7], 3, async n => {
      seen.push(n);
    });
    assert.deepEqual([...seen].sort(), [1, 2, 3, 4, 5, 6, 7]);
  });

  test('never exceeds the cap in flight', async () => {
    let active = 0;
    let peak = 0;
    let started = 0;
    const gate = deferred();
    await pooled(
      Array.from({ length: 20 }, (_, i) => i),
      4,
      async () => {
        active += 1;
        peak = Math.max(peak, active);
        started += 1;
        if (started === 4) {
          gate.resolve();
        }
        await gate.promise;
        active -= 1;
      }
    );
    assert.equal(peak, 4);
  });

  test('cap <= 0 clamps to one serial worker', async () => {
    let active = 0;
    let peak = 0;
    let index = 0;
    const started = [deferred(), deferred(), deferred()];
    const release = [deferred(), deferred(), deferred()];
    const run = pooled([1, 2, 3], 0, async () => {
      const mine = index;
      index += 1;
      active += 1;
      peak = Math.max(peak, active);
      started[mine]?.resolve();
      await release[mine]?.promise;
      active -= 1;
    });
    for (let i = 0; i < 3; i += 1) {
      await started[i]?.promise;
      assert.equal(active, 1);
      assert.equal(index, i + 1);
      release[i]?.resolve();
    }
    await run;
    assert.equal(peak, 1);
  });

  test('undefined elements and sparse holes still reach the callback', async () => {
    const sparse: Array<number | undefined> = Array(4);
    sparse[1] = 1;
    sparse[3] = 2;
    const seen: Array<number | undefined> = [];
    await pooled(sparse, 2, async item => {
      seen.push(item);
    });
    assert.equal(seen.length, 4);
    assert.equal(seen.filter(item => item === undefined).length, 2);
    assert.ok(seen.includes(1));
    assert.ok(seen.includes(2));
  });

  test('a non-finite cap fails loud instead of dropping the batch', async () => {
    await assert.rejects(
      pooled([1], Number.NaN, async () => {}),
      /cap must be finite/
    );
    await assert.rejects(
      pooled([1], Number.POSITIVE_INFINITY, async () => {}),
      /cap must be finite/
    );
  });

  test('empty input resolves immediately', async () => {
    await pooled([], 4, async () => assert.fail('no items'));
  });

  test('a worker failure propagates', async () => {
    await assert.rejects(
      pooled([1, 2], 2, async () => {
        throw new Error('boom');
      }),
      /boom/
    );
  });

  test('a worker failure stops siblings taking fresh items', async () => {
    const started: number[] = [];
    const siblingStarted = deferred();
    const releaseSibling = deferred();
    const run = pooled([0, 1, 2, 3], 2, async item => {
      started.push(item);
      if (item === 0) {
        throw new Error('boom');
      }
      if (item === 1) {
        siblingStarted.resolve();
        await releaseSibling.promise;
      }
    });
    await siblingStarted.promise;
    const rejection = assert.rejects(run, /boom/);
    releaseSibling.resolve();
    await rejection;
    assert.deepEqual([...started].sort(), [0, 1]);
  });
});
