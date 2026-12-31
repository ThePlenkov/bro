/**
 * mirror-event — BRO-72's observe-only mirror slot contracts and canonical
 * work-item event envelope. This module is contract law only: it validates
 * the self-contained payload shape and owns no backend, GitHub, queue, or
 * projection behavior.
 */
import { isJsonValue, type JsonValue } from './hook-event.ts';
import type { CommandSlotContract, EventSlotContract } from './slot-contract.ts';
import { comparePathBytes } from './tree-manifest.ts';

export const MIRROR_CONTRACT_SEMVER = '1.0.0';
export const MIRROR_SINK_TIMEOUT_MS = 100;
export const MIRROR_CONTROL_TIMEOUT_MS = 900_000;

export const MIRROR_SINK_SLOT_CONTRACT: EventSlotContract = Object.freeze({
  shape: 'event',
  id: 'mirror.sink',
  semver: MIRROR_CONTRACT_SEMVER,
  supportedModes: Object.freeze(['multi']) as unknown as EventSlotContract['supportedModes'],
  phases: Object.freeze(['observe']) as unknown as EventSlotContract['phases'],
  maxReentrancyDepth: 0,
  timeoutMs: MIRROR_SINK_TIMEOUT_MS,
});

export const MIRROR_CONTROL_SLOT_CONTRACT: CommandSlotContract = Object.freeze({
  shape: 'command',
  id: 'mirror.control',
  semver: MIRROR_CONTRACT_SEMVER,
  supportedModes: Object.freeze(['single']) as unknown as CommandSlotContract['supportedModes'],
  timeoutMs: MIRROR_CONTROL_TIMEOUT_MS,
});

export const MIRROR_SLOT_CONTRACTS = Object.freeze([
  MIRROR_SINK_SLOT_CONTRACT,
  MIRROR_CONTROL_SLOT_CONTRACT,
]);

export const MIRROR_EVENT_OPS = Object.freeze([
  'snapshot',
  'create',
  'update',
  'close',
  'delete',
  'dep_add',
  'dep_remove',
] as const);

export type MirrorEventOp = (typeof MIRROR_EVENT_OPS)[number];

export interface MirrorAncestorV1 {
  id: string;
  issueType: string;
  structural: boolean;
  labels: string[];
}

export interface MirrorWorkItemV1 {
  id: string;
  issueType: string;
  structural: boolean;
  ephemeral: boolean;
  title: string;
  body: string;
  status: string;
  labels: string[];
  externalRef?: string;
  parentId: string | null;
  ancestors: MirrorAncestorV1[];
  blockedBy: string[];
}

export interface MirrorDeletedWorkItemV1 {
  id: string;
  deleted: true;
}

export interface MirrorEdgeV1 {
  kind: 'parent' | 'blocks';
  targetId: string;
}

/** The self-contained canonical work observation carried by mirror.sink.
 *  `sequence` is decimal text because backend commit order is arbitrary
 *  precision; JavaScript numbers are not ordering evidence for it. */
export interface MirrorEventV1 {
  eventVersion: 1;
  eventId: string;
  backend: string;
  backendInstance: string;
  sequence: string;
  occurredAt: string;
  op: MirrorEventOp;
  subject: MirrorWorkItemV1 | MirrorDeletedWorkItemV1;
  edge?: MirrorEdgeV1;
}

export interface MirrorContractIssue {
  path: string;
  message: string;
}

export class MirrorContractError extends Error {
  readonly issues: MirrorContractIssue[];

  constructor(issues: MirrorContractIssue[]) {
    super(`mirror event contract violation: ${issues.map(issue => issue.path).join(', ')}`);
    this.name = 'MirrorContractError';
    this.issues = Object.freeze([...issues]) as MirrorContractIssue[];
  }
}

