/** arena-executor — BRO-70's sequential measurement executor.
 *
 *  The executor is deliberately non-interventionist: it publishes the
 *  adapter-start ledger before launch, never retries hiddenly, never rewrites
 *  terminal rows, and treats explicit abort as the only operator control.
 *  Cells whose host/toolchain/network/verifier/judge requirements cannot be
 *  established before attempt creation are reported unavailable and produce
 *  no fabricated ledger row. */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  type ArenaAdapterInvocationResult,
  type ArenaRunSpec,
  invokeArenaAdapter,
  parseArenaRunSpec,
} from './arena-adapter.ts';
import {
  type ArenaBundleVerification,
  loadArenaExperiment,
  lstatKindOrNull,
} from './arena-bundle.ts';
import {
  type ArenaCorpusTask,
  type ArenaExecutorCorpus,
  readArenaExecutorCorpus,
} from './arena-corpus.ts';
import { copyArenaAdapterEvidence } from './arena-executor-evidence.ts';
import {
  ARENA_VERIFICATION_COPY_MAX_BYTES,
  ARENA_VERIFICATION_COPY_MAX_ENTRIES,
  arenaVerifierOutputDir,
  invokeArenaPinnedVerifier,
} from './arena-executor-verifier.ts';
import {
  readArenaRunLedger,
  scanArenaRunEvidence,
  terminalizeArenaLedger,
  validArenaAbortMarker,
  writeArenaStartLedger,
} from './arena-executor-ledger.ts';
import {
  ArenaCellUnavailableError,
  type ArenaExecutorIssue,
  type ArenaRunPreflight,
  preflightArenaRun,
} from './arena-executor-preflight.ts';
import {
  adapterCopyFailureIssues,
  adapterEvidence,
  appendScoreIssues,
  infrastructureScore,
  noncompletionScore,
  scoreExecutionFailure,
  terminalFields,
  verificationFailureScore,
} from './arena-executor-score.ts';
import {
  ARENA_TASK_CRITERIA_FILE,
  ARENA_TASK_PROMPT_FILE,
  type ArenaRunLayout,
  activateArenaTreatment,
  assertArenaEmptyOutput,
  buildArenaRunEnvironment,
  cloneArenaWorkspace,
  createArenaRunRoot,
  ensureArenaRunLayout,
  writeArenaRunSpecFile,
} from './arena-isolation.ts';
import {
  type ArenaExperimentManifest,
  type ArenaTerminalClass,
  canonicalRfc8785Json,
} from './arena-manifest.ts';
import {
  type ArenaPlannedRun,
  type ArenaReconciliationRow,
  planArenaRepetitions,
  reconcileArenaRepetitionPlan,
} from './arena-repetition.ts';
import {
  type ArenaOutcome,
  type ArenaRunScore,
  scoreArenaRunEvidence,
  scoreArenaVerdictFile,
} from './arena-scoring.ts';
import { holdFileLock } from './filelock.ts';
import { ioWriteArtifactBytes } from './io.ts';

const ABORT_POLL_MS = 100;

export { ARENA_VERIFICATION_COPY_MAX_BYTES, ARENA_VERIFICATION_COPY_MAX_ENTRIES };

export type ArenaExecutorErrorCode = 'arena.executor_unavailable' | 'arena.executor_invalid';

export class ArenaExecutorError extends Error {
  readonly code: ArenaExecutorErrorCode;
  readonly issues: readonly ArenaExecutorIssue[];

  constructor(
    code: ArenaExecutorErrorCode,
    message: string,
    issues: readonly ArenaExecutorIssue[] = []
  ) {
    super(message);
    this.name = 'ArenaExecutorError';
    this.code = code;
    this.issues = Object.freeze([...issues]);
  }
}

export interface ArenaExecutorRunRow {
  runId: string;
  cellId: string;
  arm: ArenaPlannedRun['arm'];
  repeat: number;
  action: ArenaReconciliationRow['action'] | 'unavailable';
  status: 'executed' | 'retained' | 'recovered' | 'unavailable';
  terminalClass?: ArenaTerminalClass;
  outcome?: ArenaOutcome | null;
  diagnostics?: readonly ArenaExecutorIssue[];
}

