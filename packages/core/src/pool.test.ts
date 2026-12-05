import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { pooled } from './pool.ts';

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
    await pooled(
      Array.from({ length: 20 }, (_, i) => i),
      4,
      async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise(r => setTimeout(r, 2));
        active -= 1;
      }
    );
    assert.ok(peak <= 4, `peak ${peak} exceeded cap 4`);
    assert.ok(peak > 1, `peak ${peak} — no overlap at all`);
  });

  test('cap <= 0 clamps to one serial worker', async () => {
    let active = 0;
    let peak = 0;
    await pooled([1, 2, 3], 0, async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(r => setTimeout(r, 1));
      active -= 1;
    });
    assert.equal(peak, 1);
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
});
