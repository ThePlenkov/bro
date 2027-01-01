/**
 * mirror-github-state — durable projection facts for BRO-72's GitHub mirror.
 * The event queue owns source ordering, retry epochs, and dead letters; this
 * state owns the remote identity mapping plus the newest desired hierarchy and
 * dependency facts needed to converge relationships exactly after a crash.
 */
import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { withFileLock } from './filelock.ts';
import { canonicalJson, type JsonValue } from './hook-event.ts';
import { ioReadRegularFileTail, ioWritePrivateTextAtomic } from './io.ts';
import { isUnsignedDecimal, type MirrorContractIssue } from './mirror-event.ts';
import type { MirrorStateKeyV1 } from './mirror-queue.ts';
import { validateMirrorStateKeyV1 } from './mirror-queue-store.ts';
import { comparePathBytes } from './tree-manifest.ts';

export const MIRROR_GITHUB_PROJECTION_STATE_VERSION = 1;
export const MIRROR_GITHUB_PROJECTION_STATE_MAX_BYTES = 16 * 1024 * 1024;
export const MIRROR_GITHUB_PROJECTION_LOCK_WAIT_MS = 1_000;

export interface MirrorGitHubProjectedItemV1 {
  backendId: string;
  /** GitHub's numeric issue database id, required by sub-issue/dependency writes. */
  issueId?: number;
  issueNumber?: number;
  /** GitHub's opaque GraphQL node id. */
  nodeId?: string;
  projectItemId?: string;
  /** Backend id of the nearest selected ancestor, or explicit null for root. */
  desiredParentId?: string | null;
  /** Selected direct hard blockers, in UTF-8 byte order. */
  desiredBlockedBy: string[];
  /** Direct hard blockers known to be outside the mirrored set. */
  omittedBlockedBy: string[];
  lastSuccessSequence?: string;
  /** Last Project status written or verified for this projected item. */
  projectStatus?: string;
}

export interface MirrorGitHubOmissionV1 {
  backendId: string;
  kind: 'blocked-by';
  targetId: string;
  sequence: string;
}

export interface MirrorGitHubLastErrorV1 {
  backendId: string;
  sequence: string;
  operationClass: 'object' | 'sub-issue' | 'blocked-by' | 'project' | 'recovery';
  stage: string;
  sanitizedHttpStatus: number | null;
  code: string;
}

export interface MirrorGitHubProjectionStateV1 {
  stateVersion: 1;
  key: MirrorStateKeyV1;
  /** UTF-8 byte order by backendId. */
  items: MirrorGitHubProjectedItemV1[];
  /** UTF-8 byte order by backendId then targetId. */
  omissions: MirrorGitHubOmissionV1[];
  lastError?: MirrorGitHubLastErrorV1;
}

export interface MirrorProjectionMutation<T> {
  state: MirrorGitHubProjectionStateV1;
  value: T;
}

export interface MirrorGitHubProjectionStore {
  readState(): MirrorGitHubProjectionStateV1;
  mutate<T>(operation: (state: MirrorGitHubProjectionStateV1) => MirrorProjectionMutation<T>): T;
}

export class MirrorGitHubProjectionStateError extends Error {
  readonly issues: MirrorContractIssue[];

