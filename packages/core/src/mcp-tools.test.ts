import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEmptyLock } from './bro-lock.ts';
import {
  createMcpToolsProjection,
  MCP_FACADE_INPUT_SCHEMA,
  MCP_PROTOCOL_VERSION,
  MCP_TOOLS_PROJECTION_KEY,
  MCP_TOOLS_SCHEMA,
  mcpToolName,
  mcpToolsFromLock,
  McpToolsProjectionError,
  parseMcpToolsProjection,
  verifyMcpToolsProjection,
} from './mcp-tools.ts';
import {
  PROJECTION_COMMAND as COMMAND,
  PROJECTION_EVENT,
  PROJECTION_QUERY,
  byteOrderingProjectionInputs,
  projectionFilledSlots,
  projectionLocked as locked,
  projectionResolutionInput as resolutionInput,
  resolveProjectionFixture,
} from './projection.test-utils.ts';
import { resolveBroLock } from './resolution.ts';
import { TASK_COMMAND_SLOT_CONTRACT, TASK_QUERY_SLOT_CONTRACT } from './task-facade.ts';
import type { CommandSlotContract, QuerySlotContract } from './slot-contract.ts';

const SAFE_COMMAND: CommandSlotContract = {
  ...COMMAND,
  id: '@broject/safe.command',
  mcp: {
    agentSafe: true,
    description: 'Run the facade-declared safe command.',
  },
};

const QUERY: QuerySlotContract = {
  ...PROJECTION_QUERY,
  mcp: { description: 'Read task state.' },
};

const EVENT = PROJECTION_EVENT;

test('filled query and explicitly agent-safe command slots project; plain command, event, unfilled, and unknown slots do not', () => {
  const projection = createMcpToolsProjection([COMMAND, SAFE_COMMAND, QUERY, EVENT], {
    ...projectionFilledSlots(),
    [SAFE_COMMAND.id]: locked(['@broject/tasks'], 'single'),
  });
  assert.deepEqual(
    projection.tools.map(tool => [tool.slot, tool.shape, tool.name, tool.timeoutMs]),
    [
      [SAFE_COMMAND.id, 'command', 'bro__broject_safe_command', 10_000],
      [QUERY.id, 'query', 'bro__broject_task_query', 5_000],
    ]
  );
  assert.equal(projection.protocolVersion, MCP_PROTOCOL_VERSION);
  assert.deepEqual(projection.transports, ['stdio']);
});

test('tool naming carries a qualified facade namespace and remains injective for the slot grammar', () => {
  assert.equal(mcpToolName('task.query'), 'bro_task_query');
  assert.equal(mcpToolName('@broject/task.query'), 'bro__broject_task_query');
  assert.notEqual(mcpToolName('@broject/task.query'), mcpToolName('broject.task.query'));
});

test('core facade MCP declarations are immutable setup input', () => {
  assert.equal(Object.isFrozen(TASK_QUERY_SLOT_CONTRACT.mcp), true);
});

test('an omitted facade description uses the deterministic BRO-63 fallback', () => {
  const bare = { ...PROJECTION_QUERY, id: '@broject/bare.query' };
  const projection = createMcpToolsProjection([bare], { [bare.id]: locked(['p'], 'multi') });
  assert.equal(projection.tools[0]?.description, `Invoke ${bare.id} (${bare.shape}).`);
});

test('facade-declared description projects verbatim; every v1 tool uses the BRO-71 op envelope schema', () => {
  const projection = createMcpToolsProjection([SAFE_COMMAND, QUERY], {
    [SAFE_COMMAND.id]: locked(['p'], 'single'),
    [QUERY.id]: locked(['p'], 'multi'),
  });
  const command = projection.tools.find(tool => tool.slot === SAFE_COMMAND.id);
  const query = projection.tools.find(tool => tool.slot === QUERY.id);
  assert.equal(command?.description, 'Run the facade-declared safe command.');
  assert.deepEqual(command?.inputSchema, MCP_FACADE_INPUT_SCHEMA);
  assert.equal(query?.description, 'Read task state.');
  assert.deepEqual(query?.inputSchema, MCP_FACADE_INPUT_SCHEMA);
});

