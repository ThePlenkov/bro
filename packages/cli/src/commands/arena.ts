/**
 * `bro arena` — BRO-70's frozen measurement-plane control surface.
 *
 * This slice wires trusted setup, adapter/isolation primitives, sequential
 * executor execution, pure repetition/scoring machinery, and measurement
 * export. `run` never fabricates rows: preflight-ineligible cells are
 * reported as structured unavailable diagnostics instead of attempts.
 */
import { resolve } from 'node:path';
import {
  abortArenaRunById,
  CommandError,
  EXIT,
  exportArenaExperiment,
  hasHelpFlag,
  printUsage,
  setupArenaExperimentFile,
} from '@broject/core';
import { executeArenaExperiment } from '@broject/core/arena-executor';
import { flag, flagZone, positionals } from './args.ts';

const USAGE = `Usage: bro arena <command> [options]

Frozen experiment control surface (BRO-70):

  bro arena setup <experiment-config> [--root <dir>] [--json]
      Resolve verified inputs and materialize an immutable experiment bundle.
  bro arena run <experimentId> [--root <dir>] [--json]
      Validate the frozen bundle and execute planned initial repetitions
      sequentially through the isolated arena.agent adapter. Ineligible cells
      are structured unavailable diagnostics, never fabricated rows.
  bro arena export <experimentId> <jsonl> [--root <dir>] [--json]
      Validate append-only run ledgers and emit canonical JSONL plus sidecars.
  bro arena abort <runId> --reason <text> [--root <dir>] [--json]
      Record an append-only operator abort marker for a non-terminal run.

Experiment config is strict JSON schemaVersion 1 with seed, runner, corpus,
agentEnvironments, treatments, verifiers, hostImage, processToolchain,
networkPolicy, environmentClass, timeoutMs, repetitionsPerCell, optional
randomization/retryRule, stopCondition, and analysisPlan. Artifact refs are
{ type: 'path', path, sha256 } for content-hashed filesystem inputs or
{ type: 'tarball'|'git', url, sha256 } (git also ref). The runner itself must
be an immutable remote tarball/git URL so setup uses verified fetch.

Options:
  --root <dir>   experiments root (default ~/.local/state/bro/arena/experiments)
  --json         machine-readable output
  --help         this text
`;

interface ParsedArenaInvocation {
  subcommand: 'setup' | 'run' | 'export' | 'abort';
  positional: string[];
  root: string | undefined;
  json: boolean;
  reason: string | undefined;
}

const SUBCOMMANDS = [
  { name: 'setup', operands: 1, valueFlags: ['--root'], boolFlags: ['--json'] },
  { name: 'run', operands: 1, valueFlags: ['--root'], boolFlags: ['--json'] },
  { name: 'export', operands: 2, valueFlags: ['--root'], boolFlags: ['--json'] },
  { name: 'abort', operands: 1, valueFlags: ['--root', '--reason'], boolFlags: ['--json'] },
] as const;

function usageError(message: string): never {
  throw new CommandError(`error: ${message}`, {
    kind: 'usage',
    code: EXIT.usage,
    usage: USAGE,
  });
}

function parseArenaInvocation(argv: string[]): ParsedArenaInvocation {
  const boolFlags = new Set(['--json']);
  const valueFlags = new Set(['--root', '--reason']);
  const positional = positionals(argv, valueFlags, { boolFlags, strict: true });
  const command = positional.at(0);
  const spec = SUBCOMMANDS.find(row => row.name === command);
  if (spec === undefined) usageError('expected one of: setup, run, export, abort');
  const operands = positional.slice(1);
  if (operands.length !== spec.operands) {
    usageError(`bro arena ${spec.name} expects ${spec.operands} operand(s)`);
  }
  const allowed: ReadonlySet<string> = new Set([...spec.valueFlags, ...spec.boolFlags]);
  const disallowed = flagZone(argv)
    .filter(row => row.startsWith('--'))
    .map(row => row.split('=', 1).at(0) ?? row)
    .filter(row => !allowed.has(row));
  if (disallowed.length > 0) {
    usageError(`bro arena ${spec.name} does not accept ${disallowed.at(0)}`);
  }
  const rootValue = flag(argv, '--root');
  return {
    subcommand: spec.name,
    positional: operands,
    root: rootValue === undefined ? undefined : resolve(rootValue),
    json: flagZone(argv).includes('--json'),
    reason: flag(argv, '--reason'),
  };
}

