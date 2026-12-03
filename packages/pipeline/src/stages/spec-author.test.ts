/**
 * spec-author — drafts the slice-0 spec (specs/BRO-21-ship.spec.md
 * §Molecule, slice S3 AC: a clear intent drafts a spec that passes
 * `bro spec lint`; the spec PR is slice 0). The lint itself is the
 * seam here — packages/cli proves the render against the real
 * `lintNativeSpecs` (spec-engines.test.ts).
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parse } from 'smol-toml';
import type { AnswerFeed } from '../customer.ts';
import { parsePipelineFormula } from '../formula.ts';
import { memoryJournal, type PipelineJournal } from '../journal.ts';
import { JUDGE_OPTION } from '../questions.ts';
import { PARK_ALERTS, resumePipeline, runPipeline, type StageCall } from '../runner.ts';
import type { QuestionDelegate } from './asked.ts';
import {
  type OpenPoint,
  renderSpec,
  SpecAuthorError,
  type SpecAuthorPayload,
  type SpecDraft,
  type SpecDraftInput,
  type SpecLintFinding,
  type SpecPullRequest,
  specAuthorStage,
  specBranch,
  specPath,
  specSlug,
} from './spec-author.ts';

const ITEM = 'ship-2';
const CUSTOMER = 'customer-1';

const MOLECULE = parsePipelineFormula(
  parse(`
version = 1
[[stages]]
name = "spec"
engine = "spec-author"
verdicts = ["drafted", "questions", "failed"]
[transitions]
spec = { drafted = "end", questions = "park", failed = "retry" }
`)
);

const OPTIONS = [
  { id: 'keep', label: 'keep the flag', consequence: 'the flag stays' },
  { id: 'drop', label: 'drop the flag', consequence: 'the flag is removed' },
];

const draftWith = (openPoints: OpenPoint[] = []): SpecDraft => ({
  title: 'Allocate spec keys: from the CLI',
  area: 'spec',
  owns: ['packages/cli/src/commands/spec-key.ts'],
  problem: 'Keys are allocated by hand.',
  design: 'A `bro spec key` command wraps allocateKey.',
  requirements: ['`bro spec key` prints the next free KEY-N.'],
  verify: 'Run `bro spec key` in a repo with BRO-1 and see BRO-2.',
  openPoints,
});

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

interface Spy {
  allocated: number;
  drafts: SpecDraftInput[];
  writes: { path: string; text: string }[];
  linted: { path: string; key: string }[];
  prs: SpecPullRequest[];
  rows: unknown[];
}

const harness = (
  over: {
    draft?: (input: SpecDraftInput) => SpecDraft;
    lint?: (attempt: number) => SpecLintFinding[];
    delegate?: QuestionDelegate;
    answers?: unknown[];
  } = {}
) => {
  const spy: Spy = { allocated: 0, drafts: [], writes: [], linted: [], prs: [], rows: [] };
  let lints = 0;
  const stage = specAuthorStage({
    allocate: () => `BRO-${41 + ++spy.allocated}`,
    draft: (_c, input) => {
      spy.drafts.push(input);
      return over.draft?.(input) ?? draftWith();
    },
    write: (_c, file) => {
      spy.writes.push(file);
    },
    lint: (_c, spec) => {
      spy.linted.push(spec);
      return over.lint?.(++lints) ?? [];
    },
    publish: (_c, pr) => {
      spy.prs.push(pr);
      return { pr: 'https://github.com/o/r/pull/7' };
    },
    answers: feedOf(spy.rows),
    delegate: over.delegate,
  });
  const opts = (journal: PipelineJournal) => ({
    engines: { 'spec-author': stage },
    journal,
    formulaSha: 'f00d',
    customer: CUSTOMER,
    ctx: {
      intent: 'make specs allocatable from the CLI',
      dor: { outcome: { source: 'intent', value: 'prints the key' } },
      answers: over.answers ?? [
        { question: 'dor-scope', option: 'a', label: 'cli', decided_by: 'customer' },
      ],
    },
  });
  return {
    spy,
    stage,
    run: (j: PipelineJournal) => runPipeline(MOLECULE, ITEM, opts(j)),
    resume: (j: PipelineJournal) => resumePipeline(MOLECULE, ITEM, j, opts(j)),
  };
};

const payloadOf = (ctx: Record<string, unknown>): SpecAuthorPayload =>
  ctx.spec as SpecAuthorPayload;

const customerPoint: OpenPoint = {
  id: 'flag',
  point: 'Should the legacy --id flag stay?',
  disposition: 'customer',
  options: OPTIONS,
};

describe('spec-author — slice-0 spec (BRO-21 S3)', () => {
  test('a clear brief drafts, lints clean and opens the spec PR as slice 0', async () => {
    const h = harness();
    const r = await h.run(memoryJournal('r1'));
    assert.equal(r.verdict, 'drafted');
    const p = payloadOf(r.ctx);
    assert.equal(p.key, 'BRO-42');
    assert.equal(p.slice, 0);
    assert.equal(p.path, 'specs/BRO-42-allocate-spec-keys-from-the-cli.spec.md');
    assert.equal(p.branch, 'ship/bro-42-spec');
    assert.equal(p.pr, 'https://github.com/o/r/pull/7');
    assert.equal(h.spy.prs[0]?.branch, specBranch('BRO-42'));
    // the brief reached the draft: intent, the interview's dor + answers
    assert.equal(h.spy.drafts[0]?.intent, 'make specs allocatable from the CLI');
    assert.equal(h.spy.drafts[0]?.answers[0]?.question, 'dor-scope');
    // the lint seam gets the key from the stage, never re-derived
    assert.deepEqual(h.spy.linted, [{ path: p.path, key: 'BRO-42' }]);
  });

  test('R4: a customer point an earlier round settled is never re-asked', async () => {
    const upstream = {
      question: 'open-flag',
      option: 'keep',
      label: 'keep it',
      decided_by: 'customer',
    };
    const h = harness({ draft: () => draftWith([customerPoint]), answers: [upstream] });
    const r = await h.run(memoryJournal('r1'));
    assert.equal(r.verdict, 'drafted');
    assert.equal(payloadOf(r.ctx).questions, undefined);
    // the settling answer is recorded in the spec, not carried as the
    // spec stage's own decision
    assert.match(
      h.spy.writes[0]?.text ?? '',
      /## Decisions\n\n- open-flag: keep it \(decided by customer\)\n\n/
    );
    assert.deepEqual(payloadOf(r.ctx).decisions, []);
  });

  test('the rendered spec is brotocol/spec@2 with draft status and the required sections', () => {
    const text = renderSpec('BRO-42', draftWith(), []);
    assert.match(text, /^---\ntemplate: brotocol\/spec@2\nid: BRO-42\n/);
    assert.match(text, /\ntitle: "Allocate spec keys: from the CLI"\n/);
    assert.match(text, /\nstatus: draft\n/);
    for (const section of ['Problem', 'Design', 'Verify']) {
      assert.match(text, new RegExp(`\\n## ${section}\\n`));
    }
  });

  test('R4: spike and implementer points are written down, never asked', async () => {
    const h = harness({
      draft: () =>
        draftWith([
          { id: 'perf', point: 'Is the scan fast enough?', disposition: 'spike' },
          { id: 'name', point: 'Internal helper naming', disposition: 'implementer' },
        ]),
    });
    const r = await h.run(memoryJournal('r1'));
    assert.equal(r.verdict, 'drafted');
    assert.match(h.spy.writes[0]?.text ?? '', /## Open points\n\n- perf \(spike\)/);
  });

  test('a customer point parks with a question, keeping the allocated key', async () => {
    const h = harness({ draft: () => draftWith([customerPoint]) });
    const j = memoryJournal('r1');
    const r = await h.run(j);
    assert.equal(r.outcome, 'park');
    assert.equal(r.verdict, 'questions');
    const p = payloadOf(r.ctx);
    assert.equal(p.key, 'BRO-42');
    assert.deepEqual(
      p.questions?.map(q => q.id),
      ['open-flag']
    );
    assert.ok(p.questions?.[0]?.options.some(o => o.id === JUDGE_OPTION));
    assert.equal(h.spy.prs.length, 0);
    // the answer resumes, the key is reused, the decision is rendered
    h.spy.rows.push({ kind: 'answer', item: ITEM, answers: { 'open-flag': 'drop' } });
    const done = await h.resume(j);
    assert.equal(done.verdict, 'drafted');
    assert.equal(payloadOf(done.ctx).key, 'BRO-42');
    assert.equal(h.spy.allocated, 1);
    assert.match(
      h.spy.writes[0]?.text ?? '',
      /## Decisions\n\n- open-flag: drop the flag \(decided by customer\)/
    );
  });

  test('lint red retries with the findings, reusing the key', async () => {
    const finding: SpecLintFinding = {
      code: 'overlapping-ownership',
      message: 'owned twice',
      path: 'x',
    };
    const h = harness({ lint: n => (n === 1 ? [finding] : []) });
    const r = await h.run(memoryJournal('r1'));
    assert.equal(r.verdict, 'drafted');
    assert.equal(h.spy.allocated, 1);
    assert.deepEqual(h.spy.drafts[1]?.findings, [finding]);
  });

  test('persistently red lint exhausts the attempts and parks', async () => {
    const h = harness({ lint: () => [{ code: 'missing-section', message: 'no Verify' }] });
    const r = await h.run(memoryJournal('r1'));
    assert.equal(r.outcome, 'park');
    assert.equal(h.spy.prs.length, 0);
  });

  test('a standing delegation settles a customer point without parking', async () => {
    const h = harness({
      draft: () => draftWith([customerPoint]),
      delegate: {
        resolve: () => ({
          judge: {
            decide: async (_s, qs) => ({
              answers: {
                [Object.keys(qs)[0] ?? '']: {
                  type: 'choice',
                  choice: 'keep',
                  probabilities: {},
                  confidence: 0.9,
                  decidedBy: 'systemone',
                },
              },
              model: 'jev-1',
              latencyMs: 1,
              lowConfidence: [],
            }),
          },
          confidence: 0.8,
        }),
        channel: () => [
          {
            kind: 'delegation',
            item: ITEM,
            delegate: 'judge',
            by: CUSTOMER,
            ts: '2026-12-03T10:00:00.000Z',
          },
        ],
      },
    });
    const r = await h.run(memoryJournal('r1'));
    assert.equal(r.verdict, 'drafted');
    assert.equal(payloadOf(r.ctx).decisions?.[0]?.decided_by, 'judge');
  });

  test('a delegated round settles one judge call at a time, in question order', async () => {
    let inFlight = 0;
    let peak = 0;
    const order: string[] = [];
    const points = ['a', 'b', 'c'].map(id => ({ ...customerPoint, id }));
    const h = harness({
      draft: () => draftWith(points),
      delegate: {
        resolve: () => ({
          judge: {
            decide: async (_s, qs) => {
              inFlight++;
              peak = Math.max(peak, inFlight);
              const id = Object.keys(qs)[0] ?? '';
              order.push(id);
              await new Promise(r => setTimeout(r, 5));
              inFlight--;
              return {
                answers: {
                  [id]: {
                    type: 'choice',
                    choice: 'keep',
                    probabilities: {},
                    confidence: 0.9,
                    decidedBy: 'systemone',
                  },
                },
                model: 'jev-1',
                latencyMs: 1,
                lowConfidence: [],
              };
            },
          },
          confidence: 0.8,
        }),
        channel: () => [
          {
            kind: 'delegation',
            item: ITEM,
            delegate: 'judge',
            by: CUSTOMER,
            ts: '2026-12-03T10:00:00.000Z',
          },
        ],
      },
    });
    const r = await h.run(memoryJournal('r1'));
    assert.equal(r.verdict, 'drafted');
    assert.equal(peak, 1);
    assert.equal(order.length, 3);
    assert.deepEqual(
      payloadOf(r.ctx).decisions?.map(d => d.question),
      ['open-a', 'open-b', 'open-c']
    );
  });

  test('an answer naming an unknown option fails closed', async () => {
    const h = harness({ draft: () => draftWith([customerPoint]) });
    const j = memoryJournal('r1');
    await h.run(j);
    h.spy.rows.push({ kind: 'answer', item: ITEM, answers: { 'open-flag': 'maybe' } });
    const r = await h.resume(j);
    assert.equal(r.alert, PARK_ALERTS.answerMalformed);
  });

  test('a malformed draft or a non-KEY allocation fails loud', async () => {
    const call = {
      runId: 'r1',
      item: ITEM,
      stage: { name: 'spec', engine: 'spec-author', verdicts: ['drafted', 'questions', 'failed'] },
      attempt: 1,
      ctx: { intent: 'x' },
      journal: memoryJournal('r1'),
    } as unknown as StageCall;
    const base = {
      write: () => {},
      lint: () => [],
      publish: () => ({ pr: 'p' }),
    };
    const badDraft = specAuthorStage({
      ...base,
      allocate: () => 'BRO-1',
      draft: () => ({ title: 'x' }) as unknown as SpecDraft,
    });
    await assert.rejects(async () => badDraft.invoke(call), SpecAuthorError);
    const badKey = specAuthorStage({ ...base, allocate: () => 'bro_1', draft: () => draftWith() });
    await assert.rejects(async () => badKey.invoke(call), /not KEY-N/);
  });

  test('paths and slugs are derived mechanics', () => {
    assert.equal(specSlug('  !!! '), 'spec');
    assert.equal(specPath('specs/', 'BRO-9', 'A b c d e f g h'), 'specs/BRO-9-a-b-c-d-e-f.spec.md');
    assert.equal(specPath('docs/specs///', 'BRO-9', 'x'), 'docs/specs/BRO-9-x.spec.md');
    assert.equal(specPath('a//b', 'BRO-9', 'x'), 'a//b/BRO-9-x.spec.md');
  });

  test('the spec root trim is linear on a long run of slashes', () => {
    // a `/\/+$/` replace backtracks quadratically on a run of `/` that
    // is not at the end — the trim must not
    const dir = `specs${'/'.repeat(200_000)}x`;
    const started = performance.now();
    assert.equal(specPath(dir, 'BRO-9', 'x'), `${dir}/BRO-9-x.spec.md`);
    assert.ok(performance.now() - started < 1000);
  });
});
