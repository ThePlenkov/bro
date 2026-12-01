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

function iso(now: () => Date): string {
  return now().toISOString();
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
  const startedAt = iso(now);
  const start = clock();
  await mkdir(trial.checkoutRoot, { recursive: true });
  await exec('git', ['clone', '--quiet', '--no-checkout', trial.sourceRepo, trial.checkoutRoot]);
  await exec('git', ['-C', trial.checkoutRoot, 'checkout', '--quiet', trial.revision]);
  const environment = {
    BRO_BENCHMARK_RUN_ID: trial.runId,
    BRO_BENCHMARK_TASK_ID: trial.taskId,
    BRO_BENCHMARK_VARIANT: trial.variant,
    BRO_BENCHMARK_MODEL: trial.model,
    ...trial.environment,
  };
  const result = await command(trial.command, trial.checkoutRoot, trial.timeoutMs, environment);
  const elapsedMs = Math.max(0, Math.round(clock() - start));
  const finishedAt = iso(now);
  if (!options.keepCheckout) {
    await rm(trial.checkoutRoot, { recursive: true, force: true });
  }
  const ledger: RunLedger = {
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
    timeToGreenMs: result.exitCode === 0 ? elapsedMs : null,
    humanInterventions: 0,
    controlPlaneCalls: trial.variant === 'bare' ? 0 : null,
    tokens: { input: null, output: null, cacheRead: null, cacheWrite: null },
    toolCalls: null,
    actRounds: null,
    contextPeakTokens: null,
    duplicateWorkCount: null,
    abandonedWorkCount: result.exitCode === 0 ? 0 : null,
    mergedFindingsWithoutFollowup: null,
    costUsd: null,
    outcome: result.exitCode === 0 ? 'pass' : 'fail',
    commands: [{ name: trial.command, startedAt, finishedAt, exitCode: result.exitCode }],
    interventions: [],
    identities: { sessionId: null, beadId: null, branch: null, prNumber: null, headSha: null },
    notes:
      result.output === undefined
        ? []
        : [`command output retained by arena: ${result.output.slice(0, 500)}`],
  };
  return runLedgerSchema.parse(ledger);
}