const EVENT_OPS: ReadonlySet<string> = new Set(MIRROR_EVENT_OPS);
const EDGE_KINDS: ReadonlySet<string> = new Set(['parent', 'blocks']);
const DEPENDENCY_OPS: ReadonlySet<string> = new Set(['dep_add', 'dep_remove']);
const DECIMAL_DIGITS: ReadonlySet<string> = new Set('0123456789');
const OBJECT_PROTOTYPES = new Set<object | null>([Object.prototype, null]);

const isRecord = (value: unknown): value is Record<string, JsonValue> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  OBJECT_PROTOTYPES.has(Object.getPrototypeOf(value));

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const isString = (value: unknown): value is string => typeof value === 'string';

const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(item => typeof item === 'string');

const isStringOrNull = (value: unknown): value is string | null =>
  typeof value === 'string' || value === null;

/** Decimal order evidence is digit text, arbitrary precision. Leading zeroes
 *  are admitted as decimal representations; queue comparison normalizes them
 *  numerically rather than relying on string length alone. */
export function isUnsignedDecimal(value: unknown): value is string {
  return isNonEmptyString(value) && [...value].every(digit => DECIMAL_DIGITS.has(digit));
}

interface TextSpan {
  text: string;
  start: number;
  length: number;
}

function fixedDigits(span: TextSpan): boolean {
  const part = span.text.slice(span.start, span.start + span.length);
  return part.length === span.length && [...part].every(digit => DECIMAL_DIGITS.has(digit));
}

function numberSlice(span: TextSpan): number {
  return Number(span.text.slice(span.start, span.start + span.length));
}

interface CalendarDate {
  year: number;
  month: number;
  day: number;
}

function leapYear(date: Pick<CalendarDate, 'year'>): boolean {
  return [date.year % 4 === 0, [date.year % 100 !== 0, date.year % 400 === 0].some(Boolean)].every(
    Boolean
  );
}

const DAYS_IN_MONTH: readonly number[] = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function validMonthDay(date: CalendarDate): boolean {
  if (date.month < 1 || date.month > 12) return false;
  const monthDays = date.month === 2 && leapYear(date) ? 29 : (DAYS_IN_MONTH[date.month - 1] ?? 0);
  return date.day >= 1 && date.day <= monthDays;
}

const DATE_TIME_SEPARATORS: readonly [number, string][] = [
  [4, '-'],
  [7, '-'],
  [13, ':'],
  [16, ':'],
];

interface DateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function validClock(parts: DateTimeParts): boolean {
  return [parts.hour <= 23, parts.minute <= 59, parts.second <= 60].every(Boolean);
}

function dateTimeParts(value: string): DateTimeParts {
  return {
    year: numberSlice({ text: value, start: 0, length: 4 }),
    month: numberSlice({ text: value, start: 5, length: 2 }),
    day: numberSlice({ text: value, start: 8, length: 2 }),
    hour: numberSlice({ text: value, start: 11, length: 2 }),
    minute: numberSlice({ text: value, start: 14, length: 2 }),
    second: numberSlice({ text: value, start: 17, length: 2 }),
  };
}

function validDateTimePrefix(value: string): boolean {
  if (value.length < 19) return false;
  const digitSpans = [
    [0, 4],
    [5, 2],
    [8, 2],
    [11, 2],
    [14, 2],
    [17, 2],
  ] as const;
  const grammarPass = [
    digitSpans.every(([start, length]) => fixedDigits({ text: value, start, length })),
    DATE_TIME_SEPARATORS.every(([at, char]) => value.charAt(at) === char),
    ['T', 't'].includes(value.charAt(10)),
  ].every(Boolean);
  if (!grammarPass) return false;
  const parts = dateTimeParts(value);
  return [validMonthDay(parts), validClock(parts)].every(Boolean);
}

interface TextCursor {
  text: string;
  start: number;
}

function fractionEnd(cursor: TextCursor): number {
  if (cursor.text.charAt(cursor.start) !== '.') return cursor.start;
  let end = cursor.start + 1;
  while (end < cursor.text.length && DECIMAL_DIGITS.has(cursor.text.charAt(end))) end += 1;
  return end === cursor.start + 1 ? -1 : end;
}

