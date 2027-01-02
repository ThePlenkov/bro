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
  LeaseInspection,
  LeaseListResult,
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
  listBackendStorageFileNames,
  lockedBackendMutation,
  need,
  newBackendId,
  objectValue,
  ok,
  property,
  readBackendStorageText,
  removeBackendStorageText,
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
const MERGE_LEASE_DIRECTORY = 'bro-facade/merge-leases';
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
  /** Live rows carry their JSON data. Tombstones carry JSON null rather than
   *  the deleted payload: pre-delete data is erased, while mixed-version
   *  readers that predate tombstones still parse the row as an ordinary null
   *  value instead of failing the key as malformed backend JSON. */
  value?: unknown;
  revision: string;
  /** RFC 3339 deletion time. The tombstone remains backend-private so the
   *  revision generation never resets across delete/create cycles. */
  deletedAt?: string;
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
  const next = current + 1;
  if (!Number.isSafeInteger(next)) {
    throwBackend({ code: 'conflict', message: 'lease fencing token counter is exhausted' });
  }
  return String(next);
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
  directory: string;
  legacyDirectory?: string;
}

const NORMAL_LEASE_SPACE: LeaseSpace = {
  prefix: LEASE_PREFIX,
  objectKind: 'lease',
  op: 'lease',
  directory: LEASE_DIRECTORY,
};
const MERGE_LEASE_SPACE: LeaseSpace = {
  prefix: MERGE_PREFIX,
  objectKind: 'merge_slot',
  op: 'merge',
  directory: MERGE_LEASE_DIRECTORY,
  // Merge lanes originally shared the normal-lease directory. New writes are
  // isolated so lane fanout cannot exhaust normal enumeration; legacy rows
  // are read through the fallback and removed after the next canonical write.
  legacyDirectory: LEASE_DIRECTORY,
};

function leaseFileName(space: LeaseSpace, key: string): string {
  const digest = createHash('sha256').update(`${space.prefix}\0${key}`, 'utf8').digest('hex');
  return `${digest}.json`;
}

function validLeaseRowShape(row: Record<string, unknown>): boolean {
  const validators = [
    () => typeof row.key === 'string',
    () => stringProperties(row, ['token', 'acquiredAt', 'expiresAt']),
    () => validActorShape(row.owner),
  ];
  return validators.every(valid => valid());
}

function validLeaseShape(row: Record<string, unknown>, key: string): boolean {
  return row.key === key && validLeaseRowShape(row);
}

function isStoredLease(value: unknown, key: string): value is StoredLease {
  const row = objectValue(value);
  return row !== undefined && validLeaseShape(row, key);
}

function isUnknownStoredLease(value: unknown): value is StoredLease {
  const row = objectValue(value);
  return row !== undefined && validLeaseRowShape(row);
}

function parseLease(text: string, key: string): StoredLease {
  return parseBackendDocument(text, 'lease', value => isStoredLease(value, key));
}

function parseUnknownLease(text: string): StoredLease {
  return parseBackendDocument(text, 'lease', isUnknownStoredLease);
}

function readLeaseRow(
  ctx: BdBackendContext,
  key: string,
  space: LeaseSpace
): StoredLease | undefined {
  const fileName = leaseFileName(space, key);
  let text = readBackendStorageText(ctx, { directory: space.directory, fileName });
  if (text === undefined && space.legacyDirectory !== undefined) {
    text = readBackendStorageText(ctx, { directory: space.legacyDirectory, fileName });
  }
  return text === undefined ? undefined : parseLease(text, key);
}

function requireLeaseRow(ctx: BdBackendContext, key: string, space: LeaseSpace): StoredLease {
  const lease = readLeaseRow(ctx, key, space);
  if (lease === undefined) throwBackend({ code: 'not_found', message: 'lease was not found' });
  return lease;
}

