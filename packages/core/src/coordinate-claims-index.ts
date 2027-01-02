/**
 * coordinate-claims-index — the small state projection that makes resource
 * claims enumerable. Compare-create uses a short lease once; every subsequent
 * mutation is fenced by state revisions and retries re-read the index.
 */
import type { Lease } from './coordinate-facade.ts';
import type { CoordinateFacade } from './coordinate-runtime.ts';
import type { Actor, CommandResult } from './work-envelope.ts';
import {
  asCoordinateClaimError,
  CoordinateClaimError,
  type ClaimsIndex,
  type IndexMutation,
  type IndexSnapshot,
  parseIndex,
  RetryIndexMutation,
  type StoredClaimRow,
  TOLERATED_LEASE_RELEASE_MISS,
} from './coordinate-claims-model.ts';

const CLAIMS_DIMENSION = 'bro.fleet.claims.v1';
const CLAIMS_INDEX_KEY = 'index';
const CLAIMS_INDEX_LEASE_KEY = 'bro.fleet.claims.v1.index';
const CLAIMS_INDEX_LEASE_TTL_MS = 5_000;
const CLAIMS_INDEX_WAIT_MS = 5_500;
const CLAIMS_INDEX_RETRY_MS = 25;
const CLAIMS_INDEX_MAX_ATTEMPTS = Math.ceil(CLAIMS_INDEX_WAIT_MS / CLAIMS_INDEX_RETRY_MS) + 1;
const INDEX_WRITE_RETRIES = 8;
const INDEX_RETRY = Symbol('claims-index-retry');

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function backoff(attempt: number): Promise<void> {
  return sleep(CLAIMS_INDEX_RETRY_MS * (attempt + 1));
}

export function lockActor(): Actor {
  return { kind: 'system', id: 'bro-claims-index' };
}

async function commandValue<Op extends Parameters<CoordinateFacade['command']>[0]['op']>(
  coordinate: CoordinateFacade,
  input: Extract<Parameters<CoordinateFacade['command']>[0], { op: Op }>
): Promise<import('./coordinate-facade.ts').CoordinateCommandOutput<Op>> {
  const result = await coordinate.command(input);
  if (result.status === 'error') {
    throw new CoordinateClaimError(result.error.code, result.error.message);
  }
  return result.value;
}

export async function readIndex(
  coordinate: CoordinateFacade,
  actor: Actor
): Promise<IndexSnapshot> {
  const result = await coordinate.command({
    op: 'state.get',
    dimension: CLAIMS_DIMENSION,
    key: CLAIMS_INDEX_KEY,
    actor,
  });
  if (result.status === 'error') {
    if (result.error.code === 'not_found') return { rows: [] };
    throw new CoordinateClaimError(result.error.code, result.error.message);
  }
  return { rows: parseIndex(result.value.value), revision: result.value.revision };
}

async function writeIndex(
  coordinate: CoordinateFacade,
  actor: Actor,
  snapshot: IndexSnapshot,
  rows: StoredClaimRow[]
): Promise<void> {
  const input = {
    op: 'state.put' as const,
    dimension: CLAIMS_DIMENSION,
    key: CLAIMS_INDEX_KEY,
    value: { rows } satisfies ClaimsIndex,
    ...(snapshot.revision !== undefined ? { baseRevision: snapshot.revision } : {}),
    actor,
  };
  await commandValue(coordinate, input);
}

interface IndexLeaseAcquisition {
  lease?: Lease;
  conflict?: CoordinateClaimError;
}

function indexLeaseConflict(
  code: string,
  message: string,
  started: number
): CoordinateClaimError | undefined {
  if (!code.startsWith('conflict')) return new CoordinateClaimError(code, message);
  if (Date.now() - started > CLAIMS_INDEX_WAIT_MS) return new CoordinateClaimError(code, message);
  return undefined;
}

async function acquireIndexLease(
  coordinate: CoordinateFacade,
  actor: Actor
): Promise<IndexLeaseAcquisition> {
  const started = Date.now();
  for (let attempt = 0; attempt < CLAIMS_INDEX_MAX_ATTEMPTS; attempt += 1) {
    let acquired: CommandResult<Lease>;
    try {
      acquired = await coordinate.command({
        op: 'lease.acquire',
        key: CLAIMS_INDEX_LEASE_KEY,
        ttlMs: CLAIMS_INDEX_LEASE_TTL_MS,
        actor,
      });
    } catch (error) {
      throw asCoordinateClaimError(error);
    }
    if (acquired.status === 'ok') return { lease: acquired.value };
    const conflict = indexLeaseConflict(acquired.error.code, acquired.error.message, started);
    if (conflict !== undefined) return { conflict };
    await sleep(CLAIMS_INDEX_RETRY_MS);
  }
  return {
    conflict: new CoordinateClaimError('conflict', 'claims index lease wait exhausted'),
  };
}

