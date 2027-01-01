/** arena-adapter — BRO-70.2's `arena.agent@1` filesystem/subprocess contract.
 *
 *  The adapter artifact is trusted input, but its evidence is not trusted
 *  prose: every JSON boundary is strict, telemetry absence is explicit, the
 *  process exit code is infrastructure status only, and completion is
 *  recognized only when result and event evidence agree. The runner-side
 *  helpers here do not resolve plugins or import orchestrator-bro.
 */
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import {
  ARENA_AGENT_TIMEOUT_MS,
  ARENA_ARMS,
  type ArenaTerminalClass,
  canonicalRfc8785Json,
  isArenaExperimentId,
  isArenaSlug,
} from './arena-manifest.ts';
import { inspectArenaContainedPath } from './arena-artifact.ts';
import {
  type ArenaProcessAbortControl,
  spawnArenaProtocolProcess,
  waitArenaProtocolProcess,
} from './arena-process.ts';
import {
  arenaSha256Schema,
  arenaTextSchema,
  duplicateArenaValues,
  nonEmptyWellFormedArenaText,
  readArenaJsonFile,
  sortedArenaWireIssues,
  zodArenaIssues,
} from './arena-wire.ts';
import { IoFileTooLargeError, ioLstatKind, ioReadDirRaw, ioReadRegularFileBytes } from './io.ts';
import { comparePathBytes } from './tree-manifest.ts';

export const ARENA_ADAPTER_METADATA_FILE = 'arena-adapter.json';
export const ARENA_RUN_SPEC_FILE = 'run-spec.json';
export const ARENA_RESULT_FILE = 'result.json';
export const ARENA_EVENTS_FILE = 'events.jsonl';
export const ARENA_ADAPTER_METADATA_MAX_BYTES = 64 * 1024;
export const ARENA_RUN_SPEC_MAX_BYTES = 256 * 1024;
export const ARENA_RESULT_MAX_BYTES = 1024 * 1024;
export const ARENA_EVENTS_MAX_BYTES = 16 * 1024 * 1024;
export const ARENA_OUTPUT_SCAN_MAX_BYTES = 64 * 1024 * 1024;
export const ARENA_OUTPUT_SCAN_MAX_ENTRIES = 20_000;

/** Adapter kinds named by BRO-70 v1. The grammar accepts future kinds;
 *  this list is reporting vocabulary, not a dispatch branch. */
export const ARENA_ADAPTER_KINDS = Object.freeze([
  'claude-code',
  'codex',
  'devin-acp',
  'local',
] as const);

export const ARENA_TERMINAL_STATUSES = Object.freeze([
  'aborted',
  'adapter_error',
  'completed',
  'timeout',
] as const);
export type ArenaAdapterTerminalStatus = (typeof ARENA_TERMINAL_STATUSES)[number];

export const ARENA_SESSION_START_EVENT = 'session_start';
export const ARENA_SESSION_END_EVENT = 'session_end';
export const ARENA_ERROR_EVENT = 'error';
export const ARENA_INTERVENTION_EVENT = 'intervention';

/** Runner-owned process/environment bindings. Neither adapter credentials
 *  nor treatment activation may rebind them: doing so would cross the
 *  isolation boundary while pretending to be ordinary configuration. */
export const ARENA_RUN_CONTROL_ENV = Object.freeze([
  'COMSPEC',
  'ComSpec',
  'HOME',
  'LANG',
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'SystemRoot',
  'TEMP',
  'TMP',
  'TMPDIR',
  'TZ',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_STATE_HOME',
] as const);

/** Environment-name equality at the process boundary. Windows treats
 *  environment variables case-insensitively; POSIX preserves case. */
export function arenaEnvNamesEqual(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toUpperCase() === right.toUpperCase() : left === right;
}

export function isArenaRunControlEnvName(name: string): boolean {
  return (ARENA_RUN_CONTROL_ENV as readonly string[]).some(control =>
    arenaEnvNamesEqual(control, name)
  );
}

export interface ArenaAdapterIssue {
  path: string;
  message: string;
}

export type ArenaAdapterErrorCode =
  | 'arena.adapter_invalid'
  | 'arena.run_spec_invalid'
  | 'arena.result_invalid'
  | 'arena.events_invalid'
  | 'arena.output_invalid'
  | 'arena.secret_exposure';

export class ArenaAdapterError extends Error {
  readonly code: ArenaAdapterErrorCode;
  readonly issues: readonly ArenaAdapterIssue[];

  constructor(
    code: ArenaAdapterErrorCode,
    message: string,
    issues: readonly ArenaAdapterIssue[] = []
  ) {
    super(message);
    this.name = 'ArenaAdapterError';
    this.code = code;
    this.issues = Object.freeze([...issues]);
  }
}

function issue(path: string, message: string): ArenaAdapterIssue {
  return { path, message };
}

function sortedIssues(issues: readonly ArenaAdapterIssue[]): ArenaAdapterIssue[] {
  return sortedArenaWireIssues(issues);
}

function zodIssues(error: z.ZodError): ArenaAdapterIssue[] {
  return zodArenaIssues(error, issue);
}

function invalid(
  code: ArenaAdapterErrorCode,
  noun: string,
  issues: readonly ArenaAdapterIssue[]
): never {
  const first = sortedIssues(issues).at(0);
  throw new ArenaAdapterError(
    code,
    `${noun} is invalid: ${first?.path ?? ''} ${first?.message ?? ''}`.trim(),
    sortedIssues(issues)
  );
}

const textSchema = arenaTextSchema;
const sha256Schema = arenaSha256Schema;
const slugSchema = z
  .string()
  .refine(isArenaSlug, 'must be lowercase letters, digits, and hyphens, starting alphanumeric');
/** RFC 3339 explicitly permits lowercase `t`/`z`; normalize only for zod's
 *  ISO uppercase parser while preserving the original wire string in data. */
