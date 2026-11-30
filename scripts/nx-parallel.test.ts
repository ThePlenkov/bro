import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parallelismFor } from './nx-parallel.ts';

test('caps workers by both memory and CPUs', () => {
  assert.equal(parallelismFor(1024 * 1024 * 1024, 8), 2);
  assert.equal(parallelismFor(16 * 1024 * 1024 * 1024, 4), 4);
});

test('always leaves one worker for a constrained host', () => {
  assert.equal(parallelismFor(1, 8), 1);
});
