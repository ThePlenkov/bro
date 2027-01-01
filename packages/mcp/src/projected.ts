/**
 * BRO-73 projected MCP host — the lockfile projection over stdio.
 *
 * This module deliberately does not replace the legacy plane-catalog MCP
 * server in this package. That compatibility surface is config/live-plane
 * driven; this surface is setup-generated and runtime-verified. The host
 * reads `bro.lock` once at startup, joins each projected tool back to the
 * slot table, refuses inconsistent rows, and omits any tool whose active
 * implementation set includes an untrusted-tier plugin. Invocation itself
 * remains the same loud skeleton boundary as BRO-73.1's API routes.
 */
import {
  type BroLock,
  createMcpToolsProjection,
  type McpToolsProjection,
  McpToolsProjectionError,
  mcpToolsFromLock,
  parseMcpToolsProjection,
  type ProjectedMcpTool,
  readBroLockDetailed,
  validateBroLockShape,
} from '@broject/core';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';

export type ProjectedMcpErrorCode = 'mcp.lock_invalid' | 'mcp.projection_inconsistent';

export class ProjectedMcpError extends Error {
  constructor(
    readonly code: ProjectedMcpErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'ProjectedMcpError';
  }
}

export interface ExcludedMcpTool {
  slot: string;
  name: string;
  code: 'trust.tier_denied';
  reason: string;
  implementations: string[];
}

export interface ProjectedMcpSurface {
  lockPresent: boolean;
  projection: McpToolsProjection;
  tools: ProjectedMcpTool[];
  excluded: ExcludedMcpTool[];
}

export interface ProjectedMcpServerOptions {
  name?: string;
  version?: string;
}

export interface LoadProjectedMcpSurfaceOptions {
  /** `empty` is the absent-default-lock zero-plugin state; `error` is for an
   *  explicitly operator-selected path, where a typo must not masquerade as
   *  an empty tool surface. */
  missingLock?: 'empty' | 'error';
}

export interface ServeProjectedMcpOptions extends ProjectedMcpServerOptions {
  lockPath: string;
  missingLock?: 'empty' | 'error';
}

function validLockOrThrow(lock: BroLock): void {
  const issues = validateBroLockShape(lock);
  if (issues.length > 0) {
    throw new ProjectedMcpError('mcp.lock_invalid', 'bro.lock failed runtime shape validation', {
      issues,
    });
  }
}

function parseLockedProjection(lock: BroLock): McpToolsProjection {
  try {
    return mcpToolsFromLock(lock);
  } catch (error) {
    if (error instanceof McpToolsProjectionError) {
      throw new ProjectedMcpError('mcp.lock_invalid', 'bro.lock MCP tools projection invalid', {
        issues: [...error.issues],
      });
    }
    throw error;
  }
}

interface ImplementationRow {
  ref: string;
  plugin: BroLock['plugins'][string];
}

function implementationRows(
  lockedPlugins: ReadonlyMap<string, BroLock['plugins'][string]>,
  slot: string,
  active: string[]
): ImplementationRow[] {
  return active.map(ref => {
    const plugin = lockedPlugins.get(ref);
    if (plugin === undefined) {
      throw new ProjectedMcpError(
        'mcp.projection_inconsistent',
        'projected MCP slot activates an unknown plugin',
        { slot, plugin: ref }
      );
    }
    return { ref, plugin };
  });
}

/** Join one projected row back to the lock. The projection is never trusted
 *  on its own: the slot must exist and remain filled in the lockfile slot
 *  table. Untrusted implementations are not mounted. */
function mountOne(
  lockedSlots: ReadonlyMap<string, BroLock['slots'][string]>,
  lockedPlugins: ReadonlyMap<string, BroLock['plugins'][string]>,
  tool: ProjectedMcpTool
): { mounted?: ProjectedMcpTool; excluded?: ExcludedMcpTool } {
  const slot = lockedSlots.get(tool.slot);
  if (slot === undefined || slot.active.length === 0) {
    throw new ProjectedMcpError(
      'mcp.projection_inconsistent',
      'projected MCP tool exists without a filled lockfile slot',
      { slot: tool.slot }
    );
  }
  const plugins = implementationRows(lockedPlugins, tool.slot, slot.active);
  const untrusted = plugins.filter(row => row.plugin.trustTier === 'untrusted').map(row => row.ref);
  if (untrusted.length > 0) {
    return {
      excluded: {
        slot: tool.slot,
        name: tool.name,
        code: 'trust.tier_denied',
        reason: 'untrusted-tier implementations are never mounted as MCP tools',
        implementations: untrusted,
      },
    };
  }
  return { mounted: tool };
}

/** Verify and mount a projection against a lock. Exclusions are explicit
 *  provenance for the operator; they are not silently dropped state. */
