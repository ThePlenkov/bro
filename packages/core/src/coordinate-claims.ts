/**
 * coordinate-claims — the BRO-71 coordinate composition behind session
 * resource claims. A claim row is small coordination state; the row's lease
 * is a real coordinate lease with a fencing token. Exclusivity is claim-plane
 * policy re-evaluated inside every index mutation attempt; compare-and-set
 * state revisions fence the write, while row leases own acquire/renew/release.
 */
import { dirname, join } from 'node:path';
import {
  CLAIM_DEFAULT_TTL_MS,
  type ClaimFacade,
  type ClaimOptions,
  type ClaimQuery,
  type ClaimReleaseOptions,
  type ClaimRow,
  type ClaimResult,
} from './claims.ts';
import { BD_BACKEND_ID, BD_BACKEND_PLUGIN_REF } from './bd-backend.ts';
import {
  createCoordinateFacadeFromImplementation,
  createReferenceWorkImplementations,
  type CoordinateFacade,
  type CoordinateFacadeOptions,
} from './coordinate-runtime.ts';
import { lockActor, mutateIndex, readIndex } from './coordinate-claims-index.ts';
import {
  actorFor,
  claimIndexMutation,
  releaseCreatedRowLease,
  sessionLivenessMap,
  sweepRows,
  type SessionLivenessLookup,
} from './coordinate-claims-lease.ts';
import {
  asCoordinateClaimError,
  CoordinateClaimError,
  type IndexMutation,
  type RowLeaseState,
  sameSession,
  type StoredClaimRow,
  stripLease,
  TOLERATED_LEASE_RELEASE_MISS,
} from './coordinate-claims-model.ts';
import { ledgerDbPath } from './ledger-store.ts';
import type { TaskCommandImplementation } from './task-facade.ts';
import type { ImplResult } from './work-envelope.ts';

/** BRO-71 leases require a positive TTL. The legacy claim contract's
 *  ttlMs:0 means no expiry; the pilot maps that to a decade rather than
 *  silently inventing a non-expiring lease primitive the facade lacks. */
const NO_EXPIRY_LEASE_TTL_MS = 10 * 365 * 24 * 60 * 60 * 1000;
const TASK_PREFIX = 'task:';

type ClaimSession = Parameters<ClaimFacade['claim']>[1];

export interface CoordinateClaimsOptions {
  coordinate: CoordinateFacade;
  taskCommand?: TaskCommandImplementation;
  /** task:* was already delegated to the task plane before this migration.
   *  Preserve that delegation exactly; coordinate leases govern the resource
   *  URI families this pilot actually migrates. */
  taskClaims?: Pick<ClaimFacade, 'claim' | 'release'>;
  /** Session-metadata enrichment seam. The coordinate plane does not own the
   *  session ledger, but the legacy claim contract defaults row.project from
   *  the claimant's session row when the caller did not pass one. */
  projectForSession?: (session: ClaimSession) => Promise<string | null | undefined>;
  /** Minimal ledger-liveness projection used to preserve the legacy release
   *  rules without making the coordinate plane own session storage. */
  sessionFor?: SessionLivenessLookup;
  bootTimeMs?: () => number;
  now?: () => number;
  pidAliveFn?: (pid: number, pidStart?: string) => boolean;
}

function taskId(resource: string): string {
  const id = resource.slice(TASK_PREFIX.length);
  if (id === '' || id.includes(':')) {
    throw new Error(`malformed task claim resource: ${JSON.stringify(resource)}`);
  }
  return id;
}

async function taskResult(
  result: ImplResult<unknown> | Promise<ImplResult<unknown>>
): Promise<void> {
  try {
    const resolved = await result;
    if (resolved.status === 'error') {
      throw new CoordinateClaimError(resolved.error.code, resolved.error.message);
    }
  } catch (error) {
    throw asCoordinateClaimError(error);
  }
}

function requireTaskCommand(
  taskCommand: TaskCommandImplementation | undefined
): TaskCommandImplementation {
  if (taskCommand === undefined) {
    throw new Error('task claims require the locked task.command implementation');
  }
  return taskCommand;
}

async function claimTask(
  taskCommand: TaskCommandImplementation | undefined,
  resource: string,
  host: string,
  sid: string
): Promise<ClaimResult> {
  const result = await requireTaskCommand(taskCommand)({
    op: 'claim',
    id: taskId(resource),
    actor: actorFor(host, sid),
  });
  if (result.status === 'ok') return { ok: true };
  if (result.error.code === 'conflict.claimed' || result.error.code === 'conflict') {
    return { ok: false, conflict: null };
  }
  throw new CoordinateClaimError(result.error.code, result.error.message);
}

