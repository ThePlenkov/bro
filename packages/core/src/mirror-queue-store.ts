/**
 * mirror-queue-store — the durable, atomic file boundary for BRO-72 queue
 * state. The pure coalescing and ordering rules live in mirror-queue.ts; this
 * module owns state-key addressing, validation of recovered bytes, atomic
 * replacement, and the inter-process read-modify-write lock. It performs no
 * tracker or network I/O.
 */
import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { withFileLock } from './filelock.ts';
import { canonicalJson, type JsonValue } from './hook-event.ts';
import { ioReadRegularFileTail, ioWritePrivateTextAtomic } from './io.ts';
import {
  isUnsignedDecimal,
  MIRROR_EVENT_OPS,
  mirrorContractChildPath,
  validateMirrorEventV1,
  type MirrorContractIssue,
} from './mirror-event.ts';
import {
  createMirrorQueueState,
  dueMirrorPendingEvents,
  enqueueMirrorEvent,
  markMirrorEventApplied,
  orderedMirrorPendingEvents,
  recordMirrorEventFailure,
  trackMirrorEventProjection,
  type MirrorEnqueueResult,
  type MirrorApplyResult,
  type MirrorFailureInput,
  type MirrorFailureResult,
  type MirrorQueueStateV1,
  type MirrorQueuedEventV1,
  type MirrorStateKeyV1,
} from './mirror-queue.ts';
import type { MirrorSelectionOptions } from './mirror-selection.ts';
import { comparePathBytes } from './tree-manifest.ts';

export const MIRROR_QUEUE_LOCK_WAIT_MS = 50;
export const MIRROR_QUEUE_STATE_MAX_BYTES = 16 * 1024 * 1024;

export class MirrorQueueStateError extends Error {
  readonly issues: MirrorContractIssue[];

  constructor(message: string, issues: MirrorContractIssue[] = []) {
    super(message);
    this.name = 'MirrorQueueStateError';
    this.issues = Object.freeze([...issues]) as MirrorContractIssue[];
  }
}

const OPS: ReadonlySet<string> = new Set(MIRROR_EVENT_OPS);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';

const isOptionalUnsignedDecimal = (value: unknown): value is string | undefined =>
  value === undefined || isUnsignedDecimal(value);

const isNonNegativeNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

function childPath(path: string, key: string): string {
  return mirrorContractChildPath(path, key);
}

function issue(path: string, message: string): MirrorContractIssue {
  return { path, message };
}

interface ShapeValidationInput {
  value: unknown;
  keys: readonly string[];
  path: string;
}

interface ObjectValidationInput {
  value: Record<string, unknown>;
  keys: readonly string[];
  path: string;
}

function unknownKeyIssues(input: ObjectValidationInput): MirrorContractIssue[] {
  const known = new Set(input.keys);
  return Object.keys(input.value)
    .filter(key => !known.has(key))
    .sort(comparePathBytes)
    .map(key => issue(childPath(input.path, key), 'is not part of the mirror queue state shape'));
}

function exactShapeIssues(input: ShapeValidationInput): MirrorContractIssue[] {
  if (!isRecord(input.value)) return [issue(input.path, 'must be an object')];
  return unknownKeyIssues({ value: input.value, keys: input.keys, path: input.path });
}

function requiredIssues(input: ObjectValidationInput): MirrorContractIssue[] {
  return input.keys
    .filter(key => !Object.hasOwn(input.value, key))
    .map(key => issue(childPath(input.path, key), 'is required'));
}

function validateProjectKey(value: unknown, path: string): MirrorContractIssue[] {
  const shape = exactShapeIssues({ value, keys: ['ownerType', 'owner', 'number'], path });
  if (!isRecord(value)) return shape;
  const ownerTypeValid = value.ownerType === 'org' || value.ownerType === 'user';
  return [
    ...shape,
    ...requiredIssues({ value, keys: ['ownerType', 'owner', 'number'], path }),
    ...(ownerTypeValid ? [] : [issue(childPath(path, 'ownerType'), 'must be org | user')]),
    ...(isNonEmptyString(value.owner)
      ? []
      : [issue(childPath(path, 'owner'), 'must be a non-empty string')]),
    ...(Number.isInteger(value.number) && (value.number as number) > 0
      ? []
      : [issue(childPath(path, 'number'), 'must be a positive integer project number')]),
  ];
}

