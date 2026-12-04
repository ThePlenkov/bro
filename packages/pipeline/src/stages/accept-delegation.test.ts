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
const harness = (
  resolve: () => AcceptJudge | Promise<AcceptJudge>,
  over: { emit?: () => void; formula?: typeof SLICE } = {}
) => {
  const formula = over.formula ?? SLICE;
  const channel: unknown[] = [];
  const store: { current: unknown } = { current: undefined };
  const accept = acceptStage({
    emit: over.emit ?? (() => {}),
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
    run: (j: PipelineJournal) => runPipeline(formula, ITEM, opts(j)),
    resume: (j: PipelineJournal) => resumePipeline(formula, ITEM, j, opts(j)),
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

/** A customer-signed accept verdict record for run r1. */
const signedVerdict = (verdict: string, notes?: string, ts = '2026-12-03T12:00:00.000Z') => ({
  kind: 'verdict',
  item: ITEM,
  verdict,
  ...(notes !== undefined ? { notes } : {}),
  accepted_by: CUSTOMER,
  ts,
  signature: signCustomerRecord(KEY, {
    runId: 'r1',
    item: ITEM,
    kind: 'verdict',
    content: verdictDigest({ verdict, notes }),
    signer: CUSTOMER,
    ts,
  }),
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

  test('a NEW invalid row after a handback alerts — an unparseable ts never stalls silently', async () => {
    const { judge, seen } = judgeSaying('accepted', 0.4);
    const h = harness(() => ({ judge, confidence: 0.6 }));
    h.channel.push(delegation());
    const j = memoryJournal('r1');
    assert.equal((await h.run(j)).alert, PARK_ALERTS.judgeAbstained);
    h.channel.push({ ...delegation(), ts: 'not-a-time' });
    const res = await h.resume(j);
    assert.equal(res.alert, PARK_ALERTS.delegationInvalid);
    assert.match(acceptRows(j).at(-1)?.detail ?? '', /unparseable/);
    assert.equal(seen.length, 1);
  });

  test('a backdated worker row after a handback alerts — ts is never the freshness proof', async () => {
    const { judge, seen } = judgeSaying('accepted', 0.4);
    const h = harness(() => ({ judge, confidence: 0.6 }));
    h.channel.push(delegation());
    const j = memoryJournal('r1');
    assert.equal((await h.run(j)).alert, PARK_ALERTS.judgeAbstained);
    h.channel.push(delegation('worker-7', '2020-01-01T00:00:00.000Z'));
    assert.equal((await h.resume(j)).alert, PARK_ALERTS.delegationInvalid);
    assert.equal(seen.length, 1);
  });

  test('the SAME invalid row alerts once — later wakes wait for the customer', async () => {
    const h = harness(() => ({ judge: undefined, confidence: 0.6 }));
    h.channel.push(delegation('worker-7'));
    const j = memoryJournal('r1');
    assert.equal((await h.run(j)).alert, PARK_ALERTS.delegationInvalid);
    assert.equal((await h.resume(j)).outcome, 'park');
    assert.equal((await h.resume(j)).outcome, 'park');
    const alerts = acceptRows(j).filter(r => r.alert === PARK_ALERTS.delegationInvalid);
    assert.equal(alerts.length, 1);
  });

  test('a standing delegation covers the NEXT accept entry after a customer rejection', async () => {
    const { judge, seen } = judgeSaying('accepted', 0.4);
    const h = harness(() => ({ judge, confidence: 0.6 }));
    h.channel.push(delegation());
    const j = memoryJournal('r1');
    assert.equal((await h.run(j)).alert, PARK_ALERTS.judgeAbstained);
    assert.equal(seen.length, 1);
    // the customer takes the handed-back question and rejects with a
    // fix scope — the run re-enters accept through verify
    h.store.current = signedVerdict('rejected', 'tighten the AC');
    await h.resume(j);
    assert.ok(acceptRows(j).some(r => r.verdict === 'rejected'));
    // the re-entry is a fresh question over fresh evidence: the
    // standing delegation answers it ("every question", spec
    // §Interview contract) until the customer revokes with `none`
    assert.equal(seen.length, 2);
  });

  test('a one-verdict accept stage hands back unasked — never a schema throw', async () => {
    const ONE = parsePipelineFormula(
      parse(`
version = 1
[[stages]]
name = "verify"
engine = "e2e"
verdicts = ["verified", "failed"]
[[stages]]
name = "accept"
engine = "accept"
verdicts = ["accepted"]
[transitions]
verify = { verified = "accept", failed = "park" }
accept = { accepted = "end" }
`)
    );
    const { judge, seen } = judgeSaying('accepted', 0.9);
    const h = harness(() => ({ judge, confidence: 0.6 }), { formula: ONE });
    h.channel.push(delegation());
    const res = await h.run(memoryJournal('r1'));
    assert.equal(res.alert, PARK_ALERTS.judgeUnavailable);
    assert.match(res.detail ?? '', /no choice to delegate/);
    assert.equal(seen.length, 0);
  });

  test('a verdict signed while the recheck re-emits outranks the delegation', async () => {
    const { judge, seen } = judgeSaying('accepted', 0.9);
    let emits = 0;
    const h = harness(() => ({ judge, confidence: 0.6 }), {
      emit: () => {
        emits += 1;
        if (emits === 2) {
          // the customer signs a rejection while the recheck's emit is in flight
          h.store.current = signedVerdict('rejected', 'tighten the AC');
        }
      },
    });
    const j = memoryJournal('r1');
    assert.equal((await h.run(j)).outcome, 'park'); // no delegation yet — the customer's question
    h.channel.push(delegation());
    await h.resume(j);
    assert.equal(emits >= 2, true);
    // the in-flight rejection settles THIS entry; the judge only sees
    // the re-entry the rejection opened (the standing delegation)
    const settled = acceptRows(j).filter(r => r.verdict !== undefined);
    assert.equal(settled[0]?.verdict, 'rejected');
    assert.equal(seen.length, settled.length - 1);
  });

  /** A judge leaning accepted at the mutable `conf.value`; `onDecide`
   *  runs mid-call (before the answer returns). */
  const judgeAt = (conf: { value: number }, onDecide: () => void = () => {}) => {
    const seen: number[] = [];
    const judge: JudgeFacade = {
      decide: async (_s, qs) => {
        seen.push(conf.value);
        onDecide();
        const qid = Object.keys(qs)[0] ?? '';
        return {
          answers: {
            [qid]: {
              type: 'choice',
              choice: 'accepted',
              probabilities: {},
              confidence: conf.value,
              decidedBy: 'x',
            },
          },
          model: 'jev-1',
          latencyMs: 1,
          lowConfidence: [],
        };
      },
    };
    return { judge, seen };
  };

  test('a forged-verdict park after a handback never re-asks the judge on the same row', async () => {
    const conf = { value: 0.4 };
    const { judge, seen } = judgeAt(conf);
    const h = harness(() => ({ judge, confidence: 0.6 }));
    h.channel.push(delegation());
    const j = memoryJournal('r1');
    assert.equal((await h.run(j)).alert, PARK_ALERTS.judgeAbstained);
    // a forged customer verdict lands: its own park row follows the handback
    h.store.current = { ...signedVerdict('accepted'), signature: 'forged' };
    assert.equal((await h.resume(j)).alert, PARK_ALERTS.verdictForged);
    // the judge would now lean high — but the SAME delegation row was
    // already consumed by the handback in this entry: never re-asked
    conf.value = 0.95;
    const res = await h.resume(j);
    assert.equal(res.outcome, 'park');
    assert.deepEqual(seen, [0.4]);
    assert.equal(
      acceptRows(j).some(r => r.verdict === 'accepted'),
      false
    );
  });

  test("a delegation revoked while the judge decides never settles — the gate stays the customer's", async () => {
    const conf = { value: 0.95 };
    let h: ReturnType<typeof harness> | undefined;
    const { judge, seen } = judgeAt(conf, () => {
      h?.channel.push(
        delegationRecord({
          runId: 'r1',
          item: ITEM,
          spec: { delegate: 'none' },
          by: CUSTOMER,
          key: KEY,
          ts: '2026-12-03T11:00:00.000Z',
        })
      );
    });
    h = harness(() => ({ judge, confidence: 0.6 }));
    h.channel.push(delegation());
    const j = memoryJournal('r1');
    const res = await h.run(j);
    assert.equal(seen.length, 1);
    assert.equal(res.outcome, 'park');
    assert.equal(
      acceptRows(j).some(r => r.verdict === 'accepted'),
      false
    );
  });

  test('a delegation REPLACED while the judge decides never settles under the old row', async () => {
    const conf = { value: 0.95 };
    let h: ReturnType<typeof harness> | undefined;
    let pushed = false;
    const { judge, seen } = judgeAt(conf, () => {
      if (!pushed) {
        pushed = true;
        // still covers accept, still active — only the identity changed
        h?.channel.push(delegation(CUSTOMER, '2026-12-03T11:00:00.000Z'));
      }
    });
    h = harness(() => ({ judge, confidence: 0.6 }));
    h.channel.push(delegation());
    const j = memoryJournal('r1');
    assert.equal((await h.run(j)).outcome, 'park');
    assert.equal(seen.length, 1);
    assert.equal(
      acceptRows(j).some(r => r.verdict === 'accepted'),
      false
    );
  });

  test('a verdict signed while the judge decides outranks the delegation', async () => {
    const conf = { value: 0.95 };
    let h: ReturnType<typeof harness> | undefined;
    let landed = false;
    const { judge } = judgeAt(conf, () => {
      if (!landed && h !== undefined) {
        landed = true;
        h.store.current = signedVerdict('rejected', 'needs a fix');
      }
    });
    h = harness(() => ({ judge, confidence: 0.6 }));
    h.channel.push(delegation());
    const j = memoryJournal('r1');
    await h.run(j);
    const first = acceptRows(j).find(r => r.verdict !== undefined);
    assert.equal(first?.verdict, 'rejected');
    assert.equal((first?.payload as { decided_by?: string } | undefined)?.decided_by, undefined);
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