async function releaseTask(
  taskCommand: TaskCommandImplementation | undefined,
  resource: string,
  host: string,
  sid: string
): Promise<void> {
  await taskResult(
    requireTaskCommand(taskCommand)({
      op: 'release',
      id: taskId(resource),
      actor: actorFor(host, sid),
    })
  );
}

interface TaskResourceInput {
  options: CoordinateClaimsOptions;
  uri: string;
  session: ClaimSession;
}

function claimTaskResource(
  input: TaskResourceInput,
  claimOptions: ClaimOptions
): Promise<ClaimResult> {
  if (input.options.taskClaims !== undefined) {
    return input.options.taskClaims.claim(input.uri, input.session, claimOptions);
  }
  return claimTask(input.options.taskCommand, input.uri, input.session.host, input.session.sid);
}

function releaseTaskResource(
  input: TaskResourceInput,
  releaseOptions: ClaimReleaseOptions
): Promise<void> {
  if (input.options.taskClaims !== undefined) {
    return input.options.taskClaims.release(input.uri, input.session, releaseOptions);
  }
  return releaseTask(input.options.taskCommand, input.uri, input.session.host, input.session.sid);
}

interface ResourceClaimInput {
  options: CoordinateClaimsOptions;
  uri: string;
  session: ClaimSession;
  claimOptions: ClaimOptions;
  now: () => number;
}

function mutationInput(input: ResourceClaimInput, leaseState: RowLeaseState) {
  const requestedTtl = input.claimOptions.ttlMs ?? CLAIM_DEFAULT_TTL_MS;
  return {
    coordinate: input.options.coordinate,
    uri: input.uri,
    session: input.session,
    exclusive: input.claimOptions.exclusive ?? input.uri.startsWith('role:'),
    requestedTtl,
    leaseTtl: requestedTtl > 0 ? requestedTtl : NO_EXPIRY_LEASE_TTL_MS,
    claimOptions: input.claimOptions,
    now: input.now,
    pidAliveFn: input.options.pidAliveFn,
    sessionFor: input.options.sessionFor,
    bootTimeMs: input.options.bootTimeMs,
    leaseState,
  };
}

async function claimResource(input: ResourceClaimInput): Promise<ClaimResult> {
  const leaseState: RowLeaseState = { createdLease: false };
  const releaseCreatedLease = (): Promise<void> =>
    releaseCreatedRowLease(input.options.coordinate, input.session, leaseState);
  try {
    const outcome = await mutateIndex<ClaimResult>(input.options.coordinate, storedRows =>
      claimIndexMutation(mutationInput(input, leaseState), storedRows)
    );
    if (!outcome.ok) await releaseCreatedLease();
    return outcome;
  } catch (error) {
    try {
      await releaseCreatedLease();
    } catch (releaseError) {
      throw new AggregateError(
        [error, releaseError],
        'claim failed and created-lease cleanup failed'
      );
    }
    throw error;
  }
}

function validateClaimInput(uri: string, session: ClaimSession): void {
  if ([uri, session.host, session.sid].some(value => value === '')) {
    throw new Error('claim needs a non-empty resource URI and session key');
  }
}

interface ReleaseInput {
  coordinate: CoordinateFacade;
  uri: string;
  session: ClaimSession;
}

function failedLeaseRelease(result: ImplResult<unknown>): boolean {
  if (result.status !== 'error') return false;
  return !TOLERATED_LEASE_RELEASE_MISS.has(result.error.code);
}

async function releaseRowLease(row: StoredClaimRow, input: ReleaseInput): Promise<void> {
  try {
    const released = await input.coordinate.command({
      op: 'lease.release',
      key: row.leaseKey,
      token: row.token,
      actor: actorFor(input.session.host, input.session.sid),
    });
    if (failedLeaseRelease(released)) {
      const failure = released as Extract<ImplResult<unknown>, { status: 'error' }>;
      throw new CoordinateClaimError(failure.error.code, failure.error.message);
    }
  } catch (error) {
    throw asCoordinateClaimError(error);
  }
}