function writeLease(ctx: BdBackendContext, lease: StoredLease, space: LeaseSpace): void {
  const fileName = leaseFileName(space, lease.key);
  writeBackendStorageText(ctx, {
    directory: space.directory,
    fileName,
    content: stableJson(lease),
  });
  if (space.legacyDirectory !== undefined) {
    removeBackendStorageText(ctx, { directory: space.legacyDirectory, fileName });
  }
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

const MAX_LEASE_KEY_BYTES = 1_024;

function requireLeaseKey(key: string): void {
  if (Buffer.byteLength(key, 'utf8') <= MAX_LEASE_KEY_BYTES) return;
  throwBackend({
    code: 'invalid',
    message: `lease key exceeds ${MAX_LEASE_KEY_BYTES} UTF-8 bytes`,
  });
}

function acquireLeaseNow(
  ctx: BdBackendContext,
  input: LeaseAcquireInput,
  space: LeaseSpace
): Lease {
  requirePositiveTtl(input.ttlMs);
  requireLeaseKey(input.key);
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

/** Cross-process dead-owner recovery seam: reclaim is deliberately the only
 *  ownership transfer operation. It requires observed expiry plus operator
 *  evidence, allocates the next fencing token in the same per-key sequence,
 *  and never inspects or depends on a dead owner's process. Observers can use
 *  leases.get/list to establish liveness before invoking this seam; an
 *  unexpired lease still fails closed rather than being stolen. */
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

const LOWER_HEX = '0123456789abcdef';

function leaseStorageFileName(fileName: string): boolean {
  if (fileName.length !== 69) return false;
  if (!fileName.endsWith('.json')) return false;
  for (const char of fileName.slice(0, 64)) {
    if (!LOWER_HEX.includes(char)) return false;
  }
  return true;
}
const LEASE_LIST_DEFAULT_LIMIT = 100;
const LEASE_LIST_MAX_LIMIT = 1_000;

function leaseLiveness(lease: StoredLease, atMs: number): LeaseInspection['liveness'] {
  if (lease.released === true) return 'released';
  return expired(lease, atMs) ? 'expired' : 'active';
}

function leaseInspection(lease: StoredLease, atMs: number): LeaseInspection {
  return {
    key: lease.key,
    owner: lease.owner,
    acquiredAt: lease.acquiredAt,
    expiresAt: lease.expiresAt,
    liveness: leaseLiveness(lease, atMs),
    fencingToken: {
      redacted: true,
      scheme: 'decimal-monotonic',
    },
  };
}

function normalLeaseRow(fileName: string, lease: StoredLease): boolean {
  return leaseFileName(NORMAL_LEASE_SPACE, lease.key) === fileName;
}

function migrateLegacyMergeRow(ctx: BdBackendContext, fileName: string, lease: StoredLease): void {
  const canonicalText = readBackendStorageText(ctx, {
    directory: MERGE_LEASE_DIRECTORY,
    fileName,
  });
  if (canonicalText === undefined) {
    writeBackendStorageText(ctx, {
      directory: MERGE_LEASE_DIRECTORY,
      fileName,
      content: stableJson(lease),
    });
  } else {
    parseLease(canonicalText, lease.key);
  }
  removeBackendStorageText(ctx, { directory: LEASE_DIRECTORY, fileName });
}

function readNormalLeaseRows(ctx: BdBackendContext): StoredLease[] {
  const rows: StoredLease[] = [];
  for (const fileName of listBackendStorageFileNames(ctx, LEASE_DIRECTORY)) {
    if (!leaseStorageFileName(fileName)) continue;
    const text = readBackendStorageText(ctx, { directory: LEASE_DIRECTORY, fileName });
    if (text === undefined) continue;
    const lease = parseUnknownLease(text);
    // Legacy normal and merge leases shared one backend directory and occupy
    // disjoint hash key spaces. The row key is inside the digest input, so
    // recomputing both possible names is the migration-safe discriminator;
    // pre-existing rows did not carry a space discriminator field. A row
    // matching neither name is corrupted backend truth, not an empty result.
    if (normalLeaseRow(fileName, lease)) {
      rows.push(lease);
    } else if (leaseFileName(MERGE_LEASE_SPACE, lease.key) === fileName) {
      // Enumeration already had to parse this legacy shared-directory row to
      // classify it. Move it out while the mutation lock is held so old merge
      // lanes stop consuming the normal enumeration budget. An existing
      // canonical row already wins merge reads and is preserved.
      migrateLegacyMergeRow(ctx, fileName, lease);
    } else {
      throwBackend({
        code: 'unavailable',
        message: 'lease row key does not match its backend storage address',
      });
    }
  }
  return rows.sort((left, right) => compareUtf8(left.key, right.key));
}

function getLeaseNow(
  ctx: BdBackendContext,
  input: Extract<CoordinateCommandInput, { op: 'leases.get' }>
): LeaseInspection {
  return leaseInspection(requireLeaseRow(ctx, input.key, NORMAL_LEASE_SPACE), nowMs(ctx));
}

function rejectLeaseListLimit(): never {
  throwBackend({
    code: 'invalid',
    message: `leases.list limit must be an integer from 1 through ${LEASE_LIST_MAX_LIMIT}`,
  });
}

function leaseListLimit(limit: number | undefined): number {
  if (limit === undefined) return LEASE_LIST_DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit)) rejectLeaseListLimit();
  if (limit <= 0) rejectLeaseListLimit();
  if (limit > LEASE_LIST_MAX_LIMIT) rejectLeaseListLimit();
  return limit;
}

