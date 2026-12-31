/**
 * work-envelope — BRO-71's backend-neutral machine result envelope.
 *
 * Implementations return the small ImplResult union. The facade owning a
 * slot is the only layer allowed to add provenance and latency or to fan a
 * query out across implementations. Validation here is envelope validation
 * only: payload item typing belongs to the facade contract and is checked
 * by TypeScript at implementation compile time (BRO-63), never re-invented
 * as runtime resolution.
 */
import { comparePathBytes } from './tree-manifest.ts';

/** Opaque work identifier. Facades never parse structure out of it. */
export type ID = string;

export type ActorKind = 'agent' | 'human' | 'system';

export interface Actor {
  kind: ActorKind;
  id: ID;
  host?: string;
  session?: string;
}

export interface Provenance {
  implementation: string;
  backend: string;
  latencyMs: number;
}

export interface Failure {
  code: string;
  message: string;
  retryable: boolean;
}

export type CommandResult<T> =
  | { status: 'ok'; value: T; provenance: Provenance }
  | { status: 'error'; error: Failure; provenance: Provenance };

export interface QuerySource<T> {
  provenance: Provenance;
  status: 'ok' | 'empty' | 'error' | 'timeout';
  items: T[];
  error?: Failure;
  nextCursor?: string;
}

export interface QueryResult<T> {
  sources: QuerySource<T>[];
  incomplete: boolean;
}

/** Per-source follow-up cursors keyed by implementation id (BRO-71). */
export type QueryCursors = Record<string, string>;

export type ImplResult<T> = { status: 'ok'; value: T } | { status: 'error'; error: Failure };

/** Type-level union-to-intersection conversion used to compose one
 *  operation-specific call signature per facade operation. Keeping this
 *  helper type-only costs nothing at runtime and prevents a broad union
 *  result overload from weakening the per-operation result contract. */
export type UnionToIntersection<Union> = (
  Union extends unknown
    ? (value: Union) => void
    : never
) extends (value: infer Intersection) => void
  ? Intersection
  : never;

export interface WorkEnvelopeIssue {
  path: string;
  message: string;
}

export type WorkEnvelopeItemValidator = (value: unknown, path: string) => WorkEnvelopeIssue[];

const ACTOR_KINDS: ReadonlySet<string> = new Set(['agent', 'human', 'system']);
const QUERY_STATUSES: ReadonlySet<string> = new Set(['ok', 'empty', 'error', 'timeout']);
const INCOMPLETE_SOURCE_STATUSES: ReadonlySet<string> = new Set(['error', 'timeout']);
const BASE_FAILURE_CODES: ReadonlySet<string> = new Set([
  'not_found',
  'invalid',
  'conflict',
  'unsupported',
  'unavailable',
  'timeout',
]);

const RESULT_PAYLOAD_KEYS: ReadonlyMap<string, readonly string[]> = new Map([
  ['ok', ['value']],
  ['error', ['error']],
]);

const OBJECT_PROTOTYPES = new Set<object | null>([Object.prototype, null]);

/** Envelope rows are wire data, not behavior-bearing class instances. */
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  OBJECT_PROTOTYPES.has(Object.getPrototypeOf(value));

const hasOwn = (row: Record<string, unknown>, key: string): boolean => Object.hasOwn(row, key);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const isFiniteNonNegative = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

function issue(path: string, message: string): WorkEnvelopeIssue {
  return { path, message };
}

function childPath(path: string, key: string): string {
  return path === '' ? key : `${path}.${key}`;
}

/** BRO-71 identifiers are opaque, so the only structural rule is presence:
 *  an empty string cannot name a work object, while every non-empty string
 *  is carried without interpreting backend syntax. */
export function isWorkId(value: unknown): value is ID {
  return isNonEmptyString(value);
}

/** BRO-71's failure-code vocabulary shape: one exact base code, or a dotted
 *  refinement/extension with no empty segment. The validator cannot know
 *  facade or backend namespaces, so ownership semantics stop at that shape. */
export function isFailureCode(value: unknown): value is string {
  if (!isNonEmptyString(value)) return false;
  if (BASE_FAILURE_CODES.has(value)) return true;
  const segments = value.split('.');
  return segments.length > 1 && segments.every(segment => segment.length > 0);
}

function unknownKeyIssues(
  row: Record<string, unknown>,
  allowed: readonly string[],
  path: string
): WorkEnvelopeIssue[] {
  const known = new Set(allowed);
  return Object.keys(row)
    .filter(key => !known.has(key))
    .sort(comparePathBytes)
    .map(key => issue(childPath(path, key), 'is not part of the BRO-71 envelope shape'));
}

