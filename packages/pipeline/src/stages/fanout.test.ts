/**
 * fanout — the develop stage (specs/BRO-21-ship.spec.md slice S6 AC:
 * independent slices proceed when one parks — R7, R10).
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { TaskInput, TaskRow } from '@broject/core';
import { parse } from 'smol-toml';
import type { AnswerFeed } from '../customer.ts';
import { parsePipelineFormula } from '../formula.ts';
import { memoryJournal, type PipelineJournal } from '../journal.ts';
import { resumePipeline, runPipeline, SATURATION_ALERT, type StageCall } from '../runner.ts';
import { row } from '../testkit.ts';
import {
  ABANDON_SLICE,
  type ChildOutcome,
  childRunId,
  depOrder,
  type FanoutChild,
  FanoutError,
  type FanoutPayload,
  fanoutStage,
  provenChildRunId,
  RESCOPE,
  sliceQuestionId,
  WAIT,
} from './fanout.ts';
import type { QuestionDelegate } from './asked.ts';
import type { SliceTasks } from './compensation.ts';
import type { InceptSlice } from './incept.ts';

const ITEM = 'ship-6';
const RUN = 'run6';

const MOLECULE = parsePipelineFormula(
  parse(`
version = 1
[[stages]]
name = "develop"
engine = "fanout"
verdicts = ["landed", "partial", "abandon"]
[transitions]
develop = { landed = "end", partial = "park", abandon = "abandon" }
`)
);

const slice = (key: string, id: string, blocked_by: string[] = []): InceptSlice => ({
  key,
  id,
  title: `slice ${key}`,
  requirements: ['R7'],
  blocked_by,
  created: true,
});

/** S1 and S2 independent; S3 depends on S1. */
const SLICES = [slice('S1', 'bro-1'), slice('S2', 'bro-2'), slice('S3', 'bro-3', ['bro-1'])];

const end = (runId: string): ChildOutcome => ({
  runId,
  outcome: 'end',
  stage: 'capture',
  landing: { pr: 42, mergeSha: 'merge-sha-42' },
});
const parkedAt = (runId: string): ChildOutcome => ({
  runId,
  outcome: 'park',
  stage: 'verify',
  verdict: 'unverifiable',
  detail: 'no AC test command',
});

type Script = (child: FanoutChild, n: number) => ChildOutcome;

const feedOf = (rows: unknown[]) => {
  let drained = 0;
  return (): AnswerFeed => {
    const upto = rows.length;
    return {
      records: rows.slice(drained, upto),
      consume: () => {
        drained = upto;
      },
    };
  };
};

interface Over {
  script?: Record<string, Script>;
  rows?: TaskRow[];
  slices?: InceptSlice[];
  compensation?: SliceTasks;
  delegate?: QuestionDelegate;
}

const harness = (over: Over = {}) => {
  const driven: FanoutChild[] = [];
  const counts = new Map<string, number>();
  const answers: unknown[] = [];
  const rows = over.rows ?? [];
  const stage = fanoutStage({
    drive: (_call, child) => {
      driven.push(child);
      const n = (counts.get(child.slice.key) ?? 0) + 1;
      counts.set(child.slice.key, n);
      const script = over.script?.[child.slice.key];
      return script === undefined ? end(child.run) : script(child, n);
    },
    tasks: () => ({
      get: <T extends TaskRow = TaskRow>(id: string): T | undefined =>
        rows.find(r => r.id === id) as T | undefined,
    }),
    workOrder: (_call, s) => `order for ${s.key}`,
    answers: feedOf(answers),
    ...(over.delegate !== undefined ? { delegate: over.delegate } : {}),
    ...(over.compensation !== undefined
      ? { compensation: () => over.compensation as SliceTasks }
      : {}),
  });
  const opts = (journal: PipelineJournal) => ({
    engines: { fanout: stage },
    journal,
    runId: journal.runId,
    formulaSha: 'f00d',
    customer: 'customer-1',
    ctx: { triage: { slices: over.slices ?? SLICES } },
  });
  return {
    driven,
    keys: () => driven.map(c => c.slice.key),
    run: (jr: PipelineJournal) => runPipeline(MOLECULE, ITEM, opts(jr)),
    resume: (jr: PipelineJournal) => resumePipeline(MOLECULE, ITEM, jr, opts(jr)),
    answer: (picks: Record<string, string>) =>
      answers.push({ kind: 'answer', item: ITEM, answers: picks }),
  };
};