const rfc3339Schema = z
  .string()
  .refine(
    value => z.iso.datetime({ offset: true }).safeParse(value.toUpperCase()).success,
    'must be a valid RFC 3339 timestamp'
  );

const LOWER = new Set('abcdefghijklmnopqrstuvwxyz');
const DIGIT = new Set('0123456789');
const UPPER = new Set('ABCDEFGHIJKLMNOPQRSTUVWXYZ');
const HEX = new Set('0123456789abcdef');
const ENV_FIRST_CHARS = new Set([...LOWER, ...UPPER, '_']);
const ENV_CHARS = new Set([...LOWER, ...UPPER, ...DIGIT, '_']);
const ARTIFACT_FORBIDDEN_SEGMENTS = new Set(['', '.', '..']);

function charsOk(value: string, alphabet: ReadonlySet<string>): boolean {
  return [...value].every(character => alphabet.has(character));
}

function isFullCommitSha(value: string): boolean {
  return [[40, 64].includes(value.length), charsOk(value, HEX)].every(Boolean);
}

/** Artifact-relative POSIX path. Artifact trees use `/` on every host;
 *  absolute paths, dot segments, empty segments, and backslashes are not
 *  spellings an artifact may use to escape or rebind its payload. */
export function isArenaArtifactRelativePath(value: string): boolean {
  const malformed = [
    !nonEmptyWellFormedArenaText(value),
    value.includes('\\'),
    value.includes('\0'),
  ].some(Boolean);
  if (malformed) return false;
  if (value.startsWith('/')) return false;
  return value.split('/').every(segment => !ARTIFACT_FORBIDDEN_SEGMENTS.has(segment));
}

/** POSIX environment-variable name grammar. Credential metadata names the
 *  variable only; values never enter adapter metadata, run specs, or the
 *  experiment manifest. */
export function isArenaCredentialEnvName(value: string): boolean {
  const first = value.at(0);
  if (first === undefined) return false;
  if (!ENV_FIRST_CHARS.has(first)) return false;
  return [...value].every(character => ENV_CHARS.has(character));
}

const artifactRelativePathSchema = z
  .string()
  .refine(
    isArenaArtifactRelativePath,
    'must be an artifact-relative POSIX path without dot segments'
  );
const credentialEnvSchema = z
  .string()
  .refine(isArenaCredentialEnvName, 'must be a POSIX environment variable name');

/** `arena-adapter.json` schema 1 exactly as BRO-70 freezes it. */
export const arenaAdapterMetadataSchema = z.strictObject({
  schemaVersion: z.literal(1),
  kind: slugSchema,
  launcher: artifactRelativePathSchema,
  credentialEnv: z.array(credentialEnvSchema),
  remoteExecution: z.boolean(),
});
export type ArenaAdapterMetadata = z.output<typeof arenaAdapterMetadataSchema>;

export function arenaAdapterMetadataIssues(metadata: ArenaAdapterMetadata): ArenaAdapterIssue[] {
  return sortedIssues([
    ...duplicateArenaValues(metadata.credentialEnv).map(name =>
      issue('credentialEnv', `duplicate credential variable ${name}`)
    ),
    ...metadata.credentialEnv.flatMap(name =>
      isArenaRunControlEnvName(name)
        ? [
            issue(
              `credentialEnv.${name}`,
              'credentials must not rebind runner-controlled environment'
            ),
          ]
        : []
    ),
  ]);
}

export function parseArenaAdapterMetadata(value: unknown): ArenaAdapterMetadata {
  const parsed = arenaAdapterMetadataSchema.safeParse(value);
  if (!parsed.success)
    invalid('arena.adapter_invalid', 'arena adapter metadata', zodIssues(parsed.error));
  const issues = arenaAdapterMetadataIssues(parsed.data);
  if (issues.length > 0) invalid('arena.adapter_invalid', 'arena adapter metadata', issues);
  return parsed.data;
}

const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function readJsonFile(input: {
  path: string;
  maxBytes: number;
  code: ArenaAdapterErrorCode;
}): unknown {
  return readArenaJsonFile({
    path: input.path,
    maxBytes: input.maxBytes,
    makeIssue: issue,
    invalid: issues => invalid(input.code, input.path, issues),
  });
}

export interface ArenaAdapterArtifact {
  metadata: ArenaAdapterMetadata;
  launcherPath: string;
}

/** Read and validate an adapter artifact's metadata and verify that the
 *  declared artifact-relative launcher names a regular file inside that
 *  artifact. No launcher code is loaded or executed by this check. */
export function readArenaAdapterArtifact(adapterRoot: string): ArenaAdapterArtifact {
  const metadataPath = join(adapterRoot, ARENA_ADAPTER_METADATA_FILE);
  const metadata = parseArenaAdapterMetadata(
    readJsonFile({
      path: metadataPath,
      maxBytes: ARENA_ADAPTER_METADATA_MAX_BYTES,
      code: 'arena.adapter_invalid',
    })
  );
  const launcherPath = join(adapterRoot, ...metadata.launcher.split('/'));
  const launcherState = inspectArenaContainedPath(adapterRoot, metadata.launcher);
  if ([launcherState.missing, launcherState.symlink, !launcherState.regularFile].some(Boolean)) {
    invalid('arena.adapter_invalid', 'arena adapter artifact', [
      issue('launcher', 'must name a regular file inside the adapter artifact'),
    ]);
  }
  return { metadata, launcherPath };
}

/** Exact non-interactive argv after the executable itself. */
export function arenaAdapterRunArgs(input: {
  inputDir: string;
  workspaceDir: string;
  outputDir: string;
}): string[] {
  return [
    'run',
    '--input',
    input.inputDir,
    '--workspace',
    input.workspaceDir,
    '--output',
    input.outputDir,
  ];
}