  constructor(message: string, issues: MirrorContractIssue[] = []) {
    super(message);
    this.name = 'MirrorGitHubProjectionStateError';
    this.issues = Object.freeze([...issues]) as MirrorContractIssue[];
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(item => typeof item === 'string');

interface ValidationInput {
  value: unknown;
  path: string;
}

interface KeyValidationInput extends ValidationInput {
  keys: readonly string[];
}

interface FieldValidationInput extends ValidationInput {
  key: string;
}

interface IssueInput {
  path: string;
  message: string;
}

function issue(input: IssueInput): MirrorContractIssue {
  return { path: input.path, message: input.message };
}

function exactKeys(input: KeyValidationInput): MirrorContractIssue[] {
  if (!isRecord(input.value)) return [issue({ path: input.path, message: 'must be an object' })];
  const allowed = new Set(input.keys);
  return Object.keys(input.value)
    .filter(key => !allowed.has(key))
    .sort(comparePathBytes)
    .map(key =>
      issue({ path: `${input.path}.${key}`, message: 'is not part of the projection state shape' })
    );
}

function requiredKeys(
  input: KeyValidationInput & { value: Record<string, unknown> }
): MirrorContractIssue[] {
  return input.keys
    .filter(key => !Object.hasOwn(input.value, key))
    .map(key => issue({ path: `${input.path}.${key}`, message: 'is required' }));
}

function optionalPositiveInteger(
  input: FieldValidationInput & { value: Record<string, unknown> }
): MirrorContractIssue[] {
  const field = Object.getOwnPropertyDescriptor(input.value, input.key)?.value;
  if (field === undefined || isPositiveInteger(field)) return [];
  return [
    issue({
      path: `${input.path}.${input.key}`,
      message: 'must be a positive integer when present',
    }),
  ];
}

function optionalNonEmptyString(
  input: FieldValidationInput & { value: Record<string, unknown> }
): MirrorContractIssue[] {
  const field = Object.getOwnPropertyDescriptor(input.value, input.key)?.value;
  if (field === undefined || isNonEmptyString(field)) return [];
  return [
    issue({
      path: `${input.path}.${input.key}`,
      message: 'must be a non-empty string when present',
    }),
  ];
}

function optionalSequence(
  input: FieldValidationInput & { value: Record<string, unknown> }
): MirrorContractIssue[] {
  const field = Object.getOwnPropertyDescriptor(input.value, input.key)?.value;
  if (field === undefined || isUnsignedDecimal(field)) return [];
  return [
    issue({
      path: `${input.path}.${input.key}`,
      message: 'must be an unsigned decimal integer string',
    }),
  ];
}

function sortedUniqueStrings(values: string[]): boolean {
  return values.every((value, index) => {
    if (!isNonEmptyString(value)) return false;
    return index === 0 || comparePathBytes(values[index - 1] ?? '', value) < 0;
  });
}

function validateStringSet(input: ValidationInput): MirrorContractIssue[] {
  if (!isStringArray(input.value))
    return [issue({ path: input.path, message: 'must be a string array' })];
  if (sortedUniqueStrings(input.value)) return [];
  return [issue({ path: input.path, message: 'must be unique in UTF-8 byte order' })];
}

function validateDesiredParent(value: unknown): boolean {
  return value === null || isNonEmptyString(value);
}

function validateProjectedItemScalars(input: {
  value: Record<string, unknown>;
  path: string;
}): MirrorContractIssue[] {
  const parent = validateDesiredParent(input.value.desiredParentId);
  return [
    ...(isNonEmptyString(input.value.backendId)
      ? []
      : [issue({ path: `${input.path}.backendId`, message: 'must be a non-empty string' })]),
    ...optionalPositiveInteger({ value: input.value, key: 'issueId', path: input.path }),
    ...optionalPositiveInteger({ value: input.value, key: 'issueNumber', path: input.path }),
    ...optionalNonEmptyString({ value: input.value, key: 'nodeId', path: input.path }),
    ...optionalNonEmptyString({ value: input.value, key: 'projectItemId', path: input.path }),
    ...(input.value.desiredParentId === undefined || parent
      ? []
      : [
          issue({
            path: `${input.path}.desiredParentId`,
            message: 'must be null or a non-empty string',
          }),
        ]),
    ...optionalSequence({ value: input.value, key: 'lastSuccessSequence', path: input.path }),
    ...optionalNonEmptyString({ value: input.value, key: 'projectStatus', path: input.path }),
  ];
}

function validateProjectedItemRelationships(input: {
  value: Record<string, unknown>;
  path: string;
}): MirrorContractIssue[] {
  return [
    ...validateStringSet({
      value: input.value.desiredBlockedBy,
      path: `${input.path}.desiredBlockedBy`,
    }),
    ...validateStringSet({
      value: input.value.omittedBlockedBy,
      path: `${input.path}.omittedBlockedBy`,
    }),
  ];
}

function projectedItemKeys(): string[] {
  return [
    'backendId',
    'issueId',
    'issueNumber',
    'nodeId',
    'projectItemId',
    'desiredParentId',
    'desiredBlockedBy',
    'omittedBlockedBy',
    'lastSuccessSequence',
    'projectStatus',
  ];
}

function validateProjectedItem(input: ValidationInput): MirrorContractIssue[] {
  const keys = projectedItemKeys();
  if (!isRecord(input.value)) return exactKeys({ ...input, keys });
  return [
    ...exactKeys({ value: input.value, keys, path: input.path }),
    ...requiredKeys({
      value: input.value,
      keys: ['backendId', 'desiredBlockedBy', 'omittedBlockedBy'],
      path: input.path,
    }),
    ...validateProjectedItemScalars({ value: input.value, path: input.path }),
    ...validateProjectedItemRelationships({ value: input.value, path: input.path }),
  ];
}

function backendIdOf(value: unknown): string | undefined {
  if (!isRecord(value) || !isNonEmptyString(value.backendId)) return undefined;
  return value.backendId;
}

function itemOrderViolation(input: {
  previous: unknown;
  current: unknown;
}): 'duplicate' | 'order' | undefined {
  const previous = backendIdOf(input.previous);
  const current = backendIdOf(input.current);
  if (previous === undefined || current === undefined) return undefined;
  const order = comparePathBytes(previous, current);
  if (order === 0) return 'duplicate';
  if (order > 0) return 'order';
  return undefined;
}

function itemOrderingIssues(input: { items: unknown[]; path: string }): MirrorContractIssue[] {
  return input.items.flatMap((item, index) => {
    if (index === 0) return [];
    const violation = itemOrderViolation({ previous: input.items[index - 1], current: item });
    if (violation === undefined) return [];
    return [
      issue({
        path: `${input.path}[${index}].backendId`,
        message:
          violation === 'duplicate'
            ? 'must not duplicate another backend id'
            : 'must be in UTF-8 byte order',
      }),
    ];
  });
}

function validateOmission(input: ValidationInput): MirrorContractIssue[] {
  const keys = ['backendId', 'kind', 'targetId', 'sequence'];
  if (!isRecord(input.value)) return exactKeys({ ...input, keys });
  return [
    ...exactKeys({ value: input.value, keys, path: input.path }),
    ...requiredKeys({ value: input.value, keys, path: input.path }),
    ...(isNonEmptyString(input.value.backendId)
      ? []
      : [issue({ path: `${input.path}.backendId`, message: 'must be a non-empty string' })]),
    ...(input.value.kind === 'blocked-by'
      ? []
      : [issue({ path: `${input.path}.kind`, message: 'must be blocked-by' })]),
    ...(isNonEmptyString(input.value.targetId)
      ? []
      : [issue({ path: `${input.path}.targetId`, message: 'must be a non-empty string' })]),
    ...(isUnsignedDecimal(input.value.sequence)
      ? []
      : [
          issue({
            path: `${input.path}.sequence`,
            message: 'must be an unsigned decimal integer string',
          }),
        ]),
  ];
}

function omissionKey(value: unknown): { backendId: string; targetId: string } | undefined {
  if (!isRecord(value)) return undefined;
  if (!isNonEmptyString(value.backendId) || !isNonEmptyString(value.targetId)) return undefined;
  return { backendId: value.backendId, targetId: value.targetId };
}

function omissionOrderViolation(input: { previous: unknown; current: unknown }): boolean {
  const previous = omissionKey(input.previous);
  const current = omissionKey(input.current);
  if (previous === undefined || current === undefined) return false;
  const ownerOrder = comparePathBytes(previous.backendId, current.backendId);
  if (ownerOrder > 0) return true;
  if (ownerOrder < 0) return false;
  return comparePathBytes(previous.targetId, current.targetId) >= 0;
}

function omissionOrderingIssues(input: { items: unknown[]; path: string }): MirrorContractIssue[] {
  return input.items.flatMap((item, index) => {
    if (index === 0) return [];
    const invalid = omissionOrderViolation({ previous: input.items[index - 1], current: item });
    return invalid
      ? [issue({ path: `${input.path}[${index}]`, message: 'must be unique in UTF-8 byte order' })]
      : [];
  });
}

function validHttpStatus(value: unknown): boolean {
  if (value === null) return true;
  if (typeof value !== 'number' || !Number.isInteger(value)) return false;
  return [value >= 100, value <= 599].every(Boolean);
}

function validOperationClass(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    ['object', 'sub-issue', 'blocked-by', 'project', 'recovery'].includes(value)
  );
}

interface LastErrorRule {
  key: keyof MirrorGitHubLastErrorV1;
  valid: (value: unknown) => boolean;
  message: string;
}

const LAST_ERROR_RULES: readonly LastErrorRule[] = [
  { key: 'backendId', valid: isNonEmptyString, message: 'must be a non-empty string' },
  {
    key: 'sequence',
    valid: isUnsignedDecimal,
    message: 'must be an unsigned decimal integer string',
  },
  {
    key: 'operationClass',
    valid: validOperationClass,
    message: 'must be a projection operation class',
  },
  { key: 'stage', valid: isNonEmptyString, message: 'must be non-empty' },
  {
    key: 'sanitizedHttpStatus',
    valid: validHttpStatus,
    message: 'must be null or an integer HTTP status',
  },
  { key: 'code', valid: isNonEmptyString, message: 'must be non-empty' },
];

function validateLastErrorFields(input: {
  value: Record<string, unknown>;
  path: string;
}): MirrorContractIssue[] {
  return LAST_ERROR_RULES.flatMap(rule => {
    const field = Object.getOwnPropertyDescriptor(input.value, rule.key)?.value;
    return rule.valid(field)
      ? []
      : [issue({ path: `${input.path}.${rule.key}`, message: rule.message })];
  });
}

function validateLastError(input: ValidationInput): MirrorContractIssue[] {
  const keys = ['backendId', 'sequence', 'operationClass', 'stage', 'sanitizedHttpStatus', 'code'];
  if (!isRecord(input.value)) return exactKeys({ ...input, keys });
  return [
    ...exactKeys({ value: input.value, keys, path: input.path }),
    ...requiredKeys({ value: input.value, keys, path: input.path }),
    ...validateLastErrorFields({ value: input.value, path: input.path }),
  ];
}

/** Validate recovered projection bytes before trusting remote ids. Exact
 *  ordering is part of the shape so atomic state files remain deterministic
 *  and merge/review diffs stay byte-stable. */
export function validateMirrorGitHubProjectionStateV1(
  value: unknown,
  path = 'state'
): MirrorContractIssue[] {
  const keys = ['stateVersion', 'key', 'items', 'omissions', 'lastError'];
  if (!isRecord(value)) return exactKeys({ value, keys, path });
  const items = Array.isArray(value.items) ? value.items : [];
  const omissions = Array.isArray(value.omissions) ? value.omissions : [];
  return [
    ...exactKeys({ value, keys, path }),
    ...requiredKeys({ value, keys: ['stateVersion', 'key', 'items', 'omissions'], path }),
    ...(value.stateVersion === 1
      ? []
      : [issue({ path: `${path}.stateVersion`, message: 'must be exactly 1' })]),
    ...validateMirrorStateKeyV1(value.key, `${path}.key`),
    ...(Array.isArray(value.items)
      ? items.flatMap((item, index) =>
          validateProjectedItem({ value: item, path: `${path}.items[${index}]` })
        )
      : [issue({ path: `${path}.items`, message: 'must be an array' })]),
    ...itemOrderingIssues({ items, path: `${path}.items` }),
    ...(Array.isArray(value.omissions)
      ? omissions.flatMap((item, index) =>
          validateOmission({ value: item, path: `${path}.omissions[${index}]` })
        )
      : [issue({ path: `${path}.omissions`, message: 'must be an array' })]),
    ...omissionOrderingIssues({ items: omissions, path: `${path}.omissions` }),
    ...(value.lastError === undefined
      ? []
      : validateLastError({ value: value.lastError, path: `${path}.lastError` })),
  ];
}

export function createMirrorGitHubProjectionState(
  key: MirrorStateKeyV1
): MirrorGitHubProjectionStateV1 {
  return { stateVersion: 1, key: structuredClone(key), items: [], omissions: [] };
}

function keyCanonical(key: MirrorStateKeyV1): string {
  return canonicalJson(key as unknown as JsonValue);
}

/** Projection state uses the same state-key digest as the queue but a
 *  distinct filename, because queue transitions and post-network projection
 *  facts cannot be written in one filesystem transaction. Recovery by marker
 *  is the specified reconciliation mechanism for that intentional split. */
export function mirrorGitHubProjectionStatePath(stateDir: string, key: MirrorStateKeyV1): string {
  const issues = validateMirrorStateKeyV1(key);
  if (issues.length > 0)
    throw new MirrorGitHubProjectionStateError('invalid mirror state key', issues);
  const digest = createHash('sha256').update(keyCanonical(key), 'utf8').digest('hex');
  return join(stateDir, 'mirror', `${digest}.projection.json`);
}

function serializeState(state: MirrorGitHubProjectionStateV1): string {
  const issues = validateMirrorGitHubProjectionStateV1(state);
  if (issues.length > 0) {
    throw new MirrorGitHubProjectionStateError(
      'mirror projection transition produced invalid state',
      issues
    );
  }
  const serialized = `${canonicalJson(state as unknown as JsonValue)}\n`;
  if (Buffer.byteLength(serialized, 'utf8') > MIRROR_GITHUB_PROJECTION_STATE_MAX_BYTES) {
    throw new MirrorGitHubProjectionStateError('mirror projection state exceeds its durable bound');
  }
  return serialized;
}

const UTF8_STATE = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function decodeState(bytes: Buffer, path: string): MirrorGitHubProjectionStateV1 {
  let value: unknown;
  try {
    value = JSON.parse(UTF8_STATE.decode(bytes));
  } catch {
    throw new MirrorGitHubProjectionStateError('mirror projection state is not valid JSON', [
      issue({ path, message: 'must contain one JSON state object' }),
    ]);
  }
  const issues = validateMirrorGitHubProjectionStateV1(value);
  if (issues.length > 0) {
    throw new MirrorGitHubProjectionStateError('mirror projection state failed validation', issues);
  }
  return value as MirrorGitHubProjectionStateV1;
}

function isProjectionStateValue(value: unknown): value is MirrorGitHubProjectionStateV1 {
  return isRecord(value) && value.stateVersion === 1;
}

/** In-memory store for hermetic projection tests and for embedders that own
 *  their own transactional state boundary. Production file persistence is
 *  provided by FileMirrorGitHubProjectionStore below. */
export class MemoryMirrorGitHubProjectionStore implements MirrorGitHubProjectionStore {
  private state: MirrorGitHubProjectionStateV1;