/** Validate the exact durable-state key identity. `repository` shape is
 *  owner/repo because one mirror configuration has exactly one target. */
export function validateMirrorStateKeyV1(value: unknown, path = 'key'): MirrorContractIssue[] {
  const allowed = ['backend', 'backendInstance', 'apiUrl', 'repository', 'project'];
  const shape = exactShapeIssues({ value, keys: allowed, path });
  if (!isRecord(value)) return shape;
  const repository = value.repository;
  const repositoryParts = typeof repository === 'string' ? repository.split('/') : [];
  return [
    ...shape,
    ...requiredIssues({ value, keys: allowed, path }),
    ...(['backend', 'backendInstance', 'apiUrl'] as const).flatMap(key => {
      const fieldValue = Object.getOwnPropertyDescriptor(value, key)?.value;
      return isNonEmptyString(fieldValue)
        ? []
        : [issue(childPath(path, key), 'must be a non-empty string')];
    }),
    ...(repositoryParts.length === 2 && repositoryParts.every(isNonEmptyString)
      ? []
      : [issue(childPath(path, 'repository'), 'must be exactly owner/repo')]),
    ...(value.project === null
      ? []
      : validateProjectKey(value.project, childPath(path, 'project'))),
  ];
}

function validateDeadLetters(value: unknown, path: string): MirrorContractIssue[] {
  if (!Array.isArray(value)) return [issue(path, 'must be an array')];
  return value.flatMap((letter, index) => validateDeadLetter(letter, `${path}[${index}]`));
}

interface StateFieldRule {
  key: string;
  valid: (value: unknown) => boolean;
  message: string;
}

function sanitizedStatus(value: unknown): boolean {
  if (value === null) return true;
  if (!Number.isInteger(value)) return false;
  return [(value as number) >= 100, (value as number) <= 599].every(Boolean);
}

const DEAD_LETTER_KEYS = [
  'backendId',
  'operation',
  'sequence',
  'sanitizedHttpStatus',
  'code',
  'remediation',
];

const DEAD_LETTER_RULES: readonly StateFieldRule[] = [
  { key: 'backendId', valid: isNonEmptyString, message: 'must be a non-empty string' },
  {
    key: 'operation',
    valid: value => typeof value === 'string' && OPS.has(value),
    message: 'must be a BRO-72 mirror operation',
  },
  {
    key: 'sequence',
    valid: isUnsignedDecimal,
    message: 'must be an unsigned decimal integer string',
  },
  {
    key: 'sanitizedHttpStatus',
    valid: sanitizedStatus,
    message: 'must be null or an integer HTTP status',
  },
  { key: 'code', valid: isNonEmptyString, message: 'must be a non-empty string' },
  { key: 'remediation', valid: isNonEmptyString, message: 'must be a non-empty string' },
];

interface StateFieldValidationInput {
  value: Record<string, unknown>;
  rule: StateFieldRule;
  path: string;
}

function validateStateField(input: StateFieldValidationInput): MirrorContractIssue[] {
  return input.rule.valid(input.value[input.rule.key])
    ? []
    : [issue(childPath(input.path, input.rule.key), input.rule.message)];
}

function validateDeadLetter(value: unknown, path: string): MirrorContractIssue[] {
  const shape = exactShapeIssues({ value, keys: DEAD_LETTER_KEYS, path });
  if (!isRecord(value)) return shape;
  return [
    ...shape,
    ...requiredIssues({ value, keys: DEAD_LETTER_KEYS, path }),
    ...DEAD_LETTER_RULES.flatMap(rule => validateStateField({ value, rule, path })),
  ];
}