export interface ArenaExecutionSummary {
  experimentId: string;
  path: string;
  execution: 'sequential';
  plannedRuns: number;
  startedRuns: number;
  retainedTerminalRuns: number;
  recoveredInterruptedRuns: number;
  unavailableRuns: number;
  terminalCounts: Record<ArenaTerminalClass, number>;
  rows: ArenaExecutorRunRow[];
  unplannedRunIds: string[];
  ledgerlessRunIds: string[];
  unavailable: ArenaExecutorIssue[];
}

export interface ExecuteArenaExperimentInput {
  experimentId: string;
  root?: string;
  homeDir?: string;
  parentEnv?: NodeJS.ProcessEnv;
  /** Network enforcement mechanisms attested by the host-specific runner
   *  image. This is not operator configuration: the portable CLI supplies no
   *  attestation, so unenforceable offline/allowlist cells stay ineligible. */
  supportedNetworkEnforcements?: readonly string[];
  now?: () => Date;
  abortPollMs?: number;
  lockWaitMs?: number;
}

interface ExecutionContext {
  experiment: ArenaBundleVerification;
  manifest: ArenaExperimentManifest;
  corpus: ArenaExecutorCorpus;
  input: ExecuteArenaExperimentInput;
  parentEnv: NodeJS.ProcessEnv;
  now: () => Date;
}

function nowIso(now: () => Date): string {
  return now().toISOString();
}

function sha256Canonical(semantic: Parameters<typeof canonicalRfc8785Json>[0]): string {
  return createHash('sha256').update(canonicalRfc8785Json(semantic), 'utf8').digest('hex');
}

function blindIdFor(context: ExecutionContext, run: ArenaPlannedRun): string {
  return `blind-${sha256Canonical({
    shape: 'arena-blind-id-v1',
    experimentId: context.experiment.experimentId,
    blockId: run.blockId,
    orderIndex: run.orderIndex,
    taskSha256: run.taskSha256,
  })}`;
}

function runRootFor(context: ExecutionContext, run: ArenaPlannedRun): string {
  return join(context.experiment.path, 'runs', run.runId);
}

function abortControl(
  context: ExecutionContext,
  run: ArenaPlannedRun
): {
  requested(): boolean;
  pollMs: number;
} {
  return {
    requested: () =>
      validArenaAbortMarker({
        runRoot: runRootFor(context, run),
        experimentId: context.experiment.experimentId,
        runId: run.runId,
      }),
    pollMs: context.input.abortPollMs ?? ABORT_POLL_MS,
  };
}

function explicitAbortNow(context: ExecutionContext, run: ArenaPlannedRun): boolean {
  return validArenaAbortMarker({
    runRoot: runRootFor(context, run),
    experimentId: context.experiment.experimentId,
    runId: run.runId,
  });
}

function artifactRefs(input: {
  context: ExecutionContext;
  run: ArenaPlannedRun;
  task: ArenaCorpusTask;
}): Record<string, unknown> {
  const environment = input.context.manifest.agentEnvironments.find(
    row => row.id === input.run.adapterEnvironment
  );
  const treatment = input.context.manifest.treatments.find(
    row => row.arm === input.run.arm
  )?.artifact;
  const verifierId =
    input.task.verification.mode === 'deterministic'
      ? input.task.verification.verifierId
      : undefined;
  const verifier = input.context.manifest.verifiers.find(row => row.id === verifierId)?.artifact;
  if (environment === undefined) throw new TypeError('planned adapter environment is missing');
  return {
    runner: {
      sha256: input.context.manifest.runner.sha256,
      path: input.context.manifest.runner.path,
    },
    corpus: {
      sha256: input.context.manifest.corpus.sha256,
      path: input.context.manifest.corpus.path,
    },
    adapter: {
      sha256: input.run.adapterArtifactSha256,
      path: environment.adapter.path,
    },
    taskPackage: { sha256: input.task.taskSha256 },
    ...(treatment == null ? {} : { treatment: { sha256: treatment.sha256, path: treatment.path } }),
    ...(verifier == null
      ? {}
      : { verifier: { id: verifierId, sha256: verifier.sha256, path: verifier.path } }),
  };
}