  constructor(key: MirrorStateKeyV1 | MirrorGitHubProjectionStateV1) {
    if (isProjectionStateValue(key)) {
      const issues = validateMirrorGitHubProjectionStateV1(key);
      if (issues.length > 0) {
        throw new MirrorGitHubProjectionStateError('invalid initial projection state', issues);
      }
      this.state = structuredClone(key);
      return;
    }
    const keyIssues = validateMirrorStateKeyV1(key);
    if (keyIssues.length > 0) {
      throw new MirrorGitHubProjectionStateError('invalid mirror state key', keyIssues);
    }
    this.state = createMirrorGitHubProjectionState(key);
  }

  readState(): MirrorGitHubProjectionStateV1 {
    return structuredClone(this.state);
  }

  mutate<T>(operation: (state: MirrorGitHubProjectionStateV1) => MirrorProjectionMutation<T>): T {
    const outcome = operation(structuredClone(this.state));
    const issues = validateMirrorGitHubProjectionStateV1(outcome.state);
    if (issues.length > 0) {
      throw new MirrorGitHubProjectionStateError('invalid in-memory projection transition', issues);
    }
    this.state = structuredClone(outcome.state);
    return outcome.value;
  }
}

export interface FileMirrorGitHubProjectionStoreOptions {
  path: string;
  key: MirrorStateKeyV1;
  lockWaitMs?: number;
}

/** Atomic file-backed projection store. Every mutation is a locked canonical
 *  read-modify-write and publication is private atomic replacement, matching
 *  the queue store's crash contract while keeping network I/O outside the lock. */
export class FileMirrorGitHubProjectionStore implements MirrorGitHubProjectionStore {
  readonly path: string;
  readonly key: MirrorStateKeyV1;
  private readonly lockWaitMs: number;