function requiredStringIssues(value: unknown, path: string): WorkEnvelopeIssue[] {
  return isNonEmptyString(value) ? [] : [issue(path, 'must be a non-empty string identifier')];
}

function optionalStringIssues(value: unknown, path: string): WorkEnvelopeIssue[] {
  return value === undefined || typeof value === 'string'
    ? []
    : [issue(path, 'must be a string when present')];
}

/** Validate the actor identity every mutating operation carries. */
export function validateActor(value: unknown, path = 'actor'): WorkEnvelopeIssue[] {
  if (!isObject(value)) return [issue(path, 'must be an object')];
  const kindIssue = ACTOR_KINDS.has(value.kind as string)
    ? []
    : [issue(childPath(path, 'kind'), 'must be exactly "agent" | "human" | "system"')];
  return [
    ...unknownKeyIssues(value, ['kind', 'id', 'host', 'session'], path),
    ...kindIssue,
    ...(isWorkId(value.id) ? [] : [issue(childPath(path, 'id'), 'must be a non-empty opaque id')]),
    ...optionalStringIssues(value.host, childPath(path, 'host')),
    ...optionalStringIssues(value.session, childPath(path, 'session')),
  ];
}

/** Validate implementation/backend identity plus measured latency. */
export function validateProvenance(value: unknown, path = 'provenance'): WorkEnvelopeIssue[] {
  if (!isObject(value)) return [issue(path, 'must be an object')];
  return [
    ...unknownKeyIssues(value, ['implementation', 'backend', 'latencyMs'], path),
    ...requiredStringIssues(value.implementation, childPath(path, 'implementation')),
    ...requiredStringIssues(value.backend, childPath(path, 'backend')),
    ...(isFiniteNonNegative(value.latencyMs)
      ? []
      : [issue(childPath(path, 'latencyMs'), 'must be a finite non-negative millisecond count')]),
  ];
}

/** Validate the common failure shape. Codes stay opaque here: BRO-71 fixes
 *  the base vocabulary and permits facade/backend refinements without giving
 *  this layer authority over backend namespaces. */
export function validateFailure(value: unknown, path = 'error'): WorkEnvelopeIssue[] {
  if (!isObject(value)) return [issue(path, 'must be an object')];
  return [
    ...unknownKeyIssues(value, ['code', 'message', 'retryable'], path),
    ...(isFailureCode(value.code)
      ? []
      : [
          issue(
            childPath(path, 'code'),
            'must be a BRO-71 base code or dotted refinement/backend extension'
          ),
        ]),
    ...(typeof value.message === 'string'
      ? []
      : [issue(childPath(path, 'message'), 'must be a string')]),
    ...(typeof value.retryable === 'boolean'
      ? []
      : [issue(childPath(path, 'retryable'), 'must be a boolean')]),
  ];
}

function resultBranchIssues(
  value: Record<string, unknown>,
  path: string,
  validateValue: WorkEnvelopeItemValidator | undefined
): WorkEnvelopeIssue[] {
  if (value.status !== 'ok' && value.status !== 'error') {
    return [issue(childPath(path, 'status'), 'must be exactly "ok" | "error"')];
  }
  const payloadKey = value.status === 'ok' ? 'value' : 'error';
  const payloadPath = childPath(path, payloadKey);
  if (!hasOwn(value, payloadKey)) {
    return [issue(payloadPath, `must be present on a ${String(value.status)} result`)];
  }
  if (payloadKey === 'error') return validateFailure(value.error, payloadPath);
  return validateValue === undefined ? [] : validateValue(value.value, payloadPath);
}

function resultPayloadKeys(status: unknown): readonly string[] {
  if (typeof status !== 'string') return ['value', 'error'];
  return RESULT_PAYLOAD_KEYS.get(status) ?? ['value', 'error'];
}

function validateResultShape(
  value: unknown,
  path: string,
  validateValue: WorkEnvelopeItemValidator | undefined,
  provenanceRequired: boolean
): WorkEnvelopeIssue[] {
  if (!isObject(value)) return [issue(path, 'must be an object')];
  const payloadKeys = resultPayloadKeys(value.status);
  const keys = provenanceRequired
    ? ['status', ...payloadKeys, 'provenance']
    : ['status', ...payloadKeys];
  const provenanceIssues = provenanceRequired
    ? validateProvenance(value.provenance, childPath(path, 'provenance'))
    : [];
  return [
    ...unknownKeyIssues(value, keys, path),
    ...resultBranchIssues(value, path, validateValue),
    ...provenanceIssues,
  ];
}