function validateQueuedEvent(value: unknown, path: string): MirrorContractIssue[] {
  const allowed = ['event', 'consecutiveFailures', 'nextAttemptAt', 'canceled'];
  const shape = exactShapeIssues({ value, keys: allowed, path });
  if (!isRecord(value)) return shape;
  return [
    ...shape,
    ...requiredIssues({ value, keys: ['event', 'consecutiveFailures'], path }),
    ...validateMirrorEventV1(value.event, childPath(path, 'event')),
    ...(Number.isInteger(value.consecutiveFailures) && (value.consecutiveFailures as number) >= 0
      ? []
      : [issue(childPath(path, 'consecutiveFailures'), 'must be a non-negative integer')]),
    ...(value.nextAttemptAt === undefined || isNonNegativeNumber(value.nextAttemptAt)
      ? []
      : [
          issue(
            childPath(path, 'nextAttemptAt'),
            'must be a non-negative epoch millisecond number'
          ),
        ]),
    ...(value.canceled === undefined || typeof value.canceled === 'boolean'
      ? []
      : [issue(childPath(path, 'canceled'), 'must be a boolean when present')]),
  ];
}

const ITEM_FIELD_RULES: readonly StateFieldRule[] = [
  { key: 'id', valid: isNonEmptyString, message: 'must be a non-empty string' },
  { key: 'tracked', valid: isBoolean, message: 'must be a boolean' },
  { key: 'deleted', valid: isBoolean, message: 'must be a boolean' },
  {
    key: 'appliedSequence',
    valid: isOptionalUnsignedDecimal,
    message: 'must be an unsigned decimal integer string',
  },
  {
    key: 'observedSequence',
    valid: isOptionalUnsignedDecimal,
    message: 'must be an unsigned decimal integer string',
  },
];

function validateItem(value: unknown, path: string): MirrorContractIssue[] {
  const allowed = [
    'id',
    'tracked',
    'deleted',
    'appliedSequence',
    'observedSequence',
    'pending',
    'deadLetters',
  ];
  const shape = exactShapeIssues({ value, keys: allowed, path });
  if (!isRecord(value)) return shape;
  const base = [
    ...shape,
    ...requiredIssues({
      value,
      keys: ['id', 'tracked', 'deleted', 'deadLetters'],
      path,
    }),
    ...ITEM_FIELD_RULES.flatMap(rule => validateStateField({ value, rule, path })),
    ...(value.pending === undefined
      ? []
      : validateQueuedEvent(value.pending, childPath(path, 'pending'))),
    ...validateDeadLetters(value.deadLetters, childPath(path, 'deadLetters')),
  ];
  return [...base, ...itemConsistencyIssues(value, path)];
}

function pendingEventRecord(value: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!isRecord(value.pending)) return undefined;
  return isRecord(value.pending.event) ? value.pending.event : undefined;
}

function pendingSubject(value: Record<string, unknown>): Record<string, unknown> | undefined {
  const event = pendingEventRecord(value);
  if (event === undefined) return undefined;
  return isRecord(event.subject) ? event.subject : undefined;
}

function itemConsistencyIssues(
  value: Record<string, unknown>,
  path: string
): MirrorContractIssue[] {
  const issues: MirrorContractIssue[] = [];
  if (value.tracked === true && value.deleted === true) {
    issues.push(issue(childPath(path, 'tracked'), 'must not be true after backend delete'));
  }
  const subject = pendingSubject(value);
  if (subject !== undefined && subject.id !== value.id) {
    issues.push(issue(childPath(path, 'pending'), 'must belong to the item id'));
  }
  return issues;
}

interface BackendIdentityValidationInput {
  item: unknown;
  key: unknown;
  path: string;
}

const BACKEND_IDENTITY_FIELDS = ['backend', 'backendInstance'] as const;

function backendIdentityIssues(input: BackendIdentityValidationInput): MirrorContractIssue[] {
  if (!isRecord(input.item) || !isRecord(input.key)) return [];
  const event = pendingEventRecord(input.item);
  if (event === undefined) return [];
  return BACKEND_IDENTITY_FIELDS.flatMap(field => {
    const actual = Object.getOwnPropertyDescriptor(event, field)?.value;
    const expected = Object.getOwnPropertyDescriptor(input.key, field)?.value;
    return actual === expected
      ? []
      : [issue(`${input.path}.pending.event.${field}`, 'must match the durable queue key')];
  });
}