  constructor(options: FileMirrorGitHubProjectionStoreOptions) {
    const issues = validateMirrorStateKeyV1(options.key);
    if (issues.length > 0) {
      throw new MirrorGitHubProjectionStateError('invalid mirror state key', issues);
    }
    if (!isAbsolute(options.path)) {
      throw new MirrorGitHubProjectionStateError('mirror projection state path must be absolute');
    }
    this.path = options.path;
    this.key = structuredClone(options.key);
    this.lockWaitMs = options.lockWaitMs ?? MIRROR_GITHUB_PROJECTION_LOCK_WAIT_MS;
  }

  private emptyState(): MirrorGitHubProjectionStateV1 {
    return createMirrorGitHubProjectionState(structuredClone(this.key));
  }

  private keyMatches(state: MirrorGitHubProjectionStateV1): boolean {
    return keyCanonical(state.key) === keyCanonical(this.key);
  }

  private readUnlocked(): MirrorGitHubProjectionStateV1 {
    try {
      const opened = ioReadRegularFileTail(this.path, MIRROR_GITHUB_PROJECTION_STATE_MAX_BYTES + 1);
      if (opened.size > MIRROR_GITHUB_PROJECTION_STATE_MAX_BYTES) {
        throw new MirrorGitHubProjectionStateError(
          'mirror projection state exceeds its durable bound'
        );
      }
      const state = decodeState(opened.bytes, this.path);
      if (!this.keyMatches(state)) {
        throw new MirrorGitHubProjectionStateError(
          'mirror projection state key does not match its addressed key'
        );
      }
      return state;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return this.emptyState();
      throw error;
    }
  }