async function releaseIndexMutation(
  input: ReleaseInput,
  storedRows: StoredClaimRow[]
): Promise<IndexMutation<undefined>> {
  const row = storedRows.find(
    candidate => candidate.resource === input.uri && sameSession(candidate, input.session)
  );
  if (row === undefined) return { rows: storedRows, result: undefined, write: false };
  // conflict includes the retry-after-CAS shape where the first attempt
  // already released this lease but lost the index write race.
  await releaseRowLease(row, input);
  return {
    rows: storedRows.filter(candidate => candidate !== row),
    result: undefined,
    write: true,
  };
}

function claimListFilters(row: ClaimRow, q: ClaimQuery): boolean {
  if (q.project !== undefined && row.project !== q.project) return false;
  if (q.session !== undefined && !sameSession(row, q.session)) return false;
  return q.resource === undefined || row.resource.startsWith(q.resource);
}

async function resourceClaimOptions(
  options: CoordinateClaimsOptions,
  session: ClaimSession,
  claimOptions: ClaimOptions
): Promise<ClaimOptions> {
  if (claimOptions.project !== undefined || options.projectForSession === undefined) {
    return claimOptions;
  }
  const project = await options.projectForSession(session);
  return project === null || project === undefined ? claimOptions : { ...claimOptions, project };
}

/** ClaimFacade over coordinate leases/state. The public behavior is the
 *  existing claim contract; the storage and exclusion path is BRO-71 typed. */
export function createClaimsFacadeFromCoordinate(options: CoordinateClaimsOptions): ClaimFacade {
  const now = options.now ?? Date.now;
  return {
    async claim(resource, session, o = {}) {
      const uri = resource.trim();
      validateClaimInput(uri, session);
      if (uri.startsWith(TASK_PREFIX)) {
        return claimTaskResource({ options, uri, session }, o);
      }
      const claimOptions = await resourceClaimOptions(options, session, o);
      return claimResource({ options, uri, session, claimOptions, now });
    },

    async release(resource, session, releaseOptions: ClaimReleaseOptions = {}) {
      const uri = resource.trim();
      if (uri === '') return;
      if (uri.startsWith(TASK_PREFIX)) {
        await releaseTaskResource({ options, uri, session }, releaseOptions);
        return;
      }
      const input = { coordinate: options.coordinate, uri, session };
      await mutateIndex(options.coordinate, storedRows => releaseIndexMutation(input, storedRows));
    },

    async list(q: ClaimQuery = {}) {
      const snapshot = await readIndex(options.coordinate, lockActor());
      const sessions = await sessionLivenessMap(snapshot.rows, options.sessionFor);
      return sweepRows({
        rows: snapshot.rows,
        now,
        ...(options.pidAliveFn !== undefined ? { pidAliveFn: options.pidAliveFn } : {}),
        ...(sessions !== undefined ? { sessions } : {}),
        ...(options.bootTimeMs !== undefined ? { bootTimeMs: options.bootTimeMs() } : {}),
      })
        .liveRows.map(stripLease)
        .filter(row => claimListFilters(row, q));
    },
  };
}

/** Convert the claim-plane epoch-ms test clock to the backend's Date clock. */
function backendClock(now: (() => number) | undefined): (() => Date) | undefined {
  return now === undefined ? undefined : () => new Date(now());
}

/** Production composition root for the pilot. It instantiates the locked
 *  reference work plugin once and exposes only ClaimFacade to the command. */
export function createCoordinateClaimsFacade(
  options: Omit<CoordinateFacadeOptions, 'now'> &
    Pick<
      CoordinateClaimsOptions,
      'now' | 'pidAliveFn' | 'taskClaims' | 'projectForSession' | 'sessionFor' | 'bootTimeMs'
    > = {}
): ClaimFacade {
  const {
    now: claimNow,
    pidAliveFn,
    taskClaims,
    projectForSession,
    sessionFor,
    bootTimeMs,
    ...backendOptions
  } = options;
  const store =
    backendOptions.beadsDir === undefined && backendOptions.cwd === undefined
      ? { ...backendOptions, beadsDir: join(dirname(ledgerDbPath()), 'coordinate-claims') }
      : backendOptions;
  const implementations = createReferenceWorkImplementations({
    ...store,
    now: backendClock(claimNow),
  });
  const coordinate = createCoordinateFacadeFromImplementation(implementations.coordinateCommand, {
    implementation: BD_BACKEND_PLUGIN_REF,
    backend: BD_BACKEND_ID,
  });
  return createClaimsFacadeFromCoordinate({
    coordinate,
    taskCommand: implementations.taskCommand,
    taskClaims,
    projectForSession,
    sessionFor,
    bootTimeMs,
    now: claimNow,
    pidAliveFn,
  });
}