const networkPolicySchema = z.strictObject({
  mode: z.enum(['offline', 'allowlist', 'open']),
  enforcement: textSchema,
  allowlist: z.array(textSchema),
});

/** v1 retry state. `attempt` is zero for the initial attempt and increments
 *  only for a disclosed retry ledger row; the remaining fields are the frozen
 *  retry rule copied from the experiment manifest. */
const runRetrySchema = z.strictObject({
  attempt: z.number().int().min(0),
  automatic: z.boolean(),
  maxCount: z.number().int().min(0),
  retryableClasses: z.array(
    z.enum([
      'completed',
      'timeout',
      'aborted',
      'infrastructure_error',
      'interrupted_infrastructure_error',
      'verification_infrastructure_error',
    ])
  ),
  costAttribution: z.enum(['new-attempt', 'same-attempt']),
});

const runPathsSchema = z.strictObject({
  input: textSchema,
  workspace: textSchema,
  output: textSchema,
});

/** Run-spec schema 1. The object is for the adapter only; the adapter
 *  contract forbids showing this orchestration metadata to the measured
 *  agent. Keys are strict so new provenance cannot arrive unversioned. */
export const arenaRunSpecSchema = z.strictObject({
  schemaVersion: z.literal(1),
  experimentId: z
    .string()
    .refine(isArenaExperimentId, 'must be arena- plus sixteen lowercase hex characters'),
  runId: slugSchema,
  cellId: textSchema,
  repeat: z.number().int().min(1),
  arm: z.enum(ARENA_ARMS),
  blindId: textSchema,
  taskId: textSchema,
  taskSha256: sha256Schema,
  revision: z.string().refine(isFullCommitSha, 'must be a full lowercase commit SHA'),
  adapterEnvironment: slugSchema,
  adapterImplementation: textSchema,
  adapterArtifactSha256: sha256Schema,
  adapterKind: slugSchema,
  model: textSchema,
  timeoutMs: z.number().int().positive(),
  networkPolicy: networkPolicySchema,
  environmentClass: textSchema,
  orderIndex: z.number().int().min(0),
  paths: runPathsSchema,
  retry: runRetrySchema,
});
export type ArenaRunSpec = z.output<typeof arenaRunSpecSchema>;

function runSpecNetworkIssues(policy: ArenaRunSpec['networkPolicy']): ArenaAdapterIssue[] {
  if (policy.mode === 'allowlist') {
    return policy.allowlist.length === 0
      ? [issue('networkPolicy.allowlist', 'allowlist mode requires at least one frozen host')]
      : [];
  }
  return policy.allowlist.length === 0
    ? []
    : [issue('networkPolicy.allowlist', 'must be empty unless mode is allowlist')];
}

export function parseArenaRunSpec(value: unknown): ArenaRunSpec {
  const parsed = arenaRunSpecSchema.safeParse(value);
  if (!parsed.success) invalid('arena.run_spec_invalid', 'arena run spec', zodIssues(parsed.error));
  const pathIssues = Object.entries(parsed.data.paths).flatMap(([key, path]) =>
    isAbsolute(path) ? [] : [issue(`paths.${key}`, 'must be an absolute run-local path')]
  );
  const timeoutIssues =
    parsed.data.timeoutMs >= ARENA_AGENT_TIMEOUT_MS
      ? [
          issue(
            'timeoutMs',
            `must be shorter than the arena.agent ceiling ${ARENA_AGENT_TIMEOUT_MS}`
          ),
        ]
      : [];
  const issues = [
    ...pathIssues,
    ...timeoutIssues,
    ...runSpecNetworkIssues(parsed.data.networkPolicy),
  ];
  if (issues.length > 0) invalid('arena.run_spec_invalid', 'arena run spec', issues);
  return parsed.data;
}

/** Canonical bytes for the runner-owned input file. RFC 8785 ordering is
 *  deterministic evidence hygiene; invocation correctness does not depend
 *  on object-key order. */
export function serializeArenaRunSpec(spec: ArenaRunSpec): string {
  return `${canonicalRfc8785Json(spec as unknown as Parameters<typeof canonicalRfc8785Json>[0])}\n`;
}

export function readArenaRunSpec(path: string): ArenaRunSpec {
  return parseArenaRunSpec(
    readJsonFile({ path, maxBytes: ARENA_RUN_SPEC_MAX_BYTES, code: 'arena.run_spec_invalid' })
  );
}

const adapterErrorSchema = z.strictObject({
  code: textSchema.optional(),
  message: textSchema,
  retryable: z.boolean().optional(),
});

const artifactOutputSchema = z.strictObject({
  path: artifactRelativePathSchema,
  sha256: sha256Schema.optional(),
  mediaType: textSchema.optional(),
});

/** `result.json` schema 1. `observedModel` is nullable because unknown
 *  telemetry must remain unknown; it may never collapse to the requested
 *  model or a zero-like sentinel. `usage` is either the provider's raw
 *  object or exactly `{ unavailable: reason }`. */
export const arenaAdapterResultSchema = z.strictObject({
  schemaVersion: z.literal(1),
  runId: slugSchema,
  adapterKind: slugSchema,
  adapterImplementation: textSchema,
  adapterArtifactSha256: sha256Schema,
  requestedModel: textSchema,
  observedModel: textSchema.nullable(),
  sessionId: textSchema.nullable(),
  startedAt: rfc3339Schema,
  finishedAt: rfc3339Schema,
  elapsedMonoMs: z.number().finite().min(0),
  terminalStatus: z.enum(ARENA_TERMINAL_STATUSES),
  usage: z.record(z.string(), z.unknown()),
  artifacts: z.array(artifactOutputSchema),
  errors: z.array(adapterErrorSchema),
});
export type ArenaAdapterResult = z.output<typeof arenaAdapterResultSchema>;

