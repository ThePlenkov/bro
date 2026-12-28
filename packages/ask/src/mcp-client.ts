import { httpChannel } from './transports/mcp-http.ts';
import { isObject, protocolError, type RpcChannel } from './transports/mcp-rpc.ts';
import { stdioChannel } from './transports/mcp-stdio.ts';
import {
  MAX_DIAGNOSTIC,
  TransportFailure,
  truncateAnswer,
  withDeadline,
} from './transports/shared.ts';

export type McpBinding = { kind: 'stdio'; command: string[] } | { kind: 'http'; url: string };

/** One session per configured advisor per run, never a process-global cache.
 * Concurrent steps share the discovery promise, not their call ids or answers. */
export class McpSession {
  private readonly channel: RpcChannel;
  private discovery?: Promise<Set<string>>;
  private version?: string;
  private nextId = 1;

  constructor(binding: McpBinding) {
    this.channel =
      binding.kind === 'http' ? httpChannel(binding.url) : stdioChannel(binding.command);
  }

  private request(method: string, params: Record<string, unknown>, signal: AbortSignal) {
    signal.throwIfAborted();
    const id = this.nextId++;
    return this.channel.send({ jsonrpc: '2.0', id, method, params }, signal, this.version);
  }

  private async discover(signal: AbortSignal): Promise<Set<string>> {
    const hello = await this.request(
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
    this.version = hello.protocolVersion;
    await this.channel.send(
      {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
        params: {},
      },
      signal,
      this.version
    );
    const listing = await this.request('tools/list', {}, signal);
    if (!isObject(listing) || !Array.isArray(listing.tools)) {
      throw protocolError('tools/list: missing tools array');
    }
    return new Set(
      listing.tools.map((tool: unknown) => {
        if (!isObject(tool) || typeof tool.name !== 'string')
          throw protocolError('tools/list: invalid tool name');
        return tool.name;
      })
    );
  }

  async call(tool: string, args: Record<string, unknown>, timeoutSec: number): Promise<string> {
    let result: unknown;
    try {
      result = await withDeadline('MCP', timeoutSec, async signal => {
        this.discovery ??= this.discover(signal);
        const tools = await this.discovery;
        if (!tools.has(tool)) throw protocolError(`tools/list did not advertise ${tool}`);
        return this.request('tools/call', { name: tool, arguments: args }, signal);
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new TransportFailure(
        `${reason} calling ${tool}`,
        error instanceof TransportFailure ? error.info : { errorClass: 'Transport' }
      );
    }
    return extractAnswer(result, tool);
  }

  close(): void {
    this.channel.close?.();
  }
}

function textContent(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((block: unknown) =>
      isObject(block) && block.type === 'text' && typeof block.text === 'string' ? [block.text] : []
    )
    .join('\n');
}

function extractAnswer(result: unknown, tool: string): string {
  if (!isObject(result)) throw protocolError(`no text content in response from ${tool}`);
  if (result.isError === true) {
    const reason = truncateAnswer(textContent(result.content), MAX_DIAGNOSTIC);
    const failure = `MCP tool "${tool}" failed`;
    throw new TransportFailure(reason ? `${failure}: ${reason}` : failure, {
      errorClass: 'McpTool',
    });
  }
  const text = textContent(result.content);
  if (text === '') throw protocolError(`no text content in response from ${tool}`);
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
