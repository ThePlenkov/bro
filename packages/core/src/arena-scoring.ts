/** arena-scoring — BRO-70.3 verification-grounded outcome machinery.
 *
 *  The scoring decisions are pure: the frozen runner supplies verifier or
 *  judge artifacts and receives the exact terminal classification/outcome it
 *  may ledger. Bounded file readers are only evidence-loading conveniences;
 *  they classify unreadable evidence as infrastructure failure. There is no
 *  self-report input. A deterministic verdict is grounding only when it names
 *  the verifier identity/hash frozen before the attempt; timeout is the
 *  protocol's one scorer-defined failure without verification.
 */
import { visit } from 'jsonc-parser';
import { z } from 'zod';
import {
  type ArenaIssue,
  type ArenaScoreGrounding,
  type ArenaTerminalClass,
  compareRfc3339Instants,
  isArenaSlug,
} from './arena-manifest.ts';
import { isSha256 } from './artifact-context.ts';
import { IoFileTooLargeError, ioReadRegularFileBytes } from './io.ts';
import { comparePathBytes } from './tree-manifest.ts';
import { wellFormedString } from './well-formed.ts';

export const ARENA_OUTCOMES = Object.freeze(['pass', 'partial', 'fail'] as const);
export type ArenaOutcome = (typeof ARENA_OUTCOMES)[number];
export type ArenaVerificationMode = 'deterministic' | 'judge';
export type { ArenaScoreGrounding } from './arena-manifest.ts';

export const ARENA_ADAPTER_TERMINAL_STATUSES = Object.freeze([
  'completed',
  'adapter_error',
  'timeout',
  'aborted',
  'infrastructure_error',
] as const);
export type ArenaAdapterTerminalStatus = (typeof ARENA_ADAPTER_TERMINAL_STATUSES)[number];

export type ArenaScoringErrorCode = 'arena.scoring_invalid';

export class ArenaScoringError extends Error {
  readonly code: ArenaScoringErrorCode;
  readonly issues: readonly ArenaIssue[];

  constructor(code: ArenaScoringErrorCode, message: string, issues: readonly ArenaIssue[]) {
    super(message);
    this.name = 'ArenaScoringError';
    this.code = code;
    this.issues = Object.freeze([...issues]);
  }
}

function scoringIssue(path: string, message: string): ArenaIssue {
  return { path, message };
}

function compareIssues(left: ArenaIssue, right: ArenaIssue): number {
  const path = comparePathBytes(left.path, right.path);
  return path !== 0 ? path : comparePathBytes(left.message, right.message);
}

function zodIssues(error: z.ZodError): ArenaIssue[] {
  return error.issues
    .map(row => scoringIssue(row.path.map(part => String(part)).join('.'), row.message))
    .sort(compareIssues);
}

function wellFormedNonEmpty(value: string): boolean {
  return value.length > 0 && wellFormedString(value);
}

const nonEmptyTextSchema = z
  .string()
  .refine(wellFormedNonEmpty, 'must be a non-empty well-formed string');
const requiredDetailSchema = z.unknown().refine(value => value !== undefined, 'must be present');
const sha256Schema = z.string().refine(isSha256, 'must be lowercase sha256 hex');
const rfc3339Schema = z
  .string()
  .refine(
    value => z.iso.datetime({ offset: true }).safeParse(value.toUpperCase()).success,
    'must be a valid RFC 3339 timestamp'
  );

const verdictCheckSchema = z.strictObject({
  id: nonEmptyTextSchema,
  status: z.enum(['pass', 'fail', 'skip']),
  required: z.boolean(),
  /** BRO-70 requires the detail slot but does not redefine its payload type. */
  detail: requiredDetailSchema,
});

/** Deterministic verifier verdict v1. `schemaVersion` is optional because
 *  BRO-70 names the required content but does not make a version key part of
 *  the verifier contract; when present, version 1 is the only supported shape. */
export const arenaVerdictSchema = z.strictObject({
  schemaVersion: z.literal(1).optional(),
  verifier: z.strictObject({
    id: z.string().refine(isArenaSlug, 'must be a lowercase dashed verifier id'),
    sha256: sha256Schema,
  }),
  startedAt: rfc3339Schema,
  finishedAt: rfc3339Schema,
  checks: z.array(verdictCheckSchema).min(1),
});

export type ArenaVerdict = z.infer<typeof arenaVerdictSchema>;

export interface ArenaVerdictValidation {
  verdict: ArenaVerdict | null;
  issues: ArenaIssue[];
}

