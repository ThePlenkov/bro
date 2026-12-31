/**
 * decision-shadow-log — BRO-68's local-first attention decision journal.
 *
 * The log is operational evidence, not a control plane: hook dispatch appends
 * the exact static-table inputs and outputs, never message text, and never
 * consults the log while deciding. File writes are serialized across bro
 * processes and rotation drops oldest whole records first. Rotation is data
 * returned to the hook bus so it can publish the specced provenance event;
 * an oversized newest record is kept whole because tearing one JSONL record
 * would destroy the evidence plane it is meant to protect.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { withFileLock } from './filelock.ts';
import { GIT_SYNC_PROBE_TIMEOUT_MS, stateCommonDir } from './git.ts';
import {
  ioAppendPrivateText,
  ioReadRegularFileBytes,
  ioReadRegularFileTail,
  ioWritePrivateTextAtomic,
} from './io.ts';
import { comparePathBytes } from './tree-manifest.ts';
import { wellFormedString } from './well-formed.ts';

export const DECISION_SHADOW_LOG_DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
export const DECISION_SHADOW_LOG_LOCK_WAIT_MS = 2_000;

const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export interface DecisionShadowCandidate {
  messageId: string;
  pluginId: string;
  severity: 'info' | 'warn' | 'urgent';
  class: 'blocking' | 'advisory';
  tokenEstimate: number;
}

export interface DecisionShadowRecord {
  seq: number;
  ts: string;
  eventType: string;
  eventSignature: string;
  repoStateHash: string;
  tableHash: string;
  candidates: DecisionShadowCandidate[];
  shown: string[];
  suppressed: string[];
  fallback: string | null;
}

export type DecisionShadowRecordInput = Omit<DecisionShadowRecord, 'seq' | 'ts' | 'eventSignature'>;

export interface ShadowLogRotationEvent {
  event: 'shadowlog.rotated';
  ts: string;
  bytesBefore: number;
  bytesAfter: number;
  droppedRecords: number;
  maxBytes: number;
}

export interface DecisionShadowAppendResult {
  record: DecisionShadowRecord;
  rotated?: ShadowLogRotationEvent;
}

/** The synchronous sink contract the hook bus depends on. File-backed in
 *  production; memory-backed only where a host deliberately embeds the bus
 *  without repository state (tests and conformance harnesses). */
export interface DecisionShadowLog {
  append(input: DecisionShadowRecordInput): DecisionShadowAppendResult;
}

export interface DecisionShadowIssue {
  path: string;
  message: string;
}

const RECORD_KEYS = [
  'seq',
  'ts',
  'eventType',
  'eventSignature',
  'repoStateHash',
  'tableHash',
  'candidates',
  'shown',
  'suppressed',
  'fallback',
] as const;

const CANDIDATE_KEYS = ['messageId', 'pluginId', 'severity', 'class', 'tokenEstimate'] as const;
const SEVERITIES = new Set(['info', 'warn', 'urgent']);
const CLASSES = new Set(['blocking', 'advisory']);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function issue(input: DecisionShadowIssue): DecisionShadowIssue {
  return { path: input.path, message: input.message };
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && wellFormedString(value);
}

function sha256Hex(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length === 64 &&
    [...value].every(ch => '0123456789abcdef'.includes(ch))
  );
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

interface DigitRun {
  value: string;
  start: number;
  end: number;
}

function fixedDigitRun(input: DigitRun): boolean {
  for (let index = input.start; index < input.end; index += 1) {
    const code = input.value.codePointAt(index) ?? 0;
    if (code < 48) return false;
    if (code > 57) return false;
  }
  return true;
}

interface MonthDay {
  month: number;
  day: number;
  leapYear: boolean;
}

