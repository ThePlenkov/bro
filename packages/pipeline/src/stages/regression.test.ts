/**
 * evidence red asks (specs/BRO-21-ship.spec.md §Failure and
 * compensation, S7): a red default branch never reports shipped — it
 * files one P0 `regression` bead under `ship:<run>` and asks
 * fix-forward (default) · revert through the same pipeline · judge.
 * Nothing is pushed to main directly; a revert is a filed bead.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { TaskFilter, TaskInput, TaskRow } from '@broject/core';
import type { AnswerFeed } from '../customer.ts';
import { memoryJournal } from '../journal.ts';
import type { EngineOutcome, EngineResult, StageCall } from '../runner.ts';
import { row } from '../testkit.ts';
import type { EvidenceObservation } from './evidence.ts';
import {
  FIX_FORWARD,
  REGRESSION_QUESTION,
  type RegressionPayload,
  REVERT,
  regressionLabel,
  SHIP_EVIDENCE_VERDICTS,
  shipEvidenceStage,
} from './regression.ts';

const RUN = 'ship-run-7';
const ITEM = 'bro-l42lx';
const SHA = 'deadbeef1234';

function memoryTasks() {
  const rows: TaskRow[] = [];
  const created: TaskInput[] = [];
  const matches = (r: TaskRow, f?: TaskFilter): boolean =>
    (f?.labels ?? []).every(l => r.labels?.includes(l));
  return {
    rows,
    created,
    list: <T extends TaskRow = TaskRow>(f?: TaskFilter): T[] =>
      rows.filter(r => matches(r, f)) as T[],
    create: <T extends TaskRow = TaskRow>(t: TaskInput): T => {
      const r = row(`bro-r${rows.length + 1}`, {
        title: t.title,
        labels: t.labels ?? [],
        priority: t.priority,
      });
      created.push(t);
      rows.push(r);
      return r as T;
    },
  };
}

const red = (): EvidenceObservation => ({
  branch: 'main',
  sha: SHA,
  required: ['ci'],
  checks: [{ name: 'ci', bucket: 'fail' }],
});
const green = (): EvidenceObservation => ({
  branch: 'main',
  sha: SHA,
  required: ['ci'],
  checks: [{ name: 'ci', bucket: 'pass' }],
});

const harness = (obs: () => EvidenceObservation = red) => {
  const tasks = memoryTasks();
  const answers: unknown[] = [];
  let drained = 0;
  const feed = (): AnswerFeed => {
    const upto = answers.length;
    return {
      records: answers.slice(drained, upto),
      consume: () => {
        drained = upto;
      },
    };
  };
  const stage = shipEvidenceStage({ probe: () => obs(), tasks: () => tasks, answers: feed });
  const call = (ctx: Record<string, unknown> = {}): StageCall => ({
    runId: RUN,
    item: ITEM,
    stage: {
      name: 'evidence',
      engine: 'evidence',
      verdicts: [...SHIP_EVIDENCE_VERDICTS],
    } as StageCall['stage'],
    attempt: 1,
    ctx,
    journal: memoryJournal(RUN),
  });
  return {
    tasks,
    stage,
    call,
    answer: (option: string) =>
      answers.push({ kind: 'answer', item: ITEM, answers: { [REGRESSION_QUESTION]: option } }),
  };
};

const result = (o: EngineOutcome): EngineResult => {
  assert.ok(
    typeof o === 'object' && 'verdict' in o,
    `expected a verdict, got ${JSON.stringify(o)}`
  );
  return o;
};
const payload = (o: EngineOutcome): RegressionPayload => result(o).payload as RegressionPayload;

describe('ship evidence — red asks (BRO-21 S7, R10)', () => {
  test('proven passes through — no bead, no question', async () => {
    const h = harness(green);
    const out = result(await h.stage.invoke(h.call()));
    assert.equal(out.verdict, 'proven');
    assert.equal(h.tasks.rows.length, 0);
  });

  test('red files one P0 regression bead under ship:<run>', async () => {
    const h = harness();
    const out = await h.stage.invoke(h.call());
    assert.equal(result(out).verdict, 'red');
    const [bead] = h.tasks.rows;
    assert.ok(bead !== undefined, 'a regression bead is filed');
    assert.equal(payload(out).regression, bead.id);
    assert.equal(bead.priority, 0);
    const labels = new Set(bead.labels);
    for (const l of [`ship:${RUN}`, 'regression', regressionLabel(RUN, SHA)]) {
      assert.ok(labels.has(l), l);
    }
  });

  test('red asks fix-forward (default) / revert / judge', async () => {
    const h = harness();
    const [q] = payload(await h.stage.invoke(h.call())).questions ?? [];
    assert.ok(q !== undefined, 'the red read asks');
    assert.equal(q.id, REGRESSION_QUESTION);
    assert.deepEqual(
      q.options.map(o => o.id),
      [FIX_FORWARD, REVERT, 'judge']
    );
    assert.equal(q.default, FIX_FORWARD);
  });

  test('a re-read of the same red sha reuses the regression bead', async () => {
    const h = harness();
    await h.stage.invoke(h.call());
    const again = payload(await h.stage.invoke(h.call()));
    assert.equal(h.tasks.rows.length, 1);
    assert.equal(again.regression, h.tasks.rows[0]?.id);
  });

  test('unanswered → stays red with the same question; no new bead', async () => {
    const h = harness();
    const first = payload(await h.stage.invoke(h.call()));
    const out = await h.stage.invoke(h.call({ evidence: first }));
    assert.equal(result(out).verdict, 'red');
    assert.deepEqual(
      payload(out).questions?.map(q => q.id),
      [REGRESSION_QUESTION]
    );
    assert.equal(h.tasks.rows.length, 1);
  });

  test('fix-forward → its own verdict; the regression bead stays open', async () => {
    const h = harness();
    const first = payload(await h.stage.invoke(h.call()));
    h.answer(FIX_FORWARD);
    const out = await h.stage.invoke(h.call({ evidence: first }));
    assert.equal(result(out).verdict, FIX_FORWARD);
    assert.equal(payload(out).decision?.option, FIX_FORWARD);
    assert.equal(payload(out).questions, undefined);
    assert.equal(h.tasks.rows.length, 1);
  });

  test('revert → files a P0 revert bead through the pipeline; nothing pushed', async () => {
    const h = harness();
    const first = payload(await h.stage.invoke(h.call()));
    h.answer(REVERT);
    const out = await h.stage.invoke(h.call({ evidence: first }));
    assert.equal(result(out).verdict, REVERT);
    const p = payload(out);
    const rv = h.tasks.rows.find(r => r.id === p.revert);
    assert.ok(rv?.labels?.includes(`ship:${RUN}`));
    assert.ok(rv?.labels?.includes('revert'));
    assert.equal(rv?.priority, 0);
    assert.match(h.tasks.created[1]?.description ?? '', /never pushed to main directly/);
  });

  test('declared verdicts extend the evidence enum', () => {
    assert.deepEqual(
      [...SHIP_EVIDENCE_VERDICTS],
      ['proven', 'red', 'unverifiable', FIX_FORWARD, REVERT]
    );
  });
});
