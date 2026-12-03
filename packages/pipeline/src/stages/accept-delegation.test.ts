/**
 * accept × standing judge delegation (specs/BRO-21-ship.spec.md R3,
 * S2 AC): a customer-signed delegation lets the judge sign accept —
 * the journal records `accepted_by: <customer>` with `decided_by:
 * judge`, the model and the confidence. Low confidence, an
 * unconfigured judge, a non-accept lean, or a worker-written
 * delegation hand the gate back to the customer, and the judge is
 * never re-asked every wake.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { type JudgeFacade, JudgeUnavailable } from '@broject/core';
import { parse } from 'smol-toml';
import { signCustomerRecord, verdictDigest } from '../customer.ts';
import { delegationRecord } from '../delegation.ts';
import { parsePipelineFormula } from '../formula.ts';
import {
  type JournalRow,
  journalRecords,
  memoryJournal,
  type PipelineJournal,
} from '../journal.ts';
import { type EngineResult, PARK_ALERTS, resumePipeline, runPipeline } from '../runner.ts';
import { type AcceptJudge, acceptStage } from './accept.ts';

const ITEM = 'bro-acc2';
const CUSTOMER = 'customer-1';
const KEY = 'channel-key-2';
const SHA = 'cafebabe';
const VERIFY_ROWS = { rows: [{ ac: 'ships', verdict: 'pass', proof: 'run-1' }] };

const SLICE = parsePipelineFormula(
  parse(`
version = 1
[[stages]]
name = "verify"
engine = "e2e"
verdicts = ["verified", "failed"]
[[stages]]
name = "accept"
engine = "accept"
verdicts = ["accepted", "rejected", "abandon"]
[transitions]
verify = { verified = "accept", failed = "park" }
accept = { accepted = "end", rejected = "verify", abandon = "abandon" }
`)
);

/** A judge that answers every question with `choice` at `confidence`. */
const judgeSaying = (choice: string, confidence: number) => {
  const seen: { state: unknown; options: readonly string[] }[] = [];
  const judge: JudgeFacade = {
    decide: async (state, questions) => {
      const [qid, q] = Object.entries(questions)[0] ?? ['', undefined];
      seen.push({ state, options: q?.type === 'choice' ? Object.keys(q.criteria) : [] });
      return {
        answers: {
          [qid]: { type: 'choice', choice, probabilities: {}, confidence, decidedBy: 'systemone' },
        },
        model: 'jev-1',
        latencyMs: 1,
        lowConfidence: [],
      };
    },
  };
  return { judge, seen };
};

/** One delegated-accept harness — the channel rows, the verdict the
 *  store answers, and the judge resolver. */
const harness = (resolve: () => AcceptJudge | Promise<AcceptJudge>) => {
  const channel: unknown[] = [];
  const store: { current: unknown } = { current: undefined };
  const accept = acceptStage({
    emit: () => {},
    verdictStore: () => store.current,
    keyFor: () => KEY,
    delegate: { resolve, channel: () => channel },
  });
  const engines = {
    e2e: async (): Promise<EngineResult> => ({ verdict: 'verified', payload: VERIFY_ROWS }),
    accept,
  };
  const opts = (journal: PipelineJournal) => ({
    engines,
    journal,
    formulaSha: SHA,
    customer: CUSTOMER,
  });
  return {
    channel,
    store,
    run: (j: PipelineJournal) => runPipeline(SLICE, ITEM, opts(j)),
    resume: (j: PipelineJournal) => resumePipeline(SLICE, ITEM, j, opts(j)),
  };
};

const delegation = (by = CUSTOMER, ts = '2026-12-03T10:00:00.000Z', stages?: string[]) =>
  delegationRecord({
    runId: 'r1',
    item: ITEM,
    spec: { delegate: 'judge', ...(stages !== undefined ? { stages } : {}) },
    by,
    key: KEY,
    ts,
  });

const acceptRows = (j: PipelineJournal): JournalRow[] =>
  journalRecords(j.rows()).filter(r => r.stage === 'accept');

