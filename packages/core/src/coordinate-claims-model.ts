/**
 * coordinate-claims-model — row shape and pure claim-plane policy for the
 * coordinate-backed claims composition. Validation is data-driven so a malformed
 * persisted row fails closed without turning the parser into control-flow logic.
 */
import type { ClaimRow } from './claims.ts';
import type { Lease } from './coordinate-facade.ts';

export interface StoredClaimRow extends ClaimRow {
  leaseKey: string;
  token: string;
}

export interface ClaimsIndex {
  rows: StoredClaimRow[];
}

export interface IndexSnapshot {
  rows: StoredClaimRow[];
  revision?: string;
}

export interface IndexMutation<T> {
  rows: StoredClaimRow[];
  result: T;
  write: boolean;
}

export interface RowLeaseState {
  lease?: Lease;
  createdLease: boolean;
}

export class CoordinateClaimError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'CoordinateClaimError';
    this.code = code;
  }
}

/** A same-session first-claim race: the row lease exists but the index row
 *  has not been published yet. Retry through mutateIndex so the next pass can
 *  heartbeat the published row instead of conflicting with ourselves. */
export class RetryIndexMutation extends Error {
  constructor() {
    super('claims index mutation must retry');
    this.name = 'RetryIndexMutation';
  }
}

/** Normalize implementation exceptions without losing failures that already
 *  carry a coordinate/claim-plane code. */
export function asCoordinateClaimError(error: unknown): CoordinateClaimError {
  if (error instanceof CoordinateClaimError) return error;
  return new CoordinateClaimError(
    'unavailable',
    error instanceof Error ? error.message : String(error)
  );
}

/** A release racing expiry/another cleanup pass is already released for all
 *  practical purposes; every other failure must surface. */
export const TOLERATED_LEASE_RELEASE_MISS: ReadonlySet<string> = new Set(['not_found', 'conflict']);

type RowValidator = (row: Record<string, unknown>) => boolean;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type FieldKind = 'string' | 'boolean' | 'number' | 'optional-string' | 'optional-number';

interface FieldRule {
  name: string;
  kind: FieldKind;
}

function optionalValue(value: unknown): boolean {
  return value === undefined || value === null;
}

function validOptionalField(value: unknown, kind: FieldKind): boolean {
  if (!optionalValue(value)) {
    return kind === 'optional-string'
      ? typeof value === 'string'
      : typeof value === 'number' && Number.isFinite(value);
  }
  return true;
}

function validField(row: Record<string, unknown>, rule: FieldRule): boolean {
  const value = Object.getOwnPropertyDescriptor(row, rule.name)?.value;
  if (rule.kind === 'optional-string' || rule.kind === 'optional-number') {
    return validOptionalField(value, rule.kind);
  }
  if (rule.kind === 'string') return typeof value === 'string';
  return rule.kind === 'boolean' ? typeof value === 'boolean' : typeof value === 'number';
}

function validatorFor(rule: FieldRule): RowValidator {
  return row => validField(row, rule);
}

const STORED_ROW_RULES: readonly FieldRule[] = [
  { name: 'resource', kind: 'string' },
  { name: 'host', kind: 'string' },
  { name: 'sid', kind: 'string' },
  { name: 'exclusive', kind: 'boolean' },
  { name: 'claimedAt', kind: 'number' },
  { name: 'leaseKey', kind: 'string' },
  { name: 'token', kind: 'string' },
  { name: 'project', kind: 'optional-string' },
  { name: 'leaseUntil', kind: 'optional-number' },
  { name: 'pid', kind: 'optional-number' },
  { name: 'pidStart', kind: 'optional-string' },
  { name: 'ttlMs', kind: 'optional-number' },
  { name: 'detail', kind: 'optional-string' },
];

const STORED_ROW_VALIDATORS: readonly RowValidator[] = STORED_ROW_RULES.map(validatorFor);

