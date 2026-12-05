/**
 * run-waker suite — specs/bro-v0pvd.3.md. The scan discovers
 * (run,item) anchors off the journal plane, the wake conditions gate
 * `resumePipeline` on world-state probes + the customer channel,
 * and the `<run>.wake.json` sig gate makes every pass idempotent.
 * Hermetic: fake journal dirs, scripted engines, injected probes.
 */
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { holdFileLock, type JudgeFacade, JudgeUnavailable } from '@broject/core';
import { parse } from 'smol-toml';
import {
  appendCustomerRecord,
  type CustomerAnswer,
  contentDigest,
  customerChannelPath,
  fileChannelRows,
  fileVerdictStore,
  signCustomerRecord,
} from './customer.ts';
import { delegationFingerprint, delegationRecord } from './delegation.ts';
import { parsePipelineFormula } from './formula.ts';
import { type JournalRow, pipelineStarterLockPath } from './journal.ts';
import {
  type EngineFn,
  type EngineMap,
  type RunResult,
  resumePipeline,
  runPipeline,
  type StageCall,
} from './runner.ts';
import { SPEC_FORMULA } from './spec-formula.fixture.ts';
import { acceptStage } from './stages/accept.ts';
import { childRunId } from './stages/fanout.ts';
import { specEngineScript, engineSpy as spy, spyEngineMap } from './testkit.ts';
import { type ResolvedRun, scanPipelineRuns, type WakeDeps, wakePipeline } from './wake.ts';
import { acceptPending, CUSTOMER, ITEM, repo, SHA, TS, tmp, writeRun } from './wake-fixture.ts';

const FORMULA = parsePipelineFormula(parse(SPEC_FORMULA));
/** A contract-formula candidate parked at work by the in-flight
 *  semaphore — the capacity-anchor fixture the occupancy tests share. */
const writeSaturatedAtWork = (d: string): void =>
  writeRun(d, 'CAND', 'bro-cand', [
    { stage: 'classify', intent: 'judge', verdict: 'solo' },
    { stage: 'route', intent: 'judge', verdict: 'spawn' },
    { stage: 'intake', intent: 'spec', verdict: 'accepted' },
    {
      stage: 'work',
      intent: 'alert',
      extra: {
        alert: 'stage-saturated',
        resume: 'work',
        detail: 'in_flight 1 reached',
      },
    },
  ]);

/** Engines that carry a resume from accept's settle to `end`:
 *  merge→landed, capture→captured. Everything before the anchor is
 *  already journaled — only post-anchor stages run. */
const tailEngines = (): EngineMap => ({
  'act-gate': (async () => ({ verdict: 'landed' })) as EngineFn,
  learn: (async () => ({ verdict: 'captured' })) as EngineFn,
});

const noKey = (): string | undefined => undefined;

/** A retry-more answer in the wire shape `bro pipeline answer` writes,
 *  optionally MAC-signed under a fixed test key. */
type RetryAnswerInput = { ts: string; key?: string; answers?: unknown };

const retryAnswer = (input: RetryAnswerInput): CustomerAnswer => {
  const answers = input.answers ?? 'retry-more';
  const rec: CustomerAnswer = {
    kind: 'answer',
    item: ITEM,
    answers,
    by: CUSTOMER,
    ts: input.ts,
  };
  if (input.key !== undefined) {
    rec.signature = signCustomerRecord(input.key, {
      runId: 'R1',
      item: ITEM,
      kind: 'answer',
      content: contentDigest(answers),
      signer: CUSTOMER,
      ts: input.ts,
    });
  }
  return rec;
};

/** An attempts-exhausted alert tail with the runner's delegation
 *  consumption baseline (none unless one is supplied). */
const writeAttemptsExhausted = (input: { dir: string; delegationBaseline?: string }): void =>
  writeRun(input.dir, 'R1', ITEM, [
    {
      stage: 'triage',
      intent: 'alert',
      extra: {
        alert: 'attempts-exhausted',
        detail: `3/3 attempts spent — the customer decides [delegation ${input.delegationBaseline ?? 'none'}]`,
        resume: 'triage',
      },
    },
  ]);

/** The attempts-exhausted fixture's wake deps — resume is stubbed:
 *  these tests pin the authorization decision, not the stage drive. */
const attemptWakeDeps = (input: { dir: string; key?: string }): WakeDeps => ({
  dir: input.dir,
  resolve: async () => ({
    formula: TRIAGE_TAIL,
    opts: { engines: {}, dir: input.dir, formulaSha: SHA, admit: () => true },
  }),
  resume: async (_f, item) => ({ item }) as unknown as RunResult,
  channelKey: input.key === undefined ? noKey : () => input.key,
});

const wakeAction = async (deps: WakeDeps) => (await wakePipeline(deps)).runs[0]?.action;

const r1Channel = (input: { dir: string }): string => {
  const channel = customerChannelPath({ dir: input.dir, runId: 'R1' });
  assert.ok(channel !== null);
  return channel;
};

const judgeDelegation = (input: { by: string; ts: string }) =>
  delegationRecord({ runId: 'R1', item: ITEM, spec: { delegate: 'judge' }, ...input });

/** The resolver every test shares — the run spec is ambient here;
 *  prod binds it from the formula sidecar + engine module (.10). */
const resolver =
  (dir: string, engines: EngineMap, formulaSha = SHA): WakeDeps['resolve'] =>
  async (): Promise<ResolvedRun | undefined> => ({
    formula: FORMULA,
    opts: { engines, dir, formulaSha, admit: () => true },
  });

const verdictRecord = (item: string, verdict: string) => ({
  kind: 'verdict' as const,
  item,
  verdict,
  accepted_by: CUSTOMER,
  ts: TS,
});

/** A judge that always leans `accepted` at the given confidence. */
const acceptingJudge = (confidence: () => number): JudgeFacade => ({
  decide: async (_s, qs) => ({
    answers: {
      [Object.keys(qs)[0] ?? '']: {
        type: 'choice',
        choice: 'accepted',
        probabilities: {},
        confidence: confidence(),
        decidedBy: 'systemone',
      },
    },
    model: 'jev-1',
    latencyMs: 1,
    lowConfidence: [],
  }),
});

/** Append an unscoped customer-signed `judge` delegation for run R1. */
const delegateAll = (channel: string, ts: string): void => {
  appendCustomerRecord(
    channel,
    delegationRecord({ runId: 'R1', item: ITEM, spec: { delegate: 'judge' }, by: CUSTOMER, ts })
  );
};

const journalRows = (path: string): JournalRow[] =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter(l => l.trim() !== '')
    .map(l => JSON.parse(l) as JournalRow);

