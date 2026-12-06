/** Regression: ship run ids stay inside the store directory. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertRunId } from './ship-store.ts';

test('assertRunId rejects path-traversal ids and accepts the documented token alphabet', () => {
  for (const run of ['../outside', '..', '.', 'a/b', 'a\\b', '']) {
    assert.throws(() => assertRunId(run), /unsafe run id/);
  }

  for (const run of [
    'ship-7-abcdef123456',
    'parent.S1.190c6e3ccaf6',
    'RUN_with-token.alpha',
    '..leading-dots-are-still-a-token',
  ]) {
    assert.doesNotThrow(() => assertRunId(run));
  }
});
