import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

const TIMEOUT_SIGKILL_GRACE_MS = 1500;

export type McpBinding = { kind: 'stdio'; command: string[] } | { kind: 'http'; url: string };

interface JsonRpcSuccess {
  jsonrpc: '2.0';
  id: number;
  result: unknown;
}

interface JsonRpcFailure {
  jsonrpc: '2.0';
  id: number;
  error: { message?: string; code?: number };
}

type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;

interface TextContentBlock {
  type: 'text';
  text: string;
}

export async function callMcpTool(
  binding: McpBinding,
  tool: string,
  args: Record<string, unknown>,
  timeoutSec: number
): Promise<string> {
  if (binding.kind === 'stdio') {
    return await callStdioMcpTool(binding.command, tool, args, timeoutSec);
  }
  return await callHttpMcpTool(binding.url, tool, args, timeoutSec);
}

async function callStdioMcpTool(
  command: string[],
  tool: string,
  args: Record<string, unknown>,
  timeoutSec: number
): Promise<string> {
  if (command.length === 0) {
    throw new Error(`stdio MCP server for tool ${tool}: command is required`);
  }
  const server = command.join(' ');
  const client = new StdioJsonRpcClient(command, timeoutSec, server, tool);
  try {
    await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'bro-ask', version: '0.0.0' },
    });
    const result = await client.request('tools/call', { name: tool, arguments: args });
    return extractTextContent(result, server, tool);
  } finally {
    await client.close();
  }
}

async function callHttpMcpTool(
  url: string,
  tool: string,
  args: Record<string, unknown>,
  timeoutSec: number
): Promise<string> {
  await postJsonRpc(
    url,
    'initialize',
    {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'bro-ask', version: '0.0.0' },
    },
    timeoutSec,
    tool
  );
  const result = await postJsonRpc(
    url,
    'tools/call',
    { name: tool, arguments: args },
    timeoutSec,
    tool
  );
  return extractTextContent(result, url, tool);
}

class StdioJsonRpcClient {
  private child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (error: Error) => void }
  >();
  private closePromise: Promise<void>;
  private closed = false;
  private timer: ReturnType<typeof setTimeout>;
  private killTimer: ReturnType<typeof setTimeout> | undefined;
  private timedOut = false;
  private stderr = '';

  constructor(
    command: string[],
    timeoutSec: number,
    private readonly server: string,
    private readonly tool: string
  ) {
    const cmd = command[0];
    const args = command.slice(1);
    this.child = spawn(cmd, args, { shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    this.timer = setTimeout(() => this.timeout(timeoutSec), timeoutSec * 1000);
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', chunk => {
      this.stderr += String(chunk);
    });
    this.child.on('error', error => this.rejectAll(error));
    this.closePromise = new Promise(resolve => {
      this.child.on('close', code => {
        this.closed = true;
        this.clearTimers();
        if (this.timedOut) {
          this.rejectAll(
            new Error(`${this.server}: timed out after ${timeoutSec}s calling ${this.tool}`)
          );
        } else if (this.pending.size > 0) {
          this.rejectAll(
            new Error(
              `${this.server}: exited ${code} while calling ${this.tool}${this.stderrText()}`
            )
          );
        }
        resolve();
      });
    });

    const lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    lines.on('line', line => this.handleLine(line));
  }

  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${payload}\n`, error => {
        if (error != null) {
          this.pending.delete(id);
          reject(new Error(`${this.server}: ${error.message}`));
        }
      });
    });
  }

  async close(): Promise<void> {
    if (!this.closed) {
      this.child.stdin.end();
      this.child.kill();
      this.killTimer = setTimeout(() => {
        if (!this.closed) {
          this.child.kill('SIGKILL');
        }
      }, TIMEOUT_SIGKILL_GRACE_MS);
    }
    await this.closePromise;
  }

  private timeout(timeoutSec: number): void {
    this.timedOut = true;
    this.child.kill();
    this.killTimer = setTimeout(() => {
      if (!this.closed) {
        this.child.kill('SIGKILL');
      }
    }, TIMEOUT_SIGKILL_GRACE_MS);
  }

  private handleLine(line: string): void {
    let response: JsonRpcResponse;
    try {
      response = parseJsonRpcResponse(JSON.parse(line));
    } catch (error) {
      this.rejectAll(
        new Error(
          `${this.server}: malformed JSON-RPC response for ${this.tool}: ${messageOf(error)}`
        )
      );
      return;
    }
    const pending = this.pending.get(response.id);
    if (pending === undefined) {
      return;
    }
    this.pending.delete(response.id);
    if ('error' in response) {
      pending.reject(
        new Error(
          `${this.server}: JSON-RPC error calling ${this.tool}: ${response.error.message ?? response.error.code ?? 'unknown error'}`
        )
      );
      return;
    }
    pending.resolve(response.result);
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
  }

  private clearTimers(): void {
    clearTimeout(this.timer);
    if (this.killTimer !== undefined) {
      clearTimeout(this.killTimer);
    }
  }

  private stderrText(): string {
    const trimmed = this.stderr.trim();
    return trimmed === '' ? '' : `: ${trimmed}`;
  }
}

async function postJsonRpc(
  url: string,
  method: string,
  params: Record<string, unknown>,
  timeoutSec: number,
  tool: string
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutSec * 1000);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`${url}: HTTP ${response.status} calling ${tool}: ${text}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(`${url}: malformed JSON-RPC response for ${tool}: ${messageOf(error)}`);
    }
    const rpc = parseJsonRpcResponse(parsed);
    if ('error' in rpc) {
      throw new Error(
        `${url}: JSON-RPC error calling ${tool}: ${rpc.error.message ?? rpc.error.code ?? 'unknown error'}`
      );
    }
    return rpc.result;
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error(`${url}: timed out after ${timeoutSec}s calling ${tool}`);
    }
    if (error instanceof Error && error.message.includes(url)) {
      throw error;
    }
    throw new Error(`${url}: ${messageOf(error)} calling ${tool}`);
  } finally {
    clearTimeout(timer);
  }
}

function parseJsonRpcResponse(value: unknown): JsonRpcResponse {
  if (typeof value !== 'object' || value === null) {
    throw new Error('response is not an object');
  }
  const obj = value as Record<string, unknown>;
  if (obj.jsonrpc !== '2.0' || typeof obj.id !== 'number') {
    throw new Error('response is not JSON-RPC 2.0');
  }
  if (typeof obj.error === 'object' && obj.error !== null) {
    const error = obj.error as Record<string, unknown>;
    return {
      jsonrpc: '2.0',
      id: obj.id,
      error: {
        message: typeof error.message === 'string' ? error.message : undefined,
        code: typeof error.code === 'number' ? error.code : undefined,
      },
    };
  }
  return { jsonrpc: '2.0', id: obj.id, result: obj.result };
}

function extractTextContent(result: unknown, server: string, tool: string): string {
  if (typeof result !== 'object' || result === null) {
    throw new Error(`${server}: no text content in response from ${tool}`);
  }
  const content = (result as Record<string, unknown>).content;
  if (!Array.isArray(content)) {
    throw new Error(`${server}: no text content in response from ${tool}`);
  }
  const text = content
    .filter(isTextContentBlock)
    .map(block => block.text)
    .join('\n');
  if (text === '') {
    throw new Error(`${server}: no text content in response from ${tool}`);
  }
  return text;
}

function isTextContentBlock(value: unknown): value is TextContentBlock {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return obj.type === 'text' && typeof obj.text === 'string';
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