describe('scanPipelineRuns', () => {
  test('discovers one view per (run,item) with the collapsed tail', () => {
    const { dir, d } = repo();
    writeRun(d, 'R1', ITEM, [
      { stage: 'classify', intent: 'judge', verdict: 'solo' },
      { stage: 'route', intent: 'judge' }, // pending — the tail
    ]);
    writeRun(d, 'R2', 'bro-other', [{ stage: 'work', intent: 'spawn' }]);
    const views = scanPipelineRuns(dir);
    assert.equal(views.length, 2);
    const v1 = views.find(v => v.runId === 'R1');
    assert.ok(v1);
    assert.equal(v1.item, ITEM);
    assert.equal(v1.tail.intent, 'judge');
    assert.equal(v1.tail.verdict, undefined);
    assert.equal(v1.formulaSha, SHA);
    assert.equal(v1.customer, CUSTOMER);
  });

  test('outside a repo the plane is empty', () => {
    assert.deepEqual(scanPipelineRuns(tmp()), []);
  });
});

describe('wakePipeline — anchor classes', () => {
  test('a terminal run is skipped — never a wake candidate', async () => {
    const { dir, d } = repo();
    writeRun(d, 'R1', ITEM, [{ stage: 'capture', intent: 'capture', verdict: 'captured' }]);
    const report = await wakePipeline({
      dir,
      resolve: resolver(dir, {}),
    });
    assert.equal(report.scanned, 1);
    assert.equal(report.runs[0].action, 'skipped');
    assert.match(report.runs[0].detail ?? '', /terminal/);
  });

  test('formula drift skips — the waker never wakes a stale spec', async () => {
    const { dir, d } = repo();
    acceptPending(d);
    const report = await wakePipeline({
      dir,
      resolve: resolver(dir, tailEngines(), 'other-sha'),
    });
    assert.equal(report.runs[0].action, 'skipped');
    assert.match(report.runs[0].detail ?? '', /drift/);
  });

  test('an unresolvable run waits for the next pass — never deduped', async () => {
    const { dir, d } = repo();
    acceptPending(d);
    const report = await wakePipeline({ dir, resolve: async () => undefined });
    assert.equal(report.runs[0].action, 'unresolved');
  });

  test('crash-mid-drive residue (settled → stage) always wakes once, then the world decides', async () => {
    const { dir, d } = repo();
    // verify settled 'verified' → transition 'review' — the drive died
    // before review's intent landed. The payload carries complexity so
    // review's gate_on passes and the judge actually invokes.
    writeRun(d, 'R1', ITEM, [
      {
        stage: 'verify',
        intent: 'verify',
        verdict: 'verified',
        extra: { payload: { complexity: 'complex' } },
      },
    ]);
    const engines = tailEngines();
    // review(judge) + accept(emit pending, no verdict) park the run —
    // judge 'push' → accept → emit → pending
    const calls: string[] = [];
    engines.judge = (async (call: StageCall) => {
      calls.push(call.stage.name);
      return { verdict: 'push' };
    }) as EngineFn;
    engines.accept = acceptStage({
      emit: async () => {},
      verdictStore: fileVerdictStore(dir),
      keyFor: noKey,
    });
    engines.fleet = (async () => ({ verdict: 'done' })) as EngineFn;
    engines.e2e = (async () => ({ verdict: 'verified' })) as EngineFn;
    engines.intake = (async () => ({ verdict: 'accepted' })) as EngineFn;
    let resumes = 0;
    const deps: WakeDeps = {
      dir,
      resolve: resolver(dir, engines),
      resume: async (f, i, j, o) => {
        resumes += 1;
        return resumePipeline(f, i, j, o);
      },
    };
    const r1 = await wakePipeline(deps);
    assert.equal(r1.runs[0].action, 'woken');
    assert.equal(resumes, 1);
    assert.deepEqual(calls, ['review']); // resume re-entered at review
    // the run is now pending-emit with no verdict — second pass waits,
    // no second resume (the sig gate + fresh channel agree)
    const r2 = await wakePipeline(deps);
    assert.equal(r2.runs[0].action, 'waiting');
    assert.equal(resumes, 1);
  });
});

