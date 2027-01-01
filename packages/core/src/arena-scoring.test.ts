import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ARENA_SCORING_ARTIFACT_MAX_BYTES,
  ARENA_SCORING_ARTIFACT_MAX_DEPTH,
  ArenaScoringError,
  scoreArenaRunEvidence,
  scoreArenaVerdict,
  scoreArenaVerdictFile,
  validateArenaJudgeOutcome,
  validateArenaVerdict,
} from './index.ts';

type VerdictScore = ReturnType<typeof scoreArenaVerdict>;

function assertVerdictScored(
  score: VerdictScore
): asserts score is Extract<VerdictScore, { status: 'scored' }> {
  assert.equal(score.status, 'scored');
}

function assertVerificationInfrastructureError(
  score: VerdictScore
): asserts score is Extract<VerdictScore, { status: 'verification_infrastructure_error' }> {
  assert.equal(score.status, 'verification_infrastructure_error');
}

function assertArtifactIssue(score: VerdictScore, message: string): void {
  assertVerificationInfrastructureError(score);
  assert.equal(
    score.issues.some(row => row.message === message),
    true,
    `expected exact artifact issue ${message}`
  );
}

function withScoringArtifact(run: (verdictPath: string, root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'bro-arena-scoring-'));
  try {
    run(join(root, 'verdict.json'), root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function check(id: string, status: 'pass' | 'fail' | 'skip', required = true) {
  return { id, status, required, detail: `${id} ${status}` };
}

function verdict(checks: unknown[]) {
  return {
    schemaVersion: 1,
    verifier: { id: 'verifier-a', sha256: 'a'.repeat(64) },
    startedAt: '2027-01-01T00:00:00Z',
    finishedAt: '2027-01-01T00:00:10Z',
    checks,
  };
}

function pinnedVerifier() {
  return { id: 'verifier-a', sha256: 'a'.repeat(64) };
}

function judged(outcome: 'pass' | 'partial' | 'fail' = 'pass') {
  return {
    schemaVersion: 1,
    outcome,
    rubricScores: { correctness: outcome === 'fail' ? 0 : 1 },
  };
}

const MALFORMED_VERDICT_ROWS = [
  {
    name: 'no required checks',
    value: verdict([check('optional', 'pass', false)]),
    message: /at least one required check/,
  },
  {
    name: 'skipped required check',
    value: verdict([check('required', 'skip')]),
    message: /skipped required check/,
  },
  {
    name: 'duplicate check id',
    value: verdict([check('same', 'pass'), check('same', 'fail')]),
    message: /duplicate check id/,
  },
  {
    name: 'finish precedes start',
    value: {
      ...verdict([check('a', 'pass')]),
      startedAt: '2027-01-01T00:01:00Z',
      finishedAt: '2027-01-01T00:00:00Z',
    },
    message: /must not precede startedAt/,
  },
  {
    name: 'sub-millisecond finish precedes start',
    value: {
      ...verdict([check('a', 'pass')]),
      startedAt: '2027-01-01T00:00:00.0009Z',
      finishedAt: '2027-01-01T00:00:00.0001Z',
    },
    message: /must not precede startedAt/,
  },
  {
    name: 'missing verifier hash',
    value: { ...verdict([check('a', 'pass')]), verifier: { id: 'verifier-a' } },
    message: /sha256|verifier|expected string/,
  },
  {
    name: 'malformed status',
    value: verdict([{ ...check('a', 'pass'), status: 'green' as never }]),
    message: /status|Invalid option/,
  },
  {
    name: 'missing detail slot',
    value: verdict([(({ detail: _detail, ...rest }) => rest)(check('a', 'pass'))]),
    message: /detail|must be present/,
  },
];

test('deterministic verdict outcomes are exact unweighted required-check outcomes', () => {
  const rows = [
    { checks: [check('a', 'pass')], outcome: 'pass' },
    { checks: [check('a', 'pass'), check('b', 'fail')], outcome: 'partial' },
    { checks: [check('a', 'fail'), check('b', 'fail')], outcome: 'fail' },
    {
      checks: [check('a', 'pass'), check('optional-skip', 'skip', false)],
      outcome: 'pass',
    },
  ] as const;
  for (const row of rows) {
    const scored = scoreArenaVerdict(verdict([...row.checks]));
    assertVerdictScored(scored);
    assert.equal(scored.outcome, row.outcome);
    assert.equal(scored.required.skipped, 0);
  }
});

test('verdict validation rejects malformed and unverifiable evidence as infrastructure facts', () => {
  for (const row of MALFORMED_VERDICT_ROWS) {
    const validation = validateArenaVerdict(row.value);
    assert.equal(validation.verdict, null, row.name);
    assert.equal(
      validation.issues.some(issue => row.message.test(issue.message)),
      true,
      `${row.name}: ${JSON.stringify(validation.issues)}`
    );
    const scored = scoreArenaVerdict(row.value);
    assert.equal(scored.status, 'verification_infrastructure_error', row.name);
  }
});

test('completed deterministic-mode runs are completed only through verification-grounded scoring', () => {
  const scored = scoreArenaRunEvidence({
    adapterTerminalStatus: 'completed',
    verificationMode: 'deterministic',
    pinnedVerifier: pinnedVerifier(),
    verdict: verdict([check('required', 'pass')]),
  });
  assert.equal(scored.terminalClass, 'completed');
  assert.equal(scored.outcome, 'pass');
  assert.equal(scored.validRepetition, true);
  assert.equal(scored.verificationGrounded, true);
  assert.equal(scored.grounding, 'verification');
  assert.deepEqual(scored.verifier, { id: 'verifier-a', sha256: 'a'.repeat(64) });
  assert.deepEqual(scored.required, { total: 1, passed: 1, failed: 0, skipped: 0 });
});

test('a verdict from an unpinned or mismatched verifier cannot establish success', () => {
  for (const row of [
    { name: 'missing pin', pinnedVerifier: undefined },
    { name: 'wrong id', pinnedVerifier: { ...pinnedVerifier(), id: 'verifier-b' } },
    { name: 'wrong hash', pinnedVerifier: { ...pinnedVerifier(), sha256: 'b'.repeat(64) } },
  ] as const) {
    const scored = scoreArenaRunEvidence({
      adapterTerminalStatus: 'completed',
      verificationMode: 'deterministic',
      pinnedVerifier: row.pinnedVerifier,
      verdict: verdict([check('required', 'pass')]),
    });
    assert.equal(scored.terminalClass, 'verification_infrastructure_error', row.name);
    assert.equal(scored.outcome, null, row.name);
    assert.equal(scored.validRepetition, false, row.name);
    assert.equal(scored.verificationGrounded, false, row.name);
  }
});

test('agent self-report and judged evidence never override a deterministic verifier', () => {
  const scored = scoreArenaRunEvidence({
    adapterTerminalStatus: 'completed',
    verificationMode: 'deterministic',
    pinnedVerifier: pinnedVerifier(),
    verdict: verdict([check('required', 'fail')]),
    judgedOutcome: judged('pass'),
    agentSelfReport: { outcome: 'pass', confidence: 'certain' },
    humanReaderSays: 'pass',
  });
  assert.equal(scored.terminalClass, 'completed');
  assert.equal(scored.outcome, 'fail');
  assert.equal(scored.grounding, 'verification');
  assert.equal(scored.verificationGrounded, true);
});

test('verifier infrastructure failure is visibly distinct from agent failure', () => {
  const scored = scoreArenaRunEvidence({
    adapterTerminalStatus: 'completed',
    verificationMode: 'deterministic',
    pinnedVerifier: pinnedVerifier(),
    verdict: verdict([check('required', 'skip')]),
  });
  assert.equal(scored.terminalClass, 'verification_infrastructure_error');
  assert.equal(scored.outcome, null);
  assert.equal(scored.validRepetition, false);
  assert.equal(scored.grounding, 'none');
  assert.equal(scored.issues.length > 0, true);
});

test('timeout is fail by protocol without verification; abort and adapter errors are invalid', () => {
  const timeout = scoreArenaRunEvidence({
    adapterTerminalStatus: 'timeout',
    verificationMode: 123,
    pinnedVerifier: 'irrelevant malformed metadata',
    agentSelfReport: { outcome: 'pass' },
  });
  assert.equal(timeout.terminalClass, 'timeout');
  assert.equal(timeout.outcome, 'fail');
  assert.equal(timeout.validRepetition, true);
  assert.equal(timeout.grounding, 'protocol-timeout');
  assert.equal(timeout.verificationGrounded, false);

  for (const status of ['aborted', 'adapter_error', 'infrastructure_error'] as const) {
    const scored = scoreArenaRunEvidence({
      adapterTerminalStatus: status,
      verdict: verdict([check('required', 'pass')]),
    });
    assert.equal(scored.outcome, null);
    assert.equal(scored.validRepetition, false);
    assert.equal(scored.terminalClass, status === 'aborted' ? 'aborted' : 'infrastructure_error');
  }
});

test('judge-only outcomes are categorical and carry rubric scores without becoming objective evidence', () => {
  const validation = validateArenaJudgeOutcome(judged('partial'));
  assert.equal(validation.outcome?.outcome, 'partial');
  assert.deepEqual(validation.outcome?.rubricScores, { correctness: 1 });

  const scored = scoreArenaRunEvidence({
    adapterTerminalStatus: 'completed',
    verificationMode: 'judge',
    judgedOutcome: judged('partial'),
  });
  assert.equal(scored.terminalClass, 'completed');
  assert.equal(scored.outcome, 'partial');
  assert.equal(scored.validRepetition, true);
  assert.equal(scored.grounding, 'judge');
  assert.equal(scored.verificationGrounded, false);
  assert.deepEqual(scored.rubricScores, { correctness: 1 });
});

test('malformed judge output is verification infrastructure failure, never agent failure', () => {
  const rows = [
    { name: 'missing outcome', value: { rubricScores: { correctness: 1 } } },
    { name: 'empty rubric', value: { outcome: 'pass', rubricScores: {} } },
    { name: 'non-finite score', value: { outcome: 'pass', rubricScores: { correctness: NaN } } },
    { name: 'bad outcome', value: { outcome: 'green', rubricScores: { correctness: 1 } } },
  ];
  for (const row of rows) {
    const validation = validateArenaJudgeOutcome(row.value);
    assert.equal(validation.outcome, null, row.name);
    assert.equal(validation.issues.length > 0, true, row.name);
    const scored = scoreArenaRunEvidence({
      adapterTerminalStatus: 'completed',
      verificationMode: 'judge',
      judgedOutcome: row.value,
    });
    assert.equal(scored.terminalClass, 'verification_infrastructure_error', row.name);
    assert.equal(scored.outcome, null, row.name);
    assert.equal(scored.validRepetition, false, row.name);
  }
});

const MALFORMED_ARTIFACT_ROWS = [
  { content: '{not json', message: 'must be strict JSON' },
  { content: Buffer.from([0xff, 0xfe, 0xfd]), message: 'must be valid UTF-8' },
  {
    content: Buffer.alloc(ARENA_SCORING_ARTIFACT_MAX_BYTES + 1, 0x30),
    message: `must not exceed ${ARENA_SCORING_ARTIFACT_MAX_BYTES} bytes`,
  },
  {
    content: `${'['.repeat(ARENA_SCORING_ARTIFACT_MAX_DEPTH + 1)}0${']'.repeat(
      ARENA_SCORING_ARTIFACT_MAX_DEPTH + 1
    )}`,
    message: `must not exceed the ${ARENA_SCORING_ARTIFACT_MAX_DEPTH} container depth bound`,
  },
  {
    content: '{"schemaVersion":1,"schemaVersion":1}',
    message: 'must not contain duplicate object keys',
  },
] as const;

test('file-backed verdict scoring bounds and classifies missing or malformed verdict artifacts', () => {
  withScoringArtifact((verdictPath, root) => {
    writeFileSync(verdictPath, JSON.stringify(verdict([check('required', 'pass')])));
    const scored = scoreArenaVerdictFile(verdictPath);
    assertVerdictScored(scored);
    assert.equal(scored.outcome, 'pass');

    for (const row of MALFORMED_ARTIFACT_ROWS) {
      writeFileSync(verdictPath, row.content);
      assertArtifactIssue(scoreArenaVerdictFile(verdictPath), row.message);
    }

    const missingPath = join(root, 'missing-verdict.json');
    const missing = scoreArenaVerdictFile(missingPath);
    assertVerificationInfrastructureError(missing);
    assert.equal(missing.issues.length, 1);
    assert.equal(missing.issues.at(0)?.path, missingPath);
  });
});

test('malformed run evidence is a caller error rather than fabricated measurement data', () => {
  assert.throws(
    () => scoreArenaRunEvidence({ adapterTerminalStatus: 'completed' }),
    (error: unknown) =>
      error instanceof ArenaScoringError &&
      error.code === 'arena.scoring_invalid' &&
      error.issues.some(row => row.path === 'verificationMode')
  );
});