function optionsFor(invocation: ParsedArenaInvocation): { root?: string } {
  return invocation.root === undefined ? {} : { root: invocation.root };
}

function emitResult(invocation: ParsedArenaInvocation, result: object, human: string[]): void {
  if (invocation.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  for (const line of human) console.log(line);
}

async function runSetup(invocation: ParsedArenaInvocation): Promise<void> {
  const configPath = resolve(invocation.positional[0] as string);
  const result = await setupArenaExperimentFile(configPath, optionsFor(invocation));
  emitResult(
    invocation,
    {
      experimentId: result.experimentId,
      path: result.path,
      materialized: result.materialized,
    },
    [
      `experiment: ${result.experimentId}`,
      `path: ${result.path}`,
      `materialized: ${result.materialized ? 'yes' : 'no — existing verified bundle reused'}`,
    ]
  );
}

async function runExecutionGate(invocation: ParsedArenaInvocation): Promise<void> {
  const experimentId = invocation.positional[0] as string;
  const result = await executeArenaExperiment({ experimentId, ...optionsFor(invocation) });
  const unavailableLines = result.unavailable
    .slice(0, 20)
    .map(row => `unavailable ${row.runId ?? 'unknown'}: ${row.code} ${row.path}: ${row.message}`);
  if (result.unavailableRuns > 0) {
    const additional =
      result.unavailable.length > 20
        ? `; additional unavailable diagnostics: ${result.unavailable.length - 20}`
        : '';
    throw new CommandError(
      `arena run refused ${result.unavailableRuns} planned attempt(s) as unavailable; ` +
        'no measurement rows were fabricated for them. ' +
        `Diagnostics: ${unavailableLines.join('; ')}${additional}`,
      { kind: 'runtime', code: EXIT.error }
    );
  }
  emitResult(invocation, result, [
    `experiment: ${result.experimentId}`,
    `planned runs: ${result.plannedRuns}`,
    `started: ${result.startedRuns}`,
    `terminal retained: ${result.retainedTerminalRuns}`,
    `interrupted recovered: ${result.recoveredInterruptedRuns}`,
    `unavailable: ${result.unavailableRuns}`,
  ]);
}

function runExport(invocation: ParsedArenaInvocation): void {
  const result = exportArenaExperiment({
    experimentId: invocation.positional[0] as string,
    outputPath: resolve(invocation.positional[1] as string),
    ...optionsFor(invocation),
  });
  emitResult(invocation, result, [
    `exported rows: ${result.rowCount}`,
    `output: ${result.outputPath}`,
    `sidecars: ${result.sidecarRoot} (${result.sidecarFileCount} files)`,
    `incomplete run roots retained but not row evidence: ${result.incompleteRunCount}`,
  ]);
}

function runAbort(invocation: ParsedArenaInvocation): void {
  if (invocation.reason === undefined || invocation.reason.trim() === '') {
    usageError('bro arena abort requires a non-empty --reason text');
  }
  const result = abortArenaRunById({
    runId: invocation.positional[0] as string,
    reason: invocation.reason,
    ...optionsFor(invocation),
  });
  emitResult(invocation, result, [
    `run: ${result.runId}`,
    `experiment: ${result.experimentId}`,
    `abort marker: ${result.path}${result.alreadyAborted ? ' (already present)' : ''}`,
  ]);
}

type ArenaHandler = (invocation: ParsedArenaInvocation) => void | Promise<void>;
const HANDLERS: ReadonlyMap<ParsedArenaInvocation['subcommand'], ArenaHandler> = new Map([
  ['setup', runSetup],
  ['run', runExecutionGate],
  ['export', runExport],
  ['abort', runAbort],
]);

/** CLI dispatcher. Help exits zero; unknown or malformed argv is usage. */
export async function runArenaCommand(argv: string[]): Promise<void> {
  if (hasHelpFlag(argv) || argv.length === 0) printUsage(USAGE, EXIT.ok);
  const invocation = parseArenaInvocation(argv);
  const handler = HANDLERS.get(invocation.subcommand);
  if (handler === undefined) throw new Error('arena dispatch invariant violated');
  await handler(invocation);
}