const payloadOf = (ctx: Record<string, unknown>): FanoutPayload => ctx.develop as FanoutPayload;
const stateOf = (p: FanoutPayload, key: string) => p.slices.find(s => s.key === key)?.state;

/** Run the first pass, answer S1's question with `option`, resume. */
const answerS1 = async (h: ReturnType<typeof harness>, option: string) => {
  const j = memoryJournal(RUN);
  await h.run(j);
  h.answer({ [sliceQuestionId('S1')]: option });
  return { j, r: await h.resume(j) };
};

/** An in-memory slice-bead store over `rows` (S7 compensation). */
function sliceStore(rows: TaskRow[]): SliceTasks {
  return {
    get: <T extends TaskRow = TaskRow>(id: string): T | undefined =>
      rows.find(r => r.id === id) as T | undefined,
    list: <T extends TaskRow = TaskRow>(f?: { labels?: string[] }): T[] =>
      rows.filter(r => (f?.labels ?? []).every(l => r.labels?.includes(l))) as T[],
    create: <T extends TaskRow = TaskRow>(t: TaskInput): T => {
      const r: TaskRow = {
        id: `bro-d${rows.length}`,
        title: t.title,
        status: 'open',
        labels: t.labels ?? [],
      };
      rows.push(r);
      return r as T;
    },
    close: (id, reason) => {
      const r = rows.find(x => x.id === id);
      if (r !== undefined) Object.assign(r, { status: 'closed', close_reason: reason });
    },
  };
}

describe('fanout — landed (BRO-21 S6)', () => {
  test('every slice ends → landed; children in dep order, each with its work order', async () => {
    const h = harness({ slices: [slice('S3', 'bro-3', ['bro-1']), slice('S1', 'bro-1')] });
    const r = await h.run(memoryJournal(RUN));
    assert.equal(r.verdict, 'landed');
    assert.deepEqual(h.keys(), ['S1', 'S3']);
    assert.deepEqual(
      h.driven.map(c => c.workOrder),
      ['order for S1', 'order for S3']
    );
    assert.equal(h.driven[0]?.run, childRunId(RUN, 'S1', 0));
  });

  test('a landed child propagates its exact PR identity and merge sha (bro-l42lx.27)', async () => {
    const landing = {
      pr: 'https://github.com/ThePlenkov/bro/pull/1663',
      mergeSha: '1c77dee8ca52535bb3e5c262f9fb49e7cdc462d1',
      headSha: '3898cef1c25fcc621d8152e2ed16eeb41b02adb1',
    };
    const h = harness({
      slices: [slice('S1', 'bro-1')],
      script: { S1: c => ({ ...end(c.run), landing }) },
    });
    const r = await h.run(memoryJournal(RUN));
    assert.equal(r.verdict, 'landed');
    assert.deepEqual(payloadOf(r.ctx).slices[0]?.landing, landing);
  });

  test('an ended child without merge identity is a drive-contract break, never silent evidence loss', async () => {
    const h = harness({
      slices: [slice('S1', 'bro-1')],
      script: { S1: c => ({ runId: c.run, outcome: 'end', stage: 'capture' }) },
    });
    await assert.rejects(h.run(memoryJournal(RUN)), /without its merge landing identity/);
  });

  test('child run ids are canonical over (run, slice, generation)', () => {
    assert.notEqual(childRunId('a.b', 'c', 0), childRunId('a', 'b.c', 0));
    assert.notEqual(childRunId(RUN, 'S1', 0), childRunId(RUN, 'S1', 1));
    assert.match(childRunId(RUN, 'S1', 0), /^[A-Za-z0-9._-]+$/);
  });

  test('provenChildRunId proves construction; a look-alike prefix is no evidence', () => {
    for (const generation of [0, 1, 7]) {
      assert.ok(provenChildRunId(RUN, childRunId(RUN, 'S1', generation)));
    }
    assert.ok(provenChildRunId('a.b', childRunId('a.b', 'c', 0)), 'dotted parents prove');
    assert.ok(!provenChildRunId(RUN, RUN), 'the run is not its own child');
    assert.ok(!provenChildRunId(RUN, `${RUN}.S1.0000ffff0000`), 'an invented hash fails');
    assert.ok(!provenChildRunId(RUN, `${RUN}.other`), 'no hash tail fails');
    assert.ok(!provenChildRunId(RUN, `${RUN}x.S1.${'a'.repeat(12)}`), 'a mere prefix fails');
    assert.ok(
      !provenChildRunId(RUN, childRunId(`${RUN}.S1.abcdef012345`, 'S2', 0)),
      'a grandchild is not a direct child'
    );
    assert.ok(!provenChildRunId('other-run', childRunId(RUN, 'S1', 0)), 'wrong parent fails');
  });
});

