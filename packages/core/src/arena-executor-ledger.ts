/** arena-executor-ledger — append-only run-evidence transitions.
 *
 *  A run ledger has exactly two writer-owned states: the start row published
 *  before adapter invocation, and one atomic terminal replacement preserving
 *  every start-owned identity byte-for-byte semantically. Terminal rows are
 *  never rewritten. The file replacement is atomic so a runner crash can
 *  leave either the start row or the terminal row, never a torn JSON row. */
import { join } from 'node:path';
import { z } from 'zod';
import {
  ARENA_LEDGER_MAX_BYTES,
  abortMarkerSchema,
  isRealDirectoryKind,
  lstatKindOrNull,
  UTF8_FATAL,
} from './arena-bundle.ts';
import {
  ARENA_ARMS,
  ARENA_SCORE_GROUNDINGS,
  ARENA_TERMINAL_CLASSES,
  arenaTerminalGroundingProblem,
  canonicalRfc8785Json,
  compareRfc3339Instants,
  isArenaExperimentId,
  isArenaSlug,
} from './arena-manifest.ts';
import { ARENA_REPETITION_MAX_RUNS, type ArenaRunObservation } from './arena-repetition.ts';
import { type ArenaWireIssue, sortedArenaWireIssues, zodArenaIssues } from './arena-wire.ts';
import {
  ioLstatKind,
  ioReadDirRawBounded,
  ioReadRegularFileBytes,
  ioWriteBytesIfAbsent,
  ioWritePrivateTextAtomic,
} from './io.ts';

export class ArenaRunEvidenceError extends Error {
  readonly code = 'arena.run_evidence_invalid';
  readonly issues: readonly ArenaWireIssue[];

  constructor(message: string, issues: readonly ArenaWireIssue[]) {
    super(message);
    this.name = 'ArenaRunEvidenceError';
    this.issues = Object.freeze([...issues]);
  }
}

function issue(path: string, message: string): ArenaWireIssue {
  return { path, message };
}

function evidenceInvalid(input: {
  path: string;
  message: string;
  issues?: readonly ArenaWireIssue[];
}): never {
  throw new ArenaRunEvidenceError(`arena run evidence is invalid: ${input.path} ${input.message}`, [
    ...(input.issues ?? [issue(input.path, input.message)]),
  ]);
}

const rfc3339Schema = z
  .string()
  .refine(
    value => z.iso.datetime({ offset: true }).safeParse(value.toUpperCase()).success,
    'must be a valid RFC 3339 timestamp'
  );
const artifactRefsSchema = z
  .record(z.string(), z.unknown())
  .refine(value => Object.keys(value).length > 0, 'must name at least one artifact reference');

const ledgerSchema = z.looseObject({
  schemaVersion: z.literal(1),
  runId: z.string().refine(isArenaSlug, 'must be a lowercase dashed run id'),
  cellId: z.string().min(1),
  arm: z.enum(ARENA_ARMS),
  repeat: z.number().int().min(1),
  adapterEnvironment: z.string().refine(isArenaSlug, 'must be a lowercase dashed environment id'),
  startedAt: rfc3339Schema,
  artifactRefs: artifactRefsSchema,
  finishedAt: rfc3339Schema.optional(),
  terminalClass: z.enum(ARENA_TERMINAL_CLASSES).optional(),
  outcome: z.enum(['pass', 'partial', 'fail']).nullable().optional(),
  verificationGrounded: z.boolean().optional(),
  grounding: z.enum(ARENA_SCORE_GROUNDINGS).optional(),
});

export type ArenaLedgerRow = z.output<typeof ledgerSchema> & Record<string, unknown>;

export interface ArenaRunEvidenceScan {
  observations: ArenaRunObservation[];
  /** Planned or unplanned run directories without a ledger. They are not
   *  startable evidence: reuse would destroy the append-only namespace, and
   *  treating them as started would fabricate an adapter-start claim. */
  ledgerlessRunIds: string[];
}

function decodeLedger(input: { bytes: Buffer; path: string }): unknown {
  const { bytes, path } = input;
  let text: string;
  try {
    text = UTF8_FATAL.decode(bytes);
  } catch {
    evidenceInvalid({ path, message: 'must be valid UTF-8' });
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    evidenceInvalid({ path, message: 'must be strict JSON' });
  }
}

