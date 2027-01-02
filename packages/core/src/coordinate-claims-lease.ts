/**
 * coordinate-claims-lease — row lease acquisition and the claim-plane index
 * mutation. The functions are deliberately small seams: conflict discovery,
 * lease acquisition, row construction, and row replacement evolve independently.
 */
import { createHash } from 'node:crypto';
import type { ClaimFacade, ClaimOptions, ClaimResult } from './claims.ts';

type ClaimSession = Parameters<ClaimFacade['claim']>[1];
import type { Lease } from './coordinate-facade.ts';
import type { CoordinateFacade } from './coordinate-runtime.ts';
import {
  asCoordinateClaimError,
  blocks,
  CoordinateClaimError,
  type ClaimSessionLiveness,
  type IndexMutation,
  live,
  RetryIndexMutation,
  type RowLeaseState,
  sameSession,
  type StoredClaimRow,
  stripLease,
  TOLERATED_LEASE_RELEASE_MISS,
} from './coordinate-claims-model.ts';
import { pidAlive } from './proc.ts';
import type { Actor } from './work-envelope.ts';

export function actorFor(host: string, sid: string): Actor {
  return { kind: 'agent', id: `${host}-${sid}`, host, session: sid };
}

function leaseKeyFor(resource: string, host: string, sid: string): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([resource, host, sid]), 'utf8')
    .digest('hex');
  return `bro.fleet.claim.${digest}`;
}

export interface SweepRowsInput {
  rows: StoredClaimRow[];
  now: () => number;
  pidAliveFn?: (pid: number, pidStart?: string) => boolean;
  sessions?: ReadonlyMap<string, ClaimSessionLiveness>;
  bootTimeMs?: number;
}

function sessionKey(host: string, sid: string): string {
  return JSON.stringify([host, sid]);
}

export function sweepRows(input: SweepRowsInput): { liveRows: StoredClaimRow[]; changed: boolean } {
  const liveRows = input.rows.filter(row =>
    live(row, {
      now: input.now(),
      ...(input.pidAliveFn !== undefined ? { pidAliveFn: input.pidAliveFn } : {}),
      fallbackPidAlive: pidAlive,
      ...(input.sessions?.get(sessionKey(row.host, row.sid)) !== undefined
        ? { session: input.sessions.get(sessionKey(row.host, row.sid)) }
        : {}),
      ...(input.bootTimeMs !== undefined ? { bootTimeMs: input.bootTimeMs } : {}),
    })
  );
  return { liveRows, changed: liveRows.length !== input.rows.length };
}

export type SessionLivenessLookup = (
  session: ClaimSession
) => Promise<ClaimSessionLiveness | null | undefined>;

export async function sessionLivenessMap(
  rows: StoredClaimRow[],
  lookup: SessionLivenessLookup | undefined
): Promise<ReadonlyMap<string, ClaimSessionLiveness> | undefined> {
  if (lookup === undefined) return undefined;
  const unique = [...new Map(rows.map(row => [sessionKey(row.host, row.sid), row] as const))];
  const entries = await Promise.all(
    unique.map(async ([key, row]) => {
      const session = await lookup({ host: row.host, sid: row.sid });
      return session === null || session === undefined ? undefined : ([key, session] as const);
    })
  );
  return new Map(entries.filter(entry => entry !== undefined));
}

interface RowLeaseRequest {
  coordinate: CoordinateFacade;
  resource: string;
  host: string;
  sid: string;
  ttlMs: number;
  existing?: StoredClaimRow;
}

function heartbeatFailure(
  result: Extract<Awaited<ReturnType<CoordinateFacade['command']>>, { status: 'error' }>
): boolean {
  return !result.error.code.startsWith('conflict') && result.error.code !== 'not_found';
}

async function heartbeatRowLease(
  request: RowLeaseRequest,
  key: string,
  actor: Actor
): Promise<Lease | undefined> {
  if (request.existing === undefined) return undefined;
  const heartbeat = await request.coordinate.command({
    op: 'lease.heartbeat',
    key,
    token: request.existing.token,
    ttlMs: request.ttlMs,
    actor,
  });
  if (heartbeat.status === 'ok') return heartbeat.value;
  if (heartbeatFailure(heartbeat)) {
    throw new CoordinateClaimError(heartbeat.error.code, heartbeat.error.message);
  }
  return undefined;
}