const STALE_TS = '2026-12-03T09:00:00.000Z';

/** A settled journal row of the SLICE formula. */
const row = (seq: number, stage: string, verdict: string, payload: unknown): JournalRow => ({
  run_id: 'r1',
  item: ITEM,
  seq,
  stage,
  intent: stage === 'accept' ? 'emit' : 'verify',
  attempt: 1,
  formula_sha: SHA,
  ts: STALE_TS,
  verdict,
  payload,
});

describe('accept — standing judge delegation (R3)', () => {
  test('a delegated accept journals accepted_by the customer AND decided_by judge', async () => {
    const { judge, seen } = judgeSaying('accepted', 0.9);
    const h = harness(() => ({ judge, confidence: 0.6 }));
    h.channel.push(delegation());
    const j = memoryJournal('r1');
    const res = await h.run(j);
    assert.equal(res.outcome, 'end');
    const settled = acceptRows(j).find(r => r.verdict === 'accepted');
    assert.deepEqual(settled?.payload, {
      accepted_by: CUSTOMER,
      decided_by: 'judge',
      model: 'jev-1',
      confidence: 0.9,
    });
    // a choice over the other options plus the stage payload
    assert.deepEqual(seen[0]?.options, ['accepted', 'rejected', 'abandon']);
    assert.equal((seen[0]?.state as { payload: { item: string } } | undefined)?.payload.item, ITEM);
  });

  test('a stage-scoped delegation that omits accept never asks the judge', async () => {
    const { judge, seen } = judgeSaying('accepted', 0.9);
    const h = harness(() => ({ judge, confidence: 0.6 }));
    h.channel.push(delegation(CUSTOMER, undefined, ['triage']));
    const res = await h.run(memoryJournal('r1'));
    assert.equal(res.outcome, 'park');
    assert.equal(res.alert, undefined); // waits on the customer
    assert.equal(seen.length, 0);
  });

  test('low confidence re-asks the customer — parked judge-abstained, never re-judged', async () => {
    const { judge, seen } = judgeSaying('accepted', 0.4);
    const h = harness(() => ({ judge, confidence: 0.6 }));
    h.channel.push(delegation());
    const j = memoryJournal('r1');
    const res = await h.run(j);
    assert.equal(res.outcome, 'park');
    assert.equal(res.alert, PARK_ALERTS.judgeAbstained);
    assert.equal(seen.length, 1);
    // a wake with nothing new: the question is the customer's — the
    // judge is not asked again
    const res2 = await h.resume(j);
    assert.equal(res2.outcome, 'park');
    assert.equal(seen.length, 1);
    // the customer answers — their own signed verdict settles
    h.store.current = {
      kind: 'verdict',
      item: ITEM,
      verdict: 'accepted',
      accepted_by: CUSTOMER,
      ts: '2026-12-03T12:00:00.000Z',
      signature: signCustomerRecord(KEY, {
        runId: 'r1',
        item: ITEM,
        kind: 'verdict',
        content: verdictDigest({ verdict: 'accepted', notes: undefined }),
        signer: CUSTOMER,
        ts: '2026-12-03T12:00:00.000Z',
      }),
    };
    const res3 = await h.resume(j);
    assert.equal(res3.outcome, 'end');
    const settled = acceptRows(j).find(r => r.verdict === 'accepted');
    assert.equal((settled?.payload as { decided_by?: string } | undefined)?.decided_by, undefined);
  });

  test('a fresh delegation after a handback asks the judge again', async () => {
    let confidence = 0.4;
    const seen: number[] = [];
    const judge: JudgeFacade = {
      decide: async (_s, qs) => {
        seen.push(confidence);
        const qid = Object.keys(qs)[0] ?? '';
        return {
          answers: {
            [qid]: {
              type: 'choice',
              choice: 'accepted',
              probabilities: {},
              confidence,
              decidedBy: 'x',
            },
          },
          model: 'jev-1',
          latencyMs: 1,
          lowConfidence: [],
        };
      },
    };
    const h = harness(() => ({ judge, confidence: 0.6 }));
    h.channel.push(delegation(CUSTOMER, '2026-01-01T00:00:00.000Z'));
    const j = memoryJournal('r1');
    assert.equal((await h.run(j)).alert, PARK_ALERTS.judgeAbstained);
    confidence = 0.95;
    h.channel.push(delegation(CUSTOMER, new Date(Date.now() + 60_000).toISOString()));
    assert.equal((await h.resume(j)).outcome, 'end');
    assert.deepEqual(seen, [0.4, 0.95]);
  });

  test('a judge leaning rejected hands back — only an accept is delegable', async () => {
    const { judge } = judgeSaying('rejected', 0.99);
    const h = harness(() => ({ judge, confidence: 0.6 }));
    h.channel.push(delegation());
    const res = await h.run(memoryJournal('r1'));
    assert.equal(res.alert, PARK_ALERTS.judgeAbstained);
  });

  test('an unconfigured judge hands back judge-unavailable — no silent default', async () => {
    const h = harness(() => ({ judge: undefined, confidence: 0.6 }));
    h.channel.push(delegation());
    const res = await h.run(memoryJournal('r1'));
    assert.equal(res.alert, PARK_ALERTS.judgeUnavailable);
  });

  test('a resolver throwing JudgeUnavailable reads judge-unavailable', async () => {
    const h = harness(() => {
      throw new JudgeUnavailable('no backend');
    });
    h.channel.push(delegation());
    const j = memoryJournal('r1');
    const res = await h.run(j);
    assert.equal(res.alert, PARK_ALERTS.judgeUnavailable);
    assert.match(acceptRows(j).at(-1)?.detail ?? '', /no backend/);
  });

  test('a worker-written delegation parks delegation-invalid — the judge is never asked', async () => {
    const { judge, seen } = judgeSaying('accepted', 0.99);
    const h = harness(() => ({ judge, confidence: 0.6 }));
    h.channel.push(delegation('worker-7'));
    const res = await h.run(memoryJournal('r1'));
    assert.equal(res.alert, PARK_ALERTS.delegationInvalid);
    assert.equal(seen.length, 0);
  });

  test('a forged delegation (no MAC under a configured key) parks delegation-invalid', async () => {
    const { judge, seen } = judgeSaying('accepted', 0.99);
    const h = harness(() => ({ judge, confidence: 0.6 }));
    const { signature: _drop, ...unsigned } = delegation();
    h.channel.push(unsigned);
    const res = await h.run(memoryJournal('r1'));
    assert.equal(res.alert, PARK_ALERTS.delegationInvalid);
    assert.equal(seen.length, 0);
  });

  test('a stale rejection stays spent after a delegated settle — any entry consumes', async () => {
    const j = memoryJournal('r1');
    j.append(row(1, 'verify', 'verified', VERIFY_ROWS));
    j.append(row(2, 'accept', 'rejected', { accepted_by: CUSTOMER, notes: 'fix', ts: STALE_TS }));
    j.append(
      row(3, 'accept', 'accepted', {
        accepted_by: CUSTOMER,
        decided_by: 'judge',
        model: 'jev-1',
        confidence: 0.9,
      })
    );
    const stale = {
      kind: 'verdict',
      item: ITEM,
      verdict: 'rejected',
      notes: 'fix',
      accepted_by: CUSTOMER,
      ts: STALE_TS,
    };
    const accept = acceptStage({
      emit: () => {},
      verdictStore: () => stale,
      keyFor: () => undefined,
    });
    const stage = SLICE.stages.find(s => s.name === 'accept');
    assert.ok(stage !== undefined);
    const out = await accept.invoke({
      runId: 'r1',
      item: ITEM,
      stage,
      attempt: 1,
      customer: CUSTOMER,
      ctx: {},
      journal: j,
    } as Parameters<typeof accept.invoke>[0]);
    assert.equal(out, 'pending');
  });
});
