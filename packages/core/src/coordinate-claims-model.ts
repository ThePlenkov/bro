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

type RowValidator = (row: Record<string, unknown>) => boolean;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fieldValue(row: Record<string, unknown>, name: string): unknown {
  return Object.getOwnPropertyDescriptor(row, name)?.value;
}

function stringField(name: string): RowValidator {
  return row => typeof fieldValue(row, name) === 'string';
}

function booleanField(name: string): RowValidator {
  return row => typeof fieldValue(row, name) === 'boolean';
}

function numberField(name: string): RowValidator {
  return row => typeof fieldValue(row, name) === 'number';
}

const STORED_ROW_VALIDATORS: readonly RowValidator[] = [
  stringField('resource'),
  stringField('host'),
  stringField('sid'),
  booleanField('exclusive'),
  numberField('claimedAt'),
  stringField('leaseKey'),
  stringField('token'),
];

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

export interface LivenessProbe {
  now: number;
  pidAliveFn?: (pid: number, pidStart?: string) => boolean;
  fallbackPidAlive: (pid: number, pidStart?: string) => boolean;
}

export function sameSession(row: ClaimSessionKey, session: ClaimSessionKey): boolean {
  return row.host === session.host && row.sid === session.sid;
}

function deadPid(row: StoredClaimRow, probe: LivenessProbe): boolean {
  if (typeof row.pid !== 'number') return false;
  return !(probe.pidAliveFn ?? probe.fallbackPidAlive)(row.pid, row.pidStart ?? undefined);
}

export function live(row: StoredClaimRow, probe: LivenessProbe): boolean {
  if (deadPid(row, probe)) return false;
  return row.leaseUntil === null || row.leaseUntil > probe.now;
}

export function blocks(row: StoredClaimRow, session: ClaimSessionKey, exclusive: boolean): boolean {
  if (sameSession(row, session)) return false;
  return exclusive || row.exclusive;
}

export function stripLease(row: StoredClaimRow): ClaimRow {
  const { leaseKey: _leaseKey, token: _token, ...claim } = row;
  return claim;
}
