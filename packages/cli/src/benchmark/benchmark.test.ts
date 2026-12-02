import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Ajv } from 'ajv';
import { runArenaTrial } from './arena.ts';
import { collectRunLedger, toPairedResult } from './collector.ts';
import { extractMergedFindingsWithoutFollowup } from './review-followup.ts';
import { buildBenchmarkReport, readBenchmarkRows } from './report.ts';
import { normalizeProviderEvent } from './usage.ts';

function makeFixtureRepo(root: string): { source: string; revision: string } {
  const source = join(root, 'source');
  execFileSync('git', ['init', '-q', '-b', 'main', source]);
  writeFileSync(join(source, 'task.txt'), 'fixture');
  execFileSync('git', ['-C', source, 'add', '.']);
  execFileSync('git', [
    '-C',
    source,
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-qm',
    'fixture',
  ]);
  const revision = execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  return { source, revision };
}

function makeBaseLedger() {
  return {
    schemaVersion: 1 as const,
    runId: 'run-1',
    taskId: 'task-1',
    revision: 'abc',
    variant: 'bare' as const,
    repeat: 1,
    model: 'model',
    toolVersion: 'tool',
    checkout: { path: '/tmp/checkout', revision: 'abc' },
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
    elapsedMs: 1000,
    timeToGreenMs: 1000,
    humanInterventions: 0,
    controlPlaneCalls: null,
    tokens: { input: null, output: null, cacheRead: null, cacheWrite: null },
    toolCalls: null,
    actRounds: null,
    contextPeakTokens: null,
    duplicateWorkCount: null,
    abandonedWorkCount: null,
    mergedFindingsWithoutFollowup: null,
    costUsd: null,
    outcome: 'partial' as const,
    commands: [],
    interventions: [],
    identities: { sessionId: null, beadId: null, branch: null, prNumber: null, headSha: null },
    notes: [],
  };
}

