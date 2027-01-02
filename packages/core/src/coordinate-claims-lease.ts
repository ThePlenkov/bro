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
  blocks,
  CoordinateClaimError,
  type IndexMutation,
  live,
  RetryIndexMutation,
  type RowLeaseState,
  sameSession,
  type StoredClaimRow,
  stripLease,
} from './coordinate-claims-model.ts';
import { pidAlive } from './proc.ts';
import type { Actor } from './work-envelope.ts';

export function actorFor(host: string, sid: string): Actor {
  return { kind: 'agent', id: `${host}-${sid}`, host, session: sid };
}

function leaseKeyFor(resource: string, host: string, sid: string): string {
  const digest = createHash('sha256').update(`${resource}\0${host}\0${sid}`, 'utf8').digest('hex');
  return `bro.fleet.claim.${digest}`;
}

export function sweepRows(
  rows: StoredClaimRow[],
  now: () => number,
  pidAliveFn: ((pid: number, pidStart?: string) => boolean) | undefined
): { liveRows: StoredClaimRow[]; changed: boolean } {
  const liveRows = rows.filter(row =>
    live(row, {
      now: now(),
      ...(pidAliveFn !== undefined ? { pidAliveFn } : {}),
      fallbackPidAlive: pidAlive,
    })
  );
  return { liveRows, changed: liveRows.length !== rows.length };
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
  await coordinate.command({
    op: 'lease.release',
    key: state.lease.key,
    token: state.lease.token,
    actor: actorFor(session.host, session.sid),
  });
  state.createdLease = false;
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
  leaseState: RowLeaseState;
}

function blockedMutation(
  storedRows: StoredClaimRow[],
  blocker: StoredClaimRow
): IndexMutation<ClaimResult> {
  return {
    rows: storedRows,
    result: { ok: false, conflict: stripLease(blocker) } satisfies ClaimResult,
    write: false,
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

async function ensureMutationLease(
  input: ClaimMutationInput,
  existing: StoredClaimRow | undefined
): Promise<void> {
  if (input.leaseState.lease !== undefined && existing === undefined) return;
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
  return at >= 0 ? resource.slice(at + 1) : null;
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

/** One index-mutation attempt for a resource claim. The outer CAS retry can
 *  rerun this after another writer commits; conflict policy is therefore
 *  re-read every attempt while the lease slot carries the row lease forward. */
export async function claimIndexMutation(
  input: ClaimMutationInput,
  storedRows: StoredClaimRow[]
): Promise<IndexMutation<ClaimResult>> {
  const rows = sweepRows(storedRows, input.now, input.pidAliveFn).liveRows;
  const match = matchingClaimRows(rows, input);
  if (match.blocker !== undefined) return blockedMutation(storedRows, match.blocker);
  await ensureMutationLease(input, match.existing);
  return successfulMutation(rows, input, match.existing);
}