describe('fanout — a parked slice (S6 AC: independent slices proceed)', () => {
  test('S1 parks: S2 still lands, S3 (its dependent) waits, the verdict is partial with an ask', async () => {
    const h = harness({ script: { S1: c => parkedAt(c.run) } });
    const r = await h.run(memoryJournal(RUN));
    assert.equal(r.outcome, 'park');
    assert.equal(r.verdict, 'partial');
    assert.deepEqual(h.keys(), ['S1', 'S2']);
    const p = payloadOf(r.ctx);
    assert.equal(stateOf(p, 'S1'), 'parked');
    assert.equal(stateOf(p, 'S2'), 'landed');
    assert.equal(stateOf(p, 'S3'), 'blocked');
    assert.deepEqual(p.slices.find(s => s.key === 'S3')?.waiting_on, ['bro-1']);
    const q = p.questions?.find(x => x.id === sliceQuestionId('S1'));
    assert.deepEqual(
      q?.options.map(o => o.id),
      [WAIT, RESCOPE, ABANDON_SLICE, 'judge']
    );
    assert.equal(q?.default, WAIT);
    assert.deepEqual(p.questions?.length, 1);
  });

  test('wait: re-driven, not re-asked while it stays at the same point', async () => {
    const h = harness({ script: { S1: c => parkedAt(c.run) } });
    const { r } = await answerS1(h, WAIT);
    assert.equal(r.verdict, 'partial');
    const p = payloadOf(r.ctx);
    assert.equal(p.questions, undefined);
    assert.equal(p.waits.S1, 'verify:unverifiable');
    assert.equal(p.decisions[0]?.option, WAIT);
  });

  test('rescope: the next generation starts a fresh child; landing it unblocks the dependent', async () => {
    const h = harness({
      script: { S1: (c, n) => (n === 1 ? parkedAt(c.run) : end(c.run)) },
    });
    const { r } = await answerS1(h, RESCOPE);
    assert.equal(r.verdict, 'landed');
    const runs = h.driven.filter(c => c.slice.key === 'S1').map(c => c.run);
    assert.deepEqual(runs, [childRunId(RUN, 'S1', 0), childRunId(RUN, 'S1', 1)]);
    assert.ok(h.keys().includes('S3'));
  });

  test('abandon slice: recorded; its dependent is asked next; the rest lands', async () => {
    const h = harness({ script: { S1: c => parkedAt(c.run) } });
    const { j, r } = await answerS1(h, ABANDON_SLICE);
    assert.equal(r.verdict, 'partial');
    const p = payloadOf(r.ctx);
    assert.deepEqual(p.abandoned, ['S1']);
    assert.equal(stateOf(p, 'S1'), 'abandoned');
    assert.equal(stateOf(p, 'S3'), 'parked');
    assert.deepEqual(
      p.questions?.map(q => q.id),
      [sliceQuestionId('S3')]
    );
    h.answer({ [sliceQuestionId('S3')]: ABANDON_SLICE });
    const r2 = await h.resume(j);
    assert.equal(r2.verdict, 'landed', 'S2 landed — the abandoned slices stay on the record');
    assert.deepEqual(payloadOf(r2.ctx).abandoned, ['S1', 'S3']);
  });

  test('S7: an abandoned slice closes its bead with the reason and keeps a deferred bead', async () => {
    const rows: TaskRow[] = [
      { id: 'bro-1', title: 'slice S1', status: 'open', labels: [`ship:${RUN}`] },
    ];
    const store = sliceStore(rows);
    const h = harness({ script: { S1: c => parkedAt(c.run) }, compensation: store });
    const { r } = await answerS1(h, ABANDON_SLICE);
    const p = payloadOf(r.ctx);
    assert.deepEqual(
      p.compensated?.map(c => [c.key, c.closed]),
      [['S1', 'bro-1']]
    );
    assert.equal(rows[0]?.status, 'closed');
    assert.match(rows[0]?.close_reason ?? '', /slice abandoned/);
    const deferred = rows.find(x => x.id === p.compensated?.[0]?.deferred);
    assert.equal(deferred?.status, 'open', 'spec-ahead keeps an open bead for the requirement');
  });

  test('every slice abandoned → abandon', async () => {
    const h = harness({ slices: [slice('S1', 'bro-1')], script: { S1: c => parkedAt(c.run) } });
    const { r } = await answerS1(h, ABANDON_SLICE);
    assert.equal(r.outcome, 'abandon');
    assert.equal(r.verdict, 'abandon');
  });

  test('an empty triaged slice set settles a journaled abandon — never a crash', async () => {
    const h = harness({ slices: [] });
    const r = await h.run(memoryJournal(RUN));
    assert.equal(r.outcome, 'abandon');
    assert.equal(r.verdict, 'abandon');
    const p = payloadOf(r.ctx);
    assert.equal(p.reason, 'triage supplied no live slices to develop');
    assert.deepEqual(p.slices, []);
    assert.deepEqual(h.keys(), []);
  });

  test('a closed or abandoned child is dropped, never silent — it is asked', async () => {
    const h = harness({
      slices: [slice('S1', 'bro-1')],
      script: {
        S1: c => ({ runId: c.run, outcome: 'close', stage: 'classify', verdict: 'reject' }),
      },
    });
    const r = await h.run(memoryJournal(RUN));
    const p = payloadOf(r.ctx);
    assert.equal(stateOf(p, 'S1'), 'dropped');
    assert.deepEqual(
      p.questions?.map(q => q.id),
      [sliceQuestionId('S1')]
    );
  });
});