function validNumericOffset(cursor: TextCursor): boolean {
  if (cursor.text.length - cursor.start !== 6) return false;
  const shapePass = [
    ['+', '-'].includes(cursor.text.charAt(cursor.start)),
    cursor.text.charAt(cursor.start + 3) === ':',
    fixedDigits({ text: cursor.text, start: cursor.start + 1, length: 2 }),
    fixedDigits({ text: cursor.text, start: cursor.start + 4, length: 2 }),
  ].every(Boolean);
  if (!shapePass) return false;
  return [
    numberSlice({ text: cursor.text, start: cursor.start + 1, length: 2 }) <= 23,
    numberSlice({ text: cursor.text, start: cursor.start + 4, length: 2 }) <= 59,
  ].every(Boolean);
}

/** RFC 3339 date-time shape with a real calendar date. The grammar's
 *  lowercase `t`/`z` alternatives are accepted. Leap-second correctness depends
 *  on an external leap table the contract cannot own, so second 60 is admitted
 *  only as diagnostic text and never as ordering evidence. */
export function isRfc3339Timestamp(value: unknown): value is string {
  if (!isString(value) || !validDateTimePrefix(value)) return false;
  const start = fractionEnd({ text: value, start: 19 });
  if (start < 0) return false;
  if (value.charAt(start) === 'Z' || value.charAt(start) === 'z') {
    return value.length === start + 1;
  }
  return validNumericOffset({ text: value, start });
}

interface FieldRule {
  key: string;
  required: boolean;
  valid: (value: JsonValue) => boolean;
  message: string;
}

function field(input: FieldRule): FieldRule {
  return input;
}

const IDENTIFIER_START_CHARS = new Set('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_$');
const IDENTIFIER_CHARS = new Set(
  'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$'
);

function identifierKey(key: string): boolean {
  return (
    key.length > 0 &&
    IDENTIFIER_START_CHARS.has(key.charAt(0)) &&
    [...key].every(char => IDENTIFIER_CHARS.has(char))
  );
}

/** Property paths quote ambiguous keys exactly like BRO-67 catalog
 *  diagnostics, so a hostile or unusual key cannot redraw a terminal or masquerade
 *  as another path segment. */
export function mirrorContractChildPath(path: string, key: string): string {
  return `${path}${identifierKey(key) ? `.${key}` : `[${JSON.stringify(key)}]`}`;
}

function childPath(path: string, key: string): string {
  return mirrorContractChildPath(path, key);
}

function unknownKeyIssues(
  value: Record<string, JsonValue>,
  fields: readonly FieldRule[],
  path: string
): MirrorContractIssue[] {
  const allowed = new Set(fields.map(rule => rule.key));
  return Object.keys(value)
    .filter(key => !allowed.has(key))
    .sort(comparePathBytes)
    .map(key => ({ path: childPath(path, key), message: 'is not in the mirror event contract' }));
}

function validateObjectShape(
  value: unknown,
  path: string,
  fields: readonly FieldRule[]
): MirrorContractIssue[] {
  if (!isRecord(value)) {
    return [{ path, message: 'must be an object' }];
  }
  const issues = unknownKeyIssues(value, fields, path);
  for (const rule of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(value, rule.key);
    if (descriptor === undefined) {
      if (rule.required) {
        issues.push({ path: childPath(path, rule.key), message: 'is required' });
      }
      continue;
    }
    if (!rule.valid(descriptor.value)) {
      issues.push({ path: childPath(path, rule.key), message: rule.message });
    }
  }
  return issues;
}

const LINEAGE_IDENTITY_FIELDS: readonly FieldRule[] = [
  field({
    key: 'id',
    required: true,
    valid: isNonEmptyString,
    message: 'must be a non-empty string',
  }),
  field({ key: 'issueType', required: true, valid: isString, message: 'must be a string' }),
  field({ key: 'structural', required: true, valid: isBoolean, message: 'must be a boolean' }),
];

