/**
 * The judge-outage and attempts-exhausted runner contract
 * (bro-l42lx.24, bro-dhzj7) — a judge timeout in ANY delegated settle
 * or judge-backed seam parks customer-wakeable instead of crashing
 * the runSpecPipeline, and a spent attempt budget carries the customer ask. The
 * harness mirrors runner.test.ts's shape — same TOML fixture, same
 * spy idioms — scoped to the outage paths.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { JudgeUnavailable } from '@broject/core';
import { type JournalRow, journalRecords, memoryJournal, type PipelineJournal } from './journal.ts';
import { type EngineMap, PARK_ALERTS, resumePipeline } from './runner.ts';
import {
  crashingSpecScript,
  runSpecPipeline,
  specEngineScript,
  specPipelineFormula,
  specPipelineSha,
  engineSpy as spy,
  spyEngineMap,
} from './testkit.ts';

const records = (j: PipelineJournal): JournalRow[] => journalRecords(j.rows());

/** The waking engine map after a work-stage outage — review is the
 *  only judge call left, so its script starts at the push verdict. */
const wakingWithFleet = (fleet: EngineMap['fleet']): EngineMap => {
  const waking = specEngineScript();
  waking.judge = spy([{ verdict: 'push', payload: { notes: 'looks good' } }]);
  return { ...spyEngineMap(waking), fleet };
};

const resumeWork = (j: PipelineJournal, fleet: EngineMap['fleet']) =>
  resumePipeline(specPipelineFormula, 'bro-7d5nb.2', j, {
    engines: wakingWithFleet(fleet),
    formulaSha: specPipelineSha,
    admit: () => true,
  });

