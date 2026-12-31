/**
 * priority-table — BRO-68's deterministic static attention priority v1.
 *
 * Rows are setup data. Canonicalization validates them, detects overlapping
 * equal-specificity ambiguity, sorts them by UTF-8 byte order, and freezes a
 * `bro-68.priorityTable` projection suitable for `bro.lock`. Runtime
 * resolution reads those locked rows only: no config evaluation, no clock,
 * no plugin order dependence, and no tie is ever decided by input order.
 */
import { createHash } from 'node:crypto';
import { SetupResolutionError } from './setup-error.ts';
import { comparePathBytes } from './tree-manifest.ts';
import { wellFormedString } from './well-formed.ts';

export const STATIC_PRIORITY_PROJECTION_KEY = 'bro-68.priorityTable';
export const STATIC_PRIORITY_TABLE_SCHEMA = 'bro-68.priorityTable.v1';
export const STATIC_PRIORITY_WILDCARD = '*';
export const ADVISORY_SEVERITIES = Object.freeze(['info', 'warn', 'urgent'] as const);

export type AdvisorySeverity = (typeof ADVISORY_SEVERITIES)[number];
export type StaticPrioritySeverityKey = AdvisorySeverity | typeof STATIC_PRIORITY_WILDCARD;

export interface StaticPriorityRow {
  eventType: string;
  pluginId: string;
  severity: StaticPrioritySeverityKey;
  /** lower rank is shown first inside one specificity class. */
  rank: number;
  /** optional advisory truncation cap defined by this row. */
  maxAdvisory?: number;
}

export interface StaticPriorityTableProjection {
  schema: typeof STATIC_PRIORITY_TABLE_SCHEMA;
  rows: StaticPriorityRow[];
  /** sha256 of the canonical schema+rows serialization. */
  tableHash: string;
}

export interface StaticPriorityIssue {
  path: string;
  message: string;
}

export interface StaticPriorityConflict {
  left: StaticPriorityRow;
  right: StaticPriorityRow;
  specificity: number;
}

export class StaticPriorityTableError extends SetupResolutionError {
  readonly code: 'decide.priority_invalid' | 'decide.priority_conflict';
  readonly issues: readonly StaticPriorityIssue[];
  readonly conflict?: StaticPriorityConflict;

  constructor(
    code: StaticPriorityTableError['code'],
    message: string,
    details: { issues?: StaticPriorityIssue[]; conflict?: StaticPriorityConflict } = {}
  ) {
    super({
      code,
      severity: 'error',
      message,
      details: {
        ...(details.issues === undefined ? {} : { issues: details.issues }),
        ...(details.conflict === undefined ? {} : { conflict: details.conflict }),
      },
    });
    this.name = 'StaticPriorityTableError';
    this.code = code;
    this.issues = Object.freeze([...(details.issues ?? [])]) as StaticPriorityIssue[];
    if (details.conflict !== undefined) this.conflict = details.conflict;
  }
}

export interface AttentionPriorityCandidate {
  messageId: string;
  pluginId: string;
  severity: AdvisorySeverity;
  /** catalog-law classification projected as a boolean by the hook bus. */
  blocking: boolean;
}

export interface StaticPriorityResolution<T extends AttentionPriorityCandidate> {
  /** blocking first in emission order, then the surviving advisory order. */
  shown: T[];
  /** advisory overflow in the order in which candidates lost. */
  suppressed: T[];
  /** the cap applied to the advisory list, when one matched. */
  maxAdvisory?: number;
}

