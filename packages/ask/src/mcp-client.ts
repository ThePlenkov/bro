import { httpChannel } from './transports/mcp-http.ts';
import {
  isObject,
  protocolError,
  type RpcChannel,
  type RpcResponse,
} from './transports/mcp-rpc.ts';
import { stdioChannel } from './transports/mcp-stdio.ts';
import { TransportFailure, withDeadline } from './transports/shared.ts';

export type McpBinding = ({ kind: 'stdio'; command: string[] } | { kind: 'http'; url: string }) & {
  maxAnswerChars?: number;
};

const MAX_TOOL_PAGES = 10;

function toolName(tool: unknown): string {
  if (!isObject(tool) || typeof tool.name !== 'string') {
    throw protocolError('tools/list: invalid tool name');
  }
  return tool.name;
}

/** One session per configured advisor per run, never a process-global cache.
 * Concurrent steps share each discovery page, not their call ids or answers. */
export class McpSession {
  private readonly channel: RpcChannel;
  private readonly tools = new Set<string>();
  private cursor?: string;
  private pages = 0;
  private discovery?: { controller: AbortController; page: Promise<void> };
  private callers = 0;
  private version?: string;
  private nextId = 1;

  constructor(binding: McpBinding, onClose?: () => void) {
    const limit = binding.maxAnswerChars ?? 65536;
    this.channel =
      binding.kind === 'http'
        ? httpChannel(binding.url, limit, onClose)
        : stdioChannel(binding.command, limit, onClose);
  }

  private async request(method: string, params: Record<string, unknown>, signal: AbortSignal) {
    signal.throwIfAborted();
    const id = this.nextId++;
    const response = await this.channel.send(
      { jsonrpc: '2.0', id, method, params },
      signal,
      this.version
    );
    if (response?.id !== id) throw protocolError(`expected JSON-RPC response id ${id}`);
    if (response.error) throw response.error;
    return response;
  }

  private async initialize(signal: AbortSignal): Promise<void> {
    const { result: hello } = await this.request(
      'initialize',
      {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'bro-ask', version: '1' },
      },
      signal
    );
    if (!isObject(hello) || typeof hello.protocolVersion !== 'string') {
      throw protocolError('initialize: missing MCP protocolVersion');
    }
    await this.channel.send(
      {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
        params: {},
      },
      signal,
      hello.protocolVersion
    );
    this.version = hello.protocolVersion;
  }

  private async listPage(signal: AbortSignal): Promise<void> {
    if (this.version === undefined) await this.initialize(signal);
    const params = this.cursor === undefined ? {} : { cursor: this.cursor };
    const { result: listing } = await this.request('tools/list', params, signal);
    if (!isObject(listing) || !Array.isArray(listing.tools)) {
      throw protocolError('tools/list: missing tools array');
    }
    if (listing.nextCursor !== undefined && typeof listing.nextCursor !== 'string') {
      throw protocolError('tools/list: invalid cursor');
    }
    for (const name of listing.tools.map(toolName)) this.tools.add(name);
    this.cursor = listing.nextCursor;
    this.pages++;
  }

  private async discover(tool: string, signal: AbortSignal): Promise<void> {
    while (!this.tools.has(tool)) {
      signal.throwIfAborted();
      if (this.pages > 0 && this.cursor === undefined) {
        throw protocolError(`tools/list did not advertise ${tool}`);
      }
      if (this.pages >= MAX_TOOL_PAGES)
        throw protocolError(`tools/list exceeded ${MAX_TOOL_PAGES} pages`);
      if (!this.discovery) {
        const controller = new AbortController();
        this.discovery = { controller, page: this.listPage(controller.signal) };
      }
      const current = this.discovery;
      try {
        await current.page;
      } finally {
        if (this.discovery === current) this.discovery = undefined;
      }
    }
  }

  async call(tool: string, args: Record<string, unknown>, timeoutSec: number): Promise<string> {
    let response: RpcResponse;
    this.callers++;
    try {
      response = await withDeadline('MCP', timeoutSec, async signal => {
        await this.discover(tool, signal);
        return this.request('tools/call', { name: tool, arguments: args }, signal);
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new TransportFailure(
        `${reason} calling ${tool}`,
        error instanceof TransportFailure ? error.info : { errorClass: 'Transport' }
      );
    } finally {
      // Discovery belongs to all waiting steps, not the first one's timer.
      this.callers--;
      if (this.callers === 0 && this.discovery) {
        this.discovery.controller.abort();
        this.discovery = undefined;
        // The server may have accepted initialize even if its reply never arrived.
        if (this.version === undefined) this.close();
      }
    }
    return extractAnswer(response, tool);
  }

  close(): void {
    this.channel.close?.();
  }
}

function extractAnswer({ result, text }: RpcResponse, tool: string): string {
  if (isObject(result) && result.isError === true) {
    const failure = `MCP tool "${tool}" failed`;
    throw new TransportFailure(text ? `${failure}: ${text}` : failure, {
      errorClass: 'McpTool',
    });
  }
  if (!text) throw protocolError(`no text content in response from ${tool}`);
  return text;
}

export async function callMcpTool(
  binding: McpBinding,
  tool: string,
  args: Record<string, unknown>,
  timeoutSec: number
): Promise<string> {
  const session = new McpSession(binding);
  try {
    return await session.call(tool, args, timeoutSec);
  } finally {
    session.close();
  }
}