describe('wakePipeline — customer channel', () => {
  test('pending emit waits for a verdict; the verdict wakes and settles the gate', async () => {
    const { dir, d } = repo();
    acceptPending(d);
    const engines = tailEngines();
    engines.accept = acceptStage({
      emit: async () => {},
      verdictStore: fileVerdictStore(dir),
      keyFor: noKey,
    });
    let resumes = 0;
    const deps: WakeDeps = {
      dir,
      resolve: resolver(dir, engines),
      // pin the clock at the tail's stamp — age bucket 0, so ONLY a
      // verdict can wake this anchor (the re-emit cadence is covered
      // by its own test)
      now: () => Date.parse(TS) + 100,
      resume: async (f, i, j, o) => {
        resumes += 1;
        return resumePipeline(f, i, j, o);
      },
    };
    const r1 = await wakePipeline(deps);
    assert.equal(r1.runs[0].action, 'waiting');
    assert.equal(resumes, 0);
    // the customer signs — next pass wakes, accept settles 'accepted',
    // merge→capture run to end
    const channel = customerChannelPath({ dir, runId: 'R1' });
    assert.ok(channel !== null);
    appendCustomerRecord(channel, verdictRecord(ITEM, 'accepted'));
    const r2 = await wakePipeline(deps);
    assert.equal(r2.runs[0].action, 'woken');
    assert.equal(resumes, 1);
    // the run ended — a third pass finds no live anchor for it
    const r3 = await wakePipeline(deps);
    const row = r3.runs.find(r => r.item === ITEM);
    assert.ok(row === undefined || row.action === 'skipped');
  });

  test('a standing delegation wakes a pending emit; a judge hand-back re-wakes on the customer', async () => {
    const { dir, d } = repo();
    acceptPending(d);
    let confidence = 0.3;
    const judge = acceptingJudge(() => confidence);
    const engines = tailEngines();
    engines.accept = acceptStage({
      emit: async () => {},
      verdictStore: fileVerdictStore(dir),
      keyFor: noKey,
      delegate: { resolve: () => ({ judge, confidence: 0.6 }), channel: fileChannelRows(dir) },
    });
    const deps: WakeDeps = {
      dir,
      resolve: resolver(dir, engines),
      now: () => Date.parse(TS) + 100,
    };
    const channel = customerChannelPath({ dir, runId: 'R1' });
    assert.ok(channel !== null);
    delegateAll(channel, '2026-01-01T00:00:01.000Z');
    // the delegation wakes the gate; the judge is unsure → handed back
    const r1 = await wakePipeline(deps);
    assert.equal(r1.runs[0].action, 'woken');
    const journalOf = () => journalRows(join(d, 'R1.journal.jsonl'));
    assert.equal(journalOf().at(-1)?.alert, 'judge-abstained');
    // nothing new on the channel → the hand-back waits on the customer
    const r2 = await wakePipeline(deps);
    assert.equal(r2.runs[0].action, 'waiting');
    // a fresh delegation (newer than the hand-back) re-asks the judge
    confidence = 0.9;
    delegateAll(channel, new Date(Date.now() + 60_000).toISOString());
    const r3 = await wakePipeline(deps);
    assert.equal(r3.runs[0].action, 'woken');
    const settled = journalOf().find(r => r.stage === 'accept' && r.verdict === 'accepted');
    assert.equal((settled?.payload as { decided_by?: string } | undefined)?.decided_by, 'judge');
  });

  test('a BACKDATED delegation after a hand-back still wakes the gate — identity, not ts', async () => {
    const { dir, d } = repo();
    acceptPending(d);
    let confidence = 0.3;
    const judge = acceptingJudge(() => confidence);
    const engines = tailEngines();
    engines.accept = acceptStage({
      emit: async () => {},
      verdictStore: fileVerdictStore(dir),
      keyFor: noKey,
      delegate: { resolve: () => ({ judge, confidence: 0.6 }), channel: fileChannelRows(dir) },
    });
    const deps: WakeDeps = {
      dir,
      resolve: resolver(dir, engines),
      now: () => Date.parse(TS) + 100,
    };
    const channel = customerChannelPath({ dir, runId: 'R1' });
    assert.ok(channel !== null);
    delegateAll(channel, '2026-01-01T00:00:01.000Z');
    // every ts below is derived from this instant — the hand-back row
    // is stamped at/after it, so `skewed` always predates the hand-back
    const beforeHandback = Date.now();
    assert.equal((await wakePipeline(deps)).runs[0].action, 'woken');
    const journalOf = () => journalRows(join(d, 'R1.journal.jsonl'));
    assert.equal(journalOf().at(-1)?.alert, 'judge-abstained');
    assert.ok(Date.parse(journalOf().at(-1)?.ts ?? '') >= beforeHandback);
    assert.equal((await wakePipeline(deps)).runs[0].action, 'waiting');
    // a NEW row whose ts predates the hand-back (clock skew) — it was
    // never consumed, so the gate wakes and evaluates it
    confidence = 0.9;
    const skewed = new Date(beforeHandback - 1000).toISOString();
    delegateAll(channel, skewed);
    assert.equal((await wakePipeline(deps)).runs[0].action, 'woken');
    const settled = journalOf().find(r => r.stage === 'accept' && r.verdict === 'accepted');
    assert.equal((settled?.payload as { decided_by?: string } | undefined)?.decided_by, 'judge');
  });

  test("the delegation channel read is item-scoped — a sibling item's row never overrides", () => {
    const { dir } = repo();
    const channel = customerChannelPath({ dir, runId: 'R1' });
    assert.ok(channel !== null);
    delegateAll(channel, '2026-01-01T00:00:01.000Z');
    // a later row for a sibling item on the same run's channel
    appendCustomerRecord(
      channel,
      delegationRecord({
        runId: 'R1',
        item: 'bro-sibling',
        spec: { delegate: 'none' },
        by: CUSTOMER,
        ts: '2026-01-01T00:00:02.000Z',
      })
    );
    const itemless = { kind: 'delegation', delegate: 'judge' };
    appendCustomerRecord(
      channel,
      itemless as unknown as Parameters<typeof appendCustomerRecord>[1]
    );
    const rows = fileChannelRows(dir)({ runId: 'R1', item: ITEM } as StageCall);
    assert.deepEqual(
      rows.map(r => (r as { item?: string }).item),
      [ITEM, undefined],
      'own item + item-less rows (rejected loud by the reader), never the sibling'
    );
  });

  test('a stale pending emit re-fires on the re-emit cadence (crash-window emit)', async () => {
    const { dir, d } = repo();
    acceptPending(d);
    const emitCalls: unknown[] = [];
    const engines = tailEngines();
    engines.accept = acceptStage({
      emit: async (_c, bundle) => {
        emitCalls.push(bundle);
      },
      verdictStore: fileVerdictStore(dir),
      keyFor: noKey,
    });
    const deps: WakeDeps = {
      dir,
      resolve: resolver(dir, engines),
      reemitMs: 1000, // 1s cadence — the 2026-01-01 tail is ancient
      now: () => Date.parse('2026-06-01T00:00:00.000Z'),
    };
    const r = await wakePipeline(deps);
    assert.equal(r.runs[0].action, 'woken');
    assert.equal(emitCalls.length, 1); // the recheck re-emitted idempotently
    // and it re-parked pending — the next pass dedupes on the same
    // world (same channel hash, same age bucket)
    const r2 = await wakePipeline(deps);
    assert.equal(r2.runs[0].action, 'waiting');
  });

  /** A questions-parked intake run with scripted post-anchor engines —
   *  the fixture both customer-input wake tests (answer, delegation)
   *  share: intake re-enters as 'accepted', the tail carries to end. */
  const intakeParkFixture = (dir: string, d: string): { deps: WakeDeps; intakeCalls: string[] } => {
    writeRun(d, 'R1', ITEM, [
      { stage: 'classify', intent: 'judge', verdict: 'solo' },
      { stage: 'route', intent: 'judge', verdict: 'spawn' },
      { stage: 'intake', intent: 'spec', verdict: 'questions' }, // → park
    ]);
    const intakeCalls: string[] = [];
    const engines = tailEngines();
    engines.judge = (async () => ({ verdict: 'push' })) as EngineFn;
    engines.intake = (async call => {
      intakeCalls.push(call.stage.name);
      return { verdict: 'accepted' };
    }) as EngineFn;
    engines.fleet = (async () => ({ verdict: 'done' })) as EngineFn;
    engines.e2e = (async () => ({ verdict: 'verified' })) as EngineFn;
    engines.accept = acceptStage({
      emit: async () => {},
      verdictStore: fileVerdictStore(dir),
      keyFor: noKey,
    });
    return { deps: { dir, resolve: resolver(dir, engines) }, intakeCalls };
  };

  /** The parked round waits before any customer input lands. */
  const assertParkWaits = async (deps: WakeDeps, intakeCalls: string[]): Promise<void> => {
    const r = await wakePipeline(deps);
    assert.equal(r.runs[0].action, 'waiting');
    assert.match(r.runs[0].detail ?? '', /answers/);
    assert.equal(intakeCalls.length, 0);
  };

  test('intake questions park waits on pending answers, wakes on one', async () => {
    const { dir, d } = repo();
    const { deps, intakeCalls } = intakeParkFixture(dir, d);
    await assertParkWaits(deps, intakeCalls);
    const channel = customerChannelPath({ dir, runId: 'R1' });
    assert.ok(channel !== null);
    appendCustomerRecord(channel, {
      kind: 'answer',
      item: ITEM,
      answers: { q1: 'the spec field' },
      ts: TS,
    });
    const r2 = await wakePipeline(deps);
    assert.equal(r2.runs[0].action, 'woken');
    assert.ok(intakeCalls.length >= 1); // intake re-entered and answered
  });

  test('a standing delegation wakes a questions park with no answers (bro-l42lx.14)', async () => {
    const { dir, d } = repo();
    const { deps, intakeCalls } = intakeParkFixture(dir, d);
    // no answers, no delegation — the park waits
    await assertParkWaits(deps, intakeCalls);
    // a customer-signed standing delegation is customer input: the
    // parked question round wakes so the stage settles it through the
    // delegated judge — no kind=answer record is ever written
    const channel = customerChannelPath({ dir, runId: 'R1' });
    assert.ok(channel !== null);
    delegateAll(channel, TS);
    const r2 = await wakePipeline(deps);
    assert.equal(r2.runs[0].action, 'woken');
    assert.ok(intakeCalls.length >= 1); // intake re-entered on the delegation
    // the delegation row is unchanged — a re-park against the same
    // channel dedupes, never loops the wake. 'waiting' is the dedup
    // proof: a failed dedup would re-fire the wake ('woken')
    const r3 = await wakePipeline(deps);
    assert.equal(r3.runs[0].action, 'waiting');
  });
});