function itemOrderingIssues(items: unknown[], path: string): MirrorContractIssue[] {
  return items.flatMap((item, index) => {
    if (index === 0) return [];
    const previous = items[index - 1];
    if (!isRecord(previous) || !isRecord(item)) return [];
    if (typeof previous.id !== 'string' || typeof item.id !== 'string') return [];
    const order = comparePathBytes(previous.id, item.id);
    if (order < 0) return [];
    const message =
      order === 0 ? 'must not duplicate another item id' : 'must be in UTF-8 byte order';
    return [issue(`${path}[${index}].id`, message)];
  });
}

interface ItemsValidationInput {
  value: Record<string, unknown>;
  path: string;
}

function validateItemsField(input: ItemsValidationInput): MirrorContractIssue[] {
  if (!Array.isArray(input.value.items)) {
    return [issue(childPath(input.path, 'items'), 'must be an array')];
  }
  const itemsPath = childPath(input.path, 'items');
  const itemIssues = input.value.items.flatMap((item, index) => {
    const itemPath = `${itemsPath}[${index}]`;
    return [
      ...validateItem(item, itemPath),
      ...backendIdentityIssues({ item, key: input.value.key, path: itemPath }),
    ];
  });
  return [...itemIssues, ...itemOrderingIssues(input.value.items, itemsPath)];
}

/** Validate recovered queue state before any transition trusts it. A corrupt
 *  or noncanonical state file fails loudly; recovery never guesses by dropping
 *  pending work or dead letters. */
export function validateMirrorQueueStateV1(value: unknown, path = 'state'): MirrorContractIssue[] {
  const allowed = ['stateVersion', 'key', 'cursor', 'items'];
  const shape = exactShapeIssues({ value, keys: allowed, path });
  if (!isRecord(value)) return shape;
  return [
    ...shape,
    ...requiredIssues({ value, keys: ['stateVersion', 'key', 'items'], path }),
    ...(value.stateVersion === 1
      ? []
      : [issue(childPath(path, 'stateVersion'), 'must be exactly 1')]),
    ...validateMirrorStateKeyV1(value.key, childPath(path, 'key')),
    ...(value.cursor === undefined || isUnsignedDecimal(value.cursor)
      ? []
      : [issue(childPath(path, 'cursor'), 'must be an unsigned decimal integer string')]),
    ...validateItemsField({ value, path }),
  ];
}

function keyCanonical(key: MirrorStateKeyV1): string {
  return canonicalJson(key as unknown as JsonValue);
}

/** State files live under bro's state area at `mirror/<sha256(key)>.json`.
 *  The filename is a digest of canonical key bytes, so backend instance and
 *  repository strings can never become path traversal or host-specific names. */
export function mirrorQueueStatePath(stateDir: string, key: MirrorStateKeyV1): string {
  const issues = validateMirrorStateKeyV1(key);
  if (issues.length > 0) throw new MirrorQueueStateError('invalid mirror state key', issues);
  const digest = createHash('sha256').update(keyCanonical(key), 'utf8').digest('hex');
  return join(stateDir, 'mirror', `${digest}.json`);
}

const UTF8_STATE = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

interface StateBytesInput {
  bytes: Buffer;
  path: string;
}

function decodeState(input: StateBytesInput): MirrorQueueStateV1 {
  let value: unknown;
  try {
    value = JSON.parse(UTF8_STATE.decode(input.bytes));
  } catch {
    throw new MirrorQueueStateError('mirror queue state is not valid JSON', [
      issue(input.path, 'must contain one JSON state object'),
    ]);
  }
  const issues = validateMirrorQueueStateV1(value);
  if (issues.length > 0) {
    throw new MirrorQueueStateError('mirror queue state failed validation', issues);
  }
  return value as MirrorQueueStateV1;
}

function serializeState(state: MirrorQueueStateV1): string {
  const issues = validateMirrorQueueStateV1(state);
  if (issues.length > 0) {
    throw new MirrorQueueStateError('mirror queue transition produced invalid state', issues);
  }
  const serialized = `${canonicalJson(state as unknown as JsonValue)}\n`;
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes > MIRROR_QUEUE_STATE_MAX_BYTES) {
    throw new MirrorQueueStateError(
      `mirror queue state exceeds the ${MIRROR_QUEUE_STATE_MAX_BYTES}-byte durable-state bound`
    );
  }
  return serialized;
}