function startLedgerRow(input: {
  context: ExecutionContext;
  run: ArenaPlannedRun;
  task: ArenaCorpusTask;
  startedAt: string;
}): Record<string, unknown> {
  const { run } = input;
  return {
    schemaVersion: 1,
    runId: run.runId,
    cellId: run.cellId,
    arm: run.arm,
    repeat: run.repeat,
    adapterEnvironment: run.adapterEnvironment,
    startedAt: input.startedAt,
    artifactRefs: artifactRefs(input),
    blockId: run.blockId,
    orderIndex: run.orderIndex,
    sequenceIndex: run.sequenceIndex,
    taskId: run.taskId,
    revision: run.revision,
    taskSha256: run.taskSha256,
    adapterImplementation: run.adapterImplementation,
    adapterKind: run.adapterKind,
    modelPin: run.modelPin,
    hostImage: run.hostImage,
    networkPolicy: run.networkPolicy,
    environmentClass: run.environmentClass,
  };
}

function runSpecFor(input: {
  context: ExecutionContext;
  run: ArenaPlannedRun;
  layout: ArenaRunLayout;
}): ArenaRunSpec {
  const { context, run, layout } = input;
  return parseArenaRunSpec({
    schemaVersion: 1,
    experimentId: context.experiment.experimentId,
    runId: run.runId,
    cellId: run.cellId,
    repeat: run.repeat,
    arm: run.arm,
    blindId: blindIdFor(context, run),
    taskId: run.taskId,
    taskSha256: run.taskSha256,
    revision: run.revision,
    adapterEnvironment: run.adapterEnvironment,
    adapterImplementation: run.adapterImplementation,
    adapterArtifactSha256: run.adapterArtifactSha256,
    adapterKind: run.adapterKind,
    model: run.modelPin,
    timeoutMs: context.manifest.timeoutMs,
    networkPolicy: run.networkPolicy,
    environmentClass: run.environmentClass,
    orderIndex: run.orderIndex,
    paths: {
      input: layout.inputDir,
      workspace: layout.workspaceDir,
      output: layout.outputDir,
    },
    retry: {
      attempt: 0,
      automatic: context.manifest.retryRule.automatic,
      maxCount: context.manifest.retryRule.maxCount,
      retryableClasses: [...context.manifest.retryRule.retryableClasses],
      costAttribution: context.manifest.retryRule.costAttribution,
    },
  });
}

function environmentFor(input: {
  layout: ArenaRunLayout;
  preflight: ArenaRunPreflight;
  parentEnv: NodeJS.ProcessEnv;
  activationEnv?: Record<string, string>;
}): NodeJS.ProcessEnv {
  return buildArenaRunEnvironment({
    homeDir: input.layout.homeDir,
    xdgStateDir: input.layout.xdgStateDir,
    xdgConfigDir: input.layout.xdgConfigDir,
    xdgCacheDir: input.layout.xdgCacheDir,
    tmpDir: input.layout.tmpDir,
    toolchainPaths: input.preflight.toolchainPaths,
    credentialEnv: input.preflight.metadata.credentialEnv,
    parentEnv: input.parentEnv,
    ...(input.activationEnv === undefined ? {} : { activationEnv: input.activationEnv }),
  });
}

function prepareRunFilesystem(input: {
  context: ExecutionContext;
  run: ArenaPlannedRun;
  task: ArenaCorpusTask;
  layout: ArenaRunLayout;
}): ArenaRunSpec {
  cloneArenaWorkspace({
    sourceDir: input.context.corpus.repositoryDir,
    workspaceDir: input.layout.workspaceDir,
    revision: input.run.revision,
  });
  // Copy the exact bytes materialized and hashed at corpus load. Re-reading
  // the corpus package here would create a time-of-check/time-of-use gap in
  // which the adapter could receive bytes other than the ledgered taskSha256.
  ioWriteArtifactBytes(
    join(input.layout.taskDir, ARENA_TASK_PROMPT_FILE),
    input.task.prompt,
    0o644
  );
  ioWriteArtifactBytes(
    join(input.layout.taskDir, ARENA_TASK_CRITERIA_FILE),
    input.task.criteria,
    0o644
  );
  const spec = runSpecFor(input);
  writeArenaRunSpecFile({ inputDir: input.layout.inputDir, spec });
  assertArenaEmptyOutput(input.layout.outputDir);
  return spec;
}