type LedgerTerminalClass = NonNullable<ArenaLedgerRow['terminalClass']>;

const ABSENT_OUTCOMES: readonly unknown[] = [undefined, null];

function outcomeAbsent(outcome: unknown): boolean {
  return ABSENT_OUTCOMES.includes(outcome);
}

function noncompletionOutcomeProblem(outcome: unknown): string | null {
  return outcomeAbsent(outcome) ? null : 'invalid noncompletions cannot carry an outcome';
}

const TERMINAL_OUTCOME_RULES: Record<LedgerTerminalClass, (outcome: unknown) => string | null> = {
  completed: outcome =>
    outcomeAbsent(outcome)
      ? 'completed requires the exact verification- or judge-produced outcome'
      : null,
  timeout: outcome =>
    outcome === 'fail' ? null : 'timeout must be scored fail without verification',
  aborted: noncompletionOutcomeProblem,
  infrastructure_error: noncompletionOutcomeProblem,
  interrupted_infrastructure_error: noncompletionOutcomeProblem,
  verification_infrastructure_error: noncompletionOutcomeProblem,
};

function terminalOutcomeProblem(input: {
  terminalClass: LedgerTerminalClass;
  outcome: unknown;
}): string | null {
  switch (input.terminalClass) {
    case 'completed':
      return TERMINAL_OUTCOME_RULES.completed(input.outcome);
    case 'timeout':
      return TERMINAL_OUTCOME_RULES.timeout(input.outcome);
    case 'aborted':
    case 'infrastructure_error':
    case 'interrupted_infrastructure_error':
    case 'verification_infrastructure_error':
      return noncompletionOutcomeProblem(input.outcome);
  }
}

function optionalIssue(problem: string | null, path: string): ArenaWireIssue[] {
  return problem === null ? [] : [issue(path, problem)];
}

function terminalOutcomeIssues(row: ArenaLedgerRow): ArenaWireIssue[] {
  const terminalClass = row.terminalClass;
  if (terminalClass === undefined) return [];
  const outcome = Object.getOwnPropertyDescriptor(row, 'outcome')?.value;
  const outcomeProblem = terminalOutcomeProblem({ terminalClass, outcome });
  const groundingProblem = arenaTerminalGroundingProblem({
    terminalClass,
    ...(row.grounding === undefined ? {} : { grounding: row.grounding }),
    ...(row.verificationGrounded === undefined
      ? {}
      : { verificationGrounded: row.verificationGrounded }),
  });
  const timestampProblem =
    compareRfc3339Instants({ left: row.finishedAt ?? row.startedAt, right: row.startedAt }) < 0
      ? 'must not precede startedAt'
      : null;
  return sortedArenaWireIssues([
    ...optionalIssue(outcomeProblem, 'outcome'),
    ...optionalIssue(groundingProblem, 'grounding'),
    ...optionalIssue(timestampProblem, 'finishedAt'),
  ]);
}

function parseLedgerValue(input: { value: unknown; path: string }): ArenaLedgerRow {
  const { value, path } = input;
  const parsed = ledgerSchema.safeParse(value);
  if (!parsed.success)
    evidenceInvalid({
      path,
      message: 'does not match ledger v1',
      issues: zodArenaIssues(parsed.error, issue),
    });
  if (Object.hasOwn(parsed.data, 'terminalClass') && parsed.data.finishedAt === undefined) {
    evidenceInvalid({ path, message: 'terminal rows require finishedAt' });
  }
  const row = parsed.data as ArenaLedgerRow;
  const terminalIssues = terminalOutcomeIssues(row);
  if (terminalIssues.length > 0) {
    evidenceInvalid({
      path,
      message: 'terminal row violates outcome or grounding provenance',
      issues: terminalIssues,
    });
  }
  return row;
}

/** Read one ledger if present. Missing ledgers are represented by null; a
 *  malformed present ledger is never evidence that can be overwritten. */
