/**
 * The judge-outage and attempts-exhausted runner contract
 * (bro-l42lx.24, bro-dhzj7) — a judge timeout in ANY delegated settle
 * or judge-backed seam parks customer-wakeable instead of crashing
 * the run, and a spent attempt budget carries the customer ask. The
 * harness mirrors runner.test.ts's shape — same TOML fixture, same
 * spy idioms — scoped to the outage paths.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { JudgeUnavailable } from '@broject/core';
import { parse } from 'smol-toml';
import { parsePipelineFormula } from './formula.ts';
import { type JournalRow, journalRecords, memoryJournal, type PipelineJournal } from './journal.ts';
import {
  type EngineMap,
  PARK_ALERTS,
  type RunOptions,
  resumePipeline,
  runPipeline,
} from './runner.ts';
import { SPEC_FORMULA } from './spec-formula.fixture.ts';
import { type EngineSpy as Spy, engineSpy as spy } from './testkit.ts';

const FORMULA = parsePipelineFormula(parse(SPEC_FORMULA));
const SHA = 'deadbeef';

const happyScript = () => ({
  judge: spy([
    { verdict: 'solo', payload: { group: 'solo', complexity: 'complex', rank: 1 } },
    {
      verdict: 'spawn',
      payload: { class: 'interactive', kind: 'ts', orch: 'foreground', timing: 'now' },
    },
    { verdict: 'push', payload: { notes: 'looks good' } },
  ]),
  intake: spy([{ verdict: 'accepted' }, { verdict: 'accepted' }]),
  fleet: spy([{ verdict: 'done', payload: { pr: 42 } }]),
  e2e: spy([
    {
      verdict: 'verified',
      payload: {
        rows: [{ ac: 'ships', verdict: 'pass', proof: { kind: 'test-run', ref: 'run-1' } }],
      },
    },
  ]),
  accept: spy([{ verdict: 'accepted', payload: { accepted_by: 'customer-1' } }]),
  'act-gate': spy([{ verdict: 'landed' }]),
  learn: spy([{ verdict: 'captured', payload: { lessons: 0, followups: [] } }]),
});

const emap = (e: Record<string, Spy>): EngineMap =>
  Object.fromEntries(Object.entries(e).map(([k, s]) => [k, s.fn])) as EngineMap;

const run = (engines: EngineMap, opts: Partial<RunOptions> = {}, journal = memoryJournal()) =>
  runPipeline(FORMULA, 'bro-7d5nb.2', {
    engines,
    journal,
    formulaSha: SHA,
    admit: () => true,
    ...opts,
  });

const records = (j: PipelineJournal): JournalRow[] => journalRecords(j.rows());

describe('judge unavailability — parks, never crashes (bro-l42lx.24)', () => {
  test('an invoke throwing JudgeUnavailable parks judge-unavailable, alert journaled, no crash', async () => {
    const j = memoryJournal('ju1');
    const e = happyScript();
    e.fleet = spy([new JudgeUnavailable('judge backend timed out')]);
    const res = await run(emap(e), { runId: 'ju1' }, j);
    assert.equal(res.outcome, 'park');
    assert.equal(res.alert, PARK_ALERTS.judgeUnavailable);
    assert.match(res.detail ?? '', /judge backend timed out/);
    // the ask rides the detail — the customer can retry or abandon
    assert.match(res.detail ?? '', /bro pipeline answer/);
    assert.match(res.detail ?? '', /bro ship abandon/);
    const alert = records(j).find(r => r.alert === PARK_ALERTS.judgeUnavailable);
    assert.ok(alert !== undefined, 'the outage is journaled — never an empty-crash run');
    assert.equal(alert.stage, 'work');
    assert.equal(alert.resume, 'work');
  });

  test('the outage park wakes into a fresh attempt — a recovered backend settles the stage', async () => {
    const j = memoryJournal('ju2');
    const e = happyScript();
    e.fleet = spy([new JudgeUnavailable('judge backend timed out')]);
    await run(emap(e), { runId: 'ju2' }, j);
    const fleet2 = spy([{ verdict: 'done', payload: { pr: 7 } }]);
    // the resume re-enters at work — the only judge call left on the
    // path is review's, so its script starts at the push verdict
    const waking = happyScript();
    waking.judge = spy([{ verdict: 'push', payload: { notes: 'looks good' } }]);
    const res = await resumePipeline(FORMULA, 'bro-7d5nb.2', j, {
      engines: { ...emap(waking), fleet: fleet2.fn },
      formulaSha: SHA,
      admit: () => true,
    });
    assert.equal(res.outcome, 'end');
    assert.equal(fleet2.calls[0]?.stage.name, 'work');
    assert.equal(fleet2.calls[0]?.attempt, 1); // fresh budget on wake
  });

  test('a non-judge error still crashes — the crash-marker contract stands', async () => {
    const e = happyScript();
    e.fleet = spy([new Error('the workspace exploded')]);
    await assert.rejects(run(emap(e)), /workspace exploded/);
  });

  test('a recheck throwing JudgeUnavailable parks the wake instead of crashing it', async () => {
    const j = memoryJournal('ju3');
    const e = happyScript();
    e.e2e = spy(['pending']); // verdict-less verify intent — the resume anchor
    const first = await run(emap(e), { runId: 'ju3' }, j);
    assert.equal(first.outcome, 'park');
    const rechecking = {
      invoke: spy([{ verdict: 'verified' }]).fn,
      recheck: async () => {
        throw new JudgeUnavailable('judge backend timed out');
      },
    };
    const res = await resumePipeline(FORMULA, 'bro-7d5nb.2', j, {
      engines: { ...emap(happyScript()), e2e: rechecking },
      formulaSha: SHA,
      admit: () => true,
    });
    assert.equal(res.outcome, 'park');
    assert.equal(res.alert, PARK_ALERTS.judgeUnavailable);
    assert.ok(records(j).some(r => r.alert === PARK_ALERTS.judgeUnavailable));
  });
});

describe('attempts-exhausted carries the customer ask (bro-dhzj7)', () => {
  test('the retry-budget park detail names retry-more, delegation and abandon', async () => {
    const e = happyScript();
    e.fleet = spy([
      { verdict: 'crash' },
      { verdict: 'crash' },
      { verdict: 'crash' },
      { verdict: 'crash' },
    ]);
    const res = await run(emap(e));
    assert.equal(res.alert, PARK_ALERTS.attemptsExhausted);
    assert.match(res.detail ?? '', /3\/3 attempts spent/);
    assert.match(res.detail ?? '', /bro pipeline answer/);
    assert.match(res.detail ?? '', /delegation row/);
    assert.match(res.detail ?? '', /bro ship abandon/);
  });
});
