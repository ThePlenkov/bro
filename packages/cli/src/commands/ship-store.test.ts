/**
 * Ship run store boundary (BRO-47 R1) — a wrong-schema record is
 * rejected, never half-trusted.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseShipRun } from './ship-store.ts';

describe('parseShipRun', () => {
  test('returns null for a run record with the wrong schema version', () => {
    const wrongSchema = {
      schema: 99,
      run: 'ship-7-abc123def456',
      target: { repo: 'o/r', pr: 7, link: 'https://github.com/o/r/pull/7' },
      entry: 'merge',
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      stage: 'merge',
      verdict: 'running',
      stages: [],
    };

    assert.equal(parseShipRun(wrongSchema), null);
  });
});
