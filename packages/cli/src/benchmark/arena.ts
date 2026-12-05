import { execFile } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import { type RunLedger, runLedgerSchema } from './run-ledger.ts';

const exec = promisify(execFile);

export interface ArenaTrial {
  runId: string;
  taskId: string;
  revision: string;
  variant: RunLedger['variant'];
  repeat: number;
  model: string;
  toolVersion: string;
  sourceRepo: string;
  checkoutRoot: string;
  taskPrompt: string;
  command: string;
  timeoutMs: number;
  environment?: Record<string, string>;
}

export interface ArenaCommandResult {
  exitCode: number;
  durationMs: number;
  output?: string;
}

export type ArenaCommand = (
  command: string,
  cwd: string,
  timeoutMs: number,
  environment: Record<string, string>
) => Promise<ArenaCommandResult>;

export interface ArenaOptions {
  command?: ArenaCommand;
  now?: () => Date;
  monotonic?: () => number;
  keepCheckout?: boolean;
}

const defaultCommand: ArenaCommand = async (command, cwd, timeoutMs, environment) => {
  try {
    const result = await exec('sh', ['-lc', command], {
      cwd,
      env: { ...process.env, ...environment },
      timeout: timeoutMs,
      maxBuffer: 2_000_000,
    });
    return { exitCode: 0, durationMs: 0, output: `${result.stdout}${result.stderr}` };
  } catch (error) {
    const e = error as {
      code?: number | string;
      killed?: boolean;
      stdout?: string;
      stderr?: string;
    };
    return {
      exitCode: typeof e.code === 'number' ? e.code : 1,
      durationMs: 0,
      output: `${e.stdout ?? ''}${e.stderr ?? ''}`,
    };
  }
};

function checkout(sourceRepo: string, checkoutRoot: string, revision: string): Promise<unknown> {
  return exec('git', ['clone', '--quiet', '--no-checkout', sourceRepo, checkoutRoot]).then(() =>
    exec('git', ['-C', checkoutRoot, 'checkout', '--quiet', revision])
  );
}

function trialEnvironment(trial: ArenaTrial): Record<string, string> {
  return {
    BRO_BENCHMARK_RUN_ID: trial.runId,
    BRO_BENCHMARK_TASK_ID: trial.taskId,
    BRO_BENCHMARK_VARIANT: trial.variant,
    BRO_BENCHMARK_MODEL: trial.model,
    ...trial.environment,
  };
}

function commandNotes(output: string | undefined): string[] {
  return output === undefined ? [] : [`command output retained by arena: ${output.slice(0, 500)}`];
}

function ledgerFor(
  trial: ArenaTrial,
  result: ArenaCommandResult,
  timing: { startedAt: string; finishedAt: string; elapsedMs: number }
): RunLedger {
  const { startedAt, finishedAt, elapsedMs } = timing;
  const passed = result.exitCode === 0;
  return {
    schemaVersion: 1,
    runId: trial.runId,
    taskId: trial.taskId,
    revision: trial.revision,
    variant: trial.variant,
    repeat: trial.repeat,
    model: trial.model,
    toolVersion: trial.toolVersion,
    checkout: { path: trial.checkoutRoot, revision: trial.revision },
    startedAt,
    finishedAt,
    elapsedMs,
    timeToGreenMs: passed ? elapsedMs : null,
    humanInterventions: 0,
    controlPlaneCalls: trial.variant === 'bare' ? 0 : null,
    tokens: { input: null, output: null, cacheRead: null, cacheWrite: null },
    toolCalls: null,
    actRounds: null,
    contextPeakTokens: null,
    duplicateWorkCount: null,
    abandonedWorkCount: passed ? 0 : null,
    mergedFindingsWithoutFollowup: null,
    costUsd: null,
    outcome: passed ? 'pass' : 'fail',
    commands: [{ name: trial.command, startedAt, finishedAt, exitCode: result.exitCode }],
    interventions: [],
    identities: { sessionId: null, beadId: null, branch: null, prNumber: null, headSha: null },
    notes: commandNotes(result.output),
  };
}

function timestamp(now: () => Date): string {
  return now().toISOString();
}

async function prepareCheckout(trial: ArenaTrial): Promise<void> {
  await mkdir(trial.checkoutRoot, { recursive: true });
  await checkout(trial.sourceRepo, trial.checkoutRoot, trial.revision);
}

async function executeTrial(trial: ArenaTrial, command: ArenaCommand): Promise<ArenaCommandResult> {
  return command(trial.command, trial.checkoutRoot, trial.timeoutMs, trialEnvironment(trial));
}

/** Runs one hermetic trial. The injected command is the fixture seam used by
 * tests; production uses a shell command in the fresh pinned checkout. */
export async function runArenaTrial(
  trial: ArenaTrial,
  options: ArenaOptions = {}
): Promise<RunLedger> {
  const command = options.command ?? defaultCommand;
  const now = options.now ?? (() => new Date());
  const clock = options.monotonic ?? (() => performance.now());
  const startedAt = timestamp(now);
  const start = clock();
  await prepareCheckout(trial);
  const result = await executeTrial(trial, command);
  const elapsedMs = Math.max(0, Math.round(clock() - start));
  const finishedAt = timestamp(now);
  if (!options.keepCheckout) {
    await rm(trial.checkoutRoot, { recursive: true, force: true });
  }
  return runLedgerSchema.parse(ledgerFor(trial, result, { startedAt, finishedAt, elapsedMs }));
}
