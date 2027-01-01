/**
 * mcp-tools — BRO-73's lockfile projection of the MCP tool surface.
 *
 * The slot table is the registration mechanism; MCP is one transport-shaped
 * projection of it. Setup projects filled query slots and explicitly
 * agent-safe command slots. Runtime mounts this generated list after joining
 * it back to the lockfile — it never rediscovers planes, plugins, aliases,
 * or config. The legacy plane-catalog `bro mcp` surface is a separate
 * compatibility transport and is not input to this projection.
 */
import { canonicalJson, type BroLock } from './bro-lock.ts';
import { SetupResolutionError } from './setup-error.ts';
import type { CommandSlotContract, QuerySlotContract, SlotContract } from './slot-contract.ts';
import { isSlotId } from './slot-contract.ts';
import {
  byteOrderedUniqueSlotIssues,
  isProjectionObject,
  projectionIssue,
  unknownProjectionKeys,
  validProjectionTimeout,
  type ProjectionIssue,
} from './projection-validation.ts';
import { comparePathBytes } from './tree-manifest.ts';

export const MCP_TOOLS_PROJECTION_KEY = 'bro-73.mcpTools';
export const MCP_TOOLS_SCHEMA = 'bro-73.mcpTools.v1';
export const MCP_PROTOCOL_VERSION = '2025-11-25';
export const MCP_V1_TRANSPORTS = Object.freeze(['stdio']) as readonly ['stdio'];

export type McpToolShape = 'command' | 'query';

/** The invocation envelope common to BRO-71 command/query inputs. More
 *  precise operation typing belongs to TypeScript facade contracts and is
 *  deliberately not copied into the lockfile (BRO-63); the skeleton still
 *  exposes a spec-compliant object root and the discriminating op. */
export const MCP_FACADE_INPUT_SCHEMA = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    op: Object.freeze({ type: 'string' }),
  }),
  required: Object.freeze(['op']),
  additionalProperties: true,
});

export interface ProjectedMcpTool {
  /** Canonical lockfile slot id — the runtime join key back to `lock.slots`. */
  slot: string;
  shape: McpToolShape;
  /** MCP-safe derivation carrying the facade namespace. Slot ids cannot
   *  contain underscores, so `@` can become one extra leading underscore
   *  while `/` and `.` become `_` without merging distinct slot ids. */
  name: string;
  /** Facade-declared prose, or deterministic prose derived from contract
   *  facts when a facade has no richer declaration yet. Never plugin prose. */
  description: string;
  /** JSON Schema 2020-12 object root required by MCP tools. */
  inputSchema: Record<string, unknown>;
  /** Copied at setup because contracts are not runtime input. */
  timeoutMs: number;
}

export interface McpToolsProjection {
  schema: typeof MCP_TOOLS_SCHEMA;
  protocolVersion: typeof MCP_PROTOCOL_VERSION;
  /** v1 is stdio only. HTTP/SSE deployment belongs to the server transport
   *  after auth and session semantics settle; mesh is not a transport. */
  transports: readonly ['stdio'];
  /** Sorted by UTF-8 byte order of `slot`; no duplicates. */
  tools: ProjectedMcpTool[];
}

export type McpToolIssue = ProjectionIssue;

export class McpToolsProjectionError extends SetupResolutionError {
  readonly issues: readonly McpToolIssue[];

  constructor(issues: readonly McpToolIssue[]) {
    super({
      code: 'mcp.tools_invalid',
      severity: 'error',
      message:
        `MCP tools projection is invalid: ${issues[0]?.path ?? ''} ${issues[0]?.message ?? ''}`.trim(),
      details: { issues: [...issues] },
    });
    this.name = 'McpToolsProjectionError';
    this.issues = Object.freeze([...issues]) as McpToolIssue[];
  }
}

type ProjectableContract = CommandSlotContract | QuerySlotContract;

const TOOL_KEYS = ['slot', 'shape', 'name', 'description', 'inputSchema', 'timeoutMs'] as const;
const PROJECTION_KEYS = ['schema', 'protocolVersion', 'transports', 'tools'] as const;

const isObject = isProjectionObject;

const issue = projectionIssue;

function isProjectable(contract: SlotContract): contract is ProjectableContract {
  return contract.shape === 'command' || contract.shape === 'query';
}

/** Canonical MCP name derivation. `@ns/task.query` becomes
 *  `bro__ns_task_query`; unqualified `task.query` becomes `bro_task_query`.
 *  Underscore is outside both slot-segment and registry-namespace grammars,
 *  so the extra `@` underscore keeps qualified and unqualified namespaces
 *  distinct and makes the derivation injective. */
export function mcpToolName(slot: string): string {
  const qualified = slot.startsWith('@');
  const unqualified = qualified ? slot.slice(1) : slot;
  const encoded = [...unqualified].map(ch => (ch === '/' || ch === '.' ? '_' : ch)).join('');
  return qualified ? `bro__${encoded}` : `bro_${encoded}`;
}

function contractExposed(contract: ProjectableContract): boolean {
  return contract.shape === 'query' || contract.mcp?.agentSafe === true;
}

function contractDescription(contract: ProjectableContract): string {
  return contract.mcp?.description ?? `Invoke ${contract.id} (${contract.shape}).`;
}

function copyInputSchema(schema: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(schema)) as Record<string, unknown>;
}

function toolFor(contract: ProjectableContract): ProjectedMcpTool {
  return {
    slot: contract.id,
    shape: contract.shape,
    name: mcpToolName(contract.id),
    description: contractDescription(contract),
    inputSchema: copyInputSchema(MCP_FACADE_INPUT_SCHEMA),
    timeoutMs: contract.timeoutMs,
  };
}