function validStoredRowShape(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && STORED_ROW_VALIDATORS.every(valid => valid(value));
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function parseStoredRow(value: unknown): StoredClaimRow | undefined {
  if (!validStoredRowShape(value)) return undefined;
  const row = value as unknown as StoredClaimRow;
  return {
    resource: row.resource,
    host: row.host,
    sid: row.sid,
    project: nullableString(row.project),
    exclusive: row.exclusive,
    leaseUntil: finiteNumber(row.leaseUntil),
    claimedAt: row.claimedAt,
    pid: finiteNumber(row.pid),
    pidStart: nullableString(row.pidStart),
    ttlMs: finiteNumber(row.ttlMs),
    detail: nullableString(row.detail),
    leaseKey: row.leaseKey,
    token: row.token,
  };
}

function malformedIndex(message: string): never {
  throw new CoordinateClaimError('unavailable', message);
}

function indexRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return malformedIndex('claims index is malformed coordinate state');
  return value;
}

function indexRows(value: unknown): unknown[] {
  const rows = indexRecord(value).rows;
  if (!Array.isArray(rows)) return malformedIndex('claims index is malformed coordinate state');
  return rows;
}

function parseIndexRow(value: unknown): StoredClaimRow {
  const parsed = parseStoredRow(value);
  if (parsed === undefined) return malformedIndex('claims index contains a malformed row');
  return parsed;
}

export function parseIndex(value: unknown): StoredClaimRow[] {
  return indexRows(value).map(parseIndexRow);
}

export interface ClaimSessionKey {
  host: string;
  sid: string;
}

export interface ClaimSessionLiveness {
  state: string;
  lastSeen: number;
}

export interface LivenessProbe {
  now: number;
  pidAliveFn?: (pid: number, pidStart?: string) => boolean;
  fallbackPidAlive: (pid: number, pidStart?: string) => boolean;
  session?: ClaimSessionLiveness;
  bootTimeMs?: number;
}

export function sameSession(row: ClaimSessionKey, session: ClaimSessionKey): boolean {
  return row.host === session.host && row.sid === session.sid;
}

function deadPid(row: StoredClaimRow, probe: LivenessProbe): boolean {
  if (typeof row.pid !== 'number') return false;
  return !(probe.pidAliveFn ?? probe.fallbackPidAlive)(row.pid, row.pidStart ?? undefined);
}

const CLAIM_SESSION_FRESH_MS = 24 * 60 * 60 * 1000;

function deadSession(probe: LivenessProbe): boolean {
  const session = probe.session;
  if (session === undefined) return false;
  if (session.state === 'ended' || session.state === 'interrupted') return true;
  return (
    session.state === 'live' &&
    probe.bootTimeMs !== undefined &&
    session.lastSeen < probe.bootTimeMs
  );
}

function freshSession(probe: LivenessProbe): boolean {
  return (
    probe.session !== undefined && probe.session.lastSeen >= probe.now - CLAIM_SESSION_FRESH_MS
  );
}

export function live(row: StoredClaimRow, probe: LivenessProbe): boolean {
  if (deadSession(probe) || deadPid(row, probe)) return false;
  // A provably live holder pid is the stronger legacy liveness proof: it
  // survives TTL expiry because its hook/heartbeat path is expected to renew.
  if (typeof row.pid === 'number') return true;
  if (row.leaseUntil === null || row.leaseUntil > probe.now) return true;
  // Legacy heartbeat freshness keeps a pid-less row alive past its nominal
  // TTL; without a fresh session row the expiry is authoritative.
  return freshSession(probe);
}

export function blocks(row: StoredClaimRow, session: ClaimSessionKey, exclusive: boolean): boolean {
  if (sameSession(row, session)) return false;
  return exclusive || row.exclusive;
}

export function stripLease(row: StoredClaimRow): ClaimRow {
  const { leaseKey: _leaseKey, token: _token, ...claim } = row;
  return claim;
}