/** A judge that always abstains at low confidence, counting its calls. */
function abstainingDelegate(calls: { count: number }): QuestionDelegate {
  return {
    resolve: () => ({
      confidence: 0.8,
      judge: {
        decide: async (_state, questions) => {
          calls.count += 1;
          const qid = Object.keys(questions)[0]!;
          return {
            answers: {
              [qid]: {
                type: 'choice',
                choice: WAIT,
                probabilities: {},
                confidence: 0.2,
                decidedBy: 'systemone',
              },
            },
            model: 'jev-1',
            latencyMs: 1,
            lowConfidence: [],
          };
        },
      },
    }),
    channel: () => [],
  };
}

describe('fanout — delegated handback (bro-l42lx.20)', () => {
  test('a low-confidence judge settles as a marked handback and is never re-asked identically', async () => {
    const calls = { count: 0 };
    const delegate = abstainingDelegate(calls);
    const h = harness({ script: { S1: c => parkedAt(c.run) }, delegate });
    const j = memoryJournal(RUN);
    await h.run(j);
    h.answer({ [sliceQuestionId('S1')]: 'judge' });
    const handed = await h.resume(j);
    const q1 = payloadOf(handed.ctx).questions!.find(q => q.id === sliceQuestionId('S1'))!;
    assert.equal(q1.returned!.marker, 'judge-abstained');
    assert.match(q1.returned!.detail!, /confidence 0\.2/);
    assert.equal(calls.count, 1);

    const again = await h.resume(j);
    const q2 = payloadOf(again.ctx).questions!.find(q => q.id === sliceQuestionId('S1'))!;
    assert.equal(q2.returned!.marker, 'judge-abstained');
    assert.equal(calls.count, 1, 'the settled handback must not be delegated again');
  });
});