async function activateIfRequired(input: {
  context: ExecutionContext;
  run: ArenaPlannedRun;
  layout: ArenaRunLayout;
  preflight: ArenaRunPreflight;
  baseEnv: NodeJS.ProcessEnv;
}): Promise<Record<string, string>> {
  if (input.preflight.treatmentRoot === null) return {};
  const activation = await activateArenaTreatment({
    treatmentRoot: input.preflight.treatmentRoot,
    workspaceDir: input.layout.workspaceDir,
    homeDir: input.layout.homeDir,
    hostKind: input.run.adapterKind,
    outputDir: input.layout.activationDir,
    env: input.baseEnv,
    timeoutMs: input.context.manifest.timeoutMs,
    secrets: input.preflight.secrets,
    abort: abortControl(input.context, input.run),
  });
  return activation.env;
}

async function scoreCompletedRun(input: {
  context: ExecutionContext;
  run: ArenaPlannedRun;
  task: ArenaCorpusTask;
  layout: ArenaRunLayout;
  preflight: ArenaRunPreflight;
}): Promise<ArenaRunScore> {
  if (input.task.verification.mode === 'judge') {
    return verificationFailureScore([
      { path: 'verification.mode', message: 'judge-only execution is unavailable in v1' },
    ]);
  }
  const processResult = await invokeArenaPinnedVerifier({
    layout: input.layout,
    criteria: input.task.criteria,
    revision: input.run.revision,
    timeoutMs: input.context.manifest.timeoutMs,
    abort: abortControl(input.context, input.run),
    parentEnv: input.context.parentEnv,
    preflight: input.preflight,
  });
  if (processResult.aborted) return noncompletionScore('aborted');
  if (processResult.issues.length > 0) return verificationFailureScore(processResult.issues);
  const artifactScore = scoreArenaVerdictFile(
    join(arenaVerifierOutputDir(input.layout.root), 'verdict.json')
  );
  if (artifactScore.status === 'verification_infrastructure_error') {
    return verificationFailureScore(artifactScore.issues);
  }
  return scoreArenaRunEvidence({
    adapterTerminalStatus: 'completed',
    verificationMode: 'deterministic',
    pinnedVerifier: input.preflight.pinnedVerifier,
    verdict: artifactScore.verdict,
  });
}

const ADAPTER_STATUS_BY_TERMINAL: ReadonlyMap<
  string,
  'completed' | 'timeout' | 'aborted' | 'infrastructure_error'
> = new Map([
  ['completed', 'completed'],
  ['timeout', 'timeout'],
  ['aborted', 'aborted'],
  ['infrastructure_error', 'infrastructure_error'],
  ['interrupted_infrastructure_error', 'infrastructure_error'],
  ['verification_infrastructure_error', 'infrastructure_error'],
]);

async function scoreAdapterInvocation(input: {
  invocation: ArenaAdapterInvocationResult;
  context: ExecutionContext;
  run: ArenaPlannedRun;
  task: ArenaCorpusTask;
  layout: ArenaRunLayout;
  preflight: ArenaRunPreflight;
}): Promise<ArenaRunScore> {
  const terminal = input.invocation.terminalClass;
  if (terminal !== 'completed') {
    return scoreArenaRunEvidence({
      adapterTerminalStatus: ADAPTER_STATUS_BY_TERMINAL.get(terminal) ?? 'infrastructure_error',
    });
  }
  return scoreCompletedRun(input);
}