export function readArenaRunLedger(runRoot: string): { path: string; row: ArenaLedgerRow } | null {
  const path = join(runRoot, 'ledger.json');
  const kind = lstatKindOrNull(path);
  if (kind === null) return null;
  if (!kind.regularFile || kind.symbolicLink) {
    evidenceInvalid({ path, message: 'must be a real regular file' });
  }
  let bytes: Buffer;
  try {
    bytes = ioReadRegularFileBytes(path, { maxBytes: ARENA_LEDGER_MAX_BYTES }).bytes;
  } catch (error) {
    evidenceInvalid({
      path,
      message: `must be bounded and readable: ${(error as Error).message}`,
    });
  }
  return { path, row: parseLedgerValue({ value: decodeLedger({ bytes, path }), path }) };
}

function observationFor(row: ArenaLedgerRow): ArenaRunObservation {
  return row.terminalClass === undefined
    ? { runId: row.runId, state: 'started' }
    : { runId: row.runId, state: 'terminal', terminalClass: row.terminalClass };
}

/** Scan append-only run roots into reconciliation observations. Unplanned
 *  rows remain observations too; reconciliation reports them as foreign
 *  evidence rather than deleting or folding them into a cell. */
function scanEntryName(bytes: Buffer, path: string): string {
  try {
    return UTF8_FATAL.decode(bytes);
  } catch {
    evidenceInvalid({ path, message: 'contains a non-UTF-8 filename' });
  }
}

export function scanArenaRunEvidence(runsRoot: string): ArenaRunEvidenceScan {
  const observations: ArenaRunObservation[] = [];
  const ledgerlessRunIds: string[] = [];
  // The repetition protocol itself materializes at most 100k attempts. A run
  // root beyond that bound is foreign evidence, so scanning may stop there
  // rather than materializing unbounded attacker-controlled names in memory.
  const materialized = ioReadDirRawBounded(runsRoot, ARENA_REPETITION_MAX_RUNS);
  if (materialized.overflowed) {
    evidenceInvalid({
      path: runsRoot,
      message: `runs root exceeds the ${ARENA_REPETITION_MAX_RUNS} entry bound`,
    });
  }
  for (const entry of materialized.entries.sort((left, right) =>
    Buffer.compare(left.name, right.name)
  )) {
    const name = scanEntryName(entry.name, runsRoot);
    if (!entry.isDirectory())
      evidenceInvalid({
        path: join(runsRoot, name),
        message: 'runs root may contain only directories',
      });
    const runRoot = join(runsRoot, name);
    const kind = ioLstatKind(runRoot);
    if (!isRealDirectoryKind(kind))
      evidenceInvalid({ path: runRoot, message: 'must be a real contained directory' });
    if (!isArenaSlug(name))
      evidenceInvalid({ path: runRoot, message: 'run root name must be a valid run id' });
    const ledger = readArenaRunLedger(runRoot);
    if (ledger === null) {
      ledgerlessRunIds.push(name);
      continue;
    }
    if (ledger.row.runId !== name) {
      evidenceInvalid({
        path: ledger.path,
        message: `ledger runId must match its run root ${name}`,
      });
    }
    observations.push(observationFor(ledger.row));
  }
  return { observations, ledgerlessRunIds };
}

function canonicalLedgerText(row: Record<string, unknown>): string {
  const text = `${canonicalRfc8785Json(row as Parameters<typeof canonicalRfc8785Json>[0])}\n`;
  if (Buffer.byteLength(text, 'utf8') > ARENA_LEDGER_MAX_BYTES) {
    throw new ArenaRunEvidenceError('arena run ledger exceeds the persisted byte bound', [
      issue('ledger.json', `serialized ledger exceeds ${ARENA_LEDGER_MAX_BYTES} bytes`),
    ]);
  }
  return text;
}

/** Publish the adapter-start claim exactly once. The caller invokes the
 *  adapter only after this returns true; a false winner belongs to another
 *  writer and is never overwritten. */
export function writeArenaStartLedger(input: {
  runRoot: string;
  row: Record<string, unknown>;
}): void {
  const bytes = Buffer.from(canonicalLedgerText(input.row), 'utf8');
  if (!ioWriteBytesIfAbsent(join(input.runRoot, 'ledger.json'), bytes, 0o644)) {
    evidenceInvalid({
      path: join(input.runRoot, 'ledger.json'),
      message: 'start ledger already exists and must never be rewritten',
    });
  }
}