const ANCESTOR_FIELDS: readonly FieldRule[] = [
  ...LINEAGE_IDENTITY_FIELDS,
  field({ key: 'labels', required: true, valid: isStringArray, message: 'must be a string array' }),
];

const WORK_ITEM_FIELDS: readonly FieldRule[] = [
  ...LINEAGE_IDENTITY_FIELDS,
  field({ key: 'ephemeral', required: true, valid: isBoolean, message: 'must be a boolean' }),
  field({ key: 'title', required: true, valid: isString, message: 'must be a string' }),
  field({ key: 'body', required: true, valid: isString, message: 'must be a string' }),
  field({ key: 'status', required: true, valid: isString, message: 'must be a string' }),
  field({ key: 'labels', required: true, valid: isStringArray, message: 'must be a string array' }),
  field({
    key: 'externalRef',
    required: false,
    valid: isString,
    message: 'must be a string when present',
  }),
  field({
    key: 'parentId',
    required: true,
    valid: isStringOrNull,
    message: 'must be a string or null',
  }),
  field({ key: 'ancestors', required: true, valid: Array.isArray, message: 'must be an array' }),
  field({
    key: 'blockedBy',
    required: true,
    valid: isStringArray,
    message: 'must be a string array',
  }),
];

const TOMBSTONE_FIELDS: readonly FieldRule[] = [
  field({
    key: 'id',
    required: true,
    valid: isNonEmptyString,
    message: 'must be a non-empty string',
  }),
  field({
    key: 'deleted',
    required: true,
    valid: value => value === true,
    message: 'must be exactly true',
  }),
];

const EDGE_FIELDS: readonly FieldRule[] = [
  field({
    key: 'kind',
    required: true,
    valid: value => typeof value === 'string' && EDGE_KINDS.has(value),
    message: 'must be parent | blocks',
  }),
  field({
    key: 'targetId',
    required: true,
    valid: isNonEmptyString,
    message: 'must be a non-empty string',
  }),
];

const EVENT_FIELDS: readonly FieldRule[] = [
  field({
    key: 'eventVersion',
    required: true,
    valid: value => value === 1,
    message: 'must be exactly 1',
  }),
  field({
    key: 'eventId',
    required: true,
    valid: isNonEmptyString,
    message: 'must be a non-empty string',
  }),
  field({
    key: 'backend',
    required: true,
    valid: isNonEmptyString,
    message: 'must be a non-empty string',
  }),
  field({
    key: 'backendInstance',
    required: true,
    valid: isNonEmptyString,
    message: 'must be a non-empty string',
  }),
  field({
    key: 'sequence',
    required: true,
    valid: isUnsignedDecimal,
    message: 'must be an unsigned decimal integer string',
  }),
  field({
    key: 'occurredAt',
    required: true,
    valid: isRfc3339Timestamp,
    message: 'must be an RFC 3339 timestamp',
  }),
  field({
    key: 'op',
    required: true,
    valid: value => typeof value === 'string' && EVENT_OPS.has(value),
    message: 'must be a BRO-72 mirror operation',
  }),
  field({ key: 'subject', required: true, valid: isRecord, message: 'must be an object' }),
  field({
    key: 'edge',
    required: false,
    valid: isRecord,
    message: 'must be an object when present',
  }),
];

function validateAncestorArray(value: unknown, path: string): MirrorContractIssue[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((ancestor, index) =>
    validateObjectShape(ancestor, `${path}[${index}]`, ANCESTOR_FIELDS)
  );
}