  readState(): MirrorGitHubProjectionStateV1 {
    return this.readUnlocked();
  }

  mutate<T>(operation: (state: MirrorGitHubProjectionStateV1) => MirrorProjectionMutation<T>): T {
    return withFileLock(
      `${this.path}.lock`,
      () => {
        const outcome = operation(this.readUnlocked());
        ioWritePrivateTextAtomic({ path: this.path, content: serializeState(outcome.state) });
        return outcome.value;
      },
      { waitMs: this.lockWaitMs, label: 'mirror projection state lock' }
    );
  }
}

export function mirrorProjectionItem(
  state: MirrorGitHubProjectionStateV1,
  backendId: string
): MirrorGitHubProjectedItemV1 | undefined {
  return state.items.find(item => item.backendId === backendId);
}

/** Insert or replace one item while preserving the durable UTF-8 byte-order
 *  invariant. The input state is mutated because callers invoke this inside a
 *  store mutation transaction. */
export function upsertMirrorProjectionItem(
  state: MirrorGitHubProjectionStateV1,
  backendId: string
): MirrorGitHubProjectedItemV1 {
  const existing = mirrorProjectionItem(state, backendId);
  if (existing !== undefined) return existing;
  const item: MirrorGitHubProjectedItemV1 = {
    backendId,
    desiredBlockedBy: [],
    omittedBlockedBy: [],
  };
  state.items.push(item);
  state.items.sort((left, right) => comparePathBytes(left.backendId, right.backendId));
  return item;
}

/** Replace the omission rows owned by one backend item. Omissions are state,
 *  not silent success: a dependency outside the mirrored set remains visible
 *  until a newer backend observation changes it. */
export function replaceMirrorProjectionOmissions(
  state: MirrorGitHubProjectionStateV1,
  backendId: string,
  targetIds: readonly string[],
  sequence: string
): void {
  state.omissions = state.omissions.filter(omission => omission.backendId !== backendId);
  for (const targetId of [...targetIds].sort(comparePathBytes)) {
    state.omissions.push({ backendId, kind: 'blocked-by', targetId, sequence });
  }
  state.omissions.sort((left, right) => {
    const owner = comparePathBytes(left.backendId, right.backendId);
    return owner !== 0 ? owner : comparePathBytes(left.targetId, right.targetId);
  });
}
