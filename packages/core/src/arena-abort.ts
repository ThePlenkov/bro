/** arena-abort — append-only operator intervention evidence for BRO-70.1.
 *
 *  Process termination belongs to the BRO-70.2 execution plane. This module
 *  owns the control-plane facts that must exist before then: locating a run
 *  without ambiguity, refusing terminal evidence rewrite, and writing a
 *  schema-validated abort marker inside the run's contained sidecar tree.
 */
import { dirname, join } from 'node:path';
import { isArenaExperimentId, isArenaSlug } from './arena-manifest.ts';
import {
  abortMarkerSchema,
  type ArenaBundleVerification,
  type ArenaSetupOptions,
  directoryFacts,
  experimentsRoot,
  fail,
  isRealDirectoryKind,
  issue,
  loadArenaExperiment,
  ledgerTerminalClass,
  lstatKindOrNull,
  parseJsonObjectText,
  pathContains,
  readLedgerBytes,
  realpathWithMissingTail,
  terminalClassSchema,
  UTF8_FATAL,
} from './arena-bundle.ts';
import { ioPathKind, ioReadRegularFileBytes, ioRealpath, ioWriteBytesIfAbsent } from './io.ts';

const ARENA_ABORT_MARKER_MAX_BYTES = 64 * 1024;

export interface ArenaAbortResult {
  experimentId: string;
  runId: string;
  path: string;
  alreadyAborted: boolean;
}

function existingTerminal(input: { runRoot: string }): boolean {
  const ledgerPath = join(input.runRoot, 'ledger.json');
  const ledgerKind = lstatKindOrNull(ledgerPath);
  if (ledgerKind === null) return false;
  if (!ledgerKind.regularFile || ledgerKind.symbolicLink) {
    fail('arena.bundle_invalid', 'arena run ledger is not a real regular file', [
      issue(ledgerPath, 'malformed run evidence is never overridden by abort'),
    ]);
  }
  const bytes = readLedgerBytes({ ledgerPath, code: 'arena.bundle_invalid' });
  let text: string;
  try {
    text = UTF8_FATAL.decode(bytes);
  } catch {
    fail('arena.bundle_invalid', 'arena run ledger is not valid UTF-8', [
      issue(ledgerPath, 'malformed run evidence is never overridden by abort'),
    ]);
  }
  const row = parseJsonObjectText(text);
  if (row === null) {
    fail('arena.bundle_invalid', 'arena run ledger is malformed JSON', [
      issue(ledgerPath, 'malformed run evidence is never overridden by abort'),
    ]);
  }
  if (!Object.hasOwn(row, 'terminalClass')) return false;
  const terminal = ledgerTerminalClass(row);
  if (terminal === null || !terminalClassSchema.safeParse(terminal).success) {
    fail('arena.bundle_invalid', 'arena run ledger has no valid terminal class', [
      issue(ledgerPath, 'malformed run evidence is never overridden by abort'),
    ]);
  }
  return true;
}

function runIdValid(runId: string): boolean {
  return isArenaSlug(runId);
}

function realRunRoot(input: { runRoot: string; runId: string }): string {
  const kind = lstatKindOrNull(input.runRoot);
  if (kind === null) {
    fail('arena.run_unknown', 'arena run does not exist as a real directory in this experiment', [
      issue(input.runId, 'missing run root'),
    ]);
  }
  if (!isRealDirectoryKind(kind)) {
    fail('arena.bundle_invalid', 'arena run root is not a real contained directory', [
      issue(input.runId, 'run roots must never be symlinks or regular files'),
    ]);
  }
  return input.runRoot;
}

function findRun(input: { experiment: ArenaBundleVerification; runId: string }): string {
  if (!runIdValid(input.runId)) {
    fail('arena.run_unknown', 'arena run id is malformed', [
      issue(input.runId, 'must be a lowercase dashed run id'),
    ]);
  }
  return realRunRoot({
    runRoot: join(input.experiment.path, 'runs', input.runId),
    runId: input.runId,
  });
}

function experimentCandidates(input: { root: string; runId: string }): ArenaBundleVerification[] {
  if (ioPathKind(input.root) !== 'directory') return [];
  return directoryFacts({ path: input.root }).flatMap(row => {
    if (!row.directory || !isArenaExperimentId(row.name)) return [];
    const runRoot = join(input.root, row.name, 'runs', input.runId);
    if (lstatKindOrNull(runRoot) === null) return [];
    realRunRoot({ runRoot, runId: input.runId });
    return [loadArenaExperiment(row.name, { root: input.root })];
  });
}

/** Locate a run by the globally unique run id exposed on the command
 *  surface. A collision is loud ambiguity rather than a nondeterministic
 *  first-match choice. */
export function locateArenaRun(
  runId: string,
  options: ArenaSetupOptions = {}
): { experiment: ArenaBundleVerification; runRoot: string } {
  if (!runIdValid(runId)) {
    fail('arena.run_unknown', 'arena run id is malformed', [
      issue(runId, 'must be a lowercase dashed run id'),
    ]);
  }
  const root = experimentsRoot(options);
  const matches = experimentCandidates({ root, runId }).map(experiment => ({
    experiment,
    runRoot: join(experiment.path, 'runs', runId),
  }));
  if (matches.length === 1)
    return matches[0] as { experiment: ArenaBundleVerification; runRoot: string };
  if (matches.length > 1) {
    fail('arena.run_ambiguous', 'arena run id exists in multiple experiments', [
      issue(runId, 'run ids must be unique across the experiments root'),
    ]);
  }
  fail('arena.run_unknown', 'arena run does not exist', [issue(runId, 'missing run root')]);
}