describe('fanout — moving children', () => {
  test('a pending or capacity-parked child is no ask: pending, resumed by re-driving the same run', async () => {
    const h = harness({
      slices: [slice('S1', 'bro-1'), slice('S2', 'bro-2')],
      script: {
        S1: (c, n) => (n === 1 ? { runId: c.run, outcome: 'park', stage: 'work' } : end(c.run)),
        S2: (c, n) =>
          n === 1
            ? { runId: c.run, outcome: 'park', stage: 'route', alert: SATURATION_ALERT }
            : end(c.run),
      },
    });
    const j = memoryJournal(RUN);
    const r = await h.run(j);
    assert.equal(r.outcome, 'park');
    assert.equal(r.verdict, undefined);
    assert.equal(r.alert, undefined);
    const r2 = await h.resume(j);
    assert.equal(r2.verdict, 'landed');
    const s1 = h.driven.filter(c => c.slice.key === 'S1').map(c => c.run);
    assert.deepEqual(s1, [childRunId(RUN, 'S1', 0), childRunId(RUN, 'S1', 0)]);
  });
});

describe('fanout — blockers and input', () => {
  test('a foreign blocker gates until its bead closes; an unknown one fails loud', async () => {
    const open = harness({
      slices: [slice('S1', 'bro-1', ['bro-x'])],
      rows: [row('bro-x', { status: 'open' })],
    });
    const r = await open.run(memoryJournal(RUN));
    assert.equal(r.verdict, undefined);
    assert.deepEqual(open.keys(), []);
    const closed = harness({
      slices: [slice('S1', 'bro-1', ['bro-x'])],
      rows: [row('bro-x', { status: 'closed' })],
    });
    assert.equal((await closed.run(memoryJournal(RUN))).verdict, 'landed');
    const unknown = harness({ slices: [slice('S1', 'bro-1', ['bro-y'])] });
    await assert.rejects(unknown.run(memoryJournal(RUN)), /bro-y is not a known bead/);
  });

  test('dep order is stable; a cycle fails loud', () => {
    assert.deepEqual(
      depOrder(SLICES).map(s => s.key),
      ['S1', 'S2', 'S3']
    );
    assert.throws(
      () => depOrder([slice('A', 'a', ['b']), slice('B', 'b', ['a'])]),
      (e: unknown) => e instanceof FanoutError && /block each other/.test(e.message)
    );
  });

  test('no triaged slices fails loud', async () => {
    const stage = fanoutStage({
      drive: () => end('x'),
      tasks: () => ({ get: () => undefined }),
      workOrder: () => '',
    });
    const call = {
      runId: RUN,
      item: ITEM,
      stage: MOLECULE.stages[0] as StageCall['stage'],
      attempt: 1,
      ctx: {},
      journal: memoryJournal(RUN),
    } satisfies StageCall;
    await assert.rejects(async () => stage.invoke(call), /no triaged slices/);
  });
});