interface ExecuteStartedAttemptInput {
  context: ExecutionContext;
  run: ArenaPlannedRun;
  task: ArenaCorpusTask;
  preflight: ArenaRunPreflight;
}

async function attemptEnvironment(
  input: ExecuteStartedAttemptInput,
  layout: ArenaRunLayout
): Promise<NodeJS.ProcessEnv> {
  const baseEnv = environmentFor({
    layout,
    preflight: input.preflight,
    parentEnv: input.context.parentEnv,
  });
  const activationEnv = explicitAbortNow(input.context, input.run)
    ? {}
    : await activateIfRequired({ ...input, layout, baseEnv });
  return environmentFor({
    layout,
    preflight: input.preflight,
    parentEnv: input.context.parentEnv,
    activationEnv,
  });
}

async function invokeAttemptAdapter(
  input: ExecuteStartedAttemptInput,
  layout: ArenaRunLayout,
  env: NodeJS.ProcessEnv
): Promise<ArenaAdapterInvocationResult | undefined> {
  if (explicitAbortNow(input.context, input.run)) return undefined;
  return invokeArenaAdapter({
    launcherPath: input.preflight.adapter.launcherPath,
    inputDir: layout.inputDir,
    workspaceDir: layout.workspaceDir,
    outputDir: layout.outputDir,
    env,
    timeoutMs: input.context.manifest.timeoutMs,
    secrets: input.preflight.secrets,
    abort: abortControl(input.context, input.run),
  });
}

async function scoreMeasuredAttempt(input: {
  attempt: ExecuteStartedAttemptInput;
  layout: ArenaRunLayout;
  invocation: ArenaAdapterInvocationResult | undefined;
}): Promise<ArenaRunScore> {
  if (input.invocation === undefined) return noncompletionScore('aborted');
  const measured = await scoreAdapterInvocation({
    ...input.attempt,
    invocation: input.invocation,
    layout: input.layout,
  });
  return explicitAbortNow(input.attempt.context, input.attempt.run)
    ? noncompletionScore('aborted')
    : measured;
}

async function executeAttemptBody(
  input: ExecuteStartedAttemptInput,
  layout: ArenaRunLayout
): Promise<{ invocation: ArenaAdapterInvocationResult | undefined; score: ArenaRunScore }> {
  prepareRunFilesystem({ ...input, layout });
  const env = await attemptEnvironment(input, layout);
  const invocation = await invokeAttemptAdapter(input, layout, env);
  let copyIssues: { path: string; message: string }[] = [];
  let credentialExposure = false;
  if (invocation !== undefined) {
    try {
      const copied = copyArenaAdapterEvidence({
        layout,
        invocation,
        secrets: input.preflight.secrets,
      });
      copyIssues = [...copied.issues];
      credentialExposure = copied.credentialExposure;
    } catch (error) {
      copyIssues = adapterCopyFailureIssues(error);
    }
  }
  const measured = await scoreMeasuredAttempt({ attempt: input, layout, invocation });
  const scored = appendScoreIssues(measured, copyIssues);
  return { invocation, score: credentialExposure ? infrastructureScore(scored) : scored };
}

function executedRow(run: ArenaPlannedRun, score: ArenaRunScore): ArenaExecutorRunRow {
  return {
    runId: run.runId,
    cellId: run.cellId,
    arm: run.arm,
    repeat: run.repeat,
    action: 'start',
    status: 'executed',
    terminalClass: score.terminalClass,
    outcome: score.outcome,
  };
}

function terminalizeMeasuredAttempt(input: {
  context: ExecutionContext;
  runRoot: string;
  start: Record<string, unknown>;
  score: ArenaRunScore;
  invocation?: ArenaAdapterInvocationResult;
}): void {
  terminalizeArenaLedger({
    runRoot: input.runRoot,
    start: input.start,
    terminal: terminalFields({
      finishedAt: nowIso(input.context.now),
      score: input.score,
      ...(input.invocation === undefined ? {} : { adapter: adapterEvidence(input.invocation) }),
    }),
  });
}