function assertExistingAbortMarker(input: {
  path: string;
  experimentId: string;
  runId: string;
}): void {
  let row: unknown;
  try {
    row = JSON.parse(
      UTF8_FATAL.decode(
        ioReadRegularFileBytes(input.path, { maxBytes: ARENA_ABORT_MARKER_MAX_BYTES }).bytes
      )
    ) as unknown;
  } catch (err) {
    fail('arena.bundle_invalid', 'arena abort marker is malformed or oversized', [
      issue(input.path, (err as Error).message),
    ]);
  }
  const parsed = abortMarkerSchema.safeParse(row);
  if (!parsed.success) {
    fail('arena.bundle_invalid', 'arena abort marker does not match schema v1', [
      issue(input.path, 'append-only markers are never overwritten or treated as interchangeable'),
    ]);
  }
  if (parsed.data.runId !== input.runId || parsed.data.experimentId !== input.experimentId) {
    fail('arena.bundle_invalid', 'arena abort marker does not match its experiment and run id', [
      issue(input.path, 'append-only markers are never overwritten or treated as interchangeable'),
    ]);
  }
}

interface ArenaAbortInput {
  runId: string;
  reason: string;
  now?: () => Date;
}

function assertAbortMarkerContained(input: { runRoot: string; path: string }): void {
  const control = dirname(input.path);
  const sidecars = dirname(control);
  for (const path of [sidecars, control]) {
    const kind = lstatKindOrNull(path);
    if (kind === null) continue;
    if (!isRealDirectoryKind(kind)) {
      fail('arena.bundle_invalid', 'arena abort control path is not a real contained directory', [
        issue(path, 'sidecar control directories must not be symlinks or regular files'),
      ]);
    }
  }
  const contained = pathContains({
    parent: ioRealpath(input.runRoot),
    child: realpathWithMissingTail(control),
  });
  if (!contained) {
    fail('arena.bundle_invalid', 'arena abort control path escapes its run root', [
      issue(input.path, 'append-only intervention evidence must stay inside the run root'),
    ]);
  }
}

function abortInExperiment(
  experiment: ArenaBundleVerification,
  runRoot: string,
  input: ArenaAbortInput
): ArenaAbortResult {
  if (typeof input.reason !== 'string' || input.reason.trim() === '') {
    fail('arena.bundle_invalid', 'arena abort reason must be a non-empty string');
  }
  if (existingTerminal({ runRoot })) {
    fail('arena.run_already_terminal', 'arena run already reached a terminal class', [
      issue(input.runId, 'terminal rows are never rewritten'),
    ]);
  }
  const marker = {
    schemaVersion: 1,
    experimentId: experiment.experimentId,
    runId: input.runId,
    terminalClass: 'aborted',
    reason: input.reason,
    abortedAt: (input.now ?? (() => new Date()))().toISOString(),
  };
  // Intervention evidence lives below `sidecars/` so export carries it
  // keyed by run id instead of silently dropping non-ledgered aborts.
  const path = join(runRoot, 'sidecars', 'control', 'abort.json');
  assertAbortMarkerContained({ runRoot, path });
  const bytes = Buffer.from(`${JSON.stringify(marker, null, 2)}\n`, 'utf8');
  if (bytes.length > ARENA_ABORT_MARKER_MAX_BYTES) {
    fail('arena.bundle_invalid', 'arena abort marker exceeds its byte bound', [
      issue(input.runId, `must not exceed ${ARENA_ABORT_MARKER_MAX_BYTES} serialized bytes`),
    ]);
  }
  const written = ioWriteBytesIfAbsent(path, bytes, 0o644);
  if (!written) {
    assertExistingAbortMarker({ path, experimentId: experiment.experimentId, runId: input.runId });
  }
  return {
    experimentId: experiment.experimentId,
    runId: input.runId,
    path,
    alreadyAborted: !written,
  };
}

function arenaRootOptions(input: { root?: string; homeDir?: string }): ArenaSetupOptions {
  return {
    ...(input.root === undefined ? {} : { root: input.root }),
    ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
  };
}

/** Record explicit operator abort as an append-only marker when the
 *  experiment id is already known. The execution plane (BRO-70.2) owns
 *  process termination; this control-plane slice makes the intervention
 *  visible without rewriting ledger data. */
export function abortArenaRun(input: {
  experimentId: string;
  runId: string;
  reason: string;
  root?: string;
  homeDir?: string;
  now?: () => Date;
}): ArenaAbortResult {
  const experiment = loadArenaExperiment(input.experimentId, arenaRootOptions(input));
  return abortInExperiment(experiment, findRun({ experiment, runId: input.runId }), input);
}

/** BRO-70's exact abort surface keys aborts by run id alone. */
export function abortArenaRunById(input: {
  runId: string;
  reason: string;
  root?: string;
  homeDir?: string;
  now?: () => Date;
}): ArenaAbortResult {
  const located = locateArenaRun(input.runId, arenaRootOptions(input));
  return abortInExperiment(located.experiment, located.runRoot, input);
}
