import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ARENA_ARMS,
  ARENA_RANDOMIZATION_ALGORITHM,
  ARENA_REPETITION_MAX_RUNS,
  ArenaCellSummaryError,
  type ArenaExperimentManifest,
  ArenaRepetitionError,
  arenaCellMeasurementFromScore,
  arenaNumericDispersion,
  arenaRandomizedArmOrder,
  comparePathBytes,
  parseArenaExperimentManifest,
  planArenaRepetitions,
  reconcileArenaRepetitionPlan,
  summarizeArenaCells,
} from './index.ts';

function hex(char: string): string {
  return char.repeat(64);
}

function artifact(path: string, char: string) {
  return { sha256: hex(char), path };
}

const MANIFEST_FIXTURE_BASE = {
  schemaVersion: 1,
  seed: 'protocol-seed',
  runner: {
    version: 'runner-v1',
    sha256: hex('a'),
    path: 'inputs/runner',
    source: { type: 'tarball', url: 'https://artifacts.example.com/runner.tgz' },
  },
  corpus: { id: 'corpus-a', ...artifact('inputs/corpus', 'b') },
  agentEnvironments: [
    {
      id: 'env-a',
      adapterKind: 'local',
      adapterImplementation: 'local-v1',
      modelPin: 'model-a',
      adapter: artifact('inputs/adapters/env-a', 'c'),
    },
  ],
  treatments: [
    { arm: 'bare', artifact: null },
    { arm: 'core-only', artifact: artifact('inputs/treatments/core-only', 'd') },
    { arm: 'plugin-under-test', artifact: artifact('inputs/treatments/plugin-under-test', 'e') },
  ],
  verifiers: [{ id: 'verifier-a', artifact: artifact('inputs/verifiers/verifier-a', 'f') }],
  modelPins: ['model-a'],
  adapterKinds: ['local'],
  hostImage: 'host-image@sha256:test',
  processToolchain: {
    entries: [{ name: 'node', version: '26.4.0', path: 'toolchain/node/bin' }],
  },
  networkPolicy: { mode: 'offline', enforcement: 'test-no-network', allowlist: [] },
  environmentClass: 'unit-test',
  timeoutMs: 60_000,
  repetitionsPerCell: 3,
  randomization: { algorithm: ARENA_RANDOMIZATION_ALGORITHM },
  retryRule: {
    automatic: false,
    maxCount: 0,
    retryableClasses: [],
    costAttribution: 'new-attempt',
  },
  stopCondition: 'planned-attempts-complete',
  analysisPlan: {
    primaryMetric: 'outcome',
    grouping: ['taskId', 'arm'],
    exclusions: [],
    minimumValidRuns: 3,
  },
} as const;

function manifestFixture(
  input: { seed?: string; repetitions?: number } = {}
): ArenaExperimentManifest {
  return parseArenaExperimentManifest({
    ...MANIFEST_FIXTURE_BASE,
    seed: input.seed ?? MANIFEST_FIXTURE_BASE.seed,
    repetitionsPerCell: input.repetitions ?? MANIFEST_FIXTURE_BASE.repetitionsPerCell,
  });
}

function task(taskId: string, revisionChar = 'a', hashChar = '0') {
  return {
    taskId,
    revision: revisionChar.repeat(40),
    taskSha256: hashChar.repeat(64),
  };
}

function fixtureTasks() {
  return [task('task-a', 'a', '1'), task('task-b', 'b', '2')];
}

function planFixture(input: { seed?: string; tasks?: unknown; repetitions?: number } = {}) {
  return planArenaRepetitions({
    manifest: manifestFixture({ seed: input.seed, repetitions: input.repetitions }),
    tasks: input.tasks ?? fixtureTasks(),
  });
}

function armSet(order: readonly string[]): string[] {
  return [...order].sort(comparePathBytes);
}

test('repetition planner produces deterministic exact three-arm blocks', () => {
  const plan = planFixture();
  const recomputed = planFixture();
  assert.deepEqual(plan, recomputed);
  assert.equal(plan.execution, 'sequential');
  assert.equal(plan.repetitionsPerCell, 3);
  assert.equal(plan.blocks.length, 2 * 3);
  assert.equal(plan.runs.length, 2 * 3 * 3);
  assert.equal(plan.cells.length, 2 * 3);
  assert.equal(new Set(plan.runs.map(row => row.runId)).size, plan.runs.length);
  assert.equal(new Set(plan.cells.map(row => row.cellId)).size, plan.cells.length);

  for (const block of plan.blocks) {
    assert.equal(block.armOrder.length, 3);
    assert.deepEqual(armSet(block.armOrder), armSet([...ARENA_ARMS]));
    assert.deepEqual(
      block.runs.map(row => row.orderIndex),
      [0, 1, 2]
    );
    assert.deepEqual(
      block.runs.map(row => row.arm),
      block.armOrder
    );
    for (const run of block.runs) {
      const cell = plan.cells.find(row => row.cellId === run.cellId);
      assert.equal(cell?.key.arm, run.arm);
      assert.equal(cell?.key.taskId, run.taskId);
      assert.equal(run.repeat, block.repeat);
    }
  }
});