const LEDGER_IDENTITY_KEYS = [
  'schemaVersion',
  'runId',
  'cellId',
  'arm',
  'repeat',
  'adapterEnvironment',
  'startedAt',
  'artifactRefs',
] as const;

function ownedIdentityValue(row: object, key: string): unknown {
  return Object.getOwnPropertyDescriptor(row, key)?.value;
}

function identityIssues(current: ArenaLedgerRow, start: Record<string, unknown>): ArenaWireIssue[] {
  return LEDGER_IDENTITY_KEYS.flatMap(key =>
    canonicalRfc8785Json(
      ownedIdentityValue(current, key) as Parameters<typeof canonicalRfc8785Json>[0]
    ) ===
    canonicalRfc8785Json(
      ownedIdentityValue(start, key) as Parameters<typeof canonicalRfc8785Json>[0]
    )
      ? []
      : [issue(key, 'terminal transition must preserve the start-ledger identity exactly')]
  );
}

function assertTerminalPayloadIdentity(input: {
  terminal: Record<string, unknown>;
  ledgerPath: string;
}): void {
  const issues = LEDGER_IDENTITY_KEYS.flatMap(key =>
    Object.hasOwn(input.terminal, key)
      ? [issue(key, 'terminal payload must not rewrite start-ledger identity')]
      : []
  );
  if (issues.length > 0) {
    evidenceInvalid({
      path: input.ledgerPath,
      message: 'terminal payload contains start-owned identity keys',
      issues: sortedArenaWireIssues(issues),
    });
  }
}

/** Atomically complete one start row. Identity preservation is validated
 *  before replacement, so terminal scoring can append facts but cannot
 *  repair or rewrite the attempt's identity, start time, or artifact pins. */
export function terminalizeArenaLedger(input: {
  runRoot: string;
  start: Record<string, unknown>;
  terminal: Record<string, unknown>;
}): ArenaLedgerRow {
  const ledger = readArenaRunLedger(input.runRoot);
  if (ledger === null) {
    evidenceInvalid({ path: join(input.runRoot, 'ledger.json'), message: 'missing start ledger' });
  }
  if (ledger.row.terminalClass !== undefined) {
    evidenceInvalid({ path: ledger.path, message: 'terminal rows are never rewritten' });
  }
  const issues = identityIssues(ledger.row, input.start);
  if (issues.length > 0) {
    evidenceInvalid({
      path: ledger.path,
      message: 'start ledger identity changed',
      issues: sortedArenaWireIssues(issues),
    });
  }
  assertTerminalPayloadIdentity({ terminal: input.terminal, ledgerPath: ledger.path });
  const merged = { ...ledger.row, ...input.terminal };
  // Validate before replacement: a rejected transition must leave the
  // existing start row intact rather than persist malformed evidence.
  const parsed = parseLedgerValue({ value: merged, path: ledger.path });
  ioWritePrivateTextAtomic({ path: ledger.path, content: canonicalLedgerText(merged) });
  return parsed;
}

function abortMarkerAncestorsReal(runRoot: string): boolean {
  try {
    return [runRoot, join(runRoot, 'sidecars'), join(runRoot, 'sidecars', 'control')].every(path =>
      isRealDirectoryKind(ioLstatKind(path))
    );
  } catch {
    return false;
  }
}

/** True only for a schema-valid abort marker naming exactly this experiment
 *  and run. The marker's ancestor chain must be executor-owned real
 *  directories: following an attacker rebound sidecar/control symlink would
 *  let foreign content masquerade as an explicit operator intervention. */
export function validArenaAbortMarker(input: {
  runRoot: string;
  experimentId: string;
  runId: string;
}): boolean {
  if (!isArenaExperimentId(input.experimentId)) return false;
  if (!abortMarkerAncestorsReal(input.runRoot)) return false;
  const path = join(input.runRoot, 'sidecars', 'control', 'abort.json');
  try {
    const bytes = ioReadRegularFileBytes(path, { maxBytes: 64 * 1024 }).bytes;
    const parsed = abortMarkerSchema.safeParse(JSON.parse(UTF8_FATAL.decode(bytes)) as unknown);
    return (
      parsed.success &&
      parsed.data.experimentId === input.experimentId &&
      parsed.data.runId === input.runId
    );
  } catch {
    return false;
  }
}