export function mountProjectedMcpTools(
  lock: BroLock,
  projection: McpToolsProjection
): Pick<ProjectedMcpSurface, 'tools' | 'excluded'> {
  const verified = parseMcpToolsProjection(projection);
  const lockedSlots = new Map(Object.entries(lock.slots));
  const lockedPlugins = new Map(Object.entries(lock.plugins));
  const mounted: ProjectedMcpTool[] = [];
  const excluded: ExcludedMcpTool[] = [];
  for (const tool of verified.tools) {
    const result = mountOne(lockedSlots, lockedPlugins, tool);
    if (result.mounted !== undefined) mounted.push(result.mounted);
    if (result.excluded !== undefined) excluded.push(result.excluded);
  }
  return { tools: mounted, excluded };
}

function emptySurface(): ProjectedMcpSurface {
  return {
    lockPresent: false,
    projection: createMcpToolsProjection([], {}),
    tools: [],
    excluded: [],
  };
}

/** Read and verify the locked MCP surface. A missing default lock is the
 *  zero-plugin state; an explicitly selected missing path is input error.
 *  Malformed lock/projection is corrupt local state and startup fails before
 *  the transport speaks to a client. */
export function loadProjectedMcpSurface(
  lockPath: string,
  options: LoadProjectedMcpSurfaceOptions = {}
): ProjectedMcpSurface {
  const read = readBroLockDetailed({ path: lockPath });
  if (read.status === 'missing') {
    if (options.missingLock === 'error') {
      throw new ProjectedMcpError('mcp.lock_invalid', 'explicit bro.lock path does not exist', {
        lockPath,
      });
    }
    return emptySurface();
  }
  if (read.status === 'invalid') {
    throw new ProjectedMcpError('mcp.lock_invalid', `bro.lock is invalid: ${read.reason}`);
  }
  validLockOrThrow(read.lock);
  const projection = parseLockedProjection(read.lock);
  const mounted = mountProjectedMcpTools(read.lock, projection);
  return { lockPresent: true, projection, ...mounted };
}

function wireTool(tool: ProjectedMcpTool): Record<string, unknown> {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: {
      title: tool.slot,
      readOnlyHint: tool.shape === 'query',
    },
  };
}

function textResult(value: unknown): { content: { type: 'text'; text: string }[] } {
  return { content: [{ type: 'text', text: JSON.stringify(value ?? null) }] };
}

function toolError(payload: Record<string, unknown>): {
  content: { type: 'text'; text: string }[];
  isError: true;
} {
  return { ...textResult(payload), isError: true };
}

function callSkeleton(
  tool: ProjectedMcpTool | undefined,
  name: string
): ReturnType<typeof toolError> {
  if (tool === undefined) {
    return toolError({ error: 'unknown MCP tool — enumerate tools/list first', tool: name });
  }
  return toolError({
    error: 'mcp.execution_unimplemented',
    slot: tool.slot,
    shape: tool.shape,
    timeoutMs: tool.timeoutMs,
    tool: tool.name,
  });
}

/** Create the SDK server object without connecting a transport. Tests use
 *  in-memory transports; production v1 connects stdio exactly once. */
export async function createProjectedMcpServer(
  surface: ProjectedMcpSurface,
  options: ProjectedMcpServerOptions = {}
): Promise<Server> {
  const { Server: McpServer } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { CallToolRequestSchema, InitializeRequestSchema, ListToolsRequestSchema } = await import(
    '@modelcontextprotocol/sdk/types.js'
  );
  const serverInfo = { name: options.name ?? 'bro', version: options.version ?? '0.0.0' };
  const capabilities = { tools: {} };
  const server = new McpServer(serverInfo, { capabilities });
  // The lockfile fact is exact, not a backward-negotiation ceiling: an older
  // client offer receives the locked dialect and must decide whether it can
  // speak it (the MCP-standard version-negotiation failure boundary).
  server.setRequestHandler(InitializeRequestSchema, async () => ({
    protocolVersion: surface.projection.protocolVersion,
    capabilities,
    serverInfo,
  }));
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: surface.tools.map(wireTool),
  }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    const name = request.params.name;
    const tool = surface.tools.find(row => row.name === name);
    return callSkeleton(tool, name);
  });
  return server;
}

/** Serve the locked projection over MCP stdio. Startup reads the lock once;
 *  restart after `bro setup` is the only reload boundary. */
export async function serveProjectedMcp(options: ServeProjectedMcpOptions): Promise<void> {
  const surface = loadProjectedMcpSurface(options.lockPath, { missingLock: options.missingLock });
  if (surface.excluded.length > 0) {
    // stdio stdout is the protocol wire; trust provenance belongs on stderr.
    console.error(JSON.stringify({ event: 'bro.mcp.tools_excluded', excluded: surface.excluded }));
  }
  const server = await createProjectedMcpServer(surface, options);
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  await server.connect(new StdioServerTransport());
}

/** Human/CLI inspection shape for `bro mcp --facade --tools`. Excluded rows
 *  stay visible as provenance instead of making trust enforcement silent. */
export function projectedToolsList(surface: ProjectedMcpSurface): Record<string, unknown> {
  return {
    lockPresent: surface.lockPresent,
    schema: surface.projection.schema,
    protocolVersion: surface.projection.protocolVersion,
    transports: [...surface.projection.transports],
    tools: surface.tools.map(wireTool),
    excluded: surface.excluded.map(row => ({ ...row, implementations: [...row.implementations] })),
  };
}