export const ARENA_SCORING_ARTIFACT_MAX_BYTES = 1024 * 1024;
/** File-backed artifacts are transport evidence, not a host-resource attack
 *  surface. The object-key scan aborts before recursive descent can grow past
 *  this explicit container-depth bound. */
export const ARENA_SCORING_ARTIFACT_MAX_DEPTH = 128;
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

interface JsonArtifactRead {
  value: unknown;
  issues: ArenaIssue[];
}

interface ArtifactScan {
  duplicate: boolean;
  depthExceeded: boolean;
}

interface ArtifactScanState {
  objectKeyStack: Set<string>[];
  duplicate: boolean;
  depth: number;
}

class ArtifactDepthLimitError extends Error {}

function beginArtifactContainer(state: ArtifactScanState): void {
  state.depth += 1;
  if (state.depth > ARENA_SCORING_ARTIFACT_MAX_DEPTH) throw new ArtifactDepthLimitError();
}

function endArtifactContainer(state: ArtifactScanState): void {
  state.depth -= 1;
}

function beginArtifactObject(state: ArtifactScanState): void {
  beginArtifactContainer(state);
  state.objectKeyStack.push(new Set<string>());
}

function endArtifactObject(state: ArtifactScanState): void {
  state.objectKeyStack.pop();
  endArtifactContainer(state);
}

function recordArtifactObjectKey(state: ArtifactScanState, property: string): void {
  const keys = state.objectKeyStack.at(-1);
  if (keys?.has(property) === true) state.duplicate = true;
  keys?.add(property);
}

function artifactScanVisitor(state: ArtifactScanState) {
  return {
    onObjectBegin: () => {
      beginArtifactObject(state);
    },
    onObjectEnd: () => {
      endArtifactObject(state);
    },
    onArrayBegin: () => {
      beginArtifactContainer(state);
    },
    onArrayEnd: () => {
      endArtifactContainer(state);
    },
    onObjectProperty: (property: string) => {
      recordArtifactObjectKey(state, property);
    },
  };
}

function artifactScanResult(state: ArtifactScanState, depthExceeded = false): ArtifactScan {
  return { duplicate: state.duplicate, depthExceeded };
}

function artifactScanFailure(state: ArtifactScanState, err: unknown): ArtifactScan {
  if (err instanceof ArtifactDepthLimitError) return artifactScanResult(state, true);
  throw err;
}

/** JSON.parse silently collapses duplicate object keys, so accepting artifact
 *  text directly would let a verifier emit contradictory evidence that the
 *  scorer cannot see. jsonc-parser's streaming events preserve duplicate
 *  properties, but its parser itself descends recursively. Container events
 *  therefore throw a sentinel as soon as the explicit depth bound is crossed,
 *  bounding recursive parser descent before the scan aborts. */
function scanArtifactObjectKeys(input: { text: string }): ArtifactScan {
  const state: ArtifactScanState = { objectKeyStack: [], duplicate: false, depth: 0 };
  try {
    visit(input.text, artifactScanVisitor(state));
    return artifactScanResult(state);
  } catch (err) {
    return artifactScanFailure(state, err);
  }
}

function jsonArtifactFailure(input: { path: string; message: string }): JsonArtifactRead {
  return { value: undefined, issues: [scoringIssue(input.path, input.message)] };
}

/** Read one bounded verifier/judge JSON artifact through the io seam. Every
 *  failure is data for the scorer: missing, oversized, non-UTF-8, or malformed
 *  evidence is verification infrastructure failure, never agent failure. */
function readScoringJsonArtifact(input: { path: string }): JsonArtifactRead {
  let bytes: Buffer;
  try {
    bytes = ioReadRegularFileBytes(input.path, {
      maxBytes: ARENA_SCORING_ARTIFACT_MAX_BYTES,
    }).bytes;
  } catch (err) {
    const message =
      err instanceof IoFileTooLargeError
        ? `must not exceed ${ARENA_SCORING_ARTIFACT_MAX_BYTES} bytes`
        : `is missing or unreadable: ${(err as Error).message}`;
    return jsonArtifactFailure({ path: input.path, message });
  }
  let text: string;
  try {
    text = UTF8_FATAL.decode(bytes);
  } catch {
    return jsonArtifactFailure({ path: input.path, message: 'must be valid UTF-8' });
  }
  const scan = scanArtifactObjectKeys({ text });
  if (scan.depthExceeded) {
    return jsonArtifactFailure({
      path: input.path,
      message: `must not exceed the ${ARENA_SCORING_ARTIFACT_MAX_DEPTH} container depth bound`,
    });
  }
  if (scan.duplicate) {
    return jsonArtifactFailure({
      path: input.path,
      message: 'must not contain duplicate object keys',
    });
  }
  try {
    return { value: JSON.parse(text) as unknown, issues: [] };
  } catch {
    return jsonArtifactFailure({ path: input.path, message: 'must be strict JSON' });
  }
}

