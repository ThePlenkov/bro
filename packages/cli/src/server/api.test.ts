import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createEmptyLock,
  createServerEndpointsProjection,
  SERVER_ENDPOINTS_PROJECTION_KEY,
  serverEndpointPath,
  writeBroLockAtomic,
  type CommandSlotContract,
  type QuerySlotContract,
} from '@broject/core';
import { tmpDir } from '../commands/testrepo.ts';
import { BroApiServer, BroServerError, loadBroServerSurface } from './api.ts';

const TOKEN = 'test-operator-token';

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

function auth(): Record<string, string> {
  return { authorization: `Bearer ${TOKEN}` };
}

function lockPath(): string {
  return join(tmpDir('bro-server-api-'), 'bro.lock');
}

function writeProjectedLock(path: string): void {
  const lock = createEmptyLock('0.3.4', '2026-01-01T00:00:00.000Z');
  lock.slots = {
    [COMMAND.id]: { mode: 'single', active: ['@broject/tasks'], disabled: [] },
    [QUERY.id]: { mode: 'multi', active: ['@broject/tasks', '@corp/tasks'], disabled: [] },
  };
  lock.projections[SERVER_ENDPOINTS_PROJECTION_KEY] = createServerEndpointsProjection(
    [COMMAND, QUERY],
    lock.slots
  );
  writeBroLockAtomic(path, lock);
}

async function startServer(path: string): Promise<BroApiServer> {
  const server = new BroApiServer({ lockPath: path, token: TOKEN });
  await server.start();
  return server;
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

test('construction refuses a missing operator token before any bind', () => {
  assert.throws(
    () => new BroApiServer({ lockPath: lockPath(), token: ' ' }),
    (error: unknown) => error instanceof BroServerError && error.code === 'server.token_missing'
  );
});

test('a missing lockfile boots as the zero-plugin surface with explicit lifecycle', async () => {
  const server = new BroApiServer({ lockPath: lockPath(), token: TOKEN });
  assert.equal(server.state, 'stopped');
  const address = await server.start();
  assert.equal(server.state, 'listening');
  assert.equal(address.host, '127.0.0.1');
  assert.equal((await server.start()).port, address.port);

  const unauthorized = await fetch(`${address.url}/api/v1/health`);
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get('www-authenticate'), 'Bearer realm="bro"');

  const health = await fetch(`${address.url}/api/v1/health`, { headers: auth() });
  assert.equal(health.status, 200);
  assert.deepEqual(await json(health), {
    ok: true,
    lock: { present: false, endpoints: 0 },
    state: 'listening',
  });

  const endpoints = await fetch(`${address.url}/api/v1/endpoints`, { headers: auth() });
  assert.equal(endpoints.status, 200);
  assert.deepEqual(await json(endpoints), { schema: 'bro-73.serverEndpoints.v1', endpoints: [] });

  await server.stop();
  assert.equal(server.state, 'stopped');
  assert.equal(server.address, null);
  await server.stop();
});

test('the bearer auth scheme is case-insensitive per RFC 7235', async () => {
  const server = await startServer(lockPath());
  const address = server.address;
  assert.ok(address !== null);
  for (const scheme of ['bearer', 'BEARER', 'Bearer']) {
    const response: Response = await fetch(`${address.url}/api/v1/health`, {
      headers: { authorization: `${scheme} ${TOKEN}` },
    });
    assert.equal(response.status, 200, scheme);
  }
  await server.stop();
});

test('projected command and query routes mount with lockfile provenance and loud 501 execution', async () => {
  const path = lockPath();
  writeProjectedLock(path);
  const server = await startServer(path);
  const address = server.address;
  assert.ok(address !== null);

  const queryPath = serverEndpointPath(QUERY.id);
  const query = await fetch(`${address.url}${queryPath}`, { headers: auth() });
  assert.equal(query.status, 501);
  assert.deepEqual(await json(query), {
    error: 'facade execution is not implemented in the BRO-73.1 server skeleton',
    code: 'server.execution_unimplemented',
    slot: QUERY.id,
    shape: 'query',
    timeoutMs: QUERY.timeoutMs,
    mode: 'multi',
    implementations: ['@broject/tasks', '@corp/tasks'],
  });

  const wrongMethod = await fetch(`${address.url}${queryPath}`, {
    method: 'POST',
    headers: auth(),
  });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET');

  const command = await fetch(`${address.url}${serverEndpointPath(COMMAND.id)}`, {
    method: 'POST',
    headers: auth(),
    body: '{}',
  });
  assert.equal(command.status, 501);
  assert.equal((await json(command)).shape, 'command');

  const absent = await fetch(`${address.url}/api/v1/slots/%40broject%2Fevent.session.start`, {
    headers: auth(),
  });
  assert.equal(absent.status, 404);
  await server.stop();
});

test('an endpoint without a filled slot is corrupt lock data, never a mounted feature', () => {
  const path = lockPath();
  const lock = createEmptyLock('0.3.4', '2026-01-01T00:00:00.000Z');
  lock.projections[SERVER_ENDPOINTS_PROJECTION_KEY] = createServerEndpointsProjection([QUERY], {
    [QUERY.id]: { mode: 'multi', active: ['@broject/tasks'], disabled: [] },
  });
  writeBroLockAtomic(path, lock);
  assert.throws(
    () => loadBroServerSurface(path),
    (error: unknown) =>
      error instanceof BroServerError && error.code === 'server.projection_inconsistent'
  );
});

test('a malformed endpoint projection is invalid lock data before binding', () => {
  const path = lockPath();
  const lock = createEmptyLock('0.3.4', '2026-01-01T00:00:00.000Z');
  lock.projections[SERVER_ENDPOINTS_PROJECTION_KEY] = {
    schema: 'bro-73.serverEndpoints.v0',
    endpoints: [],
  };
  writeBroLockAtomic(path, lock);
  assert.throws(
    () => loadBroServerSurface(path),
    (error: unknown) => error instanceof BroServerError && error.code === 'server.lock_invalid'
  );
});

test('malformed lock shape refuses startup before binding', async () => {
  const path = lockPath();
  const lock = createEmptyLock('0.3.4', '2026-01-01T00:00:00.000Z') as unknown as {
    slots: unknown;
    projections: Record<string, unknown>;
  };
  lock.slots = [];
  writeFileSync(path, JSON.stringify(lock));
  const server = new BroApiServer({ lockPath: path, token: TOKEN });
  await assert.rejects(server.start(), (error: unknown) => {
    return error instanceof BroServerError && error.code === 'server.lock_invalid';
  });
  assert.equal(server.state, 'stopped');
});

test('restart is the only lockfile reload boundary — no hot runtime resolution', async () => {
  const path = lockPath();
  const server = await startServer(path);
  const first = server.address;
  assert.ok(first !== null);
  writeProjectedLock(path);
  const beforeRestart = await fetch(`${first.url}${serverEndpointPath(QUERY.id)}`, {
    headers: auth(),
  });
  assert.equal(beforeRestart.status, 404);
  await server.stop();
  const second = await server.start();
  const afterRestart = await fetch(`${second.url}${serverEndpointPath(QUERY.id)}`, {
    headers: auth(),
  });
  assert.equal(afterRestart.status, 501);
  await server.stop();
});