function terminalizeExecutionFailure(input: {
  context: ExecutionContext;
  run: ArenaPlannedRun;
  runRoot: string;
  start: Record<string, unknown>;
  error: unknown;
}): ArenaRunScore {
  const score = scoreExecutionFailure({
    aborted: explicitAbortNow(input.context, input.run),
    error: input.error,
  });
  terminalizeArenaLedger({
    runRoot: input.runRoot,
    start: input.start,
    terminal: terminalFields({ finishedAt: nowIso(input.context.now), score }),
  });
  return score;
}

async function executeStartedAttempt(
  input: ExecuteStartedAttemptInput
): Promise<ArenaExecutorRunRow> {
  const runRoot = runRootFor(input.context, input.run);
  const startedAt = nowIso(input.context.now);
  const layout = createArenaRunRoot(runRoot);
  const start = startLedgerRow({ ...input, startedAt });
  // Publish adapter-start ownership before any later filesystem preparation
  // can fail. A partial layout then terminalizes as infrastructure evidence
  // instead of becoming a ledgerless root that a later runner must quarantine.
  writeArenaStartLedger({ runRoot, row: start });
  let terminalWritten = false;
  try {
    ensureArenaRunLayout(layout);
    const result = await executeAttemptBody(input, layout);
    terminalizeMeasuredAttempt({
      context: input.context,
      runRoot,
      start,
      score: result.score,
      ...(result.invocation === undefined ? {} : { invocation: result.invocation }),
    });
    terminalWritten = true;
    return executedRow(input.run, result.score);
  } catch (error) {
    if (terminalWritten) throw error;
    const score = terminalizeExecutionFailure({
      context: input.context,
      run: input.run,
      runRoot,
      start,
      error,
    });
    return executedRow(input.run, score);
  }
}

function recoverInterruptedAttempt(input: {
  context: ExecutionContext;
  run: ArenaPlannedRun;
}): ArenaExecutorRunRow {
  const runRoot = runRootFor(input.context, input.run);
  const ledger = readArenaRunLedger(runRoot);
  if (ledger === null) throw new Error(`planned started run has no ledger: ${input.run.runId}`);
  const aborted = explicitAbortNow(input.context, input.run);
  const terminalClass = aborted ? 'aborted' : 'interrupted_infrastructure_error';
  terminalizeArenaLedger({
    runRoot,
    start: ledger.row,
    terminal: {
      finishedAt: nowIso(input.context.now),
      terminalClass,
      outcome: null,
      validRepetition: false,
      verificationGrounded: false,
      grounding: 'none',
      recovery: aborted
        ? 'explicit abort marker was present while recovering an interrupted attempt'
        : 'runner crashed or exited after adapter start without a completion marker',
    },
  });
  return {
    runId: input.run.runId,
    cellId: input.run.cellId,
    arm: input.run.arm,
    repeat: input.run.repeat,
    action: 'mark-interrupted-infrastructure-error',
    status: 'recovered',
    terminalClass,
    outcome: null,
  };
}

function retainedRow(row: ArenaReconciliationRow): ArenaExecutorRunRow {
  return {
    runId: row.run.runId,
    cellId: row.run.cellId,
    arm: row.run.arm,
    repeat: row.run.repeat,
    action: row.action,
    status: 'retained',
    ...(row.terminalClass === undefined ? {} : { terminalClass: row.terminalClass }),
  };
}

function unavailableRow(input: {
  row: ArenaReconciliationRow;
  issues: readonly ArenaExecutorIssue[];
}): ArenaExecutorRunRow {
  return {
    runId: input.row.run.runId,
    cellId: input.row.run.cellId,
    arm: input.row.run.arm,
    repeat: input.row.run.repeat,
    action: 'unavailable',
    status: 'unavailable',
    diagnostics: input.issues,
  };
}

function taskFor(corpus: ArenaExecutorCorpus, run: ArenaPlannedRun): ArenaCorpusTask {
  const task = corpus.tasks.find(row => row.taskId === run.taskId && row.revision === run.revision);
  if (task === undefined) throw new TypeError(`planned task is absent from corpus: ${run.taskId}`);
  return task;
}