function duplicateCheckIds(checks: readonly ArenaVerdict['checks'][number][]): string[] {
  const counts = new Map<string, number>();
  for (const check of checks) counts.set(check.id, (counts.get(check.id) ?? 0) + 1);
  return [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([id]) => id)
    .sort(comparePathBytes);
}

function verdictCrossIssues(verdict: ArenaVerdict): ArenaIssue[] {
  const required = verdict.checks.filter(check => check.required);
  return [
    ...(required.length === 0
      ? [scoringIssue('checks', 'a valid verdict requires at least one required check')]
      : []),
    ...verdict.checks.flatMap((check, index) =>
      check.required && check.status === 'skip'
        ? [
            scoringIssue(
              `checks.${index}.status`,
              'a skipped required check is verification infrastructure failure'
            ),
          ]
        : []
    ),
    ...(compareRfc3339Instants({ left: verdict.finishedAt, right: verdict.startedAt }) < 0
      ? [scoringIssue('finishedAt', 'must not precede startedAt')]
      : []),
    ...duplicateCheckIds(verdict.checks).map(id =>
      scoringIssue('checks', `duplicate check id ${id}`)
    ),
  ].sort(compareIssues);
}

/** Validate the exact verdict contract. Validation is separate from scoring
 *  so malformed evidence is visibly `verification_infrastructure_error`,
 *  never an agent failure and never an exception hidden as a missing score. */
export function validateArenaVerdict(value: unknown): ArenaVerdictValidation {
  const parsed = arenaVerdictSchema.safeParse(value);
  if (!parsed.success) return { verdict: null, issues: zodIssues(parsed.error) };
  const issues = verdictCrossIssues(parsed.data);
  return issues.length === 0 ? { verdict: parsed.data, issues: [] } : { verdict: null, issues };
}

export interface ArenaRequiredCheckCounts {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
}

export type ArenaVerdictScore =
  | {
      status: 'scored';
      outcome: ArenaOutcome;
      verdict: ArenaVerdict;
      required: ArenaRequiredCheckCounts;
    }
  | { status: 'verification_infrastructure_error'; issues: readonly ArenaIssue[] };

function requiredCounts(
  checks: readonly ArenaVerdict['checks'][number][]
): ArenaRequiredCheckCounts {
  const required = checks.filter(check => check.required);
  return {
    total: required.length,
    passed: required.filter(check => check.status === 'pass').length,
    failed: required.filter(check => check.status === 'fail').length,
    skipped: required.filter(check => check.status === 'skip').length,
  };
}

function outcomeFromRequired(counts: ArenaRequiredCheckCounts): ArenaOutcome {
  if (counts.passed === counts.total) return 'pass';
  return counts.passed === 0 ? 'fail' : 'partial';
}

/** Score a deterministic verifier verdict using unweighted required checks,
 *  exactly as BRO-70 v1 specifies. */
export function scoreArenaVerdict(value: unknown): ArenaVerdictScore {
  const validation = validateArenaVerdict(value);
  if (validation.verdict === null) {
    return { status: 'verification_infrastructure_error', issues: validation.issues };
  }
  const required = requiredCounts(validation.verdict.checks);
  return {
    status: 'scored',
    outcome: outcomeFromRequired(required),
    verdict: validation.verdict,
    required,
  };
}

export function validateArenaVerdictFile(path: string): ArenaVerdictValidation {
  const artifact = readScoringJsonArtifact({ path });
  return artifact.issues.length > 0
    ? { verdict: null, issues: artifact.issues }
    : validateArenaVerdict(artifact.value);
}

/** File-backed scoring seam for the frozen runner. The returned status is
 *  identical to in-memory scoring, including infrastructure classification
 *  for a missing or malformed `verdict.json`. */
export function scoreArenaVerdictFile(path: string): ArenaVerdictScore {
  const artifact = readScoringJsonArtifact({ path });
  return artifact.issues.length > 0
    ? { status: 'verification_infrastructure_error', issues: artifact.issues }
    : scoreArenaVerdict(artifact.value);
}

const finiteNumberRecordSchema = z
  .record(z.string(), z.number())
  .refine(value => Object.keys(value).length > 0, 'must contain at least one rubric score')
  .refine(
    value =>
      Object.entries(value).every(
        ([key, score]) => wellFormedNonEmpty(key) && Number.isFinite(score)
      ),
    'rubric names must be non-empty well-formed strings and scores must be finite numbers'
  );