/** Project exactly the exposed filled slots. Queries are read/resource-like
 *  tools by shape; commands enter only when the facade contract explicitly
 *  marks itself agent-safe. Ordering is byte ordering of the canonical slot
 *  id, independent of input object order. */
export function createMcpToolsProjection(
  contracts: readonly SlotContract[],
  slots: BroLock['slots']
): McpToolsProjection {
  const projectable = new Map(
    contracts.filter(isProjectable).map(contract => [contract.id, contract])
  );
  const tools = Object.entries(slots).flatMap(([slot, locked]) => {
    const contract = projectable.get(slot);
    const exposed = contract !== undefined && locked.active.length > 0 && contractExposed(contract);
    return exposed ? [toolFor(contract)] : [];
  });
  tools.sort((a, b) => comparePathBytes(a.slot, b.slot));
  return Object.freeze({
    schema: MCP_TOOLS_SCHEMA,
    protocolVersion: MCP_PROTOCOL_VERSION,
    transports: MCP_V1_TRANSPORTS,
    tools: Object.freeze(tools.map(tool => Object.freeze(tool))),
  }) as McpToolsProjection;
}

const validTimeout = validProjectionTimeout;
const CANONICAL_INPUT_SCHEMA_JSON = canonicalJson(MCP_FACADE_INPUT_SCHEMA);

function validInputSchema(value: unknown): value is Record<string, unknown> {
  if (!isObject(value) || value.type !== 'object') return false;
  return canonicalJson(value) === CANONICAL_INPUT_SCHEMA_JSON;
}

function toolScalarIssues(tool: Record<string, unknown>, path: string): McpToolIssue[] {
  const rows = [
    ['slot', typeof tool.slot === 'string' && isSlotId(tool.slot), 'must be a slot id'],
    ['shape', tool.shape === 'command' || tool.shape === 'query', 'must be command or query'],
    [
      'name',
      typeof tool.slot === 'string' && tool.name === mcpToolName(tool.slot),
      'must be the canonical facade-namespace tool name',
    ],
    [
      'description',
      typeof tool.description === 'string' && tool.description.length > 0,
      'must be non-empty tool prose',
    ],
    [
      'inputSchema',
      validInputSchema(tool.inputSchema),
      'must be the canonical BRO-71 invocation envelope schema',
    ],
    ['timeoutMs', validTimeout(tool.timeoutMs), 'must be a positive finite number'],
  ] as const;
  return rows.filter(([, ok]) => !ok).map(([key, , message]) => issue(`${path}.${key}`, message));
}

function toolIssues(value: unknown, index: number): McpToolIssue[] {
  const path = `tools[${index}]`;
  if (!isObject(value)) return [issue(path, 'must be an object')];
  return [...unknownProjectionKeys(value, TOOL_KEYS, path), ...toolScalarIssues(value, path)];
}

function toolOrderingIssues(rows: unknown[]): McpToolIssue[] {
  return byteOrderedUniqueSlotIssues(rows, 'tools');
}

function transportsValid(value: unknown): boolean {
  return Array.isArray(value) && value.length === 1 && value[0] === 'stdio';
}

/** Structural and canonical validation of the MCP tools projection. Empty
 *  means the projection can be mounted without consulting contracts,
 *  plugins, aliases, or config. */
export function verifyMcpToolsProjection(value: unknown): McpToolIssue[] {
  if (!isObject(value)) return [issue('', 'MCP tools projection must be an object')];
  const tools = value.tools;
  const toolRows = Array.isArray(tools) ? tools : [];
  return [
    ...unknownProjectionKeys(value, PROJECTION_KEYS, ''),
    ...(value.schema === MCP_TOOLS_SCHEMA ? [] : [issue('schema', `must be ${MCP_TOOLS_SCHEMA}`)]),
    ...(value.protocolVersion === MCP_PROTOCOL_VERSION
      ? []
      : [issue('protocolVersion', `must be ${MCP_PROTOCOL_VERSION}`)]),
    ...(transportsValid(value.transports)
      ? []
      : [issue('transports', 'must be exactly ["stdio"]')]),
    ...(Array.isArray(tools) ? [] : [issue('tools', 'must be an array')]),
    ...toolRows.flatMap((tool, index) => toolIssues(tool, index)),
    ...toolOrderingIssues(toolRows),
  ];
}

/** Parse a locked MCP projection, failing loudly on hand-edited or
 *  non-canonical data. */
export function parseMcpToolsProjection(value: unknown): McpToolsProjection {
  const issues = verifyMcpToolsProjection(value);
  if (issues.length > 0) throw new McpToolsProjectionError(issues);
  const projection = value as McpToolsProjection;
  return Object.freeze({
    schema: MCP_TOOLS_SCHEMA,
    protocolVersion: MCP_PROTOCOL_VERSION,
    transports: MCP_V1_TRANSPORTS,
    tools: Object.freeze(
      projection.tools.map(tool =>
        Object.freeze({ ...tool, inputSchema: copyInputSchema(tool.inputSchema) })
      )
    ),
  }) as McpToolsProjection;
}

/** Read the projection from a lock. A pre-BRO-73.2 lock has no MCP surface;
 *  a present but malformed projection is corrupt lock data and throws. */
export function mcpToolsFromLock(lock: BroLock): McpToolsProjection {
  const projection = Object.getOwnPropertyDescriptor(
    lock.projections,
    MCP_TOOLS_PROJECTION_KEY
  )?.value;
  return projection === undefined
    ? createMcpToolsProjection([], {})
    : parseMcpToolsProjection(projection);
}
