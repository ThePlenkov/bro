import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { after, test } from 'node:test';
import {
  type BroLock,
  createEmptyLock,
  createMcpToolsProjection,
  hashPluginTree,
  MCP_TOOLS_PROJECTION_KEY,
  MCP_PROTOCOL_VERSION,
  McpToolsProjectionError,
  type QuerySlotContract,
  type TrustTier,
  writeBroLockAtomic,
} from '@broject/core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import {
  loadProjectedMcpSurface,
  mountProjectedMcpTools,
  ProjectedMcpError,
  projectedToolsList,
  createProjectedMcpServer,
  type ProjectedMcpSurface,
} from './projected.ts';

const QUERY: QuerySlotContract = {
  shape: 'query',
  id: 'task.query',
  semver: '1.0.0',
  supportedModes: ['multi'],
  merge: 'tagged-union',
  timeoutMs: 5_000,
  onError: 'fail-open-with-provenance',
  mcp: { description: 'Read task state.' },
};

class MemoryTransport {
  private peer?: MemoryTransport;
  private queued: JSONRPCMessage[] = [];
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  static pair(): [MemoryTransport, MemoryTransport] {
    const client = new MemoryTransport();
    const server = new MemoryTransport();
    client.peer = server;
    server.peer = client;
    return [client, server];
  }

  async start(): Promise<void> {
    for (let message = this.queued.shift(); message !== undefined; message = this.queued.shift()) {
      this.onmessage?.(message);
    }
  }

  async close(): Promise<void> {
    this.peer = undefined;
    this.onclose?.();
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (this.peer === undefined) throw new Error('Not connected');
    if (this.peer.onmessage === undefined) this.peer.queued.push(message);
    else this.peer.onmessage(message);
  }
}

const temporaryDirs: string[] = [];

after(() => {
  for (const dir of temporaryDirs) rmSync(dir, { recursive: true, force: true });
});

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirs.push(dir);
  return dir;
}

function artifact(ref: string, trustTier: TrustTier): BroLock['plugins'][string] {
  const path = tmpDir(`bro-projected-mcp-${ref.replaceAll('/', '-')}-${trustTier}-`);
  writeFileSync(join(path, 'index.js'), 'export {}\n');
  const tree = hashPluginTree(path);
  return {
    version: '1.0.0',
    origin: path,
    trustTier,
    treeHash: tree.treeHash,
    manifest: tree.entries,
  };
}

function fixtureLock(tiers: TrustTier[] = ['local']): BroLock {
  const refs = tiers.map((tier, index) => `@broject/tasks-${index}`);
  const lock = createEmptyLock('0.3.4', '2026-01-01T00:00:00.000Z');
  lock.slots[QUERY.id] = { mode: 'multi', active: refs, disabled: [] };
  lock.plugins = Object.fromEntries(
    refs.map((ref, index) => [ref, artifact(ref, tiers[index] ?? 'local')])
  );
  const projection = createMcpToolsProjection([QUERY], lock.slots);
  lock.projections[MCP_TOOLS_PROJECTION_KEY] = projection;
  return lock;
}

test('mounting joins projection rows to slots and omits untrusted implementations with provenance', () => {
  const lock = fixtureLock(['local', 'untrusted']);
  const projection = createMcpToolsProjection([QUERY], lock.slots);
  const mounted = mountProjectedMcpTools(lock, projection);
  assert.deepEqual(mounted.tools, []);
  assert.deepEqual(mounted.excluded, [
    {
      slot: QUERY.id,
      name: 'bro_task_query',
      code: 'trust.tier_denied',
      reason: 'untrusted-tier implementations are never mounted as MCP tools',
      implementations: ['@broject/tasks-1'],
    },
  ]);
});

test('a projected row for an unfilled slot is inconsistent lock data, not an empty surface', () => {
  const lock = fixtureLock();
  delete lock.slots[QUERY.id];
  const projection = createMcpToolsProjection([QUERY], {
    [QUERY.id]: { mode: 'multi', active: ['p'], disabled: [] },
  });
  assert.throws(
    () => mountProjectedMcpTools(lock, projection),
    (error: unknown) =>
      error instanceof ProjectedMcpError && error.code === 'mcp.projection_inconsistent'
  );
});

test('mounting parses the projection at the exported boundary before trusting rows', () => {
  const lock = fixtureLock();
  assert.throws(
    () =>
      mountProjectedMcpTools(lock, {
        schema: 'forged',
        protocolVersion: MCP_PROTOCOL_VERSION,
        transports: ['stdio'],
        tools: [],
      } as never),
    McpToolsProjectionError
  );
});

test('an explicitly selected missing lock fails loudly; only the absent default can be empty', () => {
  const path = join(tmpDir('bro-projected-mcp-missing-'), 'absent.lock');
  assert.throws(
    () => loadProjectedMcpSurface(path, { missingLock: 'error' }),
    (error: unknown) => error instanceof ProjectedMcpError && error.code === 'mcp.lock_invalid'
  );
  const surface = loadProjectedMcpSurface(path);
  assert.equal(surface.lockPresent, false);
  assert.deepEqual(surface.tools, []);
});