/** Validate a facade-level command envelope, including its mandatory
 *  provenance. The optional validator checks only the operation payload. */
export function validateCommandResult(
  value: unknown,
  validateValue?: WorkEnvelopeItemValidator,
  path = 'result'
): WorkEnvelopeIssue[] {
  return validateResultShape(value, path, validateValue, true);
}

/** Validate an implementation-boundary result. Unlike CommandResult it must
 *  not carry provenance — adding implementation identity and latency is the
 *  facade's job, so a provenance key here is an unknown-key defect. */
export function validateImplResult(
  value: unknown,
  validateValue?: WorkEnvelopeItemValidator,
  path = 'result'
): WorkEnvelopeIssue[] {
  return validateResultShape(value, path, validateValue, false);
}

function sparseArrayIssues(value: readonly unknown[], path: string): WorkEnvelopeIssue[] {
  const issues: WorkEnvelopeIssue[] = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) {
      issues.push(issue(`${path}[${index}]`, 'must not be a sparse array hole'));
    }
  }
  return issues;
}

/** Validate one tagged query source. Empty, error, and timeout are distinct
 *  statuses; validation intentionally does not collapse them into presence
 *  or absence of items. Sparse arrays are malformed input rather than valid
 *  arrays whose holes can bypass item validation. */
export function validateQuerySource(
  value: unknown,
  validateItem?: WorkEnvelopeItemValidator,
  path = 'source'
): WorkEnvelopeIssue[] {
  if (!isObject(value)) return [issue(path, 'must be an object')];
  const itemIssues = Array.isArray(value.items)
    ? [
        ...sparseArrayIssues(value.items, childPath(path, 'items')),
        ...value.items.flatMap((item, index) =>
          validateItem === undefined
            ? []
            : validateItem(item, `${childPath(path, 'items')}[${index}]`)
        ),
      ]
    : [issue(childPath(path, 'items'), 'must be an array')];
  return [
    ...unknownKeyIssues(value, ['provenance', 'status', 'items', 'error', 'nextCursor'], path),
    ...validateProvenance(value.provenance, childPath(path, 'provenance')),
    ...(QUERY_STATUSES.has(value.status as string)
      ? []
      : [issue(childPath(path, 'status'), 'must be exactly "ok" | "empty" | "error" | "timeout"')]),
    ...itemIssues,
    ...(value.error === undefined ? [] : validateFailure(value.error, childPath(path, 'error'))),
    ...optionalStringIssues(value.nextCursor, childPath(path, 'nextCursor')),
  ];
}

function isIncompleteSource(source: unknown): boolean {
  if (!isObject(source)) return false;
  if (source.nextCursor !== undefined) return true;
  return typeof source.status === 'string' && INCOMPLETE_SOURCE_STATUSES.has(source.status);
}

function incompleteConsistencyIssues(
  value: Record<string, unknown>,
  path: string
): WorkEnvelopeIssue[] {
  if (value.incomplete !== false || !Array.isArray(value.sources)) return [];
  return value.sources.some(isIncompleteSource)
    ? [
        issue(
          childPath(path, 'incomplete'),
          'must be true when any source is error, timeout, or partial'
        ),
      ]
    : [];
}

/** Validate the tagged-union query envelope. Per-source ordering is already
 *  fan-out order; this function never reorders, merges, deduplicates, or
 *  ranks records across sources. It also enforces the envelope-level
 *  completeness invariant BRO-71 can decide locally: error/timeout sources
 *  always make the result incomplete, and a follow-up cursor is the machine
 *  visible proof of a partial page. */
export function validateQueryResult(
  value: unknown,
  validateItem?: WorkEnvelopeItemValidator,
  path = 'result'
): WorkEnvelopeIssue[] {
  if (!isObject(value)) return [issue(path, 'must be an object')];
  const sourceIssues = Array.isArray(value.sources)
    ? [
        ...sparseArrayIssues(value.sources, childPath(path, 'sources')),
        ...value.sources.flatMap((source, index) =>
          validateQuerySource(source, validateItem, `${childPath(path, 'sources')}[${index}]`)
        ),
      ]
    : [issue(childPath(path, 'sources'), 'must be an array')];
  return [
    ...unknownKeyIssues(value, ['sources', 'incomplete'], path),
    ...sourceIssues,
    ...(typeof value.incomplete === 'boolean'
      ? []
      : [issue(childPath(path, 'incomplete'), 'must be a boolean')]),
    ...incompleteConsistencyIssues(value, path),
  ];
}