function checkIndexLeaseRelease(result: CommandResult<unknown>): void {
  if (result.status === 'error' && !TOLERATED_LEASE_RELEASE_MISS.has(result.error.code)) {
    throw new CoordinateClaimError(result.error.code, result.error.message);
  }
}

async function releaseIndexLease(
  coordinate: CoordinateFacade,
  lease: Lease,
  actor: Actor
): Promise<void> {
  try {
    const released = await coordinate.command({
      op: 'lease.release',
      key: CLAIMS_INDEX_LEASE_KEY,
      token: lease.token,
      actor,
    });
    checkIndexLeaseRelease(released);
  } catch (error) {
    throw asCoordinateClaimError(error);
  }
}

async function releaseAfterOperationFailure(
  coordinate: CoordinateFacade,
  lease: Lease,
  actor: Actor
): Promise<void> {
  try {
    await releaseIndexLease(coordinate, lease, actor);
  } catch (error) {
    // The operation's failure is primary. This lease is short-lived, so a
    // secondary cleanup failure converges at expiry instead of masking it.
    void error;
  }
}

async function withIndexLock<T>(
  coordinate: CoordinateFacade,
  operation: (actor: Actor) => Promise<T>
): Promise<T> {
  const actor = lockActor();
  const acquisition = await acquireIndexLease(coordinate, actor);
  if (acquisition.conflict !== undefined) throw acquisition.conflict;
  if (acquisition.lease === undefined) {
    throw new CoordinateClaimError('unavailable', 'claims index lease did not resolve');
  }
  let result: T;
  try {
    result = await operation(actor);
  } catch (error) {
    await releaseAfterOperationFailure(coordinate, acquisition.lease, actor);
    throw error;
  }
  await releaseIndexLease(coordinate, acquisition.lease, actor);
  return result;
}

/** Ensure the index row exists. This lease protects only compare-and-create;
 *  once the row exists every mutation is fenced by state.put baseRevision CAS. */
async function ensureIndex(coordinate: CoordinateFacade): Promise<void> {
  const first = await readIndex(coordinate, lockActor());
  if (first.revision !== undefined) return;
  await withIndexLock(coordinate, async lockOwner => {
    const current = await readIndex(coordinate, lockOwner);
    if (current.revision === undefined) {
      await writeIndex(coordinate, lockOwner, current, []);
    }
  });
}

function revisionConflict(error: unknown): boolean {
  return error instanceof CoordinateClaimError && error.code === 'conflict.revision';
}

function mutationRetryable(error: unknown, attempt: number): boolean {
  return error instanceof RetryIndexMutation && attempt + 1 < INDEX_WRITE_RETRIES;
}

async function runMutation<T>(
  mutate: (rows: StoredClaimRow[]) => Promise<IndexMutation<T>>,
  rows: StoredClaimRow[],
  attempt: number
): Promise<IndexMutation<T> | typeof INDEX_RETRY> {
  try {
    return await mutate(rows);
  } catch (error) {
    if (!mutationRetryable(error, attempt)) throw error;
    await backoff(attempt);
    return INDEX_RETRY;
  }
}

function writeRetryable(error: unknown, attempt: number): boolean {
  return revisionConflict(error) && attempt + 1 < INDEX_WRITE_RETRIES;
}

interface WriteMutationInput<T> {
  coordinate: CoordinateFacade;
  actor: Actor;
  snapshot: IndexSnapshot;
  mutation: IndexMutation<T>;
  attempt: number;
}

async function writeMutation<T>(input: WriteMutationInput<T>): Promise<boolean> {
  try {
    await writeIndex(input.coordinate, input.actor, input.snapshot, input.mutation.rows);
    return true;
  } catch (error) {
    if (!writeRetryable(error, input.attempt)) throw error;
    await backoff(input.attempt);
    return false;
  }
}

/** Read-modify-write the claims index with revision CAS as the fence. A stale
 *  writer loses conflict.revision even if its creation lease expired; retries
 *  re-read both the rows and the conflict policy before writing. */
export async function mutateIndex<T>(
  coordinate: CoordinateFacade,
  mutate: (rows: StoredClaimRow[]) => Promise<IndexMutation<T>>
): Promise<T> {
  await ensureIndex(coordinate);
  for (let attempt = 0; attempt < INDEX_WRITE_RETRIES; attempt += 1) {
    const actor = lockActor();
    const snapshot = await readIndex(coordinate, actor);
    const mutation = await runMutation(mutate, snapshot.rows, attempt);
    if (mutation === INDEX_RETRY) continue;
    if (!mutation.write) return mutation.result;
    const written = await writeMutation({ coordinate, actor, snapshot, mutation, attempt });
    if (written) return mutation.result;
  }
  throw new CoordinateClaimError('unavailable', 'claims index write did not converge');
}