describe('wakePipeline — act-gate PR seam', () => {
  test('pending gate waits on the probe; unbound probe never guesses', async () => {
    const { dir, d } = repo();
    writeRun(d, 'R1', ITEM, [
      { stage: 'classify', intent: 'judge', verdict: 'solo' },
      { stage: 'route', intent: 'judge', verdict: 'spawn' },
      { stage: 'intake', intent: 'spec', verdict: 'accepted' },
      { stage: 'work', intent: 'spawn', verdict: 'done' },
      { stage: 'verify', intent: 'verify', verdict: 'verified' },
      { stage: 'review', intent: 'judge', verdict: 'push' },
      { stage: 'accept', intent: 'emit', verdict: 'accepted' },
      { stage: 'merge', intent: 'gate' }, // pending act-gate probe
    ]);
    const engines = tailEngines();
    // no prSettled probe → unevaluated wait, retried each pass
    const r1 = await wakePipeline({ dir, resolve: resolver(dir, engines) });
    assert.equal(r1.runs[0].action, 'waiting');
    assert.match(r1.runs[0].detail ?? '', /probe/);
    // probe says still settling → evaluated wait (sig stored)
    let settled = false;
    const deps: WakeDeps = {
      dir,
      resolve: resolver(dir, engines),
      probes: { prSettled: async () => settled },
    };
    const r2 = await wakePipeline(deps);
    assert.equal(r2.runs[0].action, 'waiting');
    // probe flips → wake; merge's gate engine settles 'landed' → capture → end
    settled = true;
    engines['act-gate'] = (async () => ({ verdict: 'landed' })) as EngineFn;
    engines.learn = (async () => ({ verdict: 'captured' })) as EngineFn;
    const r3 = await wakePipeline(deps);
    assert.equal(r3.runs[0].action, 'woken');
  });
});