test('repetition counts above the three-repetition minimum expand blocks exactly', () => {
  const plan = planFixture({ tasks: [task('task-a', 'a', '1')], repetitions: 4 });
  assert.equal(plan.repetitionsPerCell, 4);
  assert.equal(plan.blocks.length, 4);
  assert.equal(plan.runs.length, 4 * 3);
  assert.equal(plan.cells.length, 3);
  assert.deepEqual(
    [...new Set(plan.blocks.map(row => row.repeat))].sort((left, right) => left - right),
    [1, 2, 3, 4]
  );
});

test('changed pinned task bytes cannot inherit terminal evidence through an old run id', () => {
  const before = planFixture({ tasks: [task('task-a', 'a', '1')] });
  const after = planFixture({ tasks: [task('task-a', 'a', '2')] });
  assert.notDeepEqual(
    before.runs.map(row => row.runId).sort(comparePathBytes),
    after.runs.map(row => row.runId).sort(comparePathBytes)
  );
  const oldRun = before.runs.at(0);
  assert.ok(oldRun !== undefined);
  const reconciliation = reconcileArenaRepetitionPlan(after, [
    { runId: oldRun.runId, state: 'terminal', terminalClass: 'completed' },
  ]);
  assert.deepEqual(reconciliation.unplannedRunIds, [oldRun.runId]);
  assert.equal(
    reconciliation.rows.every(row => row.action === 'start'),
    true
  );
});

test('planner rejects matrices beyond the explicit materialization resource bound', () => {
  const repetitions = Math.floor(ARENA_REPETITION_MAX_RUNS / 6) + 1;
  assert.throws(
    () => planFixture({ repetitions }),
    (error: unknown) =>
      error instanceof ArenaRepetitionError &&
      error.issues.some(row => row.message.includes('resource bound'))
  );
});

test('sha256-arm-order-v1 is a stable seeded block permutation vector', () => {
  const plan = planFixture({ tasks: [task('task-a', 'a', '1')] });
  const blockKey = plan.blocks.at(0)?.key;
  assert.ok(blockKey !== undefined);
  assert.deepEqual(arenaRandomizedArmOrder({ seed: 'protocol-seed', blockKey, repeat: 1 }), [
    'plugin-under-test',
    'core-only',
    'bare',
  ]);
  assert.deepEqual(arenaRandomizedArmOrder({ seed: 'protocol-seed', blockKey, repeat: 2 }), [
    'bare',
    'core-only',
    'plugin-under-test',
  ]);
  assert.deepEqual(plan.blocks.at(0)?.armOrder, ['plugin-under-test', 'core-only', 'bare']);
  assert.deepEqual(plan.blocks.at(1)?.armOrder, ['bare', 'core-only', 'plugin-under-test']);

  const other = planFixture({ seed: 'other-seed', tasks: [task('task-a', 'a', '1')] });
  assert.notDeepEqual(
    other.blocks.map(row => row.armOrder),
    plan.blocks.map(row => row.armOrder)
  );
});

test('task input order cannot change the canonical repetition schedule', () => {
  const tasks = fixtureTasks();
  const forward = planFixture({ tasks });
  const reverse = planFixture({ tasks: [...tasks].reverse() });
  assert.deepEqual(reverse, forward);
});

test('duplicate pinned task issues use canonical display byte order', () => {
  const duplicateA = task('a', 'a', '1');
  const duplicateA0 = task('a0', 'b', '2');
  let caught: unknown;
  try {
    planFixture({ tasks: [duplicateA, duplicateA0, duplicateA, duplicateA0] });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof ArenaRepetitionError);
  assert.equal(caught.issues.length, 2);
  assert.equal(caught.issues.at(0)?.message.includes('a0@'), true);
  assert.equal(caught.issues.at(1)?.message.includes('a@'), true);
});

test('planner rejects duplicate tasks, duplicate semantic cells, and wrong experiment ids', () => {
  const duplicateTask = [...fixtureTasks(), fixtureTasks().at(0)];
  assert.throws(
    () => planFixture({ tasks: duplicateTask }),
    (error: unknown) =>
      error instanceof ArenaRepetitionError &&
      error.code === 'arena.repetition_invalid' &&
      error.issues.some(row => row.message.includes('duplicate pinned task'))
  );

  const manifest = structuredClone(manifestFixture()) as ArenaExperimentManifest;
  manifest.agentEnvironments.push({
    id: 'env-b',
    adapterKind: 'local',
    adapterImplementation: 'local-v1',
    modelPin: 'model-a',
    adapter: { sha256: hex('9'), path: 'inputs/adapters/env-b' },
  });
  assert.throws(
    () => planArenaRepetitions({ manifest, tasks: fixtureTasks() }),
    (error: unknown) =>
      error instanceof ArenaRepetitionError &&
      error.issues.some(row => row.message.includes('must not be pooled'))
  );

  assert.throws(
    () =>
      planArenaRepetitions({
        manifest: manifestFixture(),
        tasks: fixtureTasks(),
        expectedExperimentId: 'arena-0000000000000000',
      }),
    /must equal the semantic manifest id/
  );
});

