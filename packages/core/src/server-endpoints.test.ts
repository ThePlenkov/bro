import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEmptyLock } from './bro-lock.ts';
import {
  PROJECTION_COMMAND as COMMAND,
  PROJECTION_EVENT as EVENT,
  PROJECTION_QUERY as QUERY,
  byteOrderingProjectionInputs,
  projectionFilledSlots,
  projectionLocked as locked,
  projectionResolutionInput as resolutionInput,
  resolveProjectionFixture,
} from './projection.test-utils.ts';
import { resolveBroLock } from './resolution.ts';
import { TASK_COMMAND_SLOT_CONTRACT, TASK_QUERY_SLOT_CONTRACT } from './task-facade.ts';
import {
  createServerEndpointsProjection,
  parseServerEndpointsProjection,
  SERVER_ENDPOINT_ROUTE_PREFIX,
  SERVER_ENDPOINTS_PROJECTION_KEY,
  SERVER_ENDPOINTS_SCHEMA,
  serverEndpointPath,
  serverEndpointsFromLock,
  ServerEndpointsProjectionError,
  verifyServerEndpointsProjection,
} from './server-endpoints.ts';

test('only filled command and query slots project; event, unfilled, and unknown slots do not', () => {
  const projection = createServerEndpointsProjection(
    [COMMAND, QUERY, EVENT],
    projectionFilledSlots()
  );
  assert.deepEqual(
    projection.endpoints.map(endpoint => ({
      slot: endpoint.slot,
      shape: endpoint.shape,
      method: endpoint.method,
      timeoutMs: endpoint.timeoutMs,
    })),
    [
      { slot: COMMAND.id, shape: 'command', method: 'POST', timeoutMs: 10_000 },
      { slot: QUERY.id, shape: 'query', method: 'GET', timeoutMs: 5_000 },
    ]
  );
});

test('endpoint paths keep a qualified slot in one percent-encoded segment', () => {
  assert.equal(
    serverEndpointPath('@broject/task.command'),
    `${SERVER_ENDPOINT_ROUTE_PREFIX}%40broject%2Ftask.command`
  );
  const projection = createServerEndpointsProjection([COMMAND], {
    [COMMAND.id]: locked(['p'], 'single'),
  });
  assert.equal(projection.endpoints[0]?.path, serverEndpointPath(COMMAND.id));
});

test('endpoint ordering is deterministic byte ordering rather than input object ordering', () => {
  const { first, second, slots } = byteOrderingProjectionInputs();
  const forward = createServerEndpointsProjection([first, second], slots);
  const backward = createServerEndpointsProjection(
    [second, first],
    Object.fromEntries(Object.entries(slots).reverse())
  );
  assert.deepEqual(
    forward.endpoints.map(endpoint => endpoint.slot),
    [second.id, first.id]
  );
  assert.deepEqual(forward, backward);
});

test('a canonical projection parses and a hand-edited route fails loudly', () => {
  const projection = createServerEndpointsProjection([COMMAND], {
    [COMMAND.id]: locked(['p'], 'single'),
  });
  assert.deepEqual(parseServerEndpointsProjection(projection), projection);
  const forged = {
    schema: SERVER_ENDPOINTS_SCHEMA,
    endpoints: [{ ...projection.endpoints[0], path: '/api/v1/admin' }],
  };
  assert.ok(verifyServerEndpointsProjection(forged).length > 0);
  assert.throws(() => parseServerEndpointsProjection(forged), ServerEndpointsProjectionError);
});

test('duplicate or unsorted endpoint rows are corrupt lock data', () => {
  const one = createServerEndpointsProjection([COMMAND], { [COMMAND.id]: locked(['p'], 'single') })
    .endpoints[0];
  const two = {
    ...one,
    slot: '@broject/aak.query',
    shape: 'query' as const,
    method: 'GET' as const,
  };
  const unordered = {
    schema: SERVER_ENDPOINTS_SCHEMA,
    endpoints: [one, two],
  };
  assert.match(
    verifyServerEndpointsProjection(unordered)
      .map(row => row.message)
      .join('\n'),
    /unique and sorted/
  );
});

test('ordering validation compares valid rows across a corrupt row', () => {
  const row = (slot: string) => ({
    slot,
    shape: 'query' as const,
    method: 'GET' as const,
    path: serverEndpointPath(slot),
    timeoutMs: 1,
  });
  const projection = {
    schema: SERVER_ENDPOINTS_SCHEMA,
    endpoints: [row('@broject/z.query'), { corrupt: true }, row('@broject/aa.query')],
  };
  assert.ok(
    verifyServerEndpointsProjection(projection).some(
      rowIssue =>
        rowIssue.path === 'endpoints[2].slot' &&
        rowIssue.message === 'endpoints must be unique and sorted by slot bytes'
    )
  );
});

test('resolution emits server endpoints only for filled command and query slots', () => {
  const result = resolveProjectionFixture();
  const projection = parseServerEndpointsProjection(
    result.lock.projections[SERVER_ENDPOINTS_PROJECTION_KEY]
  );
  assert.deepEqual(
    projection.endpoints.map(endpoint => [endpoint.slot, endpoint.method, endpoint.path]),
    [
      [TASK_COMMAND_SLOT_CONTRACT.id, 'POST', serverEndpointPath(TASK_COMMAND_SLOT_CONTRACT.id)],
      [TASK_QUERY_SLOT_CONTRACT.id, 'GET', serverEndpointPath(TASK_QUERY_SLOT_CONTRACT.id)],
    ]
  );
});

test('an inherited server endpoint projection cannot smuggle an unfilled route', () => {
  const forged = {
    schema: SERVER_ENDPOINTS_SCHEMA,
    endpoints: [
      {
        slot: TASK_QUERY_SLOT_CONTRACT.id,
        shape: 'query',
        method: 'GET',
        path: serverEndpointPath(TASK_QUERY_SLOT_CONTRACT.id),
        timeoutMs: TASK_QUERY_SLOT_CONTRACT.timeoutMs,
      },
    ],
  };
  const result = resolveBroLock(
    resolutionInput({ projections: { [SERVER_ENDPOINTS_PROJECTION_KEY]: forged } })
  );
  assert.deepEqual(result.lock.projections[SERVER_ENDPOINTS_PROJECTION_KEY], {
    schema: SERVER_ENDPOINTS_SCHEMA,
    endpoints: [],
  });
});

test('a pre-BRO-73 lock reads as an empty server surface, never as runtime re-resolution', () => {
  const lock = createEmptyLock('0.3.4', '2026-01-01T00:00:00.000Z');
  assert.deepEqual(serverEndpointsFromLock(lock), createServerEndpointsProjection([], {}));
});