function parentLineageIssues(item: Record<string, JsonValue>, path: string): MirrorContractIssue[] {
  const parentId = item.parentId;
  const ancestors = Array.isArray(item.ancestors) ? item.ancestors : [];
  if (parentId === null) {
    return ancestors.length === 0
      ? []
      : [{ path: childPath(path, 'ancestors'), message: 'must be empty when parentId is null' }];
  }
  if (typeof parentId !== 'string') return [];
  const first = ancestors[0];
  const firstId = isRecord(first) ? first.id : undefined;
  return firstId === parentId
    ? []
    : [
        {
          path: `${childPath(path, 'ancestors')}[0].id`,
          message: 'must be the immediate parent id',
        },
      ];
}

/** Validate the full-item subject branch, including the lineage invariant
 *  implied by `ancestors[0]` being the immediate parent. */
export function validateMirrorWorkItemV1(value: unknown, path = 'subject'): MirrorContractIssue[] {
  if (!isJsonValue(value)) {
    return [{ path, message: 'must be inside the closed JSON-value algebra' }];
  }
  const issues = validateObjectShape(value, path, WORK_ITEM_FIELDS);
  if (!isRecord(value)) return issues;
  return [
    ...issues,
    ...validateAncestorArray(value.ancestors, childPath(path, 'ancestors')),
    ...parentLineageIssues(value, path),
  ];
}

function validateTombstone(value: unknown, path: string): MirrorContractIssue[] {
  return validateObjectShape(value, path, TOMBSTONE_FIELDS);
}

function tombstoneLike(value: unknown): boolean {
  return isRecord(value) && Object.hasOwn(value, 'deleted');
}

function validateSubjectForOp(
  value: Record<string, JsonValue>,
  path: string
): MirrorContractIssue[] {
  const subject = value.subject;
  const subjectPath = childPath(path, 'subject');
  if (value.op === 'delete') {
    return tombstoneLike(subject)
      ? validateTombstone(subject, subjectPath)
      : validateMirrorWorkItemV1(subject, subjectPath);
  }
  if (tombstoneLike(subject)) {
    return [
      ...validateTombstone(subject, subjectPath),
      { path: subjectPath, message: 'must be a complete work item for a non-delete operation' },
    ];
  }
  return validateMirrorWorkItemV1(subject, subjectPath);
}

function validateEdgeForOp(value: Record<string, JsonValue>, path: string): MirrorContractIssue[] {
  const edgePath = childPath(path, 'edge');
  const dependency = typeof value.op === 'string' && DEPENDENCY_OPS.has(value.op);
  if (!Object.hasOwn(value, 'edge')) {
    return dependency ? [{ path: edgePath, message: 'is required for dependency operations' }] : [];
  }
  const shapeIssues = validateObjectShape(value.edge, edgePath, EDGE_FIELDS);
  return dependency
    ? shapeIssues
    : [
        ...shapeIssues,
        { path: edgePath, message: 'is only present on dep_add and dep_remove operations' },
      ];
}

/** Validate one canonical mirror event exactly against the v1 envelope.
 *  Empty output means valid. The function never inspects the backend and
 *  therefore cannot prove emitter uniqueness of `eventId`; it proves shape,
 *  operation/subject agreement, dependency-edge placement, decimal sequence
 *  syntax, timestamp shape, and immediate-parent lineage. */
export function validateMirrorEventV1(value: unknown, path = 'event'): MirrorContractIssue[] {
  if (!isJsonValue(value)) {
    return [{ path, message: 'must be inside the closed JSON-value algebra' }];
  }
  const issues = validateObjectShape(value, path, EVENT_FIELDS);
  if (!isRecord(value)) return issues;
  return [...issues, ...validateSubjectForOp(value, path), ...validateEdgeForOp(value, path)];
}

export function isMirrorEventV1(value: unknown): value is MirrorEventV1 {
  return validateMirrorEventV1(value).length === 0;
}

/** Contract violations are emitter defects, not mirror drift: fail loudly
 *  before any queue cursor can treat malformed work as represented. */
export function requireMirrorEventV1(value: unknown): MirrorEventV1 {
  const issues = validateMirrorEventV1(value);
  if (issues.length > 0) throw new MirrorContractError(issues);
  return value as MirrorEventV1;
}