const ROW_KEYS = ['eventType', 'maxAdvisory', 'pluginId', 'rank', 'severity'] as const;
const PROJECTION_KEYS = new Set(['rows', 'schema', 'tableHash']);
const SEVERITY_KEYS = new Set<string>([STATIC_PRIORITY_WILDCARD, ...ADVISORY_SEVERITIES]);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function issue(input: StaticPriorityIssue): StaticPriorityIssue {
  return { path: input.path, message: input.message };
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && wellFormedString(value);
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function unknownKeyIssues(row: Record<string, unknown>, path: string): StaticPriorityIssue[] {
  const known = new Set<string>(ROW_KEYS);
  return Object.keys(row)
    .filter(key => !known.has(key))
    .sort(comparePathBytes)
    .map(key => issue({ path: `${path}.${key}`, message: 'is not a static priority row field' }));
}

interface ScalarRule {
  key: 'eventType' | 'pluginId' | 'severity' | 'rank' | 'maxAdvisory';
  optional?: boolean;
  message: string;
  ok: (value: unknown) => boolean;
}

const SCALAR_RULES: readonly ScalarRule[] = [
  {
    key: 'eventType',
    message: 'must be a non-empty event type or *',
    ok: nonEmptyString,
  },
  {
    key: 'pluginId',
    message: 'must be a non-empty plugin id or *',
    ok: nonEmptyString,
  },
  {
    key: 'severity',
    message: 'must be info | warn | urgent | *',
    ok: value => typeof value === 'string' && SEVERITY_KEYS.has(value),
  },
  {
    key: 'rank',
    message: 'must be an integer; lower is shown first',
    ok: value => typeof value === 'number' && Number.isInteger(value),
  },
  {
    key: 'maxAdvisory',
    optional: true,
    message: 'must be a non-negative integer cap',
    ok: nonNegativeInteger,
  },
];

function validateScalarRules(row: Record<string, unknown>, path: string): StaticPriorityIssue[] {
  return SCALAR_RULES.filter(rule => {
    const value = row[rule.key];
    return value === undefined ? rule.optional !== true : !rule.ok(value);
  }).map(rule => issue({ path: `${path}.${rule.key}`, message: rule.message }));
}

function validateRow(value: unknown, index: number): StaticPriorityIssue[] {
  const path = `[${index}]`;
  if (!isObject(value)) return [issue({ path, message: 'priority row must be an object' })];
  return [...unknownKeyIssues(value, path), ...validateScalarRules(value, path)];
}

/** Shape validation only. Empty means every row is individually well-formed;
 *  canonicalization additionally performs cross-row conflict detection. */
function sparseRowIssues(rows: readonly unknown[]): StaticPriorityIssue[] {
  for (let index = 0; index < rows.length; index += 1) {
    if (!(index in rows)) {
      return [issue({ path: `[${index}]`, message: 'priority row must be present, not a hole' })];
    }
  }
  return [];
}

export function validateStaticPriorityRows(value: unknown): StaticPriorityIssue[] {
  if (!Array.isArray(value)) {
    return [issue({ path: '', message: 'priority table must be an array of rows' })];
  }
  const sparse = sparseRowIssues(value);
  if (sparse.length > 0) return sparse;
  return value.flatMap((row, index) => validateRow(row, index));
}

function specificity(row: StaticPriorityRow): number {
  return [row.eventType, row.pluginId, row.severity].filter(
    part => part !== STATIC_PRIORITY_WILDCARD
  ).length;
}

function rowCopy(row: StaticPriorityRow): StaticPriorityRow {
  return {
    eventType: row.eventType,
    ...(row.maxAdvisory === undefined ? {} : { maxAdvisory: row.maxAdvisory }),
    pluginId: row.pluginId,
    rank: row.rank,
    severity: row.severity,
  };
}

function compareNumbers(input: { left: number; right: number }): number {
  return input.left === input.right ? 0 : input.left < input.right ? -1 : 1;
}

function comparePriorityText(left: string, right: string): number {
  const bytes = comparePathBytes(left, right);
  if (bytes !== 0) return bytes;
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function compareRowKeys(left: StaticPriorityRow, right: StaticPriorityRow): number {
  const textOrder: readonly (readonly [string, string])[] = [
    [left.eventType, right.eventType],
    [left.pluginId, right.pluginId],
    [left.severity, right.severity],
  ];
  for (const [leftKey, rightKey] of textOrder) {
    const compared = comparePriorityText(leftKey, rightKey);
    if (compared !== 0) return compared;
  }
  const rank = compareNumbers({ left: left.rank, right: right.rank });
  if (rank !== 0) return rank;
  return compareNumbers({ left: left.maxAdvisory ?? -1, right: right.maxAdvisory ?? -1 });
}

function priorityKeyOverlaps(left: string, right: string): boolean {
  return left === STATIC_PRIORITY_WILDCARD || right === STATIC_PRIORITY_WILDCARD || left === right;
}

function rowsOverlap(left: StaticPriorityRow, right: StaticPriorityRow): boolean {
  return [
    [left.eventType, right.eventType],
    [left.pluginId, right.pluginId],
    [left.severity, right.severity],
  ].every(([a, b]) => priorityKeyOverlaps(a, b));
}

/** Find the first ambiguity in canonical row order. Equal-specificity rows
 *  whose key spaces overlap would make one candidate match two rows with no
 *  specificity winner; setup rejects that instead of flipping a runtime coin. */
export function findStaticPriorityConflict(
  rows: readonly StaticPriorityRow[]
): StaticPriorityConflict | null {
  const sorted = [...rows].sort(compareRowKeys);
  for (const [leftIndex, left] of sorted.entries()) {
    for (const right of sorted.slice(leftIndex + 1)) {
      if (specificity(left) === specificity(right) && rowsOverlap(left, right)) {
        return { left, right, specificity: specificity(left) };
      }
    }
  }
  return null;
}

function invalidTable(issues: StaticPriorityIssue[]): never {
  throw new StaticPriorityTableError(
    'decide.priority_invalid',
    `static priority table is invalid: ${issues[0]?.path ?? ''} ${issues[0]?.message ?? ''}`.trim(),
    { issues }
  );
}

/** Validate and canonicalize rows. The output row order is total and based
 *  on UTF-8 bytes plus numeric fields; input order is never semantic. */
export function canonicalizeStaticPriorityRows(value: unknown): StaticPriorityRow[] {
  const issues = validateStaticPriorityRows(value);
  if (issues.length > 0) invalidTable(issues);
  const rows = (value as StaticPriorityRow[]).map(rowCopy).sort(compareRowKeys);
  const conflict = findStaticPriorityConflict(rows);
  if (conflict !== null) {
    throw new StaticPriorityTableError(
      'decide.priority_conflict',
      'static priority rows overlap with equal specificity',
      { conflict }
    );
  }
  return Object.freeze(rows.map(row => Object.freeze(row))) as StaticPriorityRow[];
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`;
  if (isObject(value)) {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => comparePathBytes(left, right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

function projectionCanonicalJson(input: {
  schema: string;
  rows: readonly StaticPriorityRow[];
}): string {
  return canonicalJson({ schema: input.schema, rows: input.rows });
}

/** Resolve setup input into the exact lockfile projection owned by BRO-68. */
export function createStaticPriorityProjection(value: unknown): StaticPriorityTableProjection {
  const rows = canonicalizeStaticPriorityRows(value);
  const canonical = projectionCanonicalJson({ schema: STATIC_PRIORITY_TABLE_SCHEMA, rows });
  return Object.freeze({
    schema: STATIC_PRIORITY_TABLE_SCHEMA,
    rows,
    tableHash: createHash('sha256').update(canonical, 'utf8').digest('hex'),
  });
}

function sha256Hex(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.length === 64 &&
    [...value].every(ch => '0123456789abcdef'.includes(ch))
  );
}

function canonicalRowCopies(rows: readonly StaticPriorityRow[]): StaticPriorityRow[] {
  return rows.map(rowCopy).sort(compareRowKeys);
}

function canonicalizationIssues(rows: readonly StaticPriorityRow[]): StaticPriorityIssue[] {
  if (findStaticPriorityConflict(rows) !== null) {
    return [issue({ path: 'rows', message: 'contains a decide.priority_conflict ambiguity' })];
  }
  const canonical = canonicalRowCopies(rows);
  const inCanonicalOrder = rows.every(
    (row, index) => compareRowKeys(row, canonical.at(index) ?? row) === 0
  );
  return inCanonicalOrder
    ? []
    : [issue({ path: 'rows', message: 'must be in canonical UTF-8 byte order' })];
}

/** Validate a locked projection, including canonical row order, conflict
 *  freedom, and the hash over the canonical schema+rows serialization. */
export function verifyStaticPriorityProjection(value: unknown): StaticPriorityIssue[] {
  if (!isObject(value))
    return [issue({ path: '', message: 'priority projection must be an object' })];
  const issues: StaticPriorityIssue[] = Object.keys(value)
    .filter(key => !PROJECTION_KEYS.has(key))
    .sort(comparePathBytes)
    .map(key => issue({ path: key, message: 'is not a static priority projection field' }));
  if (value.schema !== STATIC_PRIORITY_TABLE_SCHEMA) {
    issues.push(issue({ path: 'schema', message: `must be ${STATIC_PRIORITY_TABLE_SCHEMA}` }));
  }
  if (!sha256Hex(value.tableHash))
    issues.push(issue({ path: 'tableHash', message: 'must be sha256 hex' }));
  issues.push(
    ...validateStaticPriorityRows(value.rows).map(row => ({ ...row, path: `rows${row.path}` }))
  );
  if (issues.length > 0) return issues;
  const rows = value.rows as StaticPriorityRow[];
  const orderIssues = canonicalizationIssues(rows);
  if (orderIssues.length > 0) return orderIssues;
  const canonical = projectionCanonicalJson({
    schema: STATIC_PRIORITY_TABLE_SCHEMA,
    rows: canonicalRowCopies(rows),
  });
  const actual = createHash('sha256').update(canonical, 'utf8').digest('hex');
  return actual === value.tableHash
    ? []
    : [issue({ path: 'tableHash', message: 'does not match schema + rows' })];
}

/** Validate a lockfile projection as a setup-time child-spec output. Throws
 *  the BRO-68 setup diagnostic (`decide.priority_conflict` where applicable)
 *  instead of returning a partial truth value. */
function validatableProjectionRows(value: unknown): StaticPriorityRow[] | undefined {
  if (!isObject(value)) return undefined;
  if (!Array.isArray(value.rows)) return undefined;
  if (validateStaticPriorityRows(value.rows).length > 0) return undefined;
  return value.rows as StaticPriorityRow[];
}

export function parseStaticPriorityProjection(value: unknown): StaticPriorityTableProjection {
  const rows = validatableProjectionRows(value);
  if (rows !== undefined) {
    const conflict = findStaticPriorityConflict(rows);
    if (conflict !== null) {
      throw new StaticPriorityTableError(
        'decide.priority_conflict',
        'static priority rows overlap with equal specificity',
        { conflict }
      );
    }
  }
  const issues = verifyStaticPriorityProjection(value);
  if (issues.length > 0) invalidTable(issues);
  const projection = value as StaticPriorityTableProjection;
  return Object.freeze({
    schema: projection.schema,
    rows: Object.freeze(projection.rows.map(row => Object.freeze(rowCopy(row)))),
    tableHash: projection.tableHash,
  }) as StaticPriorityTableProjection;
}

/** Choose this setup run's static priority output: a valid inherited table
 *  carries forward unchanged, absence means the empty zero-plugin table, and
 *  malformed or ambiguous input fails through the canonical parser. */
export function staticPriorityProjectionOutput(projections: Record<string, unknown>): unknown {
  const projection = Object.getOwnPropertyDescriptor(
    projections,
    STATIC_PRIORITY_PROJECTION_KEY
  )?.value;
  if (projection === undefined) return createStaticPriorityProjection([]);
  return parseStaticPriorityProjection(projection);
}

interface PriorityMatch {
  row: StaticPriorityRow;
  eventType: string;
  candidate: AttentionPriorityCandidate;
}

function keyMatches(input: { key: string; actual: string }): boolean {
  if (input.key === STATIC_PRIORITY_WILDCARD) return true;
  return input.key === input.actual;
}

function rowMatches(input: PriorityMatch): boolean {
  const pairs = [
    { key: input.row.eventType, actual: input.eventType },
    { key: input.row.pluginId, actual: input.candidate.pluginId },
    { key: input.row.severity, actual: input.candidate.severity },
  ];
  return pairs.every(pair => keyMatches(pair));
}

function compareRowPrecedence(left: StaticPriorityRow, right: StaticPriorityRow): number {
  const specific = compareNumbers({ left: specificity(right), right: specificity(left) });
  if (specific !== 0) return specific;
  const rank = compareNumbers({ left: left.rank, right: right.rank });
  return rank !== 0 ? rank : compareRowKeys(left, right);
}

function bestMatchingRow(input: {
  rows: readonly StaticPriorityRow[];
  eventType: string;
  candidate: AttentionPriorityCandidate;
}): StaticPriorityRow | undefined {
  return input.rows
    .filter(row => rowMatches({ row, eventType: input.eventType, candidate: input.candidate }))
    .sort(compareRowPrecedence)[0];
}

interface DecoratedCandidate<T extends AttentionPriorityCandidate> {
  candidate: T;
  emissionIndex: number;
  specificity: number;
  rank: number;
}

function decorateCandidate<T extends AttentionPriorityCandidate>(input: {
  rows: readonly StaticPriorityRow[];
  eventType: string;
  candidate: T;
  emissionIndex: number;
}): DecoratedCandidate<T> {
  const row = bestMatchingRow({
    rows: input.rows,
    eventType: input.eventType,
    candidate: input.candidate,
  });
  return {
    candidate: input.candidate,
    emissionIndex: input.emissionIndex,
    specificity: row === undefined ? -1 : specificity(row),
    rank: row?.rank ?? Number.MAX_SAFE_INTEGER,
  };
}

function compareDecorated<T extends AttentionPriorityCandidate>(
  left: DecoratedCandidate<T>,
  right: DecoratedCandidate<T>
): number {
  const specific = compareNumbers({ left: right.specificity, right: left.specificity });
  if (specific !== 0) return specific;
  const rank = compareNumbers({ left: left.rank, right: right.rank });
  if (rank !== 0) return rank;
  const plugin = comparePriorityText(left.candidate.pluginId, right.candidate.pluginId);
  if (plugin !== 0) return plugin;
  const severity = comparePriorityText(left.candidate.severity, right.candidate.severity);
  if (severity !== 0) return severity;
  const message = comparePriorityText(left.candidate.messageId, right.candidate.messageId);
  return message !== 0
    ? message
    : compareNumbers({ left: left.emissionIndex, right: right.emissionIndex });
}

function matchingCapRow<T extends AttentionPriorityCandidate>(input: {
  rows: readonly StaticPriorityRow[];
  eventType: string;
  candidates: readonly T[];
}): StaticPriorityRow | undefined {
  const matches = input.rows.filter(
    row =>
      row.maxAdvisory !== undefined &&
      input.candidates.some(candidate => rowMatches({ row, eventType: input.eventType, candidate }))
  );
  return matches.sort(compareRowPrecedence)[0];
}

/** Resolve one hook event. Blocking candidates are partitioned before any
 *  cap arithmetic, so they can never be suppressed or counted. Advisory
 *  ordering is the spec algebra: specificity, rank, then byte-order
 *  (pluginId, severity, messageId), with emission index only for identical
 *  message keys. The spec defines one event-level truncation integer but is
 *  silent about combining plugin/severity-scoped caps; v1 deterministically
 *  uses the strongest cap-bearing row matched by any advisory candidate. */
export function resolveStaticPriority<T extends AttentionPriorityCandidate>(input: {
  table: readonly StaticPriorityRow[];
  eventType: string;
  candidates: readonly T[];
}): StaticPriorityResolution<T> {
  const blocking = input.candidates.filter(candidate => candidate.blocking);
  const advisory = input.candidates
    .filter(candidate => candidate.blocking === false)
    .map((candidate, emissionIndex) =>
      decorateCandidate({
        rows: input.table,
        eventType: input.eventType,
        candidate,
        emissionIndex,
      })
    )
    .sort(compareDecorated)
    .map(row => row.candidate);
  const cap = matchingCapRow({
    rows: input.table,
    eventType: input.eventType,
    candidates: advisory,
  })?.maxAdvisory;
  const shownAdvisory = cap === undefined ? advisory : advisory.slice(0, cap);
  const suppressed = cap === undefined ? [] : advisory.slice(cap);
  return {
    shown: [...blocking, ...shownAdvisory],
    suppressed,
    ...(cap === undefined ? {} : { maxAdvisory: cap }),
  };
}
