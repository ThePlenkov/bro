/**
 * bd-backend-coordinate — BRO-71 coordination commands backed by small
 * backend-private documents beneath the resolved .beads store. Facade semantics
 * (fencing tokens, terminal gates, CAS revisions, expiry) are enforced here
 * rather than being left as backend administration conventions. Gate, lease,
 * and state records are file-backed, so human/timer gate and claim/state
 * coordination also work before the issue database is initialized. Derived
 * task gates still query the locked task store when they are checked.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type {
  CoordinateCommandImplementation,
  CoordinateCommandInput,
  CoordinateCommandImplResult,
  Gate,
  GateKind,
  Lease,
  MergeLease,
} from './coordinate-facade.ts';
import type { Actor, ImplResult } from './work-envelope.ts';
import {
  appendAudit,
  compareUtf8,
  captureBackend,
  idempotent,
  jsonBytes,
  jsonData,
  lockedBackendMutation,
  need,
  newBackendId,
  objectValue,
  ok,
  property,
  readBackendStorageText,
  stableJson,
  stringValue,
  throwBackend,
  type BdBackendContext,
  writeBackendStorageText,
} from './bd-backend-store.ts';
import { scanBdTasks } from './bd-backend-task.ts';

const GATE_PREFIX = 'bro.facade.coordinate.gate.';
const LEASE_PREFIX = 'bro.facade.coordinate.lease.';
const MERGE_PREFIX = 'bro.facade.coordinate.merge.';
const STATE_DIRECTORY = 'bro-facade/state';
const GATE_DIRECTORY = 'bro-facade/gates';
const LEASE_DIRECTORY = 'bro-facade/leases';
const MAX_STATE_BYTES = 65_536;
const RFC3339_SECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/;
const RFC3339_FRACTION = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+(?:Z|[+-]\d{2}:\d{2})$/;
const GATE_KINDS = new Set<GateKind>(['human', 'timer', 'task']);

interface StoredLease extends Lease {
  released?: boolean;
  reclaimEvidence?: string;
}

interface StoredState {
  dimension: string;
  key: string;
  value: unknown;
  revision: string;
}

interface CoordinateAuditInput {
  op: string;
  objectKind: 'gate' | 'lease' | 'merge_slot' | 'state';
  objectId: string;
  actor: Actor;
  before: unknown;
  after: unknown;
  reason?: string;
}

function auditCoordinate(ctx: BdBackendContext, input: CoordinateAuditInput): void {
  need(
    appendAudit(ctx, {
      action: `coordinate.${input.op}`,
      objectKind: input.objectKind,
      objectId: input.objectId,
      actor: input.actor,
      before: input.before,
      after: input.after,
      reason: input.reason,
    })
  );
}

function nowMs(ctx: BdBackendContext): number {
  return ctx.now().getTime();
}

function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}

function requirePositiveTtl(ttlMs: number): void {
  if (!Number.isFinite(ttlMs))
    throwBackend({ code: 'invalid', message: 'lease ttlMs must be positive' });
  if (ttlMs <= 0) throwBackend({ code: 'invalid', message: 'lease ttlMs must be positive' });
}

function terminal(status: Gate['status']): boolean {
  return status !== 'pending';
}

function exactKeys(target: Record<string, unknown>, expected: string[]): boolean {
  const keys = Object.keys(target).sort(compareUtf8);
  return keys.length === expected.length && keys.every((key, index) => key === expected.at(index));
}

function validRfc3339(value: string): boolean {
  if (!RFC3339_SECONDS.test(value) && !RFC3339_FRACTION.test(value)) return false;
  return Number.isFinite(Date.parse(value));
}

function validTimerTarget(target: Record<string, unknown>): boolean {
  if (!exactKeys(target, ['notBefore'])) return false;
  const notBefore = target.notBefore;
  return typeof notBefore === 'string' && validRfc3339(notBefore);
}

function validTaskTarget(target: Record<string, unknown>): boolean {
  if (!exactKeys(target, ['taskId'])) return false;
  return typeof target.taskId === 'string' && target.taskId !== '';
}

function validGateTarget(kind: GateKind, target: Record<string, unknown>): boolean {
  const validators = new Map<GateKind, (row: Record<string, unknown>) => boolean>([
    ['human', row => exactKeys(row, [])],
    ['timer', validTimerTarget],
    ['task', validTaskTarget],
  ]);
  return validators.get(kind)?.(target) ?? false;
}

function stringProperties(row: Record<string, unknown>, names: readonly string[]): boolean {
  return names.every(name => typeof property(row, name) === 'string');
}

function validActorShape(value: unknown): boolean {
  const owner = objectValue(value);
  return owner !== undefined && stringProperties(owner, ['kind', 'id']);
}

function parseBackendDocument<T>(
  text: string,
  label: string,
  valid: (value: unknown) => value is T
): T {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throwBackend({
      code: 'unavailable',
      message: `${label} row is malformed backend JSON: ${detail}`,
    });
  }
  if (!valid(value)) {
    throwBackend({ code: 'unavailable', message: `${label} row is malformed backend JSON` });
  }
  return value;
}

function gateFileName(id: string): string {
  const digest = createHash('sha256').update(`${GATE_PREFIX}\0${id}`, 'utf8').digest('hex');
  return `${digest}.json`;
}

const GATE_STATUSES = new Set(['pending', 'satisfied', 'failed', 'cancelled']);

function validGateShape(row: Record<string, unknown>, id: string): boolean {
  const target = property(row, 'target');
  const validators = [
    () => row.id === id,
    () => GATE_KINDS.has(row.kind as GateKind),
    () => typeof row.createdAt === 'string',
    () => GATE_STATUSES.has(String(row.status)),
    () => objectValue(target) !== undefined,
    () =>
      objectValue(target) !== undefined &&
      validGateTarget(row.kind as GateKind, objectValue(target) as Record<string, unknown>),
  ];
  return validators.every(valid => valid());
}

function isStoredGate(value: unknown, id: string): value is Gate {
  const row = objectValue(value);
  return row !== undefined && validGateShape(row, id);
}

function parseGate(text: string, id: string): Gate {
  return parseBackendDocument(text, 'gate', value => isStoredGate(value, id));
}

function readGate(ctx: BdBackendContext, id: string): Gate {
  const text = readBackendStorageText(ctx, {
    directory: GATE_DIRECTORY,
    fileName: gateFileName(id),
  });
  const gate = text === undefined ? undefined : parseGate(text, id);
  if (gate === undefined) throwBackend({ code: 'not_found', message: 'gate was not found' });
  return gate;
}

function writeGate(ctx: BdBackendContext, gate: Gate): void {
  writeBackendStorageText(ctx, {
    directory: GATE_DIRECTORY,
    fileName: gateFileName(gate.id),
    content: stableJson(gate),
  });
}

function createGateNow(
  ctx: BdBackendContext,
  input: Extract<CoordinateCommandInput, { op: 'gate.create' }>
): Gate {
  if (!GATE_KINDS.has(input.kind)) {
    throwBackend({
      code: 'unsupported',
      message: 'gate kind is not provided by this bd backend',
    });
  }
  if (!validGateTarget(input.kind, input.target)) {
    throwBackend({
      code: 'invalid',
      message: 'target does not match the fixed shape for this gate kind',
    });
  }
  const gate: Gate = {
    id: newBackendId('gate'),
    kind: input.kind,
    target: input.target,
    status: 'pending',
    createdAt: ctx.now().toISOString(),
  };
  writeGate(ctx, gate);
  auditCoordinate(ctx, {
    op: 'gate.create',
    objectKind: 'gate',
    objectId: gate.id,
    actor: input.actor,
    before: undefined,
    after: gate,
  });
  return gate;
}

function createGateNowResult(
  ctx: BdBackendContext,
  input: Extract<CoordinateCommandInput, { op: 'gate.create' }>
): ImplResult<Gate> {
  return captureBackend(() => createGateNow(ctx, input));
}

function createGate(
  ctx: BdBackendContext,
  input: Extract<CoordinateCommandInput, { op: 'gate.create' }>
): ImplResult<Gate> {
  const { idempotencyKey: _key, ...canonical } = input;
  return idempotent(ctx, {
    namespace: 'coordinate.gate.create',
    key: input.idempotencyKey,
    input: canonical,
    operation: () => createGateNowResult(ctx, input),
  });
}

function taskGateClosed(ctx: BdBackendContext, taskId: string): boolean {
  const scan = need(scanBdTasks(ctx));
  const task = scan.tasks.find(row => row.id === taskId);
  if (task === undefined) throwBackend({ code: 'not_found', message: 'gate task was not found' });
  return task.status === 'closed';
}

function evaluateTimerGate(ctx: BdBackendContext, gate: Gate): Gate {
  const notBefore = stringValue(property(gate.target, 'notBefore'));
  if (notBefore === undefined) return gate;
  if (Date.parse(notBefore) > nowMs(ctx)) return gate;
  return { ...gate, status: 'satisfied' };
}

function evaluateTaskGate(ctx: BdBackendContext, gate: Gate): Gate {
  const taskId = stringValue(property(gate.target, 'taskId'));
  if (taskId === undefined)
    throwBackend({ code: 'invalid', message: 'task gate target has no taskId' });
  return taskGateClosed(ctx, taskId) ? { ...gate, status: 'satisfied' } : gate;
}

function evaluateGate(ctx: BdBackendContext, gate: Gate): Gate {
  if (terminal(gate.status)) return gate;
  if (gate.kind === 'timer') return evaluateTimerGate(ctx, gate);
  if (gate.kind === 'task') return evaluateTaskGate(ctx, gate);
  return gate;
}

function checkGateNow(
  ctx: BdBackendContext,
  input: Extract<CoordinateCommandInput, { op: 'gate.check' }>
): Gate {
  const prior = readGate(ctx, input.id);
  const evaluated = evaluateGate(ctx, prior);
  if (evaluated.status === prior.status) return evaluated;
  writeGate(ctx, evaluated);
  auditCoordinate(ctx, {
    op: 'gate.check',
    objectKind: 'gate',
    objectId: input.id,
    actor: input.actor,
    before: prior,
    after: evaluated,
  });
  return evaluated;
}

type GateTransitionOp = 'gate.satisfy' | 'gate.fail' | 'gate.cancel';

function assertTransitionAllowed(gate: Gate, op: GateTransitionOp): void {
  if (terminal(gate.status)) {
    throwBackend({ code: 'conflict', message: 'gate is already terminal' });
  }
  if (op === 'gate.cancel') return;
  if (gate.kind !== 'human')
    throwBackend({ code: 'invalid', message: 'this gate transition applies only to human gates' });
}

function transitionStatus(op: GateTransitionOp): Gate['status'] {
  const statuses = new Map<typeof op, Gate['status']>([
    ['gate.satisfy', 'satisfied'],
    ['gate.fail', 'failed'],
    ['gate.cancel', 'cancelled'],
  ]);
  return statuses.get(op) ?? 'cancelled';
}

function transitionGateNow(
  ctx: BdBackendContext,
  input: Extract<CoordinateCommandInput, { op: GateTransitionOp }>
): Gate {
  const prior = readGate(ctx, input.id);
  assertTransitionAllowed(prior, input.op);
  const detail = objectValue(prior.detail) ?? {};
  const gate: Gate = {
    ...prior,
    status: transitionStatus(input.op),
    detail: input.reason === undefined ? detail : { ...detail, reason: input.reason },
  };
  writeGate(ctx, gate);
  auditCoordinate(ctx, {
    op: input.op,
    objectKind: 'gate',
    objectId: input.id,
    actor: input.actor,
    before: prior,
    after: gate,
    reason: input.reason,
  });
  return gate;
}

function expired(lease: Lease, atMs: number): boolean {
  return Date.parse(lease.expiresAt) <= atMs;
}

function activeLease(lease: StoredLease | undefined, atMs: number): lease is StoredLease {
  if (lease === undefined) return false;
  if (lease.released === true) return false;
  return !expired(lease, atMs);
}

function tokenAfter(lease: StoredLease | undefined): string {
  const current = lease === undefined ? 0 : Number(lease.token);
  return String(Number.isSafeInteger(current) ? current + 1 : 1);
}

interface NewLeaseInput {
  key: string;
  actor: Actor;
  ttlMs: number;
  token: string;
  atMs: number;
}

function newLease(input: NewLeaseInput): Lease {
  return {
    key: input.key,
    owner: input.actor,
    token: input.token,
    acquiredAt: isoAt(input.atMs),
    expiresAt: isoAt(input.atMs + input.ttlMs),
  };
}

function sameFencingToken(left: string, right: string): boolean {
  const leftDigest = createHash('sha256').update(left, 'utf8').digest();
  const rightDigest = createHash('sha256').update(right, 'utf8').digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

function leaseMatches(lease: StoredLease, actor: Actor, token: string): boolean {
  if (!sameFencingToken(lease.token, token)) return false;
  if (lease.owner.kind !== actor.kind) return false;
  return lease.owner.id === actor.id;
}

interface LeaseSpace {
  prefix: string;
  objectKind: 'lease' | 'merge_slot';
  op: 'lease' | 'merge';
}

const NORMAL_LEASE_SPACE: LeaseSpace = { prefix: LEASE_PREFIX, objectKind: 'lease', op: 'lease' };
const MERGE_LEASE_SPACE: LeaseSpace = {
  prefix: MERGE_PREFIX,
  objectKind: 'merge_slot',
  op: 'merge',
};

function leaseFileName(space: LeaseSpace, key: string): string {
  const digest = createHash('sha256').update(`${space.prefix}\0${key}`, 'utf8').digest('hex');
  return `${digest}.json`;
}

function validLeaseShape(row: Record<string, unknown>, key: string): boolean {
  const validators = [
    () => row.key === key,
    () => stringProperties(row, ['token', 'acquiredAt', 'expiresAt']),
    () => validActorShape(row.owner),
  ];
  return validators.every(valid => valid());
}

function isStoredLease(value: unknown, key: string): value is StoredLease {
  const row = objectValue(value);
  return row !== undefined && validLeaseShape(row, key);
}

function parseLease(text: string, key: string): StoredLease {
  return parseBackendDocument(text, 'lease', value => isStoredLease(value, key));
}

function readLeaseRow(
  ctx: BdBackendContext,
  key: string,
  space: LeaseSpace
): StoredLease | undefined {
  const text = readBackendStorageText(ctx, {
    directory: LEASE_DIRECTORY,
    fileName: leaseFileName(space, key),
  });
  return text === undefined ? undefined : parseLease(text, key);
}

function requireLeaseRow(ctx: BdBackendContext, key: string, space: LeaseSpace): StoredLease {
  const lease = readLeaseRow(ctx, key, space);
  if (lease === undefined) throwBackend({ code: 'not_found', message: 'lease was not found' });
  return lease;
}

function writeLease(ctx: BdBackendContext, lease: StoredLease, space: LeaseSpace): void {
  writeBackendStorageText(ctx, {
    directory: LEASE_DIRECTORY,
    fileName: leaseFileName(space, lease.key),
    content: stableJson(lease),
  });
}

interface LeaseAuditInput {
  space: LeaseSpace;
  op: string;
  key: string;
  actor: Actor;
  before: unknown;
  after: unknown;
  reason?: string;
}

function leaseAudit(input: LeaseAuditInput): CoordinateAuditInput {
  return {
    op: `${input.space.op}.${input.op}`,
    objectKind: input.space.objectKind,
    objectId: input.key,
    actor: input.actor,
    before: input.before,
    after: input.after,
    reason: input.reason,
  };
}

function auditLease(ctx: BdBackendContext, input: LeaseAuditInput): void {
  auditCoordinate(ctx, leaseAudit(input));
}

interface LeaseAcquireInput {
  key: string;
  ttlMs: number;
  actor: Actor;
}

function acquireLeaseNow(
  ctx: BdBackendContext,
  input: LeaseAcquireInput,
  space: LeaseSpace
): Lease {
  requirePositiveTtl(input.ttlMs);
  const prior = readLeaseRow(ctx, input.key, space);
  if (activeLease(prior, nowMs(ctx)))
    throwBackend({ code: 'conflict', message: 'lease is active' });
  const lease: StoredLease = {
    ...newLease({
      key: input.key,
      actor: input.actor,
      ttlMs: input.ttlMs,
      token: tokenAfter(prior),
      atMs: nowMs(ctx),
    }),
  };
  writeLease(ctx, lease, space);
  auditLease(ctx, {
    space,
    op: 'acquire',
    key: input.key,
    actor: input.actor,
    before: prior,
    after: lease,
  });
  return lease;
}

interface LeaseHeartbeatInput extends LeaseAcquireInput {
  token: string;
}

function assertUsableLease(lease: StoredLease, input: LeaseHeartbeatInput, atMs: number): void {
  if (!activeLease(lease, atMs))
    throwBackend({ code: 'conflict', message: 'lease owner or token does not match' });
  if (!leaseMatches(lease, input.actor, input.token)) {
    throwBackend({ code: 'conflict', message: 'lease owner or token does not match' });
  }
}

function heartbeatLeaseNow(
  ctx: BdBackendContext,
  input: LeaseHeartbeatInput,
  space: LeaseSpace
): Lease {
  requirePositiveTtl(input.ttlMs);
  const prior = requireLeaseRow(ctx, input.key, space);
  assertUsableLease(prior, input, nowMs(ctx));
  const lease: StoredLease = { ...prior, expiresAt: isoAt(nowMs(ctx) + input.ttlMs) };
  writeLease(ctx, lease, space);
  auditLease(ctx, {
    space,
    op: 'heartbeat',
    key: input.key,
    actor: input.actor,
    before: prior,
    after: lease,
  });
  return lease;
}

interface LeaseReleaseInput {
  key: string;
  token: string;
  actor: Actor;
}

function releaseLeaseNow(ctx: BdBackendContext, input: LeaseReleaseInput, space: LeaseSpace): void {
  const prior = requireLeaseRow(ctx, input.key, space);
  if (prior.released === true || !leaseMatches(prior, input.actor, input.token)) {
    throwBackend({ code: 'conflict', message: 'lease owner or token does not match' });
  }
  const lease: StoredLease = { ...prior, released: true };
  writeLease(ctx, lease, space);
  auditLease(ctx, {
    space,
    op: 'release',
    key: input.key,
    actor: input.actor,
    before: prior,
    after: lease,
  });
}

function reclaimLeaseNow(
  ctx: BdBackendContext,
  input: Extract<CoordinateCommandInput, { op: 'lease.reclaim' }>
): Lease {
  requirePositiveTtl(input.ttlMs);
  const prior = requireLeaseRow(ctx, input.key, NORMAL_LEASE_SPACE);
  if (prior.released === true) throwBackend({ code: 'conflict', message: 'lease has not expired' });
  if (!expired(prior, nowMs(ctx)))
    throwBackend({ code: 'conflict', message: 'lease has not expired' });
  const lease: StoredLease = {
    ...newLease({
      key: input.key,
      actor: input.actor,
      ttlMs: input.ttlMs,
      token: tokenAfter(prior),
      atMs: nowMs(ctx),
    }),
    reclaimEvidence: input.evidence,
  };
  writeLease(ctx, lease, NORMAL_LEASE_SPACE);
  auditLease(ctx, {
    space: NORMAL_LEASE_SPACE,
    op: 'reclaim',
    key: input.key,
    actor: input.actor,
    before: prior,
    after: lease,
    reason: input.evidence,
  });
  return lease;
}

interface StateRef {
  dimension: string;
  key: string;
}

function statePairId(ref: StateRef): string {
  return stableJson([ref.dimension, ref.key]);
}

function stateFileName(ref: StateRef): string {
  const digest = createHash('sha256').update(statePairId(ref), 'utf8').digest('hex');
  return `${digest}.json`;
}

function validRevision(value: unknown): boolean {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) return false;
  const numeric = Number(value);
  return (
    numeric < Number.MAX_SAFE_INTEGER && Number.isSafeInteger(numeric) && String(numeric) === value
  );
}

function validStateShape(row: Record<string, unknown>, ref: StateRef): boolean {
  const validators = [
    () => row.dimension === ref.dimension,
    () => row.key === ref.key,
    () => validRevision(row.revision),
    () => Object.hasOwn(row, 'value') && jsonData(row.value),
  ];
  return validators.every(valid => valid());
}

function isStoredState(value: unknown, ref: StateRef): value is StoredState {
  const row = objectValue(value);
  return row !== undefined && validStateShape(row, ref);
}

function parseState(text: string, ref: StateRef): StoredState {
  return parseBackendDocument(text, 'state', value => isStoredState(value, ref));
}

function readState(ctx: BdBackendContext, ref: StateRef): StoredState | undefined {
  const text = readBackendStorageText(ctx, {
    directory: STATE_DIRECTORY,
    fileName: stateFileName(ref),
  });
  return text === undefined ? undefined : parseState(text, ref);
}

function requireState(ctx: BdBackendContext, ref: StateRef): StoredState {
  const state = readState(ctx, ref);
  if (state === undefined) throwBackend({ code: 'not_found', message: 'state row was not found' });
  return state;
}

function stateRevisionAfter(state: StoredState | undefined): string {
  const current = state === undefined ? 0 : Number(state.revision);
  return String(Number.isSafeInteger(current) ? current + 1 : 1);
}

function validateStateValue(value: unknown): void {
  if (!jsonData(value)) throwBackend({ code: 'invalid', message: 'state value must be JSON data' });
  if (jsonBytes(value) > MAX_STATE_BYTES) {
    throwBackend({
      code: 'invalid',
      message: `state value exceeds ${MAX_STATE_BYTES} canonical bytes`,
    });
  }
}

function validateStateBase(
  prior: StoredState | undefined,
  input: Extract<CoordinateCommandInput, { op: 'state.put' }>
): void {
  if (input.baseRevision === undefined) return;
  if (prior === undefined) {
    throwBackend({
      code: 'not_found',
      message: 'state row was not found',
    });
  }
  if (prior.revision !== input.baseRevision) {
    throwBackend({
      code: 'conflict.revision',
      message: 'state revision does not match baseRevision',
    });
  }
}

function putStateNow(
  ctx: BdBackendContext,
  input: Extract<CoordinateCommandInput, { op: 'state.put' }>
): { revision: string } {
  validateStateValue(input.value);
  const prior = readState(ctx, { dimension: input.dimension, key: input.key });
  validateStateBase(prior, input);
  const state: StoredState = {
    dimension: input.dimension,
    key: input.key,
    value: input.value,
    revision: stateRevisionAfter(prior),
  };
  writeBackendStorageText(ctx, {
    directory: STATE_DIRECTORY,
    fileName: stateFileName({ dimension: input.dimension, key: input.key }),
    content: stableJson(state),
  });
  auditCoordinate(ctx, {
    op: 'state.put',
    objectKind: 'state',
    objectId: statePairId({ dimension: input.dimension, key: input.key }),
    actor: input.actor,
    before: prior,
    after: state,
  });
  return { revision: state.revision };
}

function mergeLeaseValue(lease: Lease, lane: string): MergeLease {
  return { ...lease, lane };
}

function mergeInput(
  input: Extract<CoordinateCommandInput, { op: 'merge.acquire' }>
): LeaseAcquireInput {
  return { key: input.lane, ttlMs: input.ttlMs, actor: input.actor };
}

function mergeHeartbeatInput(
  input: Extract<CoordinateCommandInput, { op: 'merge.heartbeat' }>
): LeaseHeartbeatInput {
  return { key: input.lane, token: input.token, ttlMs: input.ttlMs, actor: input.actor };
}

function wrap<T>(operation: () => T): ImplResult<T> {
  return captureBackend(operation);
}

type OperationHandler = (
  ctx: BdBackendContext,
  input: CoordinateCommandInput
) => CoordinateCommandImplResult;

const COORDINATE_HANDLERS = new Map<CoordinateCommandInput['op'], OperationHandler>([
  ['capabilities', () => ok({ gateKinds: [...GATE_KINDS], maxStateBytes: MAX_STATE_BYTES })],
  [
    'gate.create',
    (ctx, input) =>
      createGate(ctx, input as Extract<CoordinateCommandInput, { op: 'gate.create' }>),
  ],
  [
    'gate.check',
    (ctx, input) =>
      wrap(() => checkGateNow(ctx, input as Extract<CoordinateCommandInput, { op: 'gate.check' }>)),
  ],
  [
    'gate.satisfy',
    (ctx, input) =>
      wrap(() =>
        transitionGateNow(ctx, input as Extract<CoordinateCommandInput, { op: 'gate.satisfy' }>)
      ),
  ],
  [
    'gate.fail',
    (ctx, input) =>
      wrap(() =>
        transitionGateNow(ctx, input as Extract<CoordinateCommandInput, { op: 'gate.fail' }>)
      ),
  ],
  [
    'gate.cancel',
    (ctx, input) =>
      wrap(() =>
        transitionGateNow(ctx, input as Extract<CoordinateCommandInput, { op: 'gate.cancel' }>)
      ),
  ],
  [
    'lease.acquire',
    (ctx, input) =>
      wrap(() =>
        acquireLeaseNow(
          ctx,
          input as Extract<CoordinateCommandInput, { op: 'lease.acquire' }>,
          NORMAL_LEASE_SPACE
        )
      ),
  ],
  [
    'lease.heartbeat',
    (ctx, input) =>
      wrap(() =>
        heartbeatLeaseNow(
          ctx,
          input as Extract<CoordinateCommandInput, { op: 'lease.heartbeat' }>,
          NORMAL_LEASE_SPACE
        )
      ),
  ],
  [
    'lease.release',
    (ctx, input) =>
      wrap(() => {
        const row = input as Extract<CoordinateCommandInput, { op: 'lease.release' }>;
        releaseLeaseNow(ctx, row, NORMAL_LEASE_SPACE);
        return { key: row.key, released: true as const };
      }),
  ],
  [
    'lease.reclaim',
    (ctx, input) =>
      wrap(() =>
        reclaimLeaseNow(ctx, input as Extract<CoordinateCommandInput, { op: 'lease.reclaim' }>)
      ),
  ],
  [
    'merge.acquire',
    (ctx, input) =>
      wrap(() => {
        const row = input as Extract<CoordinateCommandInput, { op: 'merge.acquire' }>;
        return mergeLeaseValue(acquireLeaseNow(ctx, mergeInput(row), MERGE_LEASE_SPACE), row.lane);
      }),
  ],
  [
    'merge.heartbeat',
    (ctx, input) =>
      wrap(() => {
        const row = input as Extract<CoordinateCommandInput, { op: 'merge.heartbeat' }>;
        return mergeLeaseValue(
          heartbeatLeaseNow(ctx, mergeHeartbeatInput(row), MERGE_LEASE_SPACE),
          row.lane
        );
      }),
  ],
  [
    'merge.release',
    (ctx, input) =>
      wrap(() => {
        const row = input as Extract<CoordinateCommandInput, { op: 'merge.release' }>;
        releaseLeaseNow(
          ctx,
          { key: row.lane, token: row.token, actor: row.actor },
          MERGE_LEASE_SPACE
        );
        return { lane: row.lane, released: true as const };
      }),
  ],
  [
    'state.get',
    (ctx, input) =>
      wrap(() => {
        const row = input as Extract<CoordinateCommandInput, { op: 'state.get' }>;
        const state = requireState(ctx, { dimension: row.dimension, key: row.key });
        return { value: state.value, revision: state.revision };
      }),
  ],
  [
    'state.put',
    (ctx, input) =>
      wrap(() => putStateNow(ctx, input as Extract<CoordinateCommandInput, { op: 'state.put' }>)),
  ],
]);

export function createBdCoordinateCommand(ctx: BdBackendContext): CoordinateCommandImplementation {
  const implementation = (input: CoordinateCommandInput): CoordinateCommandImplResult => {
    const handler = COORDINATE_HANDLERS.get(input.op);
    if (handler === undefined) {
      throwBackend({ code: 'unsupported', message: 'coordinate operation is unsupported' });
    }
    return lockedBackendMutation(ctx, () => handler(ctx, input));
  };
  return implementation as CoordinateCommandImplementation;
}