test('arena checks out the pinned revision and applies identical controls', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bro-arena-'));
  const { source, revision } = makeFixtureRepo(root);
  const checkout = join(root, 'checkout');
  const ledger = await runArenaTrial(
    {
      runId: 'run-fixture',
      taskId: 'task-fixture',
      revision,
      variant: 'bro',
      repeat: 1,
      model: 'fake-model',
      toolVersion: 'fixture',
      sourceRepo: source,
      checkoutRoot: checkout,
      taskPrompt: 'do the fixture task',
      command: 'true',
      timeoutMs: 1000,
    },
    {
      keepCheckout: true,
      command: async (_command, cwd, _timeout, environment) => {
        assert.equal(environment.BRO_BENCHMARK_RUN_ID, 'run-fixture');
        assert.equal(
          execFileSync('git', ['-C', cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
          revision
        );
        return { exitCode: 0, durationMs: 1 };
      },
    }
  );
  assert.equal(ledger.outcome, 'pass');
  assert.equal(ledger.checkout.revision, revision);
  rmSync(root, { recursive: true, force: true });
});

test('collector joins journal and otel metrics', () => {
  const base = makeBaseLedger();
  const ledger = collectRunLedger({
    ledger: base,
    journal: { runId: 'run-1', controlPlaneCalls: 3 },
    otel: { runId: 'run-1', input: 10, output: 2 },
  });
  assert.equal(ledger.controlPlaneCalls, 3);
  assert.equal(ledger.tokens.input, 10);
  assert.equal(ledger.tokens.cacheRead, null);
});

test('paired results reject unknown metrics', () => {
  assert.throws(() => toPairedResult(makeBaseLedger()), /unknown metrics/);
});

test('collector rejects mismatched journal identities', () => {
  assert.throws(
    () => collectRunLedger({ ledger: makeBaseLedger(), journal: { runId: 'other' } }),
    /mismatch/
  );
});

test('collector preserves unknown control-plane calls', () => {
  assert.equal(
    collectRunLedger({
      ledger: makeBaseLedger(),
      journal: { runId: 'run-1', controlPlaneCalls: 3.5 },
    }).controlPlaneCalls,
    null
  );
});

test('collector preserves unknown act rounds', () => {
  assert.equal(
    collectRunLedger({
      ledger: makeBaseLedger(),
      journal: { runId: 'run-1', actRounds: 1.5 },
    }).actRounds,
    null
  );
});

test('collector preserves unknown tool calls', () => {
  assert.equal(
    collectRunLedger({
      ledger: makeBaseLedger(),
      otel: { runId: 'run-1', toolCalls: 2.5 },
    }).toolCalls,
    null
  );
});

test('collector preserves unknown context peak tokens', () => {
  assert.equal(
    collectRunLedger({
      ledger: makeBaseLedger(),
      otel: { runId: 'run-1', contextPeakTokens: 10.5 },
    }).contextPeakTokens,
    null
  );
});

test('published draft-07 schema accepts the zod ledger shape', () => {
  const schema = JSON.parse(
    readFileSync(
      join(import.meta.dirname, '../../schemas/benchmark/run-ledger.schema.json'),
      'utf8'
    )
  ) as object;
  const validate = new Ajv({ strict: false }).compile(schema);
  const row = {
    schemaVersion: 1,
    runId: 'run-1',
    taskId: 'task-1',
    revision: 'abc',
    variant: 'bare',
    repeat: 1,
    model: 'model',
    toolVersion: 'tool',
    checkout: { path: '/tmp/checkout', revision: 'abc' },
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
    elapsedMs: 1000,
    timeToGreenMs: null,
    humanInterventions: 0,
    controlPlaneCalls: null,
    tokens: { input: null, output: null, cacheRead: null, cacheWrite: null },
    toolCalls: null,
    actRounds: null,
    contextPeakTokens: null,
    duplicateWorkCount: null,
    abandonedWorkCount: null,
    mergedFindingsWithoutFollowup: null,
    costUsd: null,
    outcome: 'partial',
    commands: [],
    interventions: [],
    identities: { sessionId: null, beadId: null, branch: null, prNumber: null, headSha: null },
    notes: [],
  };
  assert.equal(validate(row), true, JSON.stringify(validate.errors));
  assert.equal(validate({ ...row, schemaVersion: 2 }), false);
});

test('usage adapters normalize provider fields and preserve unknowns', () => {
  const otel = normalizeProviderEvent(
    {
      runId: 'run-1',
      attributes: {
        'gen_ai.usage.input_tokens': 12,
        'gen_ai.usage.output_tokens': 4,
        'gen_ai.system': 'fixture',
      },
      newProviderField: { value: 9 },
    },
    'otel'
  );
  assert.equal(otel.input, 12);
  assert.equal(otel.output, 4);
  assert.equal(otel.cacheRead, null);
  assert.deepEqual(otel.unknownFields, ['newProviderField']);
});

test('usage adapters prefer nested paths over conflicting flat keys', () => {
  const journal = normalizeProviderEvent(
    {
      usage: { input: 12 },
      'usage.input': 99,
    },
    'journal'
  );
  assert.equal(journal.input, 12);
});

test('report keeps raw rows and reports pilot deltas without significance claims', () => {
  const row = toPairedResult({
    ...makeBaseLedger(),
    controlPlaneCalls: 1,
    tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    toolCalls: 1,
    actRounds: 1,
    contextPeakTokens: 1,
    duplicateWorkCount: 0,
    abandonedWorkCount: 0,
    mergedFindingsWithoutFollowup: 0,
  });
  const report = buildBenchmarkReport([row]);
  assert.equal(report.raw.length, 1);
  assert.equal(report.aggregate.pilot, true);
  assert.equal(report.aggregate.deltas.length, 0);
});

test('report averages duplicate bare baselines before pairing deltas', () => {
  const complete = {
    ...makeBaseLedger(),
    controlPlaneCalls: 1,
    tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    toolCalls: 1,
    actRounds: 1,
    contextPeakTokens: 1,
    duplicateWorkCount: 0,
    abandonedWorkCount: 0,
    mergedFindingsWithoutFollowup: 0,
  };
  const report = buildBenchmarkReport([
    toPairedResult({ ...complete, runId: 'bare-1', elapsedMs: 100 }),
    toPairedResult({ ...complete, runId: 'bare-2', elapsedMs: 200 }),
    toPairedResult({ ...complete, runId: 'bro', variant: 'bro', elapsedMs: 350 }),
  ]);
  assert.deepEqual(report.aggregate.deltas, [
    { taskId: 'task-1', model: 'model', repeat: 1, arm: 'bro', wallMs: 200 },
  ]);
});

test('report includes the line number when a benchmark row is malformed JSON', () => {
  const root = mkdtempSync(join(tmpdir(), 'bro-report-'));
  const path = join(root, 'rows.jsonl');
  writeFileSync(path, '\nnot json\n');
  assert.throws(() => readBenchmarkRows(path), /Invalid benchmark row at line 2/);
  rmSync(root, { recursive: true, force: true });
});

test('review follow-up uses the predeclared observation window', () => {
  const result = extractMergedFindingsWithoutFollowup({
    mergedAt: '2026-01-01T00:00:00Z',
    observationEndsAt: '2026-01-03T00:00:00Z',
    threads: [
      {
        isFinding: true,
        created_at: '2025-12-31T00:00:00Z',
        resolved_at: '2026-01-02T00:00:00Z',
        resolved_by: 'm',
      },
      { isFinding: true, created_at: '2025-12-31T00:00:00Z' },
    ],
  });
  assert.equal(result.count, 1);
  assert.equal(result.unknown, false);
});

test('review follow-up ignores string false finding flags', () => {
  const result = extractMergedFindingsWithoutFollowup({
    mergedAt: '2026-01-01T00:00:00Z',
    observationEndsAt: '2026-01-03T00:00:00Z',
    threads: [{ isFinding: 'false', created_at: '2025-12-31T00:00:00Z' }],
  });
  assert.equal(result.count, 0);
});

test('review follow-up treats whitespace text as missing', () => {
  const result = extractMergedFindingsWithoutFollowup({
    mergedAt: '2026-01-01T00:00:00Z',
    observationEndsAt: '2026-01-03T00:00:00Z',
    threads: [
      {
        isFinding: true,
        created_at: '2025-12-31T00:00:00Z',
        resolved_at: '   ',
        resolved_by: 'maintainer',
      },
    ],
  });
  assert.equal(result.unknown, false);
  assert.equal(result.count, 1);
});