describe('wakePipeline — provider walls + capacity', () => {
  test('route queue onwall waits while the provider is walled, wakes when it lifts', async () => {
    const { dir, d } = repo();
    writeRun(d, 'R1', ITEM, [
      { stage: 'classify', intent: 'judge', verdict: 'solo' },
      {
        stage: 'route',
        intent: 'judge',
        verdict: 'queue',
        extra: {
          payload: {
            reason: 'onwall',
            provider: 'devin',
            wall: { provider: 'devin', cause: 'rate_limited', until: '2026-01-02T00:00:00.000Z' },
          },
        },
      }, // → park
    ]);
    const engines = tailEngines();
    engines.judge = (async () => ({ verdict: 'spawn' })) as EngineFn;
    engines.intake = (async () => ({ verdict: 'accepted' })) as EngineFn;
    engines.fleet = (async () => ({ verdict: 'done' })) as EngineFn;
    engines.e2e = (async () => ({ verdict: 'verified' })) as EngineFn;
    engines.accept = acceptStage({
      emit: async () => {},
      verdictStore: fileVerdictStore(dir),
      keyFor: noKey,
    });
    let walls: { provider: string; cause: 'rate_limited'; until?: string }[] = [
      { provider: 'devin', cause: 'rate_limited', until: '2026-01-02T00:00:00.000Z' },
    ];
    const deps: WakeDeps = {
      dir,
      resolve: resolver(dir, engines),
      probes: { walls: async () => walls },
    };
    const r1 = await wakePipeline(deps);
    assert.equal(r1.runs[0].action, 'waiting');
    assert.match(r1.runs[0].detail ?? '', /walled/);
    walls = []; // the wall lifted — next pass wakes, route re-dispatches
    const r2 = await wakePipeline(deps);
    assert.equal(r2.runs[0].action, 'woken');
  });

  test('route queue chain-spent re-asks route while walls stand — the payload names no slot', async () => {
    const { dir, d } = repo();
    writeRun(d, 'R1', ITEM, [
      { stage: 'classify', intent: 'judge', verdict: 'solo' },
      {
        stage: 'route',
        intent: 'judge',
        verdict: 'queue',
        // chain-spent payloads carry no provider — route.ts's dispatch
        // returns bare {verdict:'queue', reason:'chain-spent'}
        extra: { payload: { reason: 'chain-spent', class: 'solo' } },
      }, // → park
    ]);
    const engines = tailEngines();
    engines.judge = (async () => ({ verdict: 'spawn' })) as EngineFn;
    engines.intake = (async () => ({ verdict: 'accepted' })) as EngineFn;
    engines.fleet = (async () => ({ verdict: 'done' })) as EngineFn;
    engines.e2e = (async () => ({ verdict: 'verified' })) as EngineFn;
    engines.accept = acceptStage({
      emit: async () => {},
      verdictStore: fileVerdictStore(dir),
      keyFor: noKey,
    });
    // a wall still stands — but with no recorded slot the waker
    // re-asks route to re-walk the chain rather than waiting for
    // EVERY wall to clear (a freed chain member may already dispatch)
    const deps: WakeDeps = {
      dir,
      resolve: resolver(dir, engines),
      probes: {
        walls: async () => [{ provider: 'devin', cause: 'rate_limited' as const }],
      },
    };
    const r1 = await wakePipeline(deps);
    assert.equal(r1.runs[0].action, 'woken');
    // the same wall set must not re-fire per tick — the reduced sig
    // ({a,w}) dedupes the still-spent re-park
    const r2 = await wakePipeline(deps);
    assert.notEqual(r2.runs[0].action, 'failed');
  });

  test('stage-saturated alert waits for journaled capacity, wakes when a seat frees', async () => {
    const { dir, d } = repo();
    // the candidate: parked at the work door by in_flight=1 saturation
    writeSaturatedAtWork(d);
    // the occupant: a pending spawn intent at work — moving + holding
    // the stage seat (flowTail's crash-window rule)
    writeRun(d, 'SIB', 'bro-sib', [
      { stage: 'classify', intent: 'judge', verdict: 'solo' },
      { stage: 'route', intent: 'judge', verdict: 'spawn' },
      { stage: 'intake', intent: 'spec', verdict: 'accepted' },
      { stage: 'work', intent: 'spawn' }, // pending — occupies
    ]);
    const engines = tailEngines();
    engines.judge = (async () => ({ verdict: 'push' })) as EngineFn;
    // a recheck-capable fleet handler: the sibling's pending spawn
    // attests "didn't land" (undefined) → bounded refire → invoke
    // 'done' → the flow walks on to accept's emit wait, which holds
    // NO seat (the customer-wait exception) — the work seat frees.
    // (A hook-less spawn would halt recheck-unavailable with NO row —
    // the intent stays the anchor and correctly dedupes forever.)
    engines.fleet = {
      invoke: (async () => ({ verdict: 'done' })) as EngineFn,
      recheck: async () => undefined,
    };
    engines.e2e = (async () => ({ verdict: 'verified' })) as EngineFn;
    engines.intake = (async () => ({ verdict: 'accepted' })) as EngineFn;
    engines.accept = acceptStage({
      emit: async () => {},
      verdictStore: fileVerdictStore(dir),
      keyFor: noKey,
    });
    const deps: WakeDeps = { dir, resolve: resolver(dir, engines) };
    // pass 1: the sibling's pending spawn wakes (registry signal) and
    // walks to its accept wait; the candidate still sees the
    // scan-time occupancy → waits. Order-independent: the snapshot is
    // taken before either resume.
    const r1 = await wakePipeline(deps);
    const sib1 = r1.runs.find(r => r.runId === 'SIB');
    const cand1 = r1.runs.find(r => r.runId === 'CAND');
    assert.equal(sib1?.action, 'woken');
    assert.equal(cand1?.action, 'waiting');
    assert.match(cand1?.detail ?? '', /capacity/);
    // pass 2: the sibling now waits on the customer (moving:false) —
    // no seat — the candidate's saturation clears and it resumes
    const r2 = await wakePipeline(deps);
    const cand2 = r2.runs.find(r => r.runId === 'CAND');
    assert.equal(cand2?.action, 'woken');
  });

  test('stage-saturated occupancy ignores a ship parent moving under another formula', async () => {
    const { dir, d } = repo();
    // The round-8 deadlock shape: the parent ship run pends mid-develop
    // while its contract child waits at classify for an in_flight seat.
    writeRun(d, '5de0b5f5', 'bro-zkkgq', [
      {
        stage: 'develop',
        intent: 'develop',
        extra: { formula_sha: 'ship-formula-sha' },
      },
    ]);
    writeRun(d, '5de0b5f5.S1.94427939cc77', 'bro-irfwp', [
      {
        stage: 'classify',
        intent: 'alert',
        extra: {
          alert: 'stage-saturated',
          resume: 'classify',
          detail: 'in_flight 1 reached — 1 item(s) already moving',
        },
      },
    ]);
    const resumed: number[] = [];
    const report = await wakePipeline({
      dir,
      resolve: resolver(dir, {}),
      resume: async () => {
        resumed.push(1);
        return {} as RunResult;
      },
    });
    const child = report.runs.find(r => r.runId === '5de0b5f5.S1.94427939cc77');
    assert.equal(child?.action, 'woken');
    assert.equal(resumed.length, 1); // the cross-formula parent never spent the child's seat
  });

  test('stage-saturated occupancy counts a legacy unstamped mover conservatively', async () => {
    const { dir, d } = repo();
    // the candidate: parked at the work door by in_flight saturation
    writeSaturatedAtWork(d);
    // the occupant: a PRE-STAMPING legacy journal — formula_sha ''
    // proves nothing about its formula. A pending spawn is a live
    // mover; an unplaceable one must spend a seat in every formula's
    // count, never admit the candidate past cap invisibly.
    writeRun(d, 'SIB', 'bro-sib', [{ stage: 'work', intent: 'spawn', extra: { formula_sha: '' } }]);
    const report = await wakePipeline({
      dir,
      resolve: resolver(dir, {}),
      resume: async () => ({}) as RunResult,
    });
    const cand = report.runs.find(r => r.runId === 'CAND');
    assert.equal(cand?.action, 'waiting');
    assert.match(cand?.detail ?? '', /capacity/); // the legacy mover's seat holds
  });
});

