/** Evidence wake timing regression — bro-l42lx.31. A pending evidence
 *  recheck writes no journal row, so the observed check report itself
 *  must be the changing wake input; verdict truth stays the stage's. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RunResult } from './runner.ts';
import { ITEM, repo, SHA, SHIP_TAIL, writeRun } from './wake-fixture.ts';
import { type WakeDeps, wakePipeline } from './wake.ts';

test('pending evidence re-wakes when the observed check state changes (bro-l42lx.31)', async () => {
  const { dir, d } = repo();
  writeRun(d, 'R1', ITEM, [{ stage: 'evidence', intent: 'verify' }]);
  let checks = [{ name: 'build', bucket: 'pending' }];
  const resumed: string[] = [];
  const deps: WakeDeps = {
    dir,
    resolve: async () => ({
      formula: SHIP_TAIL,
      opts: { engines: {}, dir, formulaSha: SHA, admit: () => true },
    }),
    probes: { evidenceState: () => ({ checks }) },
    resume: async (_f, item) => {
      resumed.push(item);
      return {} as RunResult;
    },
  };

  assert.equal((await wakePipeline(deps)).runs[0]?.action, 'woken');
  assert.equal((await wakePipeline(deps)).runs[0]?.action, 'waiting');
  assert.equal(resumed.length, 1, 'an unchanged pending world stays deduped');

  checks = [{ name: 'build', bucket: 'pass' }];
  assert.equal((await wakePipeline(deps)).runs[0]?.action, 'woken');
  assert.equal(resumed.length, 2, 'the settled check changed the wake input immediately');
});