function usageIssues(usage: Record<string, unknown>): ArenaAdapterIssue[] {
  const entries = Object.entries(usage);
  const unavailable = Object.getOwnPropertyDescriptor(usage, 'unavailable')?.value;
  if (unavailable !== undefined) {
    return entries.length === 1 && typeof unavailable === 'string' && unavailable.trim() !== ''
      ? []
      : [issue('usage', 'unavailable usage must be the only key and carry a non-empty reason')];
  }
  return entries.length === 0
    ? [issue('usage', 'must be provider telemetry or an explicit unavailable reason')]
    : [];
}

export function parseArenaAdapterResult(value: unknown): ArenaAdapterResult {
  const parsed = arenaAdapterResultSchema.safeParse(value);
  if (!parsed.success)
    invalid('arena.result_invalid', 'arena adapter result', zodIssues(parsed.error));
  const wallIssues =
    Date.parse(parsed.data.finishedAt) < Date.parse(parsed.data.startedAt)
      ? [issue('finishedAt', 'must not precede startedAt')]
      : [];
  const issues = [...usageIssues(parsed.data.usage), ...wallIssues];
  if (issues.length > 0) invalid('arena.result_invalid', 'arena adapter result', issues);
  return parsed.data;
}

export function readArenaAdapterResult(path: string): ArenaAdapterResult {
  return parseArenaAdapterResult(
    readJsonFile({ path, maxBytes: ARENA_RESULT_MAX_BYTES, code: 'arena.result_invalid' })
  );
}

/** Event row schema. `type` remains open text because host plugins own their
 *  event vocabulary; the required protocol uses the exported session/error/
 *  intervention names and validates their presence and ordering separately. */
export const arenaAdapterEventSchema = z.strictObject({
  runId: slugSchema,
  ts: rfc3339Schema,
  monoMs: z.number().finite().min(0),
  type: textSchema,
  data: z.record(z.string(), z.unknown()),
});
export type ArenaAdapterEvent = z.output<typeof arenaAdapterEventSchema>;

function parseEventLine(line: string, lineNumber: number): ArenaAdapterEvent {
  let value: unknown;
  try {
    value = JSON.parse(line) as unknown;
  } catch {
    invalid('arena.events_invalid', 'arena events', [
      issue(`line ${lineNumber}`, 'must be well-formed JSON'),
    ]);
  }
  const parsed = arenaAdapterEventSchema.safeParse(value);
  if (!parsed.success) {
    invalid(
      'arena.events_invalid',
      'arena events',
      zodIssues(parsed.error).map(row => ({
        path: `line ${lineNumber}.${row.path}`,
        message: row.message,
      }))
    );
  }
  return parsed.data;
}

export function parseArenaEventsJsonl(text: string): ArenaAdapterEvent[] {
  const lines = text.split('\n');
  const rows = lines.at(-1) === '' ? lines.slice(0, -1) : lines;
  return rows
    .map((line, index) => ({ line, lineNumber: index + 1 }))
    .map(row => parseEventLine(row.line, row.lineNumber));
}

export function readArenaAdapterEvents(path: string): ArenaAdapterEvent[] {
  let bytes: Buffer;
  try {
    bytes = ioReadRegularFileBytes(path, { maxBytes: ARENA_EVENTS_MAX_BYTES }).bytes;
  } catch (error) {
    invalid('arena.events_invalid', 'arena events', [
      issue(path, error instanceof Error ? error.message : 'must be readable bounded evidence'),
    ]);
  }
  let text: string;
  try {
    text = UTF8_FATAL.decode(bytes);
  } catch {
    invalid('arena.events_invalid', 'arena events', [issue(path, 'must be valid UTF-8')]);
  }
  return parseArenaEventsJsonl(text);
}

function eventProperty(row: ArenaAdapterEvent, key: string): unknown {
  return Object.getOwnPropertyDescriptor(row.data, key)?.value;
}