describe('wakePipeline — durability', () => {
  test('a live starter lease suppresses wake, but a dead lease remains recoverable', async () => {
    const { dir, d } = repo();
    acceptPending(d);
    const lock = pipelineStarterLockPath({ dir, runId: 'R1' });
    assert.ok(lock);
    const release = holdFileLock(lock, { waitMs: 0, label: 'test starter' });
    try {
      const live = await wakePipeline({ dir, resolve: resolver(dir, tailEngines()) });
      assert.equal(live.runs[0]?.action, 'waiting');
      assert.match(live.runs[0]?.detail ?? '', /starter invocation still live/);
    } finally {
      release();
    }
    const resumed: number[] = [];
    const recovered = await wakePipeline({
      dir,
      resolve: resolver(dir, tailEngines()),
      resume: async () => {
        resumed.push(1);
        return {} as RunResult;
      },
    });
    assert.equal(recovered.runs[0]?.action, 'woken');
    assert.equal(resumed.length, 1);
  });

  test('the journaled machine cap is restored before a wake resume', async () => {
    const { dir, d } = repo();
    writeRun(d, 'R1', ITEM, [
      { stage: 'verify', intent: 'verify', verdict: 'verified', extra: { max_in_flight: 2 } },
    ]);
    let seen: number | undefined;
    const report = await wakePipeline({
      dir,
      resolve: async () => ({
        formula: FORMULA,
        opts: { engines: tailEngines(), dir, formulaSha: SHA },
      }),
      resume: async (_formula, _item, _journal, opts) => {
        seen = opts.maxInFlight;
        return {} as RunResult;
      },
    });
    assert.equal(report.runs[0]?.action, 'woken');
    assert.equal(seen, 2);
  });

  test('a failed resume retries next pass (the failed mark bypasses the sig gate)', async () => {
    const { dir, d } = repo();
    // the firing anchor: intake questions parked, answer already given
    writeRun(d, 'R2', 'bro-q', [{ stage: 'intake', intent: 'spec', verdict: 'questions' }]);
    const engines = tailEngines();
    engines.intake = (async () => ({ verdict: 'declined' })) as EngineFn; // → close, ends the run
    const channel = customerChannelPath({ dir, runId: 'R2' });
    assert.ok(channel !== null);
    appendCustomerRecord(channel, {
      kind: 'answer',
      item: 'bro-q',
      answers: 'yes',
      ts: TS,
    });
    let calls = 0;
    const deps: WakeDeps = {
      dir,
      resolve: resolver(dir, engines),
      resume: async (f, i, j, o) => {
        calls += 1;
        if (calls === 1) {
          throw new Error('transient');
        }
        return resumePipeline(f, i, j, o);
      },
    };
    const r1 = await wakePipeline(deps);
    const q1 = r1.runs.find(r => r.runId === 'R2');
    assert.equal(q1?.action, 'failed');
    assert.match(q1?.detail ?? '', /transient/);
    const r2 = await wakePipeline(deps);
    const q2 = r2.runs.find(r => r.runId === 'R2');
    assert.equal(q2?.action, 'woken'); // retried despite identical inputs
    assert.equal(calls, 2);
  });

  test('a held wake.lock makes the pass a no-op', async () => {
    const { dir, d } = repo();
    acceptPending(d);
    // a FOREIGN holder — the lock dir with a live pid entry (the
    // in-process holdFileLock is re-entrant and can't fake this)
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(join(d, 'wake.lock'), { recursive: true });
    writeFileSync(join(d, 'wake.lock', `h-${process.ppid}`), 'foreign');
    const report = await wakePipeline({ dir, resolve: resolver(dir, tailEngines()) });
    assert.equal(report.locked, true);
    assert.equal(report.scanned, 0);
    const { rmSync } = await import('node:fs');
    rmSync(join(d, 'wake.lock'), { recursive: true, force: true });
    const report2 = await wakePipeline({ dir, resolve: resolver(dir, tailEngines()) });
    assert.equal(report2.locked, false);
    assert.equal(report2.scanned, 1);
  });
});

describe('wakePipeline — pass robustness', () => {
  /** A resume spy that attests nothing — the journal tail stands, so
   *  only the sig gate decides whether the anchor re-wakes. */
  const parkedResume = (): { fn: WakeDeps['resume']; calls: () => number } => {
    let calls = 0;
    const fn: WakeDeps['resume'] = async () => {
      calls += 1;
      return { item: ITEM, outcome: 'park', stage: 'x', ctx: {} } as RunResult;
    };
    return { fn, calls: () => calls };
  };

  test('a throwing probe fails THIS run — the pass still serves the rest', async () => {
    const { dir, d } = repo();
    // R1: pending act-gate intent — its probe throws
    writeRun(d, 'R1', ITEM, [
      { stage: 'classify', intent: 'judge', verdict: 'solo' },
      { stage: 'merge', intent: 'gate' },
    ]);
    // R2: pending emit with no verdict — an ordinary wait
    writeRun(d, 'R2', 'bro-wait', [
      { stage: 'classify', intent: 'judge', verdict: 'solo' },
      { stage: 'accept', intent: 'emit' },
    ]);
    const report = await wakePipeline({
      dir,
      resolve: resolver(dir, tailEngines()),
      // pin the clock at the tail's stamp — R2's emit stays bucket-0
      // (no verdict → a plain wait, no resume)
      now: () => Date.parse(TS) + 100,
      probes: {
        prSettled: async () => {
          throw new Error('probe exploded');
        },
      },
    });
    const r1 = report.runs.find(r => r.runId === 'R1');
    const r2 = report.runs.find(r => r.runId === 'R2');
    assert.equal(r1?.action, 'failed');
    assert.match(r1?.detail ?? '', /decide: probe exploded/);
    assert.equal(r2?.action, 'waiting'); // the loop carried on
  });

  test('an unreadable journal file is skipped + reported, not fatal', async () => {
    const { dir, d } = repo();
    acceptPending(d, 'R1');
    // a DIRECTORY wearing the journal suffix — readdir lists it,
    // fileJournal's read throws EISDIR (not ENOENT)
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(d, 'BROKEN.journal.jsonl'));
    const bad: string[] = [];
    const views = scanPipelineRuns(dir, f => bad.push(f));
    assert.deepEqual(bad, ['BROKEN.journal.jsonl']);
    assert.equal(views.length, 1);
    assert.equal(views[0]?.runId, 'R1');
    const report = await wakePipeline({
      dir,
      resolve: resolver(dir, tailEngines()),
      now: () => Date.parse(TS) + 100, // keep the emit anchor waiting — this test is about the scan
    });
    assert.deepEqual(report.unreadable, ['BROKEN.journal.jsonl']);
    assert.equal(report.scanned, 1);
  });

  test('a same-process second pass reports locked — the file lock is re-entrant', async () => {
    const { dir, d } = repo();
    acceptPending(d);
    const resume = parkedResume();
    const deps: WakeDeps = { dir, resolve: resolver(dir, tailEngines()), resume: resume.fn };
    // p1 runs its synchronous prefix (lock + scan + inflight mark)
    // before its first await — p2 must see the in-flight pass
    const p1 = wakePipeline(deps);
    const p2 = wakePipeline(deps);
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r2.locked, true);
    assert.equal(r2.scanned, 0);
    assert.equal(r1.locked, false);
    assert.equal(r1.scanned, 1);
  });

  test('the dedup mark survives the valid item name __proto__', async () => {
    const { dir, d } = repo();
    // verify settled toward review and the spy changes nothing — the
    // same crash-mid-drive anchor must wake once, then hit the sig gate.
    writeRun(d, 'R1', '__proto__', [{ stage: 'verify', intent: 'verify', verdict: 'verified' }]);
    let calls = 0;
    const deps: WakeDeps = {
      dir,
      resolve: resolver(dir, tailEngines()),
      resume: async () => {
        calls += 1;
        return { item: '__proto__', outcome: 'park', stage: 'review', ctx: {} } as RunResult;
      },
    };
    const first = await wakePipeline(deps);
    const second = await wakePipeline(deps);
    assert.equal(first.runs[0]?.action, 'woken');
    assert.equal(second.runs[0]?.action, 'waiting');
    assert.equal(calls, 1);
  });

  test('a static pending tail re-asks once per reemitMs, never per tick', async () => {
    const { dir, d } = repo();
    // crash-mid-invoke residue on a synchronous engine — the fallthrough
    writeRun(d, 'R1', ITEM, [{ stage: 'review', intent: 'judge' }]);
    const resume = parkedResume();
    const t0 = Date.parse('2026-06-01T00:00:00.000Z');
    let now = t0;
    const deps: WakeDeps = {
      dir,
      resolve: resolver(dir, tailEngines()),
      resume: resume.fn,
      reemitMs: 60_000,
      now: () => now,
    };
    const r1 = await wakePipeline(deps);
    assert.equal(r1.runs[0]?.action, 'woken');
    assert.equal(resume.calls(), 1);
    // same world, same bucket → deduped
    const r2 = await wakePipeline(deps);
    assert.equal(r2.runs[0]?.action, 'waiting');
    assert.equal(resume.calls(), 1);
    // the tail never moved but the cadence bucket rolled — one re-ask
    now = t0 + 60_000;
    const r3 = await wakePipeline(deps);
    assert.equal(r3.runs[0]?.action, 'woken');
    assert.equal(resume.calls(), 2);
  });

  test('an unreadable customer channel fails only the anchors that read it', async () => {
    const { dir, d } = repo();
    // crash-mid-drive residue — its decision never touches the channel
    writeRun(d, 'R1', ITEM, [{ stage: 'review', intent: 'judge' }]);
    // a DIRECTORY wearing the channel file's name — readFileSync
    // throws EISDIR, which channelRows propagates like any seam
    const channel = customerChannelPath({ dir, runId: 'R1' });
    assert.ok(channel !== null);
    mkdirSync(channel);
    const resume = parkedResume();
    const report = await wakePipeline({
      dir,
      resolve: resolver(dir, tailEngines()),
      resume: resume.fn,
    });
    // the crash-resume anchor doesn't consume channel rows — the
    // unreadable file must not fail it
    assert.equal(report.runs[0]?.action, 'woken');
    assert.equal(resume.calls(), 1);
  });
});