test('loadProjectedMcpSurface reads the lock once and yields protocol/tool inspection shape', () => {
  const lock = fixtureLock(['verified']);
  const dir = tmpDir('bro-projected-mcp-lock-');
  const path = join(dir, 'bro.lock');
  writeBroLockAtomic(path, lock);
  const surface = loadProjectedMcpSurface(path);
  assert.equal(surface.tools.length, 1);
  assert.deepEqual(surface.excluded, []);
  const listed = projectedToolsList(surface) as {
    protocolVersion: string;
    transports: string[];
    tools: { name: string; inputSchema: { type?: string } }[];
  };
  assert.equal(listed.protocolVersion, MCP_PROTOCOL_VERSION);
  assert.deepEqual(listed.transports, ['stdio']);
  assert.equal(listed.tools[0]?.name, 'bro_task_query');
  assert.equal(listed.tools[0]?.inputSchema.type, 'object');
});

interface ConnectedProjectedServer {
  client: Client;
  server: Awaited<ReturnType<typeof createProjectedMcpServer>>;
  serverMessages: JSONRPCMessage[];
}

function recordServerMessages(
  transport: MemoryTransport,
  messages: JSONRPCMessage[]
): MemoryTransport {
  const send = transport.send.bind(transport);
  transport.send = async message => {
    messages.push(message);
    return send(message);
  };
  return transport;
}

function localFixtureSurface(): ProjectedMcpSurface {
  const lock = fixtureLock(['local']);
  const projection = createMcpToolsProjection([QUERY], lock.slots);
  return {
    lockPresent: true,
    projection,
    ...mountProjectedMcpTools(lock, projection),
  };
}

async function connectProjectedServer(
  surface: ProjectedMcpSurface
): Promise<ConnectedProjectedServer> {
  const server = await createProjectedMcpServer(surface, { name: 'bro-test', version: '0' });
  const client = new Client({ name: 'unit', version: '0' }, { capabilities: {} });
  const [clientTransport, serverTransport] = MemoryTransport.pair();
  const serverMessages: JSONRPCMessage[] = [];
  recordServerMessages(serverTransport, serverMessages);
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return { client, server, serverMessages };
}

function isInitializeReply(
  message: JSONRPCMessage
): message is JSONRPCMessage & { result: { protocolVersion: string } } {
  const result = (message as { result?: unknown }).result;
  if (typeof result !== 'object' || result === null) return false;
  return 'protocolVersion' in result;
}

function negotiatedProtocol(messages: JSONRPCMessage[]): string {
  const initialize = messages.find(isInitializeReply);
  assert.ok(initialize !== undefined);
  return initialize.result.protocolVersion;
}

function onlyListedTool(
  tools: { name: string; inputSchema: { type?: string }; description?: string }[]
) {
  assert.equal(tools.length, 1);
  const tool = tools[0];
  assert.ok(tool !== undefined);
  return tool;
}

function firstContentText(content: unknown): string {
  assert.ok(Array.isArray(content));
  const first = content[0] as { text?: unknown } | undefined;
  assert.ok(typeof first?.text === 'string');
  return first.text;
}

async function skeletonCallPayload(
  client: Client,
  name: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const called = await client.callTool({ name, arguments: args });
  assert.equal(called.isError, true);
  return JSON.parse(firstContentText(called.content)) as Record<string, unknown>;
}

test('MCP protocol handshake pins the v1 projection version and tools/list has valid tool shape', async () => {
  const { client, server, serverMessages } = await connectProjectedServer(localFixtureSurface());
  assert.equal(negotiatedProtocol(serverMessages), MCP_PROTOCOL_VERSION);

  const listed = await client.listTools();
  const tool = onlyListedTool(listed.tools);
  assert.equal(tool.name, 'bro_task_query');
  assert.equal(tool.inputSchema.type, 'object');
  assert.equal(tool.description, 'Read task state.');

  const payload = await skeletonCallPayload(client, 'bro_task_query', { op: 'list' });
  assert.equal(payload.error, 'mcp.execution_unimplemented');
  assert.equal(payload.slot, QUERY.id);
  assert.equal(payload.timeoutMs, QUERY.timeoutMs);

  const unknown = await client.callTool({ name: 'bro_unknown', arguments: {} });
  assert.equal(unknown.isError, true);
  await Promise.all([client.close(), server.close()]);
});

test('an older initialize offer receives the exact locked protocol, never a rederived dialect', async () => {
  const server = await createProjectedMcpServer(localFixtureSurface(), {
    name: 'bro-test',
    version: '0',
  });
  const [clientTransport, serverTransport] = MemoryTransport.pair();
  const serverMessages: JSONRPCMessage[] = [];
  recordServerMessages(serverTransport, serverMessages);
  await server.connect(serverTransport);
  await clientTransport.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'old-client', version: '0' },
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(negotiatedProtocol(serverMessages), MCP_PROTOCOL_VERSION);
  await server.close();
});

test('a malformed locked projection fails startup validation loudly', () => {
  const lock = fixtureLock();
  lock.projections[MCP_TOOLS_PROJECTION_KEY] = {
    schema: 'bro-73.mcpTools.v1',
    protocolVersion: MCP_PROTOCOL_VERSION,
    transports: ['stdio'],
    tools: [{ slot: QUERY.id, name: 'forged' }],
  };
  const dir = tmpDir('bro-projected-mcp-bad-lock-');
  const path = join(dir, 'bro.lock');
  writeBroLockAtomic(path, lock);
  assert.throws(
    () => loadProjectedMcpSurface(path),
    (error: unknown) => error instanceof ProjectedMcpError && error.code === 'mcp.lock_invalid'
  );
});