/** Judge-parser output for a judge-only task. This outcome can join the
 *  repetition matrix, but it is never verification-grounded or objective. */
export const arenaJudgeOutcomeSchema = z.strictObject({
  schemaVersion: z.literal(1).optional(),
  outcome: z.enum(ARENA_OUTCOMES),
  rubricScores: finiteNumberRecordSchema,
});

export type ArenaJudgeOutcome = z.infer<typeof arenaJudgeOutcomeSchema>;

export interface ArenaJudgeOutcomeValidation {
  outcome: ArenaJudgeOutcome | null;
  issues: ArenaIssue[];
}

export function validateArenaJudgeOutcome(value: unknown): ArenaJudgeOutcomeValidation {
  const parsed = arenaJudgeOutcomeSchema.safeParse(value);
  return parsed.success
    ? { outcome: parsed.data, issues: [] }
    : { outcome: null, issues: zodIssues(parsed.error) };
}

export function validateArenaJudgeOutcomeFile(path: string): ArenaJudgeOutcomeValidation {
  const artifact = readScoringJsonArtifact({ path });
  return artifact.issues.length > 0
    ? { outcome: null, issues: artifact.issues }
    : validateArenaJudgeOutcome(artifact.value);
}

export interface ArenaRunEvidence {
  adapterTerminalStatus: ArenaAdapterTerminalStatus;
  verificationMode: ArenaVerificationMode;
  /** Frozen verifier identity/hash selected before the attempt ran. A
   *  deterministic completion is evidence only when the verdict names exactly
   *  this verifier; otherwise the mismatch is verification infrastructure
   *  failure rather than a pass from a convenient verifier. */
  pinnedVerifier?: ArenaVerdict['verifier'] | undefined;
  verdict?: unknown;
  judgedOutcome?: unknown;
}

/** Loose at the top level by design: adapter result files may carry richer
 *  telemetry, including self-report. Those fields are not scoring inputs and
 *  are ignored rather than consulted. */
const verificationModeSchema = z.enum(['deterministic', 'judge']);

const runEvidenceSchema = z.looseObject({
  adapterTerminalStatus: z.enum(ARENA_ADAPTER_TERMINAL_STATUSES),
  /** Terminal class is interpreted first. Verification-only fields remain
   *  unknown here so timeout/abort/infrastructure evidence can be scored by
   *  protocol without carrying irrelevant verifier metadata. */
  verificationMode: z.unknown().optional(),
  pinnedVerifier: z.unknown().optional(),
  verdict: z.unknown().optional(),
  judgedOutcome: z.unknown().optional(),
});

type ArenaRunEvidenceInput = z.infer<typeof runEvidenceSchema>;

export interface ArenaRunScore {
  terminalClass: ArenaTerminalClass;
  outcome: ArenaOutcome | null;
  validRepetition: boolean;
  verificationGrounded: boolean;
  grounding: ArenaScoreGrounding;
  issues: readonly ArenaIssue[];
  verifier?: ArenaVerdict['verifier'];
  required?: ArenaRequiredCheckCounts;
  rubricScores?: Record<string, number>;
}

function invalidEvidence(issues: readonly ArenaIssue[]): never {
  const first = issues.at(0);
  throw new ArenaScoringError(
    'arena.scoring_invalid',
    `arena scoring evidence is invalid: ${first?.path ?? ''} ${first?.message ?? ''}`.trim(),
    issues
  );
}

function parseRunEvidence(value: unknown): ArenaRunEvidenceInput {
  const parsed = runEvidenceSchema.safeParse(value);
  if (!parsed.success) invalidEvidence(zodIssues(parsed.error));
  return parsed.data;
}

function parseCompletedRunEvidence(input: ArenaRunEvidenceInput): ArenaRunEvidence {
  const mode = verificationModeSchema.safeParse(input.verificationMode);
  if (!mode.success) {
    invalidEvidence([
      scoringIssue(
        'verificationMode',
        'completed adapter evidence must declare deterministic or judge verification'
      ),
    ]);
  }
  const pinnedVerifier = arenaVerdictSchema.shape.verifier
    .optional()
    .safeParse(input.pinnedVerifier);
  if (!pinnedVerifier.success) invalidEvidence(zodIssues(pinnedVerifier.error));
  return {
    adapterTerminalStatus: 'completed',
    verificationMode: mode.data,
    pinnedVerifier: pinnedVerifier.data,
    verdict: input.verdict,
    judgedOutcome: input.judgedOutcome,
  };
}