describe('judge unavailability — parks, never crashes (bro-l42lx.24)', () => {
  test('an invoke throwing JudgeUnavailable parks judge-unavailable, alert journaled, no crash', async () => {
    const j = memoryJournal('ju1');
    const e = specEngineScript();
    e.fleet = spy([new JudgeUnavailable('judge backend timed out')]);
    const res = await runSpecPipeline(spyEngineMap(e), { runId: 'ju1' }, j);
    assert.equal(res.outcome, 'park');
    assert.equal(res.alert, PARK_ALERTS.judgeUnavailable);
    assert.match(res.detail ?? '', /judge backend timed out/);
    // the ask rides the detail — the customer can retry or abandon
    assert.match(res.detail ?? '', /bro pipeline answer/);
    assert.match(res.detail ?? '', /bro ship abandon/);
    const alert = records(j).find(r => r.alert === PARK_ALERTS.judgeUnavailable);
    assert.ok(
      alert !== undefined,
      'the outage is journaled — never an empty-crash runSpecPipeline'
    );
    assert.equal(alert.stage, 'work');
    assert.equal(alert.resume, 'work');
    const intent = records(j).find(
      r => r.stage === 'work' && r.verdict === undefined && r.alert === undefined
    );
    assert.equal(alert.pending_seq, intent?.seq, 'the alert preserves its write-ahead intent');
  });

  test('the outage park rechecks the preserved intent before a fresh attempt', async () => {
    const j = memoryJournal('ju2');
    const e = specEngineScript();
    e.fleet = spy([new JudgeUnavailable('judge backend timed out')]);
    await runSpecPipeline(spyEngineMap(e), { runId: 'ju2' }, j);
    const fleet2 = spy([{ verdict: 'done', payload: { pr: 7 } }]);
    let rechecks = 0;
    const res = await resumeWork(j, {
      invoke: fleet2.fn,
      recheck: () => {
        rechecks += 1;
        return undefined; // attested: the interrupted spawn never landed
      },
    });
    assert.equal(res.outcome, 'end');
    assert.equal(rechecks, 1, 'the write-ahead intent is checked before any retry');
    assert.equal(fleet2.calls[0]?.stage.name, 'work');
    assert.equal(fleet2.calls[0]?.attempt, 2, 'the interrupted invoke still consumed one attempt');
  });

  test('a landed side effect is settled from recheck — the outage wake never invokes it twice', async () => {
    const j = memoryJournal('ju2b');
    const e = specEngineScript();
    e.fleet = spy([new JudgeUnavailable('judge backend timed out')]);
    await runSpecPipeline(spyEngineMap(e), { runId: 'ju2b' }, j);
    const invokeAgain = spy([{ verdict: 'done', payload: { pr: 999 } }]);
    let rechecks = 0;
    const res = await resumeWork(j, {
      invoke: invokeAgain.fn,
      recheck: () => {
        rechecks += 1;
        return { verdict: 'done', payload: { pr: 7 } };
      },
    });
    assert.equal(res.outcome, 'end');
    assert.equal(rechecks, 1);
    assert.equal(invokeAgain.calls.length, 0, 'recheck attestation settles the original effect');
  });

  test('a non-judge error still crashes — the crash-marker contract stands', async () => {
    const e = specEngineScript();
    e.fleet = spy([new Error('the workspace exploded')]);
    await assert.rejects(runSpecPipeline(spyEngineMap(e)), /workspace exploded/);
  });

  test('a spawn recheck outage journals a durable alert linked to the open intent', async () => {
    const j = memoryJournal('ju2c');
    const e = specEngineScript();
    e.fleet = spy(['pending']); // verdict-less spawn intent — the crash window
    const first = await runSpecPipeline(spyEngineMap(e), { runId: 'ju2c' }, j);
    assert.equal(first.outcome, 'park');
    const res = await resumeWork(j, {
      invoke: spy([{ verdict: 'done' }]).fn,
      recheck: async () => {
        throw new JudgeUnavailable('judge backend timed out');
      },
    });
    assert.equal(res.outcome, 'park');
    assert.equal(res.alert, PARK_ALERTS.judgeUnavailable);
    const rows = records(j);
    const alert = rows.find(r => r.alert === PARK_ALERTS.judgeUnavailable);
    const intent = rows.find(
      r => r.stage === 'work' && r.verdict === undefined && r.alert === undefined
    );
    assert.ok(alert !== undefined, 'an admit-intent recheck outage still leaves a wakeable anchor');
    assert.equal(alert.pending_seq, intent?.seq);
  });

  test('a recheck throwing JudgeUnavailable parks the wake instead of crashing it', async () => {
    const j = memoryJournal('ju3');
    const e = specEngineScript();
    e.e2e = spy(['pending']); // verdict-less verify intent — the resume anchor
    const first = await runSpecPipeline(spyEngineMap(e), { runId: 'ju3' }, j);
    assert.equal(first.outcome, 'park');
    const rechecking = {
      invoke: spy([{ verdict: 'verified' }]).fn,
      recheck: async () => {
        throw new JudgeUnavailable('judge backend timed out');
      },
    };
    const res = await resumePipeline(specPipelineFormula, 'bro-7d5nb.2', j, {
      engines: { ...spyEngineMap(specEngineScript()), e2e: rechecking },
      formulaSha: specPipelineSha,
      admit: () => true,
    });
    assert.equal(res.outcome, 'park');
    assert.equal(res.alert, PARK_ALERTS.judgeUnavailable);
    assert.ok(records(j).some(r => r.alert === PARK_ALERTS.judgeUnavailable));
  });
});

describe('attempts-exhausted carries the customer ask (bro-dhzj7)', () => {
  test('the retry-budget park detail names retry-more, delegation and abandon', async () => {
    const e = crashingSpecScript();
    const res = await runSpecPipeline(spyEngineMap(e));
    assert.equal(res.alert, PARK_ALERTS.attemptsExhausted);
    assert.match(res.detail ?? '', /3\/3 attempts spent/);
    assert.match(res.detail ?? '', /bro pipeline answer/);
    assert.match(res.detail ?? '', /delegation row/);
    assert.match(res.detail ?? '', /bro ship abandon/);
  });
});
