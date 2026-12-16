/**
 * evidence stage (specs/BRO-21-ship.spec.md §Evidence contract, S1) —
 * the pure evaluator and its EngineHandler binding. Unknown is never
 * green (R9): every non-positive read is pending or unverifiable.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { STAGE_ENGINES } from '../formula.ts';
import { memoryJournal } from '../journal.ts';
import type { EngineOutcome, StageCall } from '../runner.ts';
import {
  EVIDENCE_VERDICTS,
  type EvidenceObservation,
  evaluateEvidence,
  evidenceStage,
} from './evidence.ts';

const SHA = 'c0ffee1234';
const obs = (over: Partial<EvidenceObservation> = {}): EvidenceObservation => ({
  branch: 'main',
  sha: SHA,
  required: ['ci', 'lint'],
  checks: [
    { name: 'ci', bucket: 'pass' },
    { name: 'lint', bucket: 'pass' },
  ],
  ...over,
});

/** ci green, lint in the given rollup bucket. */
const withLint = (bucket: string) =>
  evaluateEvidence(
    obs({
      checks: [
        { name: 'ci', bucket: 'pass' },
        { name: 'lint', bucket },
      ],
    })
  );

describe('evaluateEvidence', () => {
  test('every required check green on the landed commit → proven', () => {
    const r = evaluateEvidence(obs());
    assert.equal(r.verdict, 'proven');
    assert.equal(r.sha, SHA);
    assert.equal(r.branch, 'main');
    assert.deepEqual(
      r.rows.map(x => [x.name, x.status]),
      [
        ['ci', 'pass'],
        ['lint', 'pass'],
      ]
    );
    assert.deepEqual(r.reasons, []);
  });

  test('a failed or cancelled required check → red', () => {
    for (const bucket of ['fail', 'cancel']) {
      const r = withLint(bucket);
      assert.equal(r.verdict, 'red', bucket);
      assert.deepEqual(r.reasons, [`lint: ${bucket}`]);
    }
  });

  test('red wins over pending — a failure needs no wait', () => {
    const r = evaluateEvidence(
      obs({
        checks: [
          { name: 'ci', bucket: 'pending' },
          { name: 'lint', bucket: 'fail' },
        ],
      })
    );
    assert.equal(r.verdict, 'red');
  });

  test('a missing required check waits, then reads unverifiable — never green', () => {
    const o = obs({ checks: [{ name: 'ci', bucket: 'pass' }] });
    assert.equal(evaluateEvidence(o).verdict, 'pending');
    const r = evaluateEvidence(o, { final: true });
    assert.equal(r.verdict, 'unverifiable');
    assert.deepEqual(r.reasons, ['lint: never reported']);
  });

  test('a pending required check waits, then reads unverifiable', () => {
    const o = obs({
      checks: [
        { name: 'ci', bucket: 'pass' },
        { name: 'lint', bucket: 'pending' },
      ],
    });
    assert.equal(evaluateEvidence(o).verdict, 'pending');
    assert.equal(evaluateEvidence(o, { final: true }).verdict, 'unverifiable');
  });

  test('a missing required check inherits a green PR-head run when the trees are identical', () => {
    const headSha = 'a'.repeat(40);
    const tree = 'b'.repeat(40);
    const r = evaluateEvidence(
      obs({
        checks: [{ name: 'ci', bucket: 'pass' }],
        inherit: {
          headSha,
          headTree: tree,
          landedTree: tree,
          checks: [
            { name: 'ci', bucket: 'pass' },
            { name: 'lint', bucket: 'pass', state: 'SUCCESS' },
          ],
        },
      })
    );
    assert.equal(r.verdict, 'proven');
    assert.deepEqual(r.rows[1], {
      name: 'lint',
      status: 'pass',
      bucket: 'pass',
      state: 'SUCCESS',
      proof: {
        kind: 'tree-identical-inherit',
        prHeadSha: headSha,
        landedSha: SHA,
        treeSha: tree,
      },
    });
  });

  test('a missing required check stays unverifiable when the landed tree differs', () => {
    const o = obs({
      checks: [{ name: 'ci', bucket: 'pass' }],
      inherit: {
        headSha: 'a'.repeat(40),
        headTree: 'b'.repeat(40),
        landedTree: 'c'.repeat(40),
        checks: [
          { name: 'ci', bucket: 'pass' },
          { name: 'lint', bucket: 'pass' },
        ],
      },
    });
    assert.equal(evaluateEvidence(o).verdict, 'pending');
    const r = evaluateEvidence(o, { final: true });
    assert.equal(r.verdict, 'unverifiable');
    assert.deepEqual(r.rows[1], { name: 'lint', status: 'missing' });
  });

  test('a landed failure stays direct evidence — a green tree-identical head never overrides it', () => {
    const tree = 'b'.repeat(40);
    const r = evaluateEvidence(
      obs({
        checks: [
          { name: 'ci', bucket: 'pass' },
          { name: 'lint', bucket: 'fail', state: 'FAILURE' },
        ],
        inherit: {
          headSha: 'a'.repeat(40),
          headTree: tree,
          landedTree: tree,
          checks: [
            { name: 'ci', bucket: 'pass' },
            { name: 'lint', bucket: 'pass', state: 'SUCCESS' },
          ],
        },
      })
    );
    assert.equal(r.verdict, 'red');
    assert.deepEqual(r.rows[1], { name: 'lint', status: 'fail', bucket: 'fail', state: 'FAILURE' });
  });

  test('a missing required check inherits a failed tree-identical PR-head run as red evidence', () => {
    const tree = 'b'.repeat(40);
    const r = evaluateEvidence(
      obs({
        checks: [{ name: 'ci', bucket: 'pass' }],
        inherit: {
          headSha: 'a'.repeat(40),
          headTree: tree,
          landedTree: tree,
          checks: [
            { name: 'ci', bucket: 'pass' },
            { name: 'lint', bucket: 'fail', state: 'FAILURE' },
          ],
        },
      })
    );
    assert.equal(r.verdict, 'red');
    assert.equal(r.rows[1]?.status, 'fail');
    assert.equal(r.rows[1]?.proof?.kind, 'tree-identical-inherit');
    assert.deepEqual(r.reasons, ['lint: fail']);
  });

  test('a cancelled duplicate never masks the settled PR-head row', () => {
    const tree = 'b'.repeat(40);
    const cases = [
      { settled: { bucket: 'fail', state: 'FAILURE' }, verdict: 'red', status: 'fail' },
      { settled: { bucket: 'pass', state: 'SUCCESS' }, verdict: 'proven', status: 'pass' },
    ];
    for (const c of cases) {
      const r = evaluateEvidence(
        obs({
          checks: [{ name: 'ci', bucket: 'pass' }],
          inherit: {
            headSha: 'a'.repeat(40),
            headTree: tree,
            landedTree: tree,
            checks: [
              { name: 'ci', bucket: 'pass' },
              { name: 'lint', bucket: 'cancel' },
              { name: 'lint', bucket: c.settled.bucket, state: c.settled.state },
            ],
          },
        })
      );
      assert.equal(r.verdict, c.verdict, c.settled.bucket);
      assert.equal(r.rows[1]?.status, c.status, c.settled.bucket);
      assert.equal(r.rows[1]?.proof?.kind, 'tree-identical-inherit', c.settled.bucket);
    }
  });

  test('unsettled or unknown PR-head rows never inherit — the missing landed row keeps waiting', () => {
    for (const bucket of ['pending', 'cancel', 'skipping', 'weird']) {
      const tree = 'b'.repeat(40);
      const o = obs({
        checks: [{ name: 'ci', bucket: 'pass' }],
        inherit: {
          headSha: 'a'.repeat(40),
          headTree: tree,
          landedTree: tree,
          checks: [
            { name: 'ci', bucket: 'pass' },
            { name: 'lint', bucket },
          ],
        },
      });
      assert.equal(evaluateEvidence(o).verdict, 'pending', bucket);
      const r = evaluateEvidence(o, { final: true });
      assert.equal(r.verdict, 'unverifiable', bucket);
      assert.deepEqual(r.rows[1], { name: 'lint', status: 'missing' }, bucket);
      assert.deepEqual(r.reasons, ['lint: never reported'], bucket);
    }
  });

  interface InheritScenario {
    name: string;
    pins: Record<string, string>;
    headRows: { bucket: string; state?: string; app?: string }[];
    verdict: string;
    final?: string;
    proof: boolean;
  }

  const inheritObs = (s: InheritScenario): EvidenceObservation =>
    obs({
      requiredApps: s.pins,
      checks: [{ name: 'ci', bucket: 'pass' }],
      inherit: {
        headSha: 'a'.repeat(40),
        headTree: 'b'.repeat(40),
        landedTree: 'b'.repeat(40),
        checks: [{ name: 'ci', bucket: 'pass' }, ...s.headRows.map(r => ({ name: 'lint', ...r }))],
      },
    });

  const assertScenario = (s: InheritScenario): void => {
    const o = inheritObs(s);
    assert.equal(evaluateEvidence(o).verdict, s.verdict, s.name);
    assert.equal(evaluateEvidence(o).rows[1]?.proof !== undefined, s.proof, s.name);
    if (s.final === undefined) return;
    const settled = evaluateEvidence(o, { final: true });
    assert.equal(settled.verdict, s.final, s.name);
    assert.deepEqual(settled.rows[1], { name: 'lint', status: 'missing' }, s.name);
  };

  test("the pinned app's own rows inherit — pass proves green, failure proves red", () => {
    assertScenario({
      name: 'pinned pass inherits as proven',
      pins: { lint: '12345' },
      headRows: [{ bucket: 'pass', state: 'SUCCESS', app: '12345' }],
      verdict: 'proven',
      proof: true,
    });
    assertScenario({
      name: "the pinned app's genuine failure wins over another app's green",
      pins: { lint: '12345' },
      headRows: [
        { bucket: 'pass', app: '99999' },
        { bucket: 'fail', state: 'FAILURE', app: '12345' },
      ],
      verdict: 'red',
      proof: true,
    });
  });

  test('a pinned check never inherits a foreign or unattributable row — the wait semantics hold', () => {
    assertScenario({
      name: "another app's same-named pass never inherits",
      pins: { lint: '12345' },
      headRows: [{ bucket: 'pass', state: 'SUCCESS', app: '99999' }],
      verdict: 'pending',
      final: 'unverifiable',
      proof: false,
    });
    assertScenario({
      name: 'an app-less legacy status row never inherits for a pinned check',
      pins: { lint: '12345' },
      headRows: [{ bucket: 'pass', state: 'SUCCESS' }],
      verdict: 'pending',
      final: 'unverifiable',
      proof: false,
    });
  });

  test('an unpinned check still inherits by name alone — any app may report it', () => {
    assertScenario({
      name: 'unpinned inherits across apps',
      pins: { ci: '12345' },
      headRows: [{ bucket: 'pass', state: 'SUCCESS', app: '99999' }],
      verdict: 'proven',
      proof: true,
    });
  });

  test('a skipped or unknown-bucket required check → unverifiable', () => {
    for (const bucket of ['skipping', 'weird']) {
      assert.equal(withLint(bucket).verdict, 'unverifiable', bucket);
    }
  });

  test('no merged sha → unverifiable', () => {
    for (const sha of [undefined, '']) {
      const o = obs();
      if (sha === undefined) delete o.sha;
      else o.sha = sha;
      const r = evaluateEvidence(o);
      assert.equal(r.verdict, 'unverifiable');
      assert.deepEqual(r.reasons, ['no merged sha']);
    }
  });

  test('a host that cannot answer → unverifiable, carrying its error', () => {
    const o = obs({ error: 'gh: HTTP 502' });
    delete o.checks;
    const r = evaluateEvidence(o);
    assert.equal(r.verdict, 'unverifiable');
    assert.deepEqual(r.reasons, ['gh: HTTP 502']);
    const bare = obs();
    delete bare.checks;
    assert.deepEqual(evaluateEvidence(bare).reasons, ['host cannot report commit checks']);
  });

  test('no required set → every reported check is required', () => {
    const r = evaluateEvidence(
      obs({
        required: [],
        checks: [
          { name: 'a', bucket: 'pass' },
          { name: 'b', bucket: 'fail' },
        ],
      })
    );
    assert.equal(r.verdict, 'red');
    assert.equal(r.rows.length, 2);
  });

  test('no required set and nothing reported → pending, then unverifiable', () => {
    const o = obs({ required: [], checks: [] });
    assert.equal(evaluateEvidence(o).verdict, 'pending');
    const r = evaluateEvidence(o, { final: true });
    assert.equal(r.verdict, 'unverifiable');
    assert.deepEqual(r.reasons, [`no checks reported on ${SHA}`]);
  });

  test('several runs under one name — the worst one counts', () => {
    const r = evaluateEvidence(
      obs({
        checks: [
          { name: 'ci', bucket: 'pass' },
          { name: 'ci', bucket: 'fail', state: 'FAILURE' },
          { name: 'lint', bucket: 'pass' },
        ],
      })
    );
    assert.equal(r.verdict, 'red');
    assert.deepEqual(r.rows[0], { name: 'ci', status: 'fail', bucket: 'fail', state: 'FAILURE' });
  });

  test('duplicate required names collapse to one row', () => {
    const r = evaluateEvidence(obs({ required: ['ci', 'ci', 'lint'] }));
    assert.equal(r.rows.length, 2);
  });
});