function positiveMonthDay(input: MonthDay): boolean {
  const days = [31, input.leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (input.month < 1) return false;
  if (input.month > 12) return false;
  if (input.day < 1) return false;
  return input.day <= (days.at(input.month - 1) ?? 0);
}

function leapYear(year: number): boolean {
  if (year % 400 === 0) return true;
  if (year % 100 === 0) return false;
  return year % 4 === 0;
}

function validRfc3339DateTime(value: string): boolean {
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const hour = Number(value.slice(11, 13));
  const minute = Number(value.slice(14, 16));
  const second = Number(value.slice(17, 19));
  if (!positiveMonthDay({ month, day, leapYear: leapYear(year) })) return false;
  if (hour > 23) return false;
  if (minute > 59) return false;
  return second <= 59;
}

interface ZoneEnd {
  value: string;
  start: number;
}

function zoneDigitRun(input: ZoneEnd & { offset: number; end: number }): boolean {
  return fixedDigitRun({
    value: input.value,
    start: input.start + input.offset,
    end: input.start + input.end,
  });
}

function zoneShape(input: ZoneEnd): boolean {
  if (input.value[input.start + 3] !== ':') return false;
  if (!zoneDigitRun({ ...input, offset: 1, end: 3 })) return false;
  return zoneDigitRun({ ...input, offset: 4, end: 6 });
}

function zoneRange(input: ZoneEnd): boolean {
  const hour = Number(input.value.slice(input.start + 1, input.start + 3));
  const minute = Number(input.value.slice(input.start + 4, input.start + 6));
  if (hour > 23) return false;
  return minute <= 59;
}

function zoneSign(input: ZoneEnd): boolean {
  if (input.value.at(input.start) === '+') return true;
  return input.value.at(input.start) === '-';
}

function rfc3339ZoneEnd(input: ZoneEnd): boolean {
  if (input.value.at(input.start) === 'Z') return input.start === input.value.length - 1;
  if (!zoneSign(input)) return false;
  if (input.value.length - input.start !== 6) return false;
  if (!zoneShape(input)) return false;
  return zoneRange(input);
}

const RFC3339_SEPARATORS = [
  [4, '-'],
  [7, '-'],
  [10, 'T'],
  [13, ':'],
  [16, ':'],
] as const;

const RFC3339_DIGIT_RUNS = [
  [0, 4],
  [5, 7],
  [8, 10],
  [11, 13],
  [14, 16],
  [17, 19],
] as const;

function rfc3339Length(value: string): boolean {
  if (value.length < 20) return false;
  return value.length <= 40;
}

function rfc3339Separators(value: string): boolean {
  return RFC3339_SEPARATORS.every(([index, char]) => value.at(index) === char);
}

function rfc3339Digits(value: string): boolean {
  return RFC3339_DIGIT_RUNS.every(([start, end]) => fixedDigitRun({ value, start, end }));
}

function rfc3339FractionEnd(value: string): number | null {
  if (value.at(19) !== '.') return 19;
  let index = 20;
  const fractionStart = index;
  while (index < value.length) {
    const code = value.codePointAt(index) ?? 0;
    if (code < 48) break;
    if (code > 57) break;
    index += 1;
  }
  if (index === fractionStart) return null;
  return index;
}

function rfc3339Shape(value: string): boolean {
  if (!rfc3339Length(value)) return false;
  if (!rfc3339Separators(value)) return false;
  if (!rfc3339Digits(value)) return false;
  const zoneStart = rfc3339FractionEnd(value);
  if (zoneStart === null) return false;
  if (!validRfc3339DateTime(value)) return false;
  return rfc3339ZoneEnd({ value, start: zoneStart });
}

function rfc3339(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!rfc3339Shape(value)) return false;
  return Number.isFinite(Date.parse(value));
}

interface UnknownKeyIssueInput {
  row: Record<string, unknown>;
  allowed: readonly string[];
  path: string;
}

function unknownKeyIssues(input: UnknownKeyIssueInput): DecisionShadowIssue[] {
  const known = new Set(input.allowed);
  return Object.keys(input.row)
    .filter(key => !known.has(key))
    .sort(comparePathBytes)
    .map(key =>
      issue({
        path: input.path === '' ? key : `${input.path}.${key}`,
        message: 'is not a shadow-log field',
      })
    );
}

interface CandidateIssueInput {
  value: unknown;
  index: number;
}

function candidateIssues(input: CandidateIssueInput): DecisionShadowIssue[] {
  const path = `candidates[${input.index}]`;
  const { value } = input;
  if (!isObject(value)) return [issue({ path, message: 'must be an object' })];
  const scalarRules = [
    ['messageId', nonEmptyString(value.messageId), 'must be a non-empty well-formed string'],
    ['pluginId', nonEmptyString(value.pluginId), 'must be a non-empty well-formed string'],
    [
      'severity',
      typeof value.severity === 'string' && SEVERITIES.has(value.severity),
      'must be info | warn | urgent',
    ],
    [
      'class',
      typeof value.class === 'string' && CLASSES.has(value.class),
      'must be blocking | advisory',
    ],
    [
      'tokenEstimate',
      positiveInteger(value.tokenEstimate),
      'must be a positive integer token estimate',
    ],
  ] as const;
  return [
    ...unknownKeyIssues({ row: value, allowed: CANDIDATE_KEYS, path }),
    ...scalarRules
      .filter(([, ok]) => !ok)
      .map(([key, , message]) => issue({ path: `${path}.${key}`, message })),
  ];
}