interface Mutation<T> {
  state: MirrorQueueStateV1;
  value: T;
}

export interface FileMirrorEventQueueOptions {
  path: string;
  key: MirrorStateKeyV1;
  selection?: MirrorSelectionOptions;
  /** Defaults to 50ms so observe-side enqueue cannot wait behind a drain for
   *  longer than the 100ms mirror.sink budget in ordinary operation. */
  lockWaitMs?: number;
  now?: () => number;
}

/** Durable queue facade used by the observe hook and later by the drain. Each
 *  mutation is a locked read-modify-write whose only publication is a private
 *  atomic replacement; a process kill therefore leaves either the old valid
 *  checkpoint or the new valid checkpoint, never a torn queue. */
export class FileMirrorEventQueue {
  readonly path: string;
  readonly key: MirrorStateKeyV1;
  private readonly selection: MirrorSelectionOptions;
  private readonly lockWaitMs: number;
  private readonly now: () => number;

  constructor(options: FileMirrorEventQueueOptions) {
    const issues = validateMirrorStateKeyV1(options.key);
    if (issues.length > 0) throw new MirrorQueueStateError('invalid mirror state key', issues);
    if (!isAbsolute(options.path)) {
      throw new MirrorQueueStateError('mirror queue state path must be absolute');
    }
    this.path = options.path;
    this.key = structuredClone(options.key);
    this.selection = { ...options.selection };
    this.lockWaitMs = options.lockWaitMs ?? MIRROR_QUEUE_LOCK_WAIT_MS;
    this.now = options.now ?? Date.now;
  }

  private emptyState(): MirrorQueueStateV1 {
    return createMirrorQueueState(structuredClone(this.key));
  }

  private readOpenedState(): MirrorQueueStateV1 {
    const opened = ioReadRegularFileTail(this.path, MIRROR_QUEUE_STATE_MAX_BYTES + 1);
    if (opened.size > MIRROR_QUEUE_STATE_MAX_BYTES) {
      throw new MirrorQueueStateError(
        `mirror queue state exceeds the ${MIRROR_QUEUE_STATE_MAX_BYTES}-byte durable-state bound`
      );
    }
    const state = decodeState({ bytes: opened.bytes, path: this.path });
    if (keyCanonical(state.key) !== keyCanonical(this.key)) {
      throw new MirrorQueueStateError('mirror queue state key does not match its addressed key');
    }
    return state;
  }

  private readUnlocked(): MirrorQueueStateV1 {
    try {
      return this.readOpenedState();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return this.emptyState();
      throw error;
    }
  }

  readState(): MirrorQueueStateV1 {
    return this.readUnlocked();
  }

  private mutate<T>(operation: (state: MirrorQueueStateV1) => Mutation<T>): T {
    return withFileLock(
      `${this.path}.lock`,
      () => {
        const outcome = operation(this.readUnlocked());
        ioWritePrivateTextAtomic({ path: this.path, content: serializeState(outcome.state) });
        return outcome.value;
      },
      { waitMs: this.lockWaitMs, label: 'mirror event queue lock' }
    );
  }

  enqueue(event: unknown): MirrorEnqueueResult {
    return this.mutate(state => {
      const result = enqueueMirrorEvent(state, event, this.selection);
      return { state: result.state, value: result };
    });
  }

  markApplied(event: unknown): MirrorApplyResult {
    return this.mutate(state => {
      const result = markMirrorEventApplied(state, event);
      return { state: result.state, value: result };
    });
  }

  trackProjection(event: unknown): void {
    this.mutate(state => ({ state: trackMirrorEventProjection(state, event), value: undefined }));
  }

  recordFailure(event: unknown, failure: MirrorFailureInput): MirrorFailureResult {
    return this.mutate(state => {
      const result = recordMirrorEventFailure(state, event, failure, this.now());
      return { state: result.state, value: result };
    });
  }

  pendingEvents(): MirrorQueuedEventV1[] {
    return orderedMirrorPendingEvents(this.readUnlocked());
  }

  dueEvents(nowMs = this.now()): MirrorQueuedEventV1[] {
    return dueMirrorPendingEvents(this.readUnlocked(), nowMs);
  }
}