describe('evidenceStage', () => {
  const call = {
    runId: 'r1',
    item: 'i',
    attempt: 1,
    ctx: {},
    journal: memoryJournal(),
  } as unknown as StageCall;
  const verdictOf = (o: EngineOutcome | undefined): string => {
    if (o === undefined || typeof o === 'string') return String(o);
    return 'alert' in o ? o.alert : o.verdict;
  };

  test('the engine is registered and its verdicts are the spec enum', () => {
    assert.ok((STAGE_ENGINES as readonly string[]).includes('evidence'));
    assert.deepEqual([...EVIDENCE_VERDICTS], ['proven', 'red', 'unverifiable']);
  });

  test('proven and red settle with the report as payload', async () => {
    const proven = await evidenceStage({ probe: () => obs() }).invoke(call);
    assert.equal(verdictOf(proven), 'proven');
    assert.ok(typeof proven === 'object' && 'payload' in proven);
    const red = await evidenceStage({
      probe: () =>
        obs({
          checks: [
            { name: 'ci', bucket: 'fail' },
            { name: 'lint', bucket: 'pass' },
          ],
        }),
    }).invoke(call);
    assert.equal(verdictOf(red), 'red');
  });

  test('a pending read parks until the budget is spent', async () => {
    const pendingObs = (): EvidenceObservation =>
      obs({ checks: [{ name: 'ci', bucket: 'pending' }] });
    const waiting = evidenceStage({ probe: pendingObs });
    assert.equal(await waiting.invoke(call), 'pending');
    const spent = evidenceStage({ probe: pendingObs, final: () => true });
    const recheck = spent.recheck;
    assert.ok(recheck !== undefined);
    assert.equal(verdictOf(await recheck(call)), 'unverifiable');
  });

  test('no landed PR to probe → unverifiable, never green', async () => {
    const out = await evidenceStage({ probe: () => undefined }).invoke(call);
    assert.equal(verdictOf(out), 'unverifiable');
  });
});