export async function acquireRowLease(request: RowLeaseRequest): Promise<Lease> {
  const actor = actorFor(request.host, request.sid);
  const key = leaseKeyFor(request.resource, request.host, request.sid);
  const heartbeat = await heartbeatRowLease(request, key, actor);
  if (heartbeat !== undefined) return heartbeat;
  const acquired = await request.coordinate.command({
    op: 'lease.acquire',
    key,
    ttlMs: request.ttlMs,
    actor,
  });
  if (acquired.status === 'error') {
    throw new CoordinateClaimError(acquired.error.code, acquired.error.message);
  }
  return acquired.value;
}

export async function releaseCreatedRowLease(
  coordinate: CoordinateFacade,
  session: ClaimSession,
  state: RowLeaseState
): Promise<void> {
  if (!state.createdLease || state.lease === undefined) return;
  try {
    const released = await coordinate.command({
      op: 'lease.release',
      key: state.lease.key,
      token: state.lease.token,
      actor: actorFor(session.host, session.sid),
    });
    if (released.status === 'error' && !TOLERATED_LEASE_RELEASE_MISS.has(released.error.code)) {
      throw new CoordinateClaimError(released.error.code, released.error.message);
    }
    state.createdLease = false;
  } catch (error) {
    throw asCoordinateClaimError(error);
  }
}

export interface ClaimMutationInput {
  coordinate: CoordinateFacade;
  uri: string;
  session: ClaimSession;
  exclusive: boolean;
  requestedTtl: number;
  leaseTtl: number;
  claimOptions: ClaimOptions;
  now: () => number;
  pidAliveFn: ((pid: number, pidStart?: string) => boolean) | undefined;
  sessionFor: SessionLivenessLookup | undefined;
  bootTimeMs: (() => number) | undefined;
  leaseState: RowLeaseState;
}

function blockedMutation(
  rows: StoredClaimRow[],
  blocker: StoredClaimRow,
  write: boolean
): IndexMutation<ClaimResult> {
  return {
    rows,
    result: { ok: false, conflict: stripLease(blocker) } satisfies ClaimResult,
    write,
  };
}

interface ClaimRowMatch {
  blocker?: StoredClaimRow;
  existing?: StoredClaimRow;
}

function matchingClaimRows(rows: StoredClaimRow[], input: ClaimMutationInput): ClaimRowMatch {
  const matching = rows.filter(row => row.resource === input.uri);
  return {
    blocker: matching.find(row => blocks(row, input.session, input.exclusive)),
    existing: matching.find(row => sameSession(row, input.session)),
  };
}

function retryableFirstClaim(error: unknown, existing: StoredClaimRow | undefined): boolean {
  if (existing !== undefined) return false;
  if (!(error instanceof CoordinateClaimError)) return false;
  return error.code.startsWith('conflict');
}

function leaseMutationError(error: unknown, existing: StoredClaimRow | undefined): Error {
  if (retryableFirstClaim(error, existing)) return new RetryIndexMutation();
  return error instanceof Error ? error : new Error(String(error));
}

function reusableCreatedLease(state: RowLeaseState, existing: StoredClaimRow | undefined): boolean {
  return state.lease !== undefined && existing === undefined && state.createdLease;
}

function staleHeartbeatLease(state: RowLeaseState, existing: StoredClaimRow | undefined): boolean {
  return state.lease !== undefined && existing === undefined && !state.createdLease;
}

async function ensureMutationLease(
  input: ClaimMutationInput,
  existing: StoredClaimRow | undefined
): Promise<void> {
  // A lease carried across a CAS retry is safe to republish only when this
  // mutation created it for a row that was never committed. If it began as a
  // heartbeat of an indexed row and that row disappeared, the disappearing
  // row may already have released the lease: acquire a fresh fence instead.
  if (reusableCreatedLease(input.leaseState, existing)) return;
  if (staleHeartbeatLease(input.leaseState, existing)) input.leaseState.lease = undefined;
  try {
    input.leaseState.lease = await acquireRowLease({
      coordinate: input.coordinate,
      resource: input.uri,
      host: input.session.host,
      sid: input.session.sid,
      ttlMs: input.leaseTtl,
      ...(existing !== undefined ? { existing } : {}),
    });
  } catch (error) {
    throw leaseMutationError(error, existing);
  }
  input.leaseState.createdLease = existing === undefined;
}

function nullable<T>(value: T | null | undefined): T | null {
  return value ?? null;
}