test('reconciliation starts only never-started planned attempts and never silently reruns', () => {
  const plan = planFixture({ tasks: [task('task-a', 'a', '1')] });
  const [first, second, third] = plan.runs;
  assert.ok(first !== undefined && second !== undefined && third !== undefined);
  const result = reconcileArenaRepetitionPlan(plan, [
    { runId: first.runId, state: 'terminal', terminalClass: 'completed' },
    { runId: second.runId, state: 'started' },
    { runId: 'run-unplanned', state: 'terminal', terminalClass: 'infrastructure_error' },
  ]);
  const byRunId = new Map(result.rows.map(row => [row.run.runId, row]));
  assert.equal(byRunId.get(first.runId)?.action, 'retain-terminal');
  assert.equal(byRunId.get(first.runId)?.terminalClass, 'completed');
  assert.equal(byRunId.get(second.runId)?.action, 'mark-interrupted-infrastructure-error');
  assert.equal(byRunId.get(third.runId)?.action, 'start');
  assert.deepEqual(result.unplannedRunIds, ['run-unplanned']);
});

function measurementFor(
  run: {
    runId: string;
    cellId: string;
    repeat: number;
    arm: 'bare' | 'core-only' | 'plugin-under-test';
  },
  input: {
    terminalClass?: string;
    outcome?: 'pass' | 'partial' | 'fail' | null;
    validRepetition?: boolean;
    verificationGrounded?: boolean;
    grounding?: 'verification' | 'judge' | 'protocol-timeout' | 'none';
    metrics?: Record<string, number | null>;
  }
) {
  const terminalClass = input.terminalClass ?? 'completed';
  const grounding =
    input.grounding ??
    (terminalClass === 'completed'
      ? 'verification'
      : terminalClass === 'timeout'
        ? 'protocol-timeout'
        : 'none');
  return {
    runId: run.runId,
    cellId: run.cellId,
    repeat: run.repeat,
    arm: run.arm,
    terminalClass,
    outcome: Object.hasOwn(input, 'outcome') ? input.outcome : 'pass',
    validRepetition: input.validRepetition ?? true,
    verificationGrounded: input.verificationGrounded ?? grounding === 'verification',
    grounding,
    metrics: input.metrics ?? {},
  };
}

test('numeric dispersion is deterministic and unknown values never become zero', () => {
  const dispersion = arenaNumericDispersion([4, 1, 3, 2], 2);
  assert.equal(dispersion.count, 4);
  assert.equal(dispersion.unknownCount, 2);
  assert.equal(dispersion.median, 2.5);
  assert.equal(dispersion.interquartileRange, 1.5);
  assert.equal(dispersion.minimum, 1);
  assert.equal(dispersion.maximum, 4);
  assert.equal(dispersion.mean, 2.5);
  assert.equal(dispersion.variance, 1.25);
  assert.equal(dispersion.standardDeviation, Math.sqrt(1.25));

  const empty = arenaNumericDispersion([], 3);
  assert.equal(empty.count, 0);
  assert.equal(empty.unknownCount, 3);
  assert.equal(empty.median, null);
  assert.equal(empty.mean, null);
});

test('numeric dispersion does not overflow finite large-magnitude inputs', () => {
  const repeated = arenaNumericDispersion([1e308, 1e308]);
  assert.equal(repeated.mean, 1e308);
  assert.equal(repeated.variance, 0);
  assert.equal(repeated.standardDeviation, 0);
  assert.equal(repeated.median, 1e308);

  const opposite = arenaNumericDispersion([-1e308, 1e308]);
  assert.equal(opposite.mean, 0);
  assert.equal(opposite.median, 0);
  assert.equal(opposite.interquartileRange, 1e308);
  assert.equal(opposite.standardDeviation, 1e308);
  assert.equal(opposite.variance, null);
  assert.equal(
    [opposite.median, opposite.interquartileRange, opposite.standardDeviation].every(
      value => value === null || Number.isFinite(value)
    ),
    true
  );
});