interface IdListIssueInput {
  value: unknown;
  path: string;
}

function idListIssues(input: IdListIssueInput): DecisionShadowIssue[] {
  if (!Array.isArray(input.value)) {
    return [issue({ path: input.path, message: 'must be an array of message ids' })];
  }
  return input.value.flatMap((item, index) =>
    nonEmptyString(item)
      ? []
      : [issue({ path: `${input.path}[${index}]`, message: 'must be a non-empty message id' })]
  );
}

interface ReferenceIssueInput {
  ids: readonly string[];
  candidates: readonly DecisionShadowCandidate[];
  path: string;
}

function referenceIssues(input: ReferenceIssueInput): DecisionShadowIssue[] {
  const known = new Set(input.candidates.map(candidate => candidate.messageId));
  return input.ids.flatMap((id, index) =>
    known.has(id)
      ? []
      : [issue({ path: `${input.path}[${index}]`, message: 'does not name a logged candidate' })]
  );
}

function scalarRecordIssues(row: Record<string, unknown>): DecisionShadowIssue[] {
  const rules = [
    ['seq', positiveInteger(row.seq), 'must be a positive integer sequence'],
    ['ts', rfc3339(row.ts), 'must be RFC 3339'],
    ['eventType', nonEmptyString(row.eventType), 'must be a non-empty event type'],
    ['eventSignature', sha256Hex(row.eventSignature), 'must be sha256 hex'],
    ['repoStateHash', sha256Hex(row.repoStateHash), 'must be sha256 hex'],
    ['tableHash', sha256Hex(row.tableHash), 'must be sha256 hex'],
    [
      'fallback',
      row.fallback === null || nonEmptyString(row.fallback),
      'must be null or a non-empty fallback reason',
    ],
  ] as const;
  return rules.filter(([, ok]) => !ok).map(([key, , message]) => issue({ path: key, message }));
}

function structuralRecordIssues(value: Record<string, unknown>): DecisionShadowIssue[] {
  return [
    ...unknownKeyIssues({ row: value, allowed: RECORD_KEYS, path: '' }),
    ...scalarRecordIssues(value),
    ...(Array.isArray(value.candidates)
      ? value.candidates.flatMap((candidate, index) => candidateIssues({ value: candidate, index }))
      : [issue({ path: 'candidates', message: 'must be an array' })]),
    ...idListIssues({ value: value.shown, path: 'shown' }),
    ...idListIssues({ value: value.suppressed, path: 'suppressed' }),
  ];
}

function signatureIssues(record: DecisionShadowRecord): DecisionShadowIssue[] {
  const signature = decisionEventSignature({
    eventType: record.eventType,
    repoStateHash: record.repoStateHash,
    candidateIds: record.candidates.map(candidate => candidate.messageId),
  });
  if (signature === record.eventSignature) return [];
  return [
    issue({
      path: 'eventSignature',
      message: 'does not match the canonical event cache key',
    }),
  ];
}

function blockingVisibilityIssues(record: DecisionShadowRecord): DecisionShadowIssue[] {
  const blocking = new Set(
    record.candidates.filter(candidate => candidate.class === 'blocking').map(row => row.messageId)
  );
  const shown = new Set(record.shown);
  const missing = [...blocking].flatMap(id =>
    shown.has(id)
      ? []
      : [issue({ path: 'shown', message: `must include blocking-class candidate ${id}` })]
  );
  const suppressed = record.suppressed.flatMap((id, index) =>
    blocking.has(id)
      ? [
          issue({
            path: `suppressed[${index}]`,
            message: 'must never name a blocking-class candidate',
          }),
        ]
      : []
  );
  return [...missing, ...suppressed];
}