function noncompletionScore(input: {
  terminalClass: ArenaTerminalClass;
  grounding?: ArenaScoreGrounding;
  outcome?: ArenaOutcome;
  validRepetition?: boolean;
  issues?: readonly ArenaIssue[];
}): ArenaRunScore {
  return {
    terminalClass: input.terminalClass,
    outcome: input.outcome ?? null,
    validRepetition: input.validRepetition ?? false,
    verificationGrounded: false,
    grounding: input.grounding ?? 'none',
    issues: input.issues ?? [],
  };
}

const NONCOMPLETED_SCORES: ReadonlyMap<
  Exclude<ArenaAdapterTerminalStatus, 'completed'>,
  () => ArenaRunScore
> = new Map([
  ['adapter_error', () => noncompletionScore({ terminalClass: 'infrastructure_error' })],
  ['infrastructure_error', () => noncompletionScore({ terminalClass: 'infrastructure_error' })],
  ['aborted', () => noncompletionScore({ terminalClass: 'aborted' })],
  [
    'timeout',
    () =>
      noncompletionScore({
        terminalClass: 'timeout',
        outcome: 'fail',
        validRepetition: true,
        grounding: 'protocol-timeout',
      }),
  ],
]);

function dispatch<Key, Value>(table: ReadonlyMap<Key, Value>, key: Key): Value {
  const value = table.get(key);
  if (value === undefined) throw new TypeError('arena scoring dispatch table is incomplete');
  return value;
}

function pinnedVerifierIssues(evidence: ArenaRunEvidence, verdict: ArenaVerdict): ArenaIssue[] {
  if (evidence.pinnedVerifier === undefined) {
    return [
      scoringIssue(
        'pinnedVerifier',
        'deterministic scoring requires the verifier identity and hash frozen before the attempt'
      ),
    ];
  }
  return [
    ...(evidence.pinnedVerifier.id !== verdict.verifier.id
      ? [scoringIssue('verdict.verifier.id', 'does not match the pinned verifier identity')]
      : []),
    ...(evidence.pinnedVerifier.sha256 !== verdict.verifier.sha256
      ? [scoringIssue('verdict.verifier.sha256', 'does not match the pinned verifier hash')]
      : []),
  ];
}

function scoreVerifierCompletion(evidence: ArenaRunEvidence): ArenaRunScore {
  const scored = scoreArenaVerdict(evidence.verdict);
  if (scored.status === 'verification_infrastructure_error') {
    return noncompletionScore({
      terminalClass: 'verification_infrastructure_error',
      issues: scored.issues,
    });
  }
  const pinningIssues = pinnedVerifierIssues(evidence, scored.verdict);
  if (pinningIssues.length > 0) {
    return noncompletionScore({
      terminalClass: 'verification_infrastructure_error',
      issues: pinningIssues,
    });
  }
  return {
    terminalClass: 'completed',
    outcome: scored.outcome,
    validRepetition: true,
    verificationGrounded: true,
    grounding: 'verification',
    issues: [],
    verifier: scored.verdict.verifier,
    required: scored.required,
  };
}

function scoreJudgeCompletion(evidence: ArenaRunEvidence): ArenaRunScore {
  const parsed = validateArenaJudgeOutcome(evidence.judgedOutcome);
  if (parsed.outcome === null) {
    return noncompletionScore({
      terminalClass: 'verification_infrastructure_error',
      issues: parsed.issues,
    });
  }
  return {
    terminalClass: 'completed',
    outcome: parsed.outcome.outcome,
    validRepetition: true,
    verificationGrounded: false,
    grounding: 'judge',
    issues: [],
    rubricScores: parsed.outcome.rubricScores,
  };
}

const COMPLETED_SCORERS: ReadonlyMap<
  ArenaVerificationMode,
  (evidence: ArenaRunEvidence) => ArenaRunScore
> = new Map([
  ['deterministic', scoreVerifierCompletion],
  ['judge', scoreJudgeCompletion],
]);

/** Score one adapter-terminated attempt. Only `completed` enters the mode-
 *  specific evidence path; timeout is fail by protocol, while abort and
 *  infrastructure classes are invalid noncompletions. In deterministic mode
 *  this function deliberately never reads self-report or judged evidence, so
 *  no judge/human/agent claim can override deterministic verification. */
export function scoreArenaRunEvidence(value: unknown): ArenaRunScore {
  const evidence = parseRunEvidence(value);
  if (evidence.adapterTerminalStatus !== 'completed') {
    return dispatch(NONCOMPLETED_SCORES, evidence.adapterTerminalStatus)();
  }
  const completed = parseCompletedRunEvidence(evidence);
  return dispatch(COMPLETED_SCORERS, completed.verificationMode)(completed);
}