function ledgerlessConflict(row: ArenaReconciliationRow, context: ExecutionContext): boolean {
  return (
    lstatKindOrNull(runRootFor(context, row.run)) !== null &&
    readArenaRunLedger(runRootFor(context, row.run)) === null
  );
}

function ledgerlessUnavailableRow(input: {
  context: ExecutionContext;
  row: ArenaReconciliationRow;
}): ArenaExecutorRunRow {
  return unavailableRow({
    row: input.row,
    issues: [
      {
        code: 'arena.run_root_conflict',
        path: 'runs',
        message:
          'planned run root exists without a start ledger; the append-only namespace cannot be reused safely',
        runId: input.row.run.runId,
        cellId: input.row.run.cellId,
        taskId: input.row.run.taskId,
        arm: input.row.run.arm,
      },
    ],
  });
}

async function executePlannedRow(input: {
  context: ExecutionContext;
  row: ArenaReconciliationRow;
}): Promise<ArenaExecutorRunRow> {
  const { row, context } = input;
  if (ledgerlessConflict(row, context)) return ledgerlessUnavailableRow(input);
  const task = taskFor(context.corpus, row.run);
  try {
    const preflight = preflightArenaRun({
      bundlePath: context.experiment.path,
      manifest: context.manifest,
      repositoryDir: context.corpus.repositoryDir,
      run: row.run,
      task,
      parentEnv: context.parentEnv,
      ...(context.input.supportedNetworkEnforcements === undefined
        ? {}
        : { supportedNetworkEnforcements: context.input.supportedNetworkEnforcements }),
    });
    return await executeStartedAttempt({ context, run: row.run, task, preflight });
  } catch (error) {
    if (error instanceof ArenaCellUnavailableError)
      return unavailableRow({ row, issues: error.issues });
    throw error;
  }
}

function terminalCounts(rows: readonly ArenaExecutorRunRow[]): Record<ArenaTerminalClass, number> {
  const counts: Record<ArenaTerminalClass, number> = {
    completed: 0,
    timeout: 0,
    aborted: 0,
    infrastructure_error: 0,
    interrupted_infrastructure_error: 0,
    verification_infrastructure_error: 0,
  };
  for (const row of rows) {
    if (row.terminalClass !== undefined) counts[row.terminalClass] += 1;
  }
  return counts;
}

async function executeLocked(input: {
  context: ExecutionContext;
  planTasks: ArenaCorpusTask[];
}): Promise<ArenaExecutionSummary> {
  const { context } = input;
  const plan = planArenaRepetitions({
    manifest: context.manifest,
    tasks: input.planTasks.map(row => ({
      taskId: row.taskId,
      revision: row.revision,
      taskSha256: row.taskSha256,
    })),
    expectedExperimentId: context.experiment.experimentId,
  });
  const evidence = scanArenaRunEvidence(join(context.experiment.path, 'runs'));
  const reconciliation = reconcileArenaRepetitionPlan(plan, evidence.observations);
  const rows: ArenaExecutorRunRow[] = [];
  const unavailable: ArenaExecutorIssue[] = [];
  const ordered = [...reconciliation.rows].sort(
    (left, right) => left.run.sequenceIndex - right.run.sequenceIndex
  );
  for (const row of ordered) {
    if (row.action === 'retain-terminal') {
      rows.push(retainedRow(row));
    } else if (row.action === 'mark-interrupted-infrastructure-error') {
      rows.push(recoverInterruptedAttempt({ context, run: row.run }));
    } else {
      const executed = await executePlannedRow({ context, row });
      rows.push(executed);
      unavailable.push(...(executed.diagnostics ?? []));
    }
  }
  return {
    experimentId: context.experiment.experimentId,
    path: context.experiment.path,
    execution: 'sequential',
    plannedRuns: plan.runs.length,
    startedRuns: rows.filter(row => row.status === 'executed').length,
    retainedTerminalRuns: rows.filter(row => row.status === 'retained').length,
    recoveredInterruptedRuns: rows.filter(row => row.status === 'recovered').length,
    unavailableRuns: rows.filter(row => row.status === 'unavailable').length,
    terminalCounts: terminalCounts(rows),
    rows,
    unplannedRunIds: reconciliation.unplannedRunIds,
    ledgerlessRunIds: evidence.ledgerlessRunIds,
    unavailable,
  };
}