function semanticRecordIssues(record: DecisionShadowRecord): DecisionShadowIssue[] {
  return [
    ...signatureIssues(record),
    ...referenceIssues({ ids: record.shown, candidates: record.candidates, path: 'shown' }),
    ...referenceIssues({
      ids: record.suppressed,
      candidates: record.candidates,
      path: 'suppressed',
    }),
    ...blockingVisibilityIssues(record),
  ];
}

/** Validate the closed JSONL record schema. Beyond required fields, the
 *  validator enforces the two correctness invariants the promotion gate
 *  relies on: the signature is the canonical cache key, and every blocking
 *  candidate is shown rather than suppressed or omitted. */
export function validateDecisionShadowRecord(value: unknown): DecisionShadowIssue[] {
  if (!isObject(value)) {
    return [issue({ path: '', message: 'shadow record must be an object' })];
  }
  const structural = structuralRecordIssues(value);
  if (structural.length > 0) return structural;
  return semanticRecordIssues(value as unknown as DecisionShadowRecord);
}

/** BRO-68's v1/v2-shared cache key: sha256 of the canonical JSON triple
 *  `(eventType, repoStateHash, sorted candidate messageIds)`. Sorting is
 *  UTF-8 byte order; wall-clock time is deliberately absent. */
export function decisionEventSignature(input: {
  eventType: string;
  repoStateHash: string;
  candidateIds: readonly string[];
}): string {
  const candidateIds = [...input.candidateIds].sort(comparePathBytes);
  const canonical = JSON.stringify([input.eventType, input.repoStateHash, candidateIds]);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function assertValidRecord(record: DecisionShadowRecord): void {
  const issues = validateDecisionShadowRecord(record);
  if (issues.length > 0) {
    const first = issues[0];
    throw new TypeError(`decision shadow record is invalid: ${first.path} ${first.message}`);
  }
}

/** Complete one record assigned by the sink. The sink owns seq/ts because
 *  both are append facts, not decision inputs. */
export function buildDecisionShadowRecord(input: {
  seq: number;
  ts: string;
  decision: DecisionShadowRecordInput;
}): DecisionShadowRecord {
  return {
    seq: input.seq,
    ts: input.ts,
    eventType: input.decision.eventType,
    eventSignature: decisionEventSignature({
      eventType: input.decision.eventType,
      repoStateHash: input.decision.repoStateHash,
      candidateIds: input.decision.candidates.map(candidate => candidate.messageId),
    }),
    repoStateHash: input.decision.repoStateHash,
    tableHash: input.decision.tableHash,
    candidates: input.decision.candidates.map(candidate => ({ ...candidate })),
    shown: [...input.decision.shown],
    suppressed: [...input.decision.suppressed],
    fallback: input.decision.fallback,
  };
}

/** The spec path below the repository-common git dir. `BRO_STATE_DIR` keeps
 *  its established test/relocation meaning through `stateCommonDir`; null
 *  means no repository state plane exists. */
export function decisionShadowLogPath(dir: string): string | null {
  const common = stateCommonDir(dir, GIT_SYNC_PROBE_TIMEOUT_MS);
  return common === null ? null : join(common, 'bro', 'decide', 'shadow-log.jsonl');
}

export interface JsonlTruncation {
  text: string;
  bytesBefore: number;
  bytesAfter: number;
  droppedRecords: number;
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function positiveMaxBytes(input: { maxBytes: number }): number {
  if (!Number.isSafeInteger(input.maxBytes) || input.maxBytes <= 0) {
    throw new TypeError(
      'shadow-log rotation bound must be a positive safe integer number of bytes'
    );
  }
  return input.maxBytes;
}

/** Keep the newest whole JSONL lines under the byte bound, dropping oldest
 *  first. If the newest line alone exceeds the bound it is still kept whole:
 *  the alternative is a torn non-record, which is worse than one bounded-input
 *  oversize line. The return text is newline-terminated when nonempty. */
export function truncateJsonlOldestFirst(input: {
  text: string;
  maxBytes: number;
}): JsonlTruncation {
  const bound = positiveMaxBytes({ maxBytes: input.maxBytes });
  const lines = input.text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const kept: string[] = [];
  let keptBytes = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines.at(index) ?? '';
    const lineBytes = byteLength(`${line}\n`);
    const mustKeepNewest = kept.length === 0 && index === lines.length - 1;
    if (!mustKeepNewest && keptBytes + lineBytes > bound) break;
    kept.unshift(line);
    keptBytes += lineBytes;
  }
  const output = kept.length === 0 ? '' : `${kept.join('\n')}\n`;
  return {
    text: output,
    bytesBefore: byteLength(input.text),
    bytesAfter: byteLength(output),
    droppedRecords: lines.length - kept.length,
  };
}

function readExistingLog(path: string): string {
  try {
    return UTF8_STRICT.decode(ioReadRegularFileBytes(path).bytes);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return '';
    throw err;
  }
}

const SHADOW_LOG_TAIL_PROBE_BYTES = 64 * 1024;
const ROTATION_RETENTION_NUMERATOR = 4;
const ROTATION_RETENTION_DENOMINATOR = 5;

interface ExistingLogProbe {
  size: number;
  endsWithNewline: boolean;
  /** Complete final JSONL row text when one small-enough row was probed. */
  lastLine: string | null;
}

function finalLineBytes(bytes: Buffer): { line: Buffer; completeWithinTail: boolean } | null {
  if (bytes.length === 0) return null;
  let end = bytes.length;
  if (bytes.at(end - 1) === 10) end -= 1;
  if (end === 0) return null;
  const newline = bytes.lastIndexOf(10, end - 1);
  return { line: bytes.subarray(newline + 1, end), completeWithinTail: newline >= 0 };
}

function emptyProbe(): ExistingLogProbe {
  return { size: 0, endsWithNewline: true, lastLine: null };
}

function missingProbe(err: unknown): ExistingLogProbe | null {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') return emptyProbe();
  if (code === 'ENOTDIR') return emptyProbe();
  return null;
}

function readTail(path: string): ReturnType<typeof ioReadRegularFileTail> | null {
  try {
    return ioReadRegularFileTail(path, SHADOW_LOG_TAIL_PROBE_BYTES);
  } catch (err) {
    if (missingProbe(err) !== null) return null;
    throw err;
  }
}

function completeLastLine(tail: ReturnType<typeof ioReadRegularFileTail>): string | null {
  const finalRow = finalLineBytes(tail.bytes);
  if (finalRow === null) return null;
  if (tail.position === 0) return UTF8_STRICT.decode(finalRow.line);
  if (!finalRow.completeWithinTail) return null;
  return UTF8_STRICT.decode(finalRow.line);
}

/** Probe only the tail for the common append path. Hook dispatch is hot;
 *  re-reading a multi-megabyte evidence file for every event would make the
 *  mandatory logger the latency bottleneck. If the final row is foreign,
 *  malformed JSON, or larger than the probe, the caller falls back to the full
 *  scan that owns recovery semantics. Bytes outside UTF-8 are evidence
 *  corruption instead: strict decoding fails loudly rather than dropping or
 *  lossy-decoding decision proof. */
function probeExistingLog(path: string): ExistingLogProbe {
  const tail = readTail(path);
  if (tail === null) return emptyProbe();
  return {
    size: tail.size,
    endsWithNewline: tail.size === 0 || tail.bytes.at(-1) === 10,
    lastLine: completeLastLine(tail),
  };
}

function sequenceAfterLastLine(line: string | null): number | null {
  if (line === null) return null;
  try {
    const parsed: unknown = JSON.parse(line);
    if (validateDecisionShadowRecord(parsed).length > 0) return null;
    return (parsed as DecisionShadowRecord).seq + 1;
  } catch {
    return null;
  }
}

function sequenceAfterExisting(text: string): number {
  let greatest = 0;
  let rows = 0;
  for (const line of text.split('\n')) {
    if (line === '') continue;
    rows += 1;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isObject(parsed) && positiveInteger(parsed.seq)) {
        greatest = Math.max(greatest, parsed.seq);
      }
    } catch {
      // A torn or foreign line cannot lower the append sequence.
    }
  }
  return Math.max(greatest, rows) + 1;
}