test('tool ordering is deterministic byte ordering rather than input object ordering', () => {
  const { first, second, slots } = byteOrderingProjectionInputs();
  const forward = createMcpToolsProjection([first, second], slots);
  const backward = createMcpToolsProjection(
    [second, first],
    Object.fromEntries(Object.entries(slots).reverse())
  );
  assert.deepEqual(
    forward.tools.map(tool => tool.slot),
    [second.id, first.id]
  );
  assert.deepEqual(forward, backward);
});

test('a canonical projection parses and hand-edited tool shape fails loudly', () => {
  const projection = createMcpToolsProjection([QUERY], { [QUERY.id]: locked(['p'], 'multi') });
  assert.deepEqual(parseMcpToolsProjection(projection), projection);
  const forged = {
    ...projection,
    tools: [{ ...projection.tools[0], name: 'bro_admin', inputSchema: { type: 'string' } }],
  };
  const messages = verifyMcpToolsProjection(forged).map(row => `${row.path}: ${row.message}`);
  assert.ok(messages.some(row => row.includes('tools[0].name')));
  assert.ok(messages.some(row => row.includes('tools[0].inputSchema')));
  assert.throws(() => parseMcpToolsProjection(forged), McpToolsProjectionError);
});

test('a hand-edited narrower or wider input schema is non-canonical lock data', () => {
  const projection = createMcpToolsProjection([QUERY], { [QUERY.id]: locked(['p'], 'multi') });
  const wider = {
    ...projection,
    tools: [
      {
        ...projection.tools[0],
        inputSchema: { ...MCP_FACADE_INPUT_SCHEMA, additionalProperties: false },
      },
    ],
  };
  assert.ok(
    verifyMcpToolsProjection(wider).some(
      row => row.path === 'tools[0].inputSchema' && row.message.includes('canonical')
    )
  );
});

test('protocol version and transports are canonical v1 facts', () => {
  const projection = createMcpToolsProjection([], {});
  assert.deepEqual(parseMcpToolsProjection(projection).transports, ['stdio']);
  assert.ok(
    verifyMcpToolsProjection({ ...projection, protocolVersion: '2024-11-05' }).some(
      row => row.path === 'protocolVersion'
    )
  );
  assert.ok(
    verifyMcpToolsProjection({ ...projection, transports: ['stdio', 'http'] }).some(
      row => row.path === 'transports'
    )
  );
});

test('duplicate or unsorted tool rows are corrupt lock data', () => {
  const one = createMcpToolsProjection([QUERY], { [QUERY.id]: locked(['p'], 'multi') }).tools[0];
  const two = { ...one, slot: '@broject/aak.query', name: mcpToolName('@broject/aak.query') };
  const unordered = { ...createMcpToolsProjection([], {}), tools: [one, two] };
  assert.match(
    verifyMcpToolsProjection(unordered)
      .map(row => row.message)
      .join('\n'),
    /unique and sorted/
  );
});

test('resolution emits MCP tools only for filled exposed command and query slots', () => {
  const result = resolveProjectionFixture();
  const projection = parseMcpToolsProjection(result.lock.projections[MCP_TOOLS_PROJECTION_KEY]);
  assert.deepEqual(
    projection.tools.map(tool => [tool.slot, tool.name]),
    [[TASK_QUERY_SLOT_CONTRACT.id, mcpToolName(TASK_QUERY_SLOT_CONTRACT.id)]]
  );
});

test('an inherited MCP projection cannot smuggle an unfilled or unsafe tool', () => {
  const forged = createMcpToolsProjection([SAFE_COMMAND], {
    [SAFE_COMMAND.id]: locked(['p'], 'single'),
  });
  const result = resolveBroLock(
    resolutionInput({ projections: { [MCP_TOOLS_PROJECTION_KEY]: forged } })
  );
  assert.deepEqual(result.lock.projections[MCP_TOOLS_PROJECTION_KEY], {
    schema: MCP_TOOLS_SCHEMA,
    protocolVersion: MCP_PROTOCOL_VERSION,
    transports: ['stdio'],
    tools: [],
  });
});

test('a pre-BRO-73.2 lock reads as an empty MCP surface, never as runtime re-resolution', () => {
  const lock = createEmptyLock('0.3.4', '2026-01-01T00:00:00.000Z');
  assert.deepEqual(mcpToolsFromLock(lock), createMcpToolsProjection([], {}));
});
