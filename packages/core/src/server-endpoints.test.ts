import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createEmptyLock } from './bro-lock.ts';
import { COORDINATE_EVENTS_SLOT_CONTRACT } from './coordinate-facade.ts';
import { resolveBroLock, type ResolutionPlugin, type SetupResolutionInput } from './resolution.ts';
import { TASK_COMMAND_SLOT_CONTRACT, TASK_QUERY_SLOT_CONTRACT } from './task-facade.ts';
import { tmpDir } from './testtmp.ts';
import { hashPluginTree } from './tree-manifest.ts';
import type { CommandSlotContract, EventSlotContract, QuerySlotContract } from './slot-contract.ts';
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

const COMMAND: CommandSlotContract = {
  shape: 'command',
  id: '@broject/task.command',
  semver: '1.0.0',
  supportedModes: ['single'],
  timeoutMs: 10_000,
};

const QUERY: QuerySlotContract = {
  shape: 'query',
  id: '@broject/task.query',
  semver: '1.0.0',
  supportedModes: ['single', 'multi'],
  merge: 'tagged-union',
  timeoutMs: 5_000,
  onError: 'fail-open-with-provenance',
};

const EVENT: EventSlotContract = {
  shape: 'event',
  id: '@broject/event.session.start',
  semver: '1.0.0',
  supportedModes: ['multi'],
  phases: ['observe'],
  maxReentrancyDepth: 0,
  timeoutMs: 100,
};

function locked(active: string[]) {
  return { mode: 'multi' as const, active, disabled: [] };
}

interface TestImplementation {
  ref: string;
  slot: string;
  phases?: ('validate' | 'transform' | 'observe')[];
}

function artifactPlugin(spec: TestImplementation): ResolutionPlugin {
  const path = tmpDir(`bro-server-plugin-${spec.ref.replaceAll('/', '-')}-`);
  writeFileSync(join(path, 'index.js'), 'export {}\n');
  return {
    ref: spec.ref,
    version: '1.0.0',
    origin: { type: 'file', path, treeHash: hashPluginTree(path).treeHash },
    implements: [
      {
        slot: spec.slot,
        semver: '^1',
        ...(spec.phases === undefined ? {} : { phases: spec.phases }),
      },
    ],
  };
}

function resolutionInput(overrides: Partial<SetupResolutionInput>): SetupResolutionInput {
  return { coreVersion: '0.3.4', generatedAt: '2026-01-01T00:00:00.000Z', ...overrides };
}

test('only filled command and query slots project; event, unfilled, and unknown slots do not', () => {
  const projection = createServerEndpointsProjection([COMMAND, QUERY, EVENT], {
    [COMMAND.id]: locked(['@broject/tasks']),
    [QUERY.id]: locked(['@broject/tasks']),
    [EVENT.id]: locked(['@broject/hooks']),
    '@broject/unfilled.query': locked([]),
    '@broject/unknown.query': locked(['@broject/tasks']),
  });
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
  const projection = createServerEndpointsProjection([COMMAND], { [COMMAND.id]: locked(['p']) });
  assert.equal(projection.endpoints[0]?.path, serverEndpointPath(COMMAND.id));
});

test('endpoint ordering is deterministic byte ordering rather than input object ordering', () => {
  const first = { ...QUERY, id: '@broject/z.query' };
  const second = { ...QUERY, id: '@broject/aa.query' };
  const slots = {
    [first.id]: locked(['p']),
    [second.id]: locked(['p']),
  };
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
  const projection = createServerEndpointsProjection([COMMAND], { [COMMAND.id]: locked(['p']) });
  assert.deepEqual(parseServerEndpointsProjection(projection), projection);
  const forged = {
    schema: SERVER_ENDPOINTS_SCHEMA,
    endpoints: [{ ...projection.endpoints[0], path: '/api/v1/admin' }],
  };
  assert.ok(verifyServerEndpointsProjection(forged).length > 0);
  assert.throws(() => parseServerEndpointsProjection(forged), ServerEndpointsProjectionError);
});

test('duplicate or unsorted endpoint rows are corrupt lock data', () => {
  const one = createServerEndpointsProjection([COMMAND], { [COMMAND.id]: locked(['p']) })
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
  const commandPlugin = artifactPlugin({
    ref: '@broject/task-command',
    slot: TASK_COMMAND_SLOT_CONTRACT.id,
  });
  const queryPlugin = artifactPlugin({
    ref: '@broject/task-query',
    slot: TASK_QUERY_SLOT_CONTRACT.id,
  });
  const eventPlugin = artifactPlugin({
    ref: '@broject/coordinate-events',
    slot: COORDINATE_EVENTS_SLOT_CONTRACT.id,
    phases: ['observe'],
  });
  const result = resolveBroLock(
    resolutionInput({
      plugins: [commandPlugin, queryPlugin, eventPlugin],
      slots: {
        [TASK_COMMAND_SLOT_CONTRACT.id]: { mode: 'single', active: [commandPlugin.ref] },
        [TASK_QUERY_SLOT_CONTRACT.id]: { mode: 'multi', active: [queryPlugin.ref] },
        [COORDINATE_EVENTS_SLOT_CONTRACT.id]: { mode: 'multi', active: [eventPlugin.ref] },
      },
    })
  );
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