export interface FileDecisionShadowLogOptions {
  path: string;
  maxBytes?: number;
  now?: () => number;
  /** Host journal hook for the specced `shadowlog.rotated` announcement.
   *  Announcement failure is contained here and never fails the hook whose
   *  record caused the rotation. */
  onRotation?: (event: ShadowLogRotationEvent) => void;
}

/** Rotate below the hard cap rather than exactly back to it. At capacity a
 *  cap-edge truncation would make every subsequent similarly sized hook rewrite
 *  the whole evidence file; keeping roughly four fifths amortizes that rewrite
 *  while `maxBytes` remains the hard upper bound reported in provenance. */
function rotationRetentionBytes(maxBytes: number): number {
  const quotient = Math.floor(maxBytes / ROTATION_RETENTION_DENOMINATOR);
  const remainder = maxBytes % ROTATION_RETENTION_DENOMINATOR;
  const exact =
    quotient * ROTATION_RETENTION_NUMERATOR +
    Math.floor((remainder * ROTATION_RETENTION_NUMERATOR) / ROTATION_RETENTION_DENOMINATOR);
  return Math.max(1, exact);
}

/** Local JSONL sink. Appends are serialized by bro's directory lock so seq
 *  and rotation are race-free across hook processes. I/O failures propagate:
 *  evidence corruption is infrastructure failure, not an attention outcome. */