function eventSessionId(row: ArenaAdapterEvent): string | undefined {
  const value = eventProperty(row, 'sessionId');
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function countEvents(rows: readonly ArenaAdapterEvent[], type: string): number {
  return rows.filter(row => row.type === type).length;
}

function monoOrderIssues(rows: readonly ArenaAdapterEvent[]): ArenaAdapterIssue[] {
  return rows.flatMap((row, index) => {
    if (index === 0) return [];
    const previous = rows.at(index - 1);
    return previous !== undefined && row.monoMs < previous.monoMs
      ? [issue(`line ${index + 1}.monoMs`, 'event monotonic timestamps must not decrease')]
      : [];
  });
}

function eventIndices(rows: readonly ArenaAdapterEvent[], type: string): number[] {
  return rows.flatMap((row, index) => (row.type === type ? [index] : []));
}

function sessionCountIssues(
  starts: readonly number[],
  ends: readonly number[]
): ArenaAdapterIssue[] {
  return [
    ...(starts.length === 1
      ? []
      : [issue('type', 'events must contain exactly one session_start row')]),
    ...(ends.length === 1
      ? []
      : [issue('type', 'events must contain exactly one session_end row')]),
  ];
}

function sessionOrderingIssues(
  starts: readonly number[],
  ends: readonly number[]
): ArenaAdapterIssue[] {
  const complete = [starts.length === 1, ends.length === 1].every(Boolean);
  if (!complete) return [];
  return (starts.at(0) ?? 0) < (ends.at(0) ?? 0)
    ? []
    : [issue('type', 'session_start must precede session_end')];
}

function sessionIssues(rows: readonly ArenaAdapterEvent[]): ArenaAdapterIssue[] {
  const starts = eventIndices(rows, ARENA_SESSION_START_EVENT);
  const ends = eventIndices(rows, ARENA_SESSION_END_EVENT);
  return [...sessionCountIssues(starts, ends), ...sessionOrderingIssues(starts, ends)];
}

function logicalSessionIssues(
  rows: readonly ArenaAdapterEvent[],
  result: ArenaAdapterResult
): ArenaAdapterIssue[] {
  const eventIds = [
    ...new Set(
      rows.flatMap(row => {
        const sessionId = eventSessionId(row);
        return sessionId === undefined ? [] : [sessionId];
      })
    ),
  ].sort(comparePathBytes);
  return [
    ...(eventIds.length <= 1
      ? []
      : [issue('data.sessionId', 'events must belong to exactly one logical session')]),
    ...(result.sessionId !== null && eventIds.every(sessionId => sessionId !== result.sessionId)
      ? [issue('sessionId', 'event session ids must match the completed result session')]
      : []),
    ...(result.sessionId === null && eventIds.length > 0
      ? [issue('sessionId', 'must not be null when events expose a session id')]
      : []),
  ];
}

function runIdEvidenceIssues(input: {
  result: ArenaAdapterResult;
  events: readonly ArenaAdapterEvent[];
}): ArenaAdapterIssue[] {
  return input.events.flatMap((row, index) =>
    row.runId === input.result.runId
      ? []
      : [issue(`line ${index + 1}.runId`, 'must match result.json runId')]
  );
}

function errorEvidenceIssues(input: {
  result: ArenaAdapterResult;
  events: readonly ArenaAdapterEvent[];
}): ArenaAdapterIssue[] {
  const terminalNeedsError = ['adapter_error', 'aborted'].includes(input.result.terminalStatus);
  const evidenceNeedsError = [terminalNeedsError, input.result.errors.length > 0].some(Boolean);
  const missingErrorEvent = [
    evidenceNeedsError,
    countEvents(input.events, ARENA_ERROR_EVENT) === 0,
  ].every(Boolean);
  return missingErrorEvent ? [issue('type', 'adapter error evidence requires an error event')] : [];
}

function interventionEvidenceIssues(input: {
  result: ArenaAdapterResult;
  events: readonly ArenaAdapterEvent[];
}): ArenaAdapterIssue[] {
  const laundered = [
    countEvents(input.events, ARENA_INTERVENTION_EVENT) > 0,
    input.result.terminalStatus !== 'aborted',
  ].every(Boolean);
  return laundered
    ? [issue('terminalStatus', 'an intervention event terminates the run as aborted')]
    : [];
}

/** Cross-evidence rules for one adapter attempt. Empty means the required
 *  ledger is internally consistent: one logical session, ordered monotonic
 *  time, errors visible when the adapter reports them, and any intervention
 *  terminal as abort rather than completion evidence. */
export function arenaAdapterEvidenceIssues(input: {
  result: ArenaAdapterResult;
  events: readonly ArenaAdapterEvent[];
}): ArenaAdapterIssue[] {
  return sortedIssues([
    ...runIdEvidenceIssues(input),
    ...monoOrderIssues(input.events),
    ...sessionIssues(input.events),
    ...logicalSessionIssues(input.events, input.result),
    ...errorEvidenceIssues(input),
    ...interventionEvidenceIssues(input),
  ]);
}

/** Bind adapter-reported provenance back to the runner-owned run spec.
 *  Without this check a launcher could complete while relabeling the model,
 *  implementation, artifact, or run it actually executed. */
export function arenaAdapterRunBindingIssues(input: {
  spec: ArenaRunSpec;
  result: ArenaAdapterResult;
}): ArenaAdapterIssue[] {
  const rows = [
    { path: 'runId', expected: input.spec.runId, actual: input.result.runId },
    { path: 'adapterKind', expected: input.spec.adapterKind, actual: input.result.adapterKind },
    {
      path: 'adapterImplementation',
      expected: input.spec.adapterImplementation,
      actual: input.result.adapterImplementation,
    },
    {
      path: 'adapterArtifactSha256',
      expected: input.spec.adapterArtifactSha256,
      actual: input.result.adapterArtifactSha256,
    },
    { path: 'requestedModel', expected: input.spec.model, actual: input.result.requestedModel },
  ];
  return rows.flatMap(row =>
    row.actual === row.expected
      ? []
      : [issue(row.path, 'must match the runner-owned run-spec provenance')]
  );
}

export interface ArenaAdapterOutputInspection {
  result: ArenaAdapterResult | undefined;
  events: ArenaAdapterEvent[];
  issues: ArenaAdapterIssue[];
}

function inspectionIssues(error: unknown, fallbackPath: string): ArenaAdapterIssue[] {
  if (error instanceof ArenaAdapterError) return [...error.issues];
  if (error instanceof IoFileTooLargeError) return [issue(fallbackPath, error.message)];
  return [issue(fallbackPath, 'must exist and be readable protocol evidence')];
}

function readOutputPart<T>(input: { read: () => T; fallbackPath: string }): {
  value: T | undefined;
  issues: ArenaAdapterIssue[];
} {
  try {
    return { value: input.read(), issues: [] };
  } catch (error) {
    return { value: undefined, issues: inspectionIssues(error, input.fallbackPath) };
  }
}

/** Read result/events as evidence without trusting either file on its own.
 *  Missing or malformed evidence stays an explicit inspection defect; the
 *  caller classifies it as infrastructure rather than agent failure. */
export function inspectArenaAdapterOutput(
  outputDir: string,
  expectedRunSpec?: ArenaRunSpec
): ArenaAdapterOutputInspection {
  const resultPart = readOutputPart({
    read: () => readArenaAdapterResult(join(outputDir, ARENA_RESULT_FILE)),
    fallbackPath: ARENA_RESULT_FILE,
  });
  const eventsPart = readOutputPart({
    read: () => readArenaAdapterEvents(join(outputDir, ARENA_EVENTS_FILE)),
    fallbackPath: ARENA_EVENTS_FILE,
  });
  const events = eventsPart.value ?? [];
  const crossIssues =
    resultPart.value === undefined || eventsPart.value === undefined
      ? []
      : arenaAdapterEvidenceIssues({ result: resultPart.value, events });
  const bindingIssues =
    resultPart.value === undefined || expectedRunSpec === undefined
      ? []
      : arenaAdapterRunBindingIssues({ spec: expectedRunSpec, result: resultPart.value });
  return {
    result: resultPart.value,
    events,
    issues: sortedIssues([
      ...resultPart.issues,
      ...eventsPart.issues,
      ...crossIssues,
      ...bindingIssues,
    ]),
  };
}

export interface ArenaAdapterOutcomeInput {
  exitCode: number | null;
  timedOut: boolean;
  inspection: ArenaAdapterOutputInspection;
  secretExposure?: boolean;
}

/** Map process and evidence state to BRO-70's terminal class. Exit status
 *  never decides task success: only a completed result plus complete valid
 *  evidence proves adapter completion. Adapter-reported errors are
 *  infrastructure unless the run was explicitly aborted. */
function hasTerminalEvidence(
  inspection: ArenaAdapterOutputInspection,
  terminalStatus: ArenaAdapterResult['terminalStatus']
): boolean {
  return [
    inspection.issues.length === 0,
    inspection.result?.terminalStatus === terminalStatus,
  ].every(Boolean);
}

export function classifyArenaAdapterOutcome(input: ArenaAdapterOutcomeInput): ArenaTerminalClass {
  if (input.timedOut) return 'timeout';
  if (input.secretExposure === true) return 'infrastructure_error';
  if (hasTerminalEvidence(input.inspection, 'completed')) return 'completed';
  // A valid result with terminalStatus 'timeout' is a valid failed
  // repetition per the result schema — scoring counts it. Only a missing
  // or invalid timeout result degrades to infrastructure_error.
  if (hasTerminalEvidence(input.inspection, 'timeout')) return 'timeout';
  const aborted = [input.exitCode === 0, hasTerminalEvidence(input.inspection, 'aborted')].every(
    Boolean
  );
  if (aborted) return 'aborted';
  return 'infrastructure_error';
}

function scanBuffer(bytes: Buffer, secrets: readonly { name: string; value: string }[]): string[] {
  return secrets
    .filter(secret => secret.value !== '' && bytes.includes(Buffer.from(secret.value, 'utf8')))
    .map(secret => secret.name);
}

/** Exact-byte secret scan for one already bounded evidence buffer. Scanning
 *  is byte-oriented so encoding normalization cannot hide a credential. */
export function scanArenaBytesForSecrets(input: {
  bytes: Buffer;
  secrets: readonly { name: string; value: string }[];
}): string[] {
  return uniqueSorted(scanBuffer(input.bytes, input.secrets));
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort(comparePathBytes);
}

export interface ArenaSecretScan {
  exposedNames: string[];
  issues: ArenaAdapterIssue[];
}

function scanOneFile(input: {
  path: string;
  relative: string;
  secrets: readonly { name: string; value: string }[];
  maxBytes: number;
}): ArenaSecretScan & { bytesScanned: number; tooLarge: boolean } {
  try {
    const bytes = ioReadRegularFileBytes(input.path, { maxBytes: input.maxBytes }).bytes;
    return {
      exposedNames: uniqueSorted(scanBuffer(bytes, input.secrets)),
      issues: [],
      bytesScanned: bytes.length,
      tooLarge: false,
    };
  } catch (error) {
    const tooLarge = error instanceof IoFileTooLargeError;
    const message = tooLarge ? error.message : 'must be readable regular evidence';
    return {
      exposedNames: [],
      issues: [issue(input.relative, message)],
      bytesScanned: 0,
      tooLarge,
    };
  }
}

function outputEntryName(raw: Buffer): string | undefined {
  try {
    return UTF8_FATAL.decode(raw);
  } catch {
    return undefined;
  }
}

interface OutputScanState {
  pending: { path: string; relative: string }[];
  exposed: string[];
  issues: ArenaAdapterIssue[];
  bytesScanned: number;
  entriesSeen: number;
  overflowed: boolean;
  secrets: readonly { name: string; value: string }[];
}

function readOutputEntries(current: { path: string; relative: string }): {
  rows: { name: string | undefined }[];
  issues: ArenaAdapterIssue[];
} {
  try {
    return {
      rows: ioReadDirRaw(current.path)
        .sort((left, right) => Buffer.compare(left.name, right.name))
        .map(entry => ({ name: outputEntryName(entry.name) })),
      issues: [],
    };
  } catch {
    return {
      rows: [],
      issues: [
        issue(current.relative === '' ? '.' : current.relative, 'output evidence must be readable'),
      ],
    };
  }
}

function outputEntryKind(
  path: string,
  relative: string
): {
  kind: ReturnType<typeof ioLstatKind> | undefined;
  issues: ArenaAdapterIssue[];
} {
  try {
    return { kind: ioLstatKind(path), issues: [] };
  } catch {
    return {
      kind: undefined,
      issues: [issue(relative, 'output evidence must remain readable through classification')],
    };
  }
}

function scanOutputFile(state: OutputScanState, input: { path: string; relative: string }): void {
  if (state.bytesScanned >= ARENA_OUTPUT_SCAN_MAX_BYTES) {
    state.overflowed = true;
    state.issues.push(
      issue(input.relative, `output evidence exceeds ${ARENA_OUTPUT_SCAN_MAX_BYTES} scanned bytes`)
    );
    return;
  }
  const scan = scanOneFile({
    path: input.path,
    relative: input.relative,
    secrets: state.secrets,
    maxBytes: ARENA_OUTPUT_SCAN_MAX_BYTES - state.bytesScanned,
  });
  state.bytesScanned += scan.bytesScanned;
  state.exposed.push(...scan.exposedNames);
  state.issues.push(...scan.issues);
  if (scan.tooLarge) state.overflowed = true;
}

function invalidOutputEntryKind(kind: ReturnType<typeof ioLstatKind>): boolean {
  const fileLike = [kind.regularFile, kind.directory].some(Boolean);
  return [kind.symbolicLink, !fileLike].some(Boolean);
}

function visitOutputEntry(
  state: OutputScanState,
  current: { path: string; relative: string },
  row: { name: string | undefined }
): void {
  state.entriesSeen += 1;
  if (state.entriesSeen > ARENA_OUTPUT_SCAN_MAX_ENTRIES) {
    state.overflowed = true;
    state.issues.push(
      issue(current.relative, `output evidence exceeds ${ARENA_OUTPUT_SCAN_MAX_ENTRIES} entries`)
    );
    return;
  }
  if (row.name === undefined) {
    state.issues.push(issue(current.relative, 'output filenames must be valid UTF-8'));
    return;
  }
  const relative = current.relative === '' ? row.name : `${current.relative}/${row.name}`;
  state.exposed.push(...scanBuffer(Buffer.from(relative, 'utf8'), state.secrets));
  const path = join(current.path, row.name);
  const part = outputEntryKind(path, relative);
  state.issues.push(...part.issues);
  if (part.kind === undefined) return;
  if (invalidOutputEntryKind(part.kind)) {
    state.issues.push(
      issue(relative, 'output evidence must be a regular file or directory, never a link')
    );
  } else if (part.kind.directory) {
    state.pending.push({ path, relative });
  } else {
    scanOutputFile(state, { path, relative });
  }
}

function scanOutputDirectory(
  state: OutputScanState,
  current: { path: string; relative: string }
): void {
  const part = readOutputEntries(current);
  state.issues.push(...part.issues);
  for (const row of part.rows) {
    if (state.overflowed) return;
    visitOutputEntry(state, current, row);
  }
}

/** Scan every regular file under output for exact credential bytes. This is
 *  a measurement-integrity backstop, not a substitute for the adapter's
 *  redaction duty; any hit makes the attempt infrastructure-invalid. */
export function scanArenaOutputForSecrets(input: {
  outputDir: string;
  secrets: readonly { name: string; value: string }[];
}): ArenaSecretScan {
  const state: OutputScanState = {
    pending: [{ path: input.outputDir, relative: '' }],
    exposed: [],
    issues: [],
    bytesScanned: 0,
    entriesSeen: 0,
    overflowed: false,
    secrets: input.secrets,
  };
  while ([state.pending.length > 0, !state.overflowed].every(Boolean)) {
    const current = state.pending.pop();
    if (current === undefined) break;
    scanOutputDirectory(state, current);
  }
  return { exposedNames: uniqueSorted(state.exposed), issues: sortedIssues(state.issues) };
}

export interface ArenaAdapterInvocationResult {
  terminalClass: ArenaTerminalClass;
  exitCode: number | null;
  timedOut: boolean;
  /** True only when the runner's authoritative explicit-abort probe stopped
   *  the process tree. Adapter-reported abort evidence remains visible in
   *  `inspection`; neither source is hidden behind the other. */
  aborted: boolean;
  inspection: ArenaAdapterOutputInspection;
  secretScan: ArenaSecretScan;
}

function invocationRunSpecIssues(
  spec: ArenaRunSpec,
  input: { inputDir: string; workspaceDir: string; outputDir: string; timeoutMs: number }
): ArenaAdapterIssue[] {
  const rows = [
    { key: 'input', expected: input.inputDir, actual: spec.paths.input },
    { key: 'workspace', expected: input.workspaceDir, actual: spec.paths.workspace },
    { key: 'output', expected: input.outputDir, actual: spec.paths.output },
  ];
  return [
    ...rows.flatMap(row =>
      resolve(row.actual) === resolve(row.expected)
        ? []
        : [issue(`paths.${row.key}`, 'must match the directories used for this invocation')]
    ),
    ...(spec.timeoutMs === input.timeoutMs
      ? []
      : [issue('timeoutMs', 'must match the timeout enforced by the runner')]),
  ];
}

export interface ArenaAdapterInvocationInput {
  launcherPath: string;
  inputDir: string;
  workspaceDir: string;
  outputDir: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  secrets: readonly { name: string; value: string }[];
  abort?: ArenaProcessAbortControl;
}

function invalidArenaAdapterTimeout(timeoutMs: number): boolean {
  return [!Number.isInteger(timeoutMs), timeoutMs <= 0, timeoutMs >= ARENA_AGENT_TIMEOUT_MS].some(
    Boolean
  );
}

function arenaOutputRootIssues(outputDir: string): ArenaAdapterIssue[] {
  let kind: ReturnType<typeof ioLstatKind>;
  try {
    kind = ioLstatKind(outputDir);
  } catch {
    return [issue('output', 'output root must remain an accessible real directory')];
  }
  return [kind.directory, !kind.symbolicLink].every(Boolean)
    ? []
    : [issue('output', 'output root must be a real directory, never a link or replacement')];
}

function assertAdapterOutputPristine(outputDir: string): void {
  const rootIssues = arenaOutputRootIssues(outputDir);
  if (rootIssues.length > 0) {
    invalid('arena.output_invalid', 'arena adapter output', rootIssues);
  }
  if (ioReadDirRaw(outputDir).length === 0) return;
  invalid('arena.output_invalid', 'arena adapter output', [
    issue('output', 'must be an existing empty directory before adapter invocation'),
  ]);
}

function readValidatedInvocationRunSpec(input: ArenaAdapterInvocationInput): ArenaRunSpec {
  const spec = parseArenaRunSpec(
    readJsonFile({
      path: join(input.inputDir, ARENA_RUN_SPEC_FILE),
      maxBytes: ARENA_RUN_SPEC_MAX_BYTES,
      code: 'arena.run_spec_invalid',
    })
  );
  const specIssues = invocationRunSpecIssues(spec, input);
  if (specIssues.length > 0) invalid('arena.run_spec_invalid', 'arena run spec', specIssues);
  return spec;
}

function assertAdapterInvocationPreconditions(input: ArenaAdapterInvocationInput): ArenaRunSpec {
  assertAdapterOutputPristine(input.outputDir);
  if (invalidArenaAdapterTimeout(input.timeoutMs)) {
    invalid('arena.output_invalid', 'arena adapter invocation', [
      issue('timeoutMs', 'must be a positive integer below the arena.agent hard ceiling'),
    ]);
  }
  return readValidatedInvocationRunSpec(input);
}

async function runAdapterProtocolProcess(input: ArenaAdapterInvocationInput) {
  const { proc, done } = spawnArenaProtocolProcess({
    executable: input.launcherPath,
    args: arenaAdapterRunArgs(input),
    cwd: input.workspaceDir,
    env: input.env,
  });
  return waitArenaProtocolProcess({
    proc,
    done,
    timeoutMs: input.timeoutMs,
    ...(input.abort === undefined ? {} : { abort: input.abort }),
  });
}

function adapterInvocationOutcome(input: {
  invocation: ArenaAdapterInvocationInput;
  spec: ArenaRunSpec;
  wait: Awaited<ReturnType<typeof waitArenaProtocolProcess>>;
}): ArenaAdapterInvocationResult {
  const rootIssues = arenaOutputRootIssues(input.invocation.outputDir);
  const inspection =
    rootIssues.length > 0
      ? { result: undefined, events: [], issues: rootIssues }
      : inspectArenaAdapterOutput(input.invocation.outputDir, input.spec);
  const secretScan =
    rootIssues.length > 0
      ? { exposedNames: [], issues: [] }
      : scanArenaOutputForSecrets({
          outputDir: input.invocation.outputDir,
          secrets: input.invocation.secrets,
        });
  const secretExposure = secretScan.exposedNames.length > 0;
  const classified = classifyArenaAdapterOutcome({
    exitCode: input.wait.completion.code,
    timedOut: input.wait.timedOut,
    inspection: {
      ...inspection,
      issues: sortedIssues([...inspection.issues, ...secretScan.issues]),
    },
    secretExposure,
  });
  return {
    terminalClass: input.wait.aborted ? 'aborted' : classified,
    exitCode: input.wait.completion.code,
    timedOut: input.wait.timedOut,
    aborted: input.wait.aborted,
    inspection,
    secretScan,
  };
}

/** Invoke one adapter exactly once with BRO-70's non-interactive argv. The
 *  timeout starts at launcher spawn; expiry kills the detached process tree
 *  and is terminal `timeout` regardless of late or partial output. */
export async function invokeArenaAdapter(
  input: ArenaAdapterInvocationInput
): Promise<ArenaAdapterInvocationResult> {
  const spec = assertAdapterInvocationPreconditions(input);
  const wait = await runAdapterProtocolProcess(input);
  return adapterInvocationOutcome({ invocation: input, spec, wait });
}

function asciiTokenByte(byte: number | undefined): boolean {
  if (byte === undefined) return false;
  return (
    (byte >= 48 && byte <= 57) ||
    (byte >= 65 && byte <= 90) ||
    (byte >= 97 && byte <= 122) ||
    byte === 45
  );
}

function containsAsciiToken(bytes: Buffer, token: string): boolean {
  const needle = Buffer.from(token, 'utf8');
  let offset = bytes.indexOf(needle);
  while (offset !== -1) {
    const before = offset === 0 ? undefined : bytes.at(offset - 1);
    const after = bytes.at(offset + needle.length);
    if (!asciiTokenByte(before) && !asciiTokenByte(after)) return true;
    offset = bytes.indexOf(needle, offset + 1);
  }
  return false;
}

function arenaTaskPackageShapeIssues(rows: readonly { arm: string }[]): ArenaAdapterIssue[] {
  const present = new Set(rows.map(row => row.arm));
  const expected = new Set<string>(ARENA_ARMS);
  return [
    ...duplicateArenaValues(rows.map(row => row.arm)).map(arm =>
      issue(arm, 'a block must not contain duplicate arm packages')
    ),
    ...ARENA_ARMS.flatMap(arm =>
      present.has(arm) ? [] : [issue(arm, 'a block must contain exactly one package for every arm')]
    ),
    ...rows.flatMap(row =>
      expected.has(row.arm)
        ? []
        : [issue(row.arm, 'task package arm must be one of the frozen BRO-70 arms')]
    ),
  ];
}

/** Byte-level task-package comparison across the three arms in one block.
 *  Equality is deliberately byte equality, not normalized text equality.
 *  Disclosure scanning looks for exact ASCII arm-label tokens; substrings
 *  inside ordinary words are not evidence of unblinding. */
export function arenaTaskPackageIssues(input: {
  arms: readonly { arm: string; prompt: Buffer; criteria: Buffer }[];
}): ArenaAdapterIssue[] {
  const first = input.arms.at(0);
  if (first === undefined) return [issue('arms', 'a block must contain task packages')];
  const equality = input.arms.flatMap(row =>
    row.prompt.equals(first.prompt) && row.criteria.equals(first.criteria)
      ? []
      : [issue(row.arm, 'prompt.md and criteria.json must be byte-identical across arms')]
  );
  const disclosure = ARENA_ARMS.flatMap(arm =>
    containsAsciiToken(first.prompt, arm) || containsAsciiToken(first.criteria, arm)
      ? [issue('task', `task package must not disclose arm label ${arm}`)]
      : []
  );
  return sortedIssues([...arenaTaskPackageShapeIssues(input.arms), ...equality, ...disclosure]);
}