function rootOptions(input: ExecuteArenaExperimentInput): { root?: string; homeDir?: string } {
  return {
    ...(input.root === undefined ? {} : { root: input.root }),
    ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
  };
}

function meaningfulAutomaticRetry(manifest: ArenaExperimentManifest): boolean {
  const rule = manifest.retryRule;
  return [rule.automatic, rule.maxCount > 0, rule.retryableClasses.length > 0].every(Boolean);
}

function assertExecutorPolicy(manifest: ArenaExperimentManifest): void {
  if (meaningfulAutomaticRetry(manifest)) {
    throw new ArenaExecutorError(
      'arena.executor_unavailable',
      'arena automatic retry execution is unavailable in non-interventionist v1; disable retryRule or create a disclosed retry-aware runner revision',
      [
        {
          code: 'arena.retry_unavailable',
          path: 'retryRule.automatic',
          message: 'automatic retry is frozen in the manifest but has no v1 execution semantics',
        },
      ]
    );
  }
}

type LoadedArenaExperiment = ReturnType<typeof loadArenaExperiment>;

async function executeArenaExperimentExclusive(input: {
  input: ExecuteArenaExperimentInput;
  experiment: LoadedArenaExperiment;
}): Promise<ArenaExecutionSummary> {
  const { experiment } = input;
  assertExecutorPolicy(experiment.manifest);
  const corpus = readArenaExecutorCorpus({
    corpusRoot: join(experiment.path, 'inputs', 'corpus'),
    manifest: experiment.manifest,
  });
  const context: ExecutionContext = {
    experiment,
    manifest: experiment.manifest,
    corpus,
    input: input.input,
    parentEnv: input.input.parentEnv ?? process.env,
    now: input.input.now ?? (() => new Date()),
  };
  const lockPath = `${experiment.path}.executor.lock`;
  // A plain file lock is robbed once its dir mtime crosses the abandoned
  // bound, even while the holder lives. Arena attempts can run for hours, so
  // the executor must hold a heartbeating lock; otherwise a second runner
  // could steal the lock and falsely terminalize live started rows as
  // interrupted infrastructure errors.
  const release = holdFileLock(lockPath, {
    waitMs: input.input.lockWaitMs ?? 20_000,
    label: `arena executor ${input.input.experimentId}`,
  });
  try {
    return await executeLocked({ context, planTasks: corpus.tasks });
  } finally {
    release();
  }
}

const experimentExecutionQueues = new Map<string, Promise<void>>();

function enqueueExperimentExecution<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = experimentExecutionQueues.get(key) ?? Promise.resolve();
  // filelock is deliberately re-entrant inside one process, so the advisory
  // lock alone cannot exclude overlapping calls through this async API.
  // Chain same-process executions per experiment before either one reaches
  // reconciliation; cross-process exclusion remains the heartbeating lock.
  const execution = previous.then(work, work);
  const settled = execution.then(
    () => undefined,
    () => undefined
  );
  experimentExecutionQueues.set(key, settled);
  void settled.then(() => {
    if (experimentExecutionQueues.get(key) === settled) experimentExecutionQueues.delete(key);
  });
  return execution;
}

/** Execute every incomplete planned initial attempt in deterministic
 *  sequential order under one experiment-wide lock. Existing terminal rows
 *  are retained byte-for-byte; started rows are recovered as interrupted
 *  infrastructure evidence (or explicit abort) before later planned work
 *  continues. */
export async function executeArenaExperiment(
  input: ExecuteArenaExperimentInput
): Promise<ArenaExecutionSummary> {
  const experiment = loadArenaExperiment(input.experimentId, rootOptions(input));
  return enqueueExperimentExecution(experiment.path, () =>
    executeArenaExperimentExclusive({ input, experiment })
  );
}
