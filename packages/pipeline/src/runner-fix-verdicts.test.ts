import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PipelineFormula } from './formula.ts';
import { journalRecords, memoryJournal } from './journal.ts';
import { resumePipeline } from './runner.ts';
import { engineSpy as spy } from './testkit.ts';

const SHA = 'deadbeef';

/** A custom scoped-fix verdict is durable run state: the wake restores the
 *  journaled set without the caller re-passing the creation-time option. */
test('journaled custom fixVerdicts restore on resume without re-passing the option', async () => {
  const formula: PipelineFormula = {
    kind: 'pipeline',
    version: 1,
    limits: { in_flight: 1 },
    stages: [
      { name: 'review', engine: 'judge', verdicts: ['redo'] },
      { name: 'work', engine: 'fleet', verdicts: ['done'] },
    ],
    transitions: {
      review: { redo: 'work' },
      work: { done: 'end' },
    },
  };
  const j = memoryJournal('custom-fix-run');
  j.append({
    run_id: 'custom-fix-run',
    item: 'fx-custom',
    seq: 1,
    stage: 'review',
    intent: 'judge',
    attempt: 1,
    verdict: 'redo',
    payload: { notes: 'repair the custom verdict path' },
    fix_verdicts: ['redo'],
    formula_sha: SHA,
    ts: new Date().toISOString(),
  });
  const fleet = spy([{ verdict: 'done' }]);
  const res = await resumePipeline(formula, 'fx-custom', j, {
    engines: { fleet: fleet.fn },
    formulaSha: SHA,
    admit: () => true,
  });
  assert.equal(res.outcome, 'end');
  assert.equal(fleet.calls[0].fixRound, 1);
  assert.equal(fleet.calls[0].notes, 'repair the custom verdict path');
  assert.ok(journalRecords(j.rows()).every(r => r.fix_verdicts?.at(0) === 'redo'));
});