export class FileDecisionShadowLog implements DecisionShadowLog {
  private readonly path: string;
  private readonly maxBytes: number;
  private readonly now: () => number;
  private readonly onRotation?: (event: ShadowLogRotationEvent) => void;

  constructor(options: FileDecisionShadowLogOptions) {
    this.path = options.path;
    this.maxBytes = positiveMaxBytes({
      maxBytes: options.maxBytes ?? DECISION_SHADOW_LOG_DEFAULT_MAX_BYTES,
    });
    this.now = options.now ?? Date.now;
    this.onRotation = options.onRotation;
  }

  append(input: DecisionShadowRecordInput): DecisionShadowAppendResult {
    return withFileLock(`${this.path}.lock`, () => this.appendLocked(input), {
      waitMs: DECISION_SHADOW_LOG_LOCK_WAIT_MS,
      label: 'decision shadow log',
    });
  }

  private appendLocked(input: DecisionShadowRecordInput): DecisionShadowAppendResult {
    const probe = probeExistingLog(this.path);
    let existing: string | null = null;
    let seq = sequenceAfterLastLine(probe.lastLine);
    if (seq === null) {
      existing = readExistingLog(this.path);
      seq = sequenceAfterExisting(existing);
    }
    const separator = probe.size > 0 && !probe.endsWithNewline ? '\n' : '';
    const ts = new Date(this.now()).toISOString();
    const record = buildDecisionShadowRecord({ seq, ts, decision: input });
    assertValidRecord(record);
    const line = `${JSON.stringify(record)}\n`;
    const appendedBytes = probe.size + byteLength(`${separator}${line}`);
    if (appendedBytes <= this.maxBytes) {
      ioAppendPrivateText({ path: this.path, content: `${separator}${line}` });
      return { record };
    }
    existing ??= readExistingLog(this.path);
    const combined = `${existing}${separator}${line}`;
    const truncated = truncateJsonlOldestFirst({
      text: combined,
      maxBytes: rotationRetentionBytes(this.maxBytes),
    });
    ioWritePrivateTextAtomic({ path: this.path, content: truncated.text });
    if (truncated.droppedRecords === 0) return { record };
    const rotated: ShadowLogRotationEvent = {
      event: 'shadowlog.rotated',
      ts,
      bytesBefore: truncated.bytesBefore,
      bytesAfter: truncated.bytesAfter,
      droppedRecords: truncated.droppedRecords,
      maxBytes: this.maxBytes,
    };
    try {
      this.onRotation?.(rotated);
    } catch {
      // The rotation announcement is provenance, not a hook failure mode.
    }
    return { record, rotated };
  }
}

/** Deterministic in-memory sink for tests and non-repository conformance
 *  harnesses. It implements the same append contract rather than disabling
 *  logging: every dispatch still produces a sequence-stamped record. */
export class InMemoryDecisionShadowLog implements DecisionShadowLog {
  readonly records: DecisionShadowRecord[] = [];
  readonly rotations: ShadowLogRotationEvent[] = [];
  private sequence = 1;
  private readonly now: () => number;

  constructor(now: () => number = () => 0) {
    this.now = now;
  }

  append(input: DecisionShadowRecordInput): DecisionShadowAppendResult {
    const record = buildDecisionShadowRecord({
      seq: this.sequence,
      ts: new Date(this.now()).toISOString(),
      decision: input,
    });
    assertValidRecord(record);
    this.sequence += 1;
    this.records.push(record);
    return { record };
  }
}