const LEASE_CURSOR_MAX_BYTES = 256;

interface LeaseCursorAddress {
  digest: string;
  bytes: number;
}

function leaseKeyDigest(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

function leaseCursorAddress(key: string): LeaseCursorAddress {
  return { digest: leaseKeyDigest(key), bytes: Buffer.byteLength(key, 'utf8') };
}

function validLeaseCursorDigest(digest: unknown): digest is string {
  if (typeof digest !== 'string') return false;
  if (digest.length !== 64) return false;
  for (const char of digest) {
    if (!LOWER_HEX.includes(char)) return false;
  }
  return true;
}

function validLeaseCursorAddress(value: unknown): value is [string, number] {
  if (!Array.isArray(value)) return false;
  if (value.length !== 2) return false;
  if (!validLeaseCursorDigest(value[0])) return false;
  return Number.isSafeInteger(value[1]) && value[1] >= 0;
}

/** Cursors are fixed-size keyset addresses. Hashing the key keeps pagination
 *  valid even for legacy keys larger than any cursor input bound; rows are
 *  never deleted, so a missing address means a stale or forged cursor. */
function decodeLeaseCursor(cursor: string): LeaseCursorAddress {
  if (Buffer.byteLength(cursor, 'utf8') > LEASE_CURSOR_MAX_BYTES) {
    throwBackend({ code: 'invalid', message: 'leases.list cursor exceeds the input bound' });
  }
  try {
    const decoded: unknown = JSON.parse(cursor);
    if (validLeaseCursorAddress(decoded)) return { digest: decoded[0], bytes: decoded[1] };
  } catch {
    // Handled by the typed failure below; cursor syntax is caller input, not backend truth.
  }
  throwBackend({ code: 'invalid', message: 'leases.list cursor is malformed' });
}

function leaseCursorRow(row: StoredLease, address: LeaseCursorAddress): boolean {
  if (Buffer.byteLength(row.key, 'utf8') !== address.bytes) return false;
  return leaseKeyDigest(row.key) === address.digest;
}

function leasePageStart(rows: StoredLease[], cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  const address = decodeLeaseCursor(cursor);
  const index = rows.findIndex(row => leaseCursorRow(row, address));
  if (index === -1) {
    throwBackend({ code: 'invalid', message: 'leases.list cursor does not match a lease row' });
  }
  return index + 1;
}

function listLeasesNow(
  ctx: BdBackendContext,
  input: Extract<CoordinateCommandInput, { op: 'leases.list' }>
): LeaseListResult {
  const limit = leaseListLimit(input.limit);
  const rows = readNormalLeaseRows(ctx);
  const start = leasePageStart(rows, input.cursor);
  const page = rows.slice(start, start + limit);
  const exhausted = start + limit >= rows.length;
  const last = page.at(-1);
  const lastKeyAddress = last === undefined ? undefined : leaseCursorAddress(last.key);
  return {
    leases: page.map(row => leaseInspection(row, nowMs(ctx))),
    ...(!exhausted && lastKeyAddress !== undefined
      ? { nextCursor: stableJson([lastKeyAddress.digest, lastKeyAddress.bytes]) }
      : {}),
  };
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

function validStatePayload(row: Record<string, unknown>): boolean {
  if (row.deletedAt !== undefined) {
    return (
      typeof row.deletedAt === 'string' &&
      validRfc3339(row.deletedAt) &&
      Object.hasOwn(row, 'value') &&
      row.value === null
    );
  }
  return Object.hasOwn(row, 'value') && jsonData(row.value);
}

function validStateShape(row: Record<string, unknown>, ref: StateRef): boolean {
  const validators = [
    () => row.dimension === ref.dimension,
    () => row.key === ref.key,
    () => validRevision(row.revision),
    () => validStatePayload(row),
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

function stateDeleted(state: StoredState): boolean {
  return state.deletedAt !== undefined;
}

function requireState(ctx: BdBackendContext, ref: StateRef): StoredState {
  const state = readState(ctx, ref);
  if (state === undefined || stateDeleted(state)) {
    throwBackend({ code: 'not_found', message: 'state row was not found' });
  }
  return state;
}

function writeState(ctx: BdBackendContext, state: StoredState): void {
  writeBackendStorageText(ctx, {
    directory: STATE_DIRECTORY,
    fileName: stateFileName({ dimension: state.dimension, key: state.key }),
    content: stableJson(state),
  });
}

function restoreStateRow(
  ctx: BdBackendContext,
  ref: StateRef,
  prior: StoredState | undefined
): void {
  if (prior !== undefined) {
    writeState(ctx, prior);
    return;
  }
  removeBackendStorageText(ctx, { directory: STATE_DIRECTORY, fileName: stateFileName(ref) });
}

interface StateCommit {
  ref: StateRef;
  state: StoredState;
  prior: StoredState | undefined;
  audit: CoordinateAuditInput;
}

/** Commit one state row plus its ledger record as a compensating mutation.
 *  Cross-file atomicity does not exist here, so an audit failure restores the
 *  prior row (or removes a newly created one) inside the same mutation lock.
 *  Replay-marker failure uses the same restoration seam through idempotent(). */
function commitStateMutation(ctx: BdBackendContext, commit: StateCommit): void {
  writeState(ctx, commit.state);
  try {
    auditCoordinate(ctx, commit.audit);
  } catch (error) {
    restoreStateRow(ctx, commit.ref, commit.prior);
    throw error;
  }
}

function stateRevisionAfter(state: StoredState | undefined): string {
  const current = state === undefined ? 0 : Number(state.revision);
  const next = current + 1;
  if (!Number.isSafeInteger(next) || next >= Number.MAX_SAFE_INTEGER) {
    throwBackend({
      code: 'conflict',
      message: 'state revision counter is exhausted',
    });
  }
  return String(next);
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

function createStateNow(
  ctx: BdBackendContext,
  input: Extract<CoordinateCommandInput, { op: 'state.create' }>
): { revision: string } {
  validateStateValue(input.value);
  const ref = { dimension: input.dimension, key: input.key };
  const prior = readState(ctx, ref);
  if (prior !== undefined && !stateDeleted(prior)) {
    throwBackend({ code: 'conflict.exists', message: 'state row already exists' });
  }
  // A tombstone is absence at the facade surface but not a generation reset:
  // create-after-delete continues the deleted revision lineage. That keeps a
  // stale baseRevision from the pre-delete row fenced off forever, matching
  // the CAS discipline of state.put rather than recreating revision "1".
  const state: StoredState = {
    dimension: input.dimension,
    key: input.key,
    value: input.value,
    revision: stateRevisionAfter(prior),
  };
  commitStateMutation(ctx, {
    ref,
    state,
    prior,
    audit: {
      op: 'state.create',
      objectKind: 'state',
      objectId: statePairId(ref),
      actor: input.actor,
      before: prior,
      after: state,
    },
  });
  return { revision: state.revision };
}

function createStateResult(
  ctx: BdBackendContext,
  input: Extract<CoordinateCommandInput, { op: 'state.create' }>
): ImplResult<{ revision: string }> {
  return captureBackend(() => createStateNow(ctx, input));
}

/** Restore a create whose replay marker could not be persisted, then append
 *  the compensating ledger transition. The original create event remains
 *  append-only truth; this second event is what makes the failed command's
 *  net effect explicit instead of leaving history at the intermediate row. */
function rollbackCreatedState(
  ctx: BdBackendContext,
  input: Extract<CoordinateCommandInput, { op: 'state.create' }>,
  ref: StateRef,
  prior: StoredState | undefined
): void {
  const rolledBack = readState(ctx, ref);
  restoreStateRow(ctx, ref, prior);
  auditCoordinate(ctx, {
    op: 'state.create.rollback',
    objectKind: 'state',
    objectId: statePairId(ref),
    actor: input.actor,
    before: rolledBack ?? null,
    after: prior ?? null,
    reason: 'idempotency replay marker persistence failed',
  });
}

function createState(
  ctx: BdBackendContext,
  input: Extract<CoordinateCommandInput, { op: 'state.create' }>
): ImplResult<{ revision: string }> {
  const { idempotencyKey: _key, ...canonical } = input;
  const ref = { dimension: input.dimension, key: input.key };
  const prior = readState(ctx, ref);
  return idempotent(ctx, {
    namespace: 'coordinate.state.create',
    key: input.idempotencyKey,
    input: canonical,
    operation: () => createStateResult(ctx, input),
    rollback: () => rollbackCreatedState(ctx, input, ref, prior),
  });
}

function deleteStateNow(
  ctx: BdBackendContext,
  input: Extract<CoordinateCommandInput, { op: 'state.delete' }>
): { revision: string } {
  const ref = { dimension: input.dimension, key: input.key };
  const prior = readState(ctx, ref);
  if (prior === undefined || stateDeleted(prior)) {
    throwBackend({ code: 'not_found', message: 'state row was not found' });
  }
  if (prior.revision !== input.baseRevision) {
    throwBackend({
      code: 'conflict.revision',
      message: 'state revision does not match baseRevision',
    });
  }
  const tombstone: StoredState = {
    dimension: input.dimension,
    key: input.key,
    revision: stateRevisionAfter(prior),
    value: null,
    deletedAt: ctx.now().toISOString(),
  };
  commitStateMutation(ctx, {
    ref,
    state: tombstone,
    prior,
    audit: {
      op: 'state.delete',
      objectKind: 'state',
      objectId: statePairId(ref),
      actor: input.actor,
      before: prior,
      after: tombstone,
    },
  });
  return { revision: tombstone.revision };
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
  // put remains an upsert when baseRevision is absent, including resurrection
  // of a tombstone. The returned revision still advances the tombstone
  // generation; deletion never makes revision numbers reusable.
  const state: StoredState = {
    dimension: input.dimension,
    key: input.key,
    value: input.value,
    revision: stateRevisionAfter(prior),
  };
  const ref = { dimension: input.dimension, key: input.key };
  commitStateMutation(ctx, {
    ref,
    state,
    prior,
    audit: {
      op: 'state.put',
      objectKind: 'state',
      objectId: statePairId(ref),
      actor: input.actor,
      before: prior,
      after: state,
    },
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
    'leases.get',
    (ctx, input) =>
      wrap(() => getLeaseNow(ctx, input as Extract<CoordinateCommandInput, { op: 'leases.get' }>)),
  ],
  [
    'leases.list',
    (ctx, input) =>
      wrap(() =>
        listLeasesNow(ctx, input as Extract<CoordinateCommandInput, { op: 'leases.list' }>)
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
    'state.create',
    (ctx, input) =>
      createState(ctx, input as Extract<CoordinateCommandInput, { op: 'state.create' }>),
  ],
  [
    'state.put',
    (ctx, input) =>
      wrap(() => putStateNow(ctx, input as Extract<CoordinateCommandInput, { op: 'state.put' }>)),
  ],
  [
    'state.delete',
    (ctx, input) =>
      wrap(() =>
        deleteStateNow(ctx, input as Extract<CoordinateCommandInput, { op: 'state.delete' }>)
      ),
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
