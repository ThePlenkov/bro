import { ToolDiscovery } from './mcp-discovery.ts';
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

/** One session per configured advisor per run, never a process-global cache.
 * Concurrent steps share each discovery page, not their call ids or answers. */
export class McpSession {
  private readonly channel: RpcChannel;
  private readonly discovery: ToolDiscovery;
  private callers = 0;
  private version?: string;
  private nextId = 1;

  constructor(binding: McpBinding, onClose?: () => void) {
    const limit = binding.maxAnswerChars ?? 65536;
    this.channel =
      binding.kind === 'http'
        ? httpChannel(binding.url, limit, onClose)
        : stdioChannel(binding.command, limit, onClose);
    this.discovery = new ToolDiscovery(async (params, signal) => {
      if (this.version === undefined) await this.initialize(signal);
      const { result } = await this.request('tools/list', params, signal);
      return result;
    });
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

  async call(tool: string, args: Record<string, unknown>, timeoutSec: number): Promise<string> {
    let response: RpcResponse;
    this.callers++;
    try {
      response = await withDeadline('MCP', timeoutSec, async signal => {
        await this.discovery.require(tool, signal);
        return this.request('tools/call', { name: tool, arguments: args }, signal);
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new TransportFailure(
        `${reason} calling ${tool}`,
        error instanceof TransportFailure ? error.info : { errorClass: 'Transport' }
      );
    } finally {
      this.releaseCaller();
    }
    return extractAnswer(response, tool);
  }

  private releaseCaller(): void {
    // Discovery belongs to all waiting steps, not the first one's timer.
    this.callers--;
    if (this.callers !== 0) return;
    // The server may have accepted initialize even if its reply never arrived.
    if (this.discovery.cancelPending() && this.version === undefined) this.close();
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
  return session.call(tool, args, timeoutSec).finally(() => {
    session.close();
  });
}