test('cell summaries count protocol classes and aggregate metrics only within valid cell rows', () => {
  const plan = planFixture({ tasks: [task('task-a', 'a', '1')] });
  const arm = 'bare';
  const runs = plan.runs.filter(row => row.arm === arm).sort((a, b) => a.repeat - b.repeat);
  const [one, two, three] = runs;
  assert.ok(one !== undefined && two !== undefined && three !== undefined);
  const rows = [
    measurementFor(one, { outcome: 'pass', metrics: { wallMs: 1, costUsd: 10 } }),
    measurementFor(two, { outcome: 'partial', metrics: { wallMs: 3, costUsd: null } }),
    measurementFor(three, {
      terminalClass: 'infrastructure_error',
      outcome: null,
      validRepetition: false,
      metrics: { wallMs: 100, costUsd: 999 },
    }),
  ];
  const summaries = summarizeArenaCells(plan, rows);
  const summary = summaries.find(row => row.cellId === one.cellId);
  assert.ok(summary !== undefined);
  assert.equal(summary.plannedRepetitions, 3);
  assert.equal(summary.completedRepetitions, 2);
  assert.equal(summary.validRepetitions, 2);
  assert.equal(summary.verificationGroundedRepetitions, 2);
  assert.equal(summary.infrastructureErrors, 1);
  assert.deepEqual(summary.outcomeCounts, { pass: 1, partial: 1, fail: 0, none: 1 });
  assert.deepEqual(summary.groundingCounts, {
    verification: 2,
    judge: 0,
    'protocol-timeout': 0,
    none: 1,
  });
  assert.equal(summary.terminalCounts.infrastructure_error, 1);
  assert.deepEqual(summary.metrics.wallMs, arenaNumericDispersion([1, 3], 0));
  assert.deepEqual(summary.metrics.costUsd, arenaNumericDispersion([10], 1));

  const otherCell = summaries.find(row => row.cellId !== one.cellId);
  assert.equal(otherCell?.validRepetitions, 0);
  assert.equal(otherCell?.metrics.wallMs, undefined);
});

test('cell summaries reject foreign or identity-mismatched measurements rather than pooling them', () => {
  const plan = planFixture({ tasks: [task('task-a', 'a', '1')] });
  const run = plan.runs.at(0);
  assert.ok(run !== undefined);
  const foreign = measurementFor(run, {});
  foreign.runId = 'run-foreign';
  assert.throws(
    () => summarizeArenaCells(plan, [foreign]),
    (error: unknown) =>
      error instanceof ArenaCellSummaryError &&
      error.code === 'arena.cell_summary_invalid' &&
      error.issues.some(row => row.message.includes('no planned run'))
  );

  const mismatched = measurementFor(run, { outcome: 'pass' });
  mismatched.repeat += 1;
  assert.throws(
    () => summarizeArenaCells(plan, [mismatched]),
    (error: unknown) =>
      error instanceof ArenaCellSummaryError &&
      error.issues.some(row => row.message.includes('does not match the planned run'))
  );
});

test('measurement rows enforce scoring invariants for timeout and invalid noncompletions', () => {
  const plan = planFixture({ tasks: [task('task-a', 'a', '1')] });
  const run = plan.runs.at(0);
  assert.ok(run !== undefined);
  const timeoutPass = measurementFor(run, {
    terminalClass: 'timeout',
    outcome: 'pass',
    validRepetition: true,
  });
  assert.throws(
    () => summarizeArenaCells(plan, [timeoutPass]),
    /timeout is scored fail without verification/
  );

  const invalidWithOutcome = measurementFor(run, {
    terminalClass: 'verification_infrastructure_error',
    outcome: 'fail',
    validRepetition: false,
  });
  assert.throws(
    () => summarizeArenaCells(plan, [invalidWithOutcome]),
    /invalid noncompletion cannot carry an outcome/
  );

  const launderedJudge = measurementFor(run, {
    grounding: 'judge',
    verificationGrounded: true,
  });
  assert.throws(
    () => summarizeArenaCells(plan, [launderedJudge]),
    /must be true exactly when grounding is verification/
  );
});

test('canonical score projection carries grounding provenance into the repetition matrix', () => {
  const plan = planFixture({ tasks: [task('task-a', 'a', '1')] });
  const run = plan.runs.at(0);
  assert.ok(run !== undefined);
  const judged = arenaCellMeasurementFromScore({
    run,
    score: {
      terminalClass: 'completed',
      outcome: 'partial',
      validRepetition: true,
      verificationGrounded: false,
      grounding: 'judge',
    },
    metrics: { wallMs: 4 },
  });
  assert.equal(judged.grounding, 'judge');
  assert.equal(judged.verificationGrounded, false);

  assert.throws(
    () =>
      arenaCellMeasurementFromScore({
        run,
        score: {
          terminalClass: 'completed',
          outcome: 'pass',
          validRepetition: true,
          verificationGrounded: true,
          grounding: 'judge',
        },
      }),
    /must be true exactly when grounding is verification/
  );
});