function leaseUntil(requestedTtl: number, current: number): number | null {
  return requestedTtl > 0 ? current + requestedTtl : null;
}

function recordedTtl(requestedTtl: number): number | null {
  return requestedTtl > 0 ? requestedTtl : null;
}

function projectFallback(resource: string): string | null {
  if (!resource.startsWith('role:')) return null;
  const at = resource.lastIndexOf('@');
  return at > 'role:'.length ? resource.slice(at + 1) : null;
}

function buildClaimRow(
  input: ClaimMutationInput,
  existing: StoredClaimRow | undefined,
  lease: Lease,
  current: number
): StoredClaimRow {
  return {
    resource: input.uri,
    host: input.session.host,
    sid: input.session.sid,
    project: input.claimOptions.project ?? projectFallback(input.uri),
    exclusive: input.exclusive,
    leaseUntil: leaseUntil(input.requestedTtl, current),
    // Legacy upsert semantics keep the first acquisition stamp on a
    // same-session renewal while every other lease field refreshes.
    claimedAt: existing?.claimedAt ?? current,
    pid: nullable(input.claimOptions.pid),
    pidStart: nullable(input.claimOptions.pidStart),
    ttlMs: recordedTtl(input.requestedTtl),
    detail: nullable(input.claimOptions.detail),
    leaseKey: lease.key,
    token: lease.token,
  };
}

function replaceClaimRow(
  rows: StoredClaimRow[],
  existing: StoredClaimRow | undefined,
  row: StoredClaimRow
): StoredClaimRow[] {
  if (existing === undefined) return [...rows, row];
  return rows.map(candidate => (candidate === existing ? row : candidate));
}

function successfulMutation(
  rows: StoredClaimRow[],
  input: ClaimMutationInput,
  existing: StoredClaimRow | undefined
): IndexMutation<ClaimResult> {
  const lease = input.leaseState.lease;
  if (lease === undefined) {
    throw new CoordinateClaimError('unavailable', 'claim row lease did not resolve');
  }
  const row = buildClaimRow(input, existing, lease, input.now());
  return {
    rows: replaceClaimRow(rows, existing, row),
    result: { ok: true } satisfies ClaimResult,
    write: true,
  };
}

function sweptRows(before: StoredClaimRow[], after: StoredClaimRow[]): StoredClaimRow[] {
  return before.filter(row => !after.includes(row));
}

async function releaseSweptRowLeases(
  coordinate: CoordinateFacade,
  rows: StoredClaimRow[]
): Promise<void> {
  try {
    for (const row of rows) {
      const released = await coordinate.command({
        op: 'lease.release',
        key: row.leaseKey,
        token: row.token,
        // The row is already proven dead by claim-plane liveness evidence. Its
        // stored owner identity is the only actor the lease backend will match;
        // using it here is cleanup of that dead owner's lease, not authority
        // delegation to the claimant.
        actor: actorFor(row.host, row.sid),
      });
      if (released.status === 'error' && !TOLERATED_LEASE_RELEASE_MISS.has(released.error.code)) {
        throw new CoordinateClaimError(released.error.code, released.error.message);
      }
    }
  } catch (error) {
    throw asCoordinateClaimError(error);
  }
}

/** One index-mutation attempt for a resource claim. The outer CAS retry can
 *  rerun this after another writer commits; conflict policy is therefore
 *  re-read every attempt while the lease slot carries the row lease forward. */
export async function claimIndexMutation(
  input: ClaimMutationInput,
  storedRows: StoredClaimRow[]
): Promise<IndexMutation<ClaimResult>> {
  const sessions = await sessionLivenessMap(storedRows, input.sessionFor);
  const sweep = sweepRows({
    rows: storedRows,
    now: input.now,
    ...(input.pidAliveFn !== undefined ? { pidAliveFn: input.pidAliveFn } : {}),
    ...(sessions !== undefined ? { sessions } : {}),
    ...(input.bootTimeMs !== undefined ? { bootTimeMs: input.bootTimeMs() } : {}),
  });
  await releaseSweptRowLeases(input.coordinate, sweptRows(storedRows, sweep.liveRows));
  const rows = sweep.liveRows;
  const match = matchingClaimRows(rows, input);
  if (match.blocker !== undefined) return blockedMutation(rows, match.blocker, sweep.changed);
  await ensureMutationLease(input, match.existing);
  return successfulMutation(rows, input, match.existing);
}
