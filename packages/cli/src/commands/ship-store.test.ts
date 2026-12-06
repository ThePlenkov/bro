/** Regression: the ship store refuses records written for another schema. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseShipRun, SHIP_SCHEMA, type ShipRun } from './ship-store.ts';

const CURRENT_RUN: ShipRun = {
  schema: SHIP_SCHEMA,
  run: 'ship-7-abcdef123456',
  target: { repo: 'owner/repo', pr: 7, link: '[#7](https://example.test/pull/7)' },
  entry: 'merge',
  startedAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  stage: 'evidence',
  verdict: 'running',
  stages: [{ stage: 'merge', status: 'done', at: '2026-01-01T00:00:00.000Z' }],
};

test('parseShipRun returns null for a run record with the wrong schema version', () => {
  assert.deepEqual(parseShipRun(CURRENT_RUN), CURRENT_RUN);
  assert.equal(parseShipRun({ ...CURRENT_RUN, schema: SHIP_SCHEMA + 1 }), null);
  assert.equal(parseShipRun({ ...CURRENT_RUN, schema: SHIP_SCHEMA - 1 }), null);
});
