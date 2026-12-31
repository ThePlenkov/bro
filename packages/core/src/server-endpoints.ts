/**
 * server-endpoints — BRO-73's lockfile projection of the optional API
 * surface.
 *
 * Setup knows the slot contracts and the resolved slot table; runtime knows
 * only `bro.lock`. This module is the bridge between those two facts. It
 * projects filled command slots to POST endpoints and filled query slots to
 * GET endpoints. Event slots never project, and an unfilled slot leaves no
 * route behind. The projection is generated data: operator input cannot
 * amend it and runtime never reconstructs it from plugins or config.
 */
import type { BroLock } from './bro-lock.ts';
import { SetupResolutionError } from './setup-error.ts';
import type { CommandSlotContract, QuerySlotContract, SlotContract } from './slot-contract.ts';
import { isSlotId } from './slot-contract.ts';
import { comparePathBytes } from './tree-manifest.ts';

export const SERVER_ENDPOINTS_PROJECTION_KEY = 'bro-73.serverEndpoints';
export const SERVER_ENDPOINTS_SCHEMA = 'bro-73.serverEndpoints.v1';
export const SERVER_ENDPOINT_ROUTE_PREFIX = '/api/v1/slots/';

export type ServerEndpointShape = 'command' | 'query';
export type ServerEndpointMethod = 'GET' | 'POST';

export interface ProjectedServerEndpoint {
  /** Canonical lockfile slot id — the join key back to `lock.slots`. */
  slot: string;
  shape: ServerEndpointShape;
  method: ServerEndpointMethod;
  /** Canonical URL path. The slot id is one percent-encoded segment, so a
   *  qualified id's namespace slash can never become path structure. */
  path: string;
  /** The contract's per-implementation hard bound, copied at setup because
   *  contracts themselves are not runtime input. */
  timeoutMs: number;
}

export interface ServerEndpointsProjection {
  schema: typeof SERVER_ENDPOINTS_SCHEMA;
  /** Sorted by UTF-8 byte order of `slot`; no duplicates. */
  endpoints: ProjectedServerEndpoint[];
}

export interface ServerEndpointIssue {
  path: string;
  message: string;
}

export class ServerEndpointsProjectionError extends SetupResolutionError {
  readonly issues: readonly ServerEndpointIssue[];

  constructor(issues: readonly ServerEndpointIssue[]) {
    super({
      code: 'server.endpoints_invalid',
      severity: 'error',
      message:
        `server endpoints projection is invalid: ${issues[0]?.path ?? ''} ${issues[0]?.message ?? ''}`.trim(),
      details: { issues: [...issues] },
    });
    this.name = 'ServerEndpointsProjectionError';
    this.issues = Object.freeze([...issues]) as ServerEndpointIssue[];
  }
}

type ProjectableContract = CommandSlotContract | QuerySlotContract;

const ENDPOINT_KEYS = ['slot', 'shape', 'method', 'path', 'timeoutMs'] as const;
const PROJECTION_KEYS = ['schema', 'endpoints'] as const;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function issue(path: string, message: string): ServerEndpointIssue {
  return { path, message };
}

function isProjectable(contract: SlotContract): contract is ProjectableContract {
  return contract.shape === 'command' || contract.shape === 'query';
}

function methodOf(shape: ServerEndpointShape): ServerEndpointMethod {
  return shape === 'command' ? 'POST' : 'GET';
}

/** The one canonical path derivation. Encoding happens at setup and is
 *  verified verbatim at runtime; this is projection validation, never a
 *  runtime resolution step. */
export function serverEndpointPath(slot: string): string {
  return `${SERVER_ENDPOINT_ROUTE_PREFIX}${encodeURIComponent(slot)}`;
}

function endpointFor(contract: ProjectableContract): ProjectedServerEndpoint {
  return {
    slot: contract.id,
    shape: contract.shape,
    method: methodOf(contract.shape),
    path: serverEndpointPath(contract.id),
    timeoutMs: contract.timeoutMs,
  };
}

/** Project exactly the filled command/query slots. Slot ordering is byte
 *  ordering of the canonical slot id, independent of input object order. */
export function createServerEndpointsProjection(
  contracts: readonly SlotContract[],
  slots: BroLock['slots']
): ServerEndpointsProjection {
  const projectable = new Map(
    contracts.filter(isProjectable).map(contract => [contract.id, contract])
  );
  const endpoints = Object.entries(slots).flatMap(([slot, locked]) => {
    const contract = projectable.get(slot);
    return contract === undefined || locked.active.length === 0 ? [] : [endpointFor(contract)];
  });
  endpoints.sort((a, b) => comparePathBytes(a.slot, b.slot));
  return Object.freeze({
    schema: SERVER_ENDPOINTS_SCHEMA,
    endpoints: Object.freeze(endpoints.map(endpoint => Object.freeze(endpoint))),
  }) as ServerEndpointsProjection;
}

function unknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string
): ServerEndpointIssue[] {
  const known = new Set(allowed);
  return Object.keys(value)
    .filter(key => !known.has(key))
    .sort(comparePathBytes)
    .map(key => issue(path === '' ? key : `${path}.${key}`, 'field is not part of the projection'));
}

function validTimeout(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function expectedEndpointMethod(shape: unknown): ServerEndpointMethod | undefined {
  if (shape === 'command') return 'POST';
  if (shape === 'query') return 'GET';
  return undefined;
}

function endpointScalarIssues(
  endpoint: Record<string, unknown>,
  path: string
): ServerEndpointIssue[] {
  const rows = [
    ['slot', typeof endpoint.slot === 'string' && isSlotId(endpoint.slot), 'must be a slot id'],
    [
      'shape',
      endpoint.shape === 'command' || endpoint.shape === 'query',
      'must be command or query',
    ],
    [
      'method',
      endpoint.method === expectedEndpointMethod(endpoint.shape),
      'must be POST for a command or GET for a query',
    ],
    [
      'path',
      typeof endpoint.slot === 'string' && endpoint.path === serverEndpointPath(endpoint.slot),
      'must be the canonical encoded slot path',
    ],
    ['timeoutMs', validTimeout(endpoint.timeoutMs), 'must be a positive finite number'],
  ] as const;
  return rows.filter(([, ok]) => !ok).map(([key, , message]) => issue(`${path}.${key}`, message));
}

function endpointIssues(value: unknown, index: number): ServerEndpointIssue[] {
  const path = `endpoints[${index}]`;
  if (!isObject(value)) return [issue(path, 'must be an object')];
  return [...unknownKeys(value, ENDPOINT_KEYS, path), ...endpointScalarIssues(value, path)];
}

function endpointOrderingIssues(endpoints: unknown[]): ServerEndpointIssue[] {
  const issues: ServerEndpointIssue[] = [];
  let previousValidSlot: string | undefined;
  for (const [index, endpoint] of endpoints.entries()) {
    const slot =
      isObject(endpoint) && typeof endpoint.slot === 'string' ? endpoint.slot : undefined;
    if (slot === undefined) continue;
    if (previousValidSlot !== undefined && comparePathBytes(previousValidSlot, slot) >= 0) {
      issues.push(
        issue(`endpoints[${index}].slot`, 'endpoints must be unique and sorted by slot bytes')
      );
    }
    previousValidSlot = slot;
  }
  return issues;
}

/** Structural and canonical validation of the server endpoint projection.
 *  Empty means the projection can be mounted without consulting contracts,
 *  plugins, aliases, or config. */
export function verifyServerEndpointsProjection(value: unknown): ServerEndpointIssue[] {
  if (!isObject(value)) return [issue('', 'server endpoints projection must be an object')];
  const endpoints = value.endpoints;
  const endpointRows = Array.isArray(endpoints) ? endpoints : [];
  return [
    ...unknownKeys(value, PROJECTION_KEYS, ''),
    ...(value.schema === SERVER_ENDPOINTS_SCHEMA
      ? []
      : [issue('schema', `must be ${SERVER_ENDPOINTS_SCHEMA}`)]),
    ...(Array.isArray(endpoints) ? [] : [issue('endpoints', 'must be an array')]),
    ...endpointRows.flatMap((endpoint, index) => endpointIssues(endpoint, index)),
    ...endpointOrderingIssues(endpointRows),
  ];
}

/** Parse a locked endpoint projection, failing loudly on hand-edited or
 *  non-canonical data. */
export function parseServerEndpointsProjection(value: unknown): ServerEndpointsProjection {
  const issues = verifyServerEndpointsProjection(value);
  if (issues.length > 0) throw new ServerEndpointsProjectionError(issues);
  const projection = value as ServerEndpointsProjection;
  return Object.freeze({
    schema: SERVER_ENDPOINTS_SCHEMA,
    endpoints: Object.freeze(projection.endpoints.map(endpoint => Object.freeze({ ...endpoint }))),
  }) as ServerEndpointsProjection;
}

/** Read the projection from a lock. A pre-BRO-73 lock has no server surface;
 *  a present but malformed projection is corrupt lock data and throws. */
export function serverEndpointsFromLock(lock: BroLock): ServerEndpointsProjection {
  const projection = Object.getOwnPropertyDescriptor(
    lock.projections,
    SERVER_ENDPOINTS_PROJECTION_KEY
  )?.value;
  return projection === undefined
    ? createServerEndpointsProjection([], {})
    : parseServerEndpointsProjection(projection);
}