/** A ship tail — evidence parks on red until the customer answers. */
const SHIP_TAIL = parsePipelineFormula(
  parse(`
version = 1
[[stages]]
name = "evidence"
engine = "evidence"
verdicts = ["proven", "red", "unverifiable", "fix-forward", "revert"]
[transitions]
evidence = { proven = "end", red = "park", unverifiable = "park", fix-forward = "end", revert = "end" }
`)
);

const TRIAGE_TAIL = parsePipelineFormula(
  parse(`
version = 1
[[stages]]
name = "triage"
engine = "triage"
verdicts = ["clear", "duplicate", "conflict", "superseded", "abandon"]
[transitions]
triage = { clear = "end", duplicate = "park", conflict = "park", superseded = "close", abandon = "abandon" }
`)
);

describe('wakePipeline — ship runs (BRO-21 S7)', () => {
  test('a legacy triage-settle-failed alert wakes on newer customer input', async () => {
    const { dir, d } = repo();
    writeRun(d, 'R1', ITEM, [
      {
        stage: 'triage',
        intent: 'alert',
        extra: { alert: 'triage-settle-failed', detail: 'settled write failed' },
      },
    ]);
    const channel = customerChannelPath({ dir, runId: 'R1' });
    assert.ok(channel !== null);
    appendCustomerRecord(channel, {
      kind: 'answer',
      item: ITEM,
      answers: 'retry the settled writes',
      ts: '2026-01-01T00:01:00.000Z',
    });
    const resumed: string[] = [];
    const report = await wakePipeline({
      dir,
      resolve: async () => ({
        formula: TRIAGE_TAIL,
        opts: { engines: {}, dir, formulaSha: SHA, admit: () => true },
      }),
      resume: async (_f, item) => {
        resumed.push(item);
        return {} as RunResult;
      },
    });
    assert.equal(report.runs[0]?.action, 'woken');
    assert.deepEqual(resumed, [ITEM], 'a reported wake must actually resume the run');
  });

  test('attempts-exhausted waits with no input, wakes on the exact retry-more answer (bro-dhzj7)', async () => {
    const { dir, d } = repo();
    writeAttemptsExhausted({ dir: d });
    const deps = attemptWakeDeps({ dir });
    const waiting = await wakePipeline(deps);
    assert.equal(waiting.runs[0]?.action, 'waiting');
    assert.match(waiting.runs[0]?.detail ?? '', /retry-more/);
    appendCustomerRecord(r1Channel({ dir }), retryAnswer({ ts: '2026-01-01T00:01:00.000Z' }));
    assert.equal(await wakeAction(deps), 'woken');
  });

  test('attempts-exhausted ignores free-form, stale, and malformed retry input', async () => {
    const { dir, d } = repo();
    writeAttemptsExhausted({ dir: d });
    const channel = r1Channel({ dir });
    for (const input of [
      { ts: '2026-01-01T00:01:00.000Z', answers: 'please retry-more' },
      { ts: '2026-01-01T00:02:00.000Z', answers: { answers: 'retry-more' } },
      { ts: TS }, // same instant as the alert — not fresh
      { ts: 'not-a-time' },
    ]) {
      appendCustomerRecord(channel, retryAnswer(input));
    }
    assert.equal(await wakeAction(attemptWakeDeps({ dir })), 'waiting');
  });

  test('attempts-exhausted requires the answer MAC in keyed mode', async () => {
    const { dir, d } = repo();
    writeAttemptsExhausted({ dir: d });
    const deps = attemptWakeDeps({ dir, key: 'wake-test-key' });
    const channel = r1Channel({ dir });
    appendCustomerRecord(channel, retryAnswer({ ts: '2026-01-01T00:01:00.000Z' }));
    assert.equal(await wakeAction(deps), 'waiting', 'an unsigned retry-more is a forgery keyed');
    appendCustomerRecord(
      channel,
      retryAnswer({ ts: '2026-01-01T00:02:00.000Z', key: 'wake-test-key' })
    );
    assert.equal(await wakeAction(deps), 'woken');
  });

  test('attempts-exhausted consumes the baseline delegation and requires a fresh valid row', async () => {
    const { dir, d } = repo();
    const channel = r1Channel({ dir });
    const original = judgeDelegation({ by: CUSTOMER, ts: '2025-12-31T23:59:00.000Z' });
    appendCustomerRecord(channel, original);
    writeAttemptsExhausted({ dir: d, delegationBaseline: delegationFingerprint({ ...original }) });
    const deps = attemptWakeDeps({ dir });
    assert.equal(await wakeAction(deps), 'waiting', 'the parked baseline is already consumed');
    appendCustomerRecord(channel, original);
    assert.equal(await wakeAction(deps), 'waiting', 'replaying the same row is not a new decision');
    appendCustomerRecord(
      channel,
      judgeDelegation({ by: 'worker', ts: '2026-01-01T00:01:00.000Z' })
    );
    assert.equal(
      await wakeAction(deps),
      'waiting',
      'an invalid latest row never authorizes budget'
    );
    appendCustomerRecord(
      channel,
      judgeDelegation({ by: CUSTOMER, ts: '2026-01-01T00:02:00.000Z' })
    );
    assert.equal(await wakeAction(deps), 'woken');
  });

  test('a judge-unavailable wake resumes through wakePipeline and rechecks before any retry', async () => {
    const { dir } = repo();
    const firstEngines = specEngineScript();
    firstEngines.fleet = spy([new JudgeUnavailable('judge backend timed out')]);
    const parked = await runPipeline(FORMULA, ITEM, {
      engines: spyEngineMap(firstEngines),
      dir,
      formulaSha: SHA,
      admit: () => true,
      runId: 'R1',
    });
    assert.equal(parked.outcome, 'park');
    assert.equal(parked.alert, 'judge-unavailable');
    const channel = customerChannelPath({ dir, runId: 'R1' });
    assert.ok(channel !== null);
    appendCustomerRecord(channel, {
      kind: 'answer',
      item: ITEM,
      answers: 'backend recovered',
      ts: new Date(Date.now() + 1_000).toISOString(),
    });
    const invokeAgain = spy([{ verdict: 'done', payload: { pr: 999 } }]);
    let rechecks = 0;
    const waking = specEngineScript();
    waking.judge = spy([{ verdict: 'push', payload: { notes: 'looks good' } }]);
    const engines: EngineMap = {
      ...spyEngineMap(waking),
      fleet: {
        invoke: invokeAgain.fn,
        recheck: () => {
          rechecks += 1;
          return { verdict: 'done', payload: { pr: 7 } };
        },
      },
    };
    const report = await wakePipeline({
      dir,
      resolve: async () => ({
        formula: FORMULA,
        opts: { engines, dir, formulaSha: SHA, admit: () => true },
      }),
    });
    assert.equal(report.runs[0]?.action, 'woken');
    assert.equal(rechecks, 1, 'wakePipeline drove the recheck-first resume path');
    assert.equal(invokeAgain.calls.length, 0, 'the interrupted spawn was never fired twice');
  });

  test('evidence red parks on the regression ask; an answer wakes it', async () => {
    const { dir, d } = repo();
    writeRun(d, 'R1', ITEM, [{ stage: 'evidence', intent: 'verify', verdict: 'red' }]);
    const calls: string[] = [];
    const engines: EngineMap = {
      evidence: (async call => {
        calls.push(call.stage.name);
        return { verdict: 'fix-forward' };
      }) as EngineFn,
    };
    const deps: WakeDeps = {
      dir,
      resolve: async () => ({
        formula: SHIP_TAIL,
        opts: { engines, dir, formulaSha: SHA, admit: () => true },
      }),
    };
    const r1 = await wakePipeline(deps);
    assert.equal(r1.runs[0]?.action, 'waiting');
    assert.match(r1.runs[0]?.detail ?? '', /answers/);
    const channel = customerChannelPath({ dir, runId: 'R1' });
    assert.ok(channel !== null);
    appendCustomerRecord(channel, {
      kind: 'answer',
      item: ITEM,
      answers: { 'evidence-red': 'fix-forward' },
      ts: TS,
    });
    const r2 = await wakePipeline(deps);
    assert.equal(r2.runs[0]?.action, 'woken');
    assert.deepEqual(calls, ['evidence']);
  });

  test('a `bro ship abandon` alert is terminal — never woken', async () => {
    const { dir, d } = repo();
    writeRun(d, 'R1', ITEM, [
      { stage: 'evidence', intent: 'verify', verdict: 'red' },
      { stage: 'evidence', intent: 'alert', extra: { alert: 'ship-abandoned', detail: 'stop' } },
    ]);
    const report = await wakePipeline({ dir, resolve: resolver(dir, {}) });
    assert.equal(report.runs[0]?.action, 'skipped');
    assert.match(report.runs[0]?.detail ?? '', /terminal/);
  });

  test('a late-created child of an abandoned run never resumes; an independent prefixed run does', async () => {
    const { dir, d } = repo();
    writeRun(d, 'R1', ITEM, [
      { stage: 'verify', intent: 'verify', verdict: 'red' },
      { stage: 'verify', intent: 'alert', extra: { alert: 'ship-abandoned', detail: 'stop' } },
    ]);
    // the fanout journaled this child AFTER the abandon cascade scanned
    // the namespace — crash-mid-drive residue that would wake unguarded
    const child = childRunId('R1', 'S1', 0);
    writeRun(d, child, ITEM, [
      {
        stage: 'verify',
        intent: 'verify',
        verdict: 'verified',
        extra: { payload: { complexity: 'complex' } },
      },
    ]);
    // an independent run sharing the dot-prefix but no valid derivation
    // hash is NOT a child — the guard must not touch it
    const independent = 'R1.S1.0000ffff0000';
    writeRun(d, independent, ITEM, [
      {
        stage: 'verify',
        intent: 'verify',
        verdict: 'verified',
        extra: { payload: { complexity: 'complex' } },
      },
    ]);
    const resumed: string[] = [];
    const report = await wakePipeline({
      dir,
      resolve: resolver(dir, {}),
      resume: async (_f, _i, journal) => {
        resumed.push(journal.runId ?? '');
        return {} as RunResult;
      },
    });
    const byRun = new Map(report.runs.map(r => [r.runId, r]));
    assert.equal(byRun.get(child)?.action, 'skipped');
    assert.match(byRun.get(child)?.detail ?? '', /abandoned/);
    assert.equal(byRun.get(independent)?.action, 'woken');
    assert.deepEqual(resumed, [independent]);
  });
});
