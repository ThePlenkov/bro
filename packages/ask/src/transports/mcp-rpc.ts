import { MAX_CAPTURE, MAX_DIAGNOSTIC, TransportFailure, truncateAnswer } from './shared.ts';

export interface RpcMessage {
  jsonrpc: '2.0';
  id?: number;
  method: string;
  params: Record<string, unknown>;
}

export interface RpcChannel {
  send(message: RpcMessage, signal: AbortSignal, version?: string): Promise<unknown>;
  close?(): void;
}

export interface RpcResponse {
  id: number;
  result?: unknown;
  error?: Error;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function protocolError(message: string): TransportFailure {
  return new TransportFailure(message, { errorClass: 'McpProtocol' });
}

/** The only id-less messages we accept are JSON-RPC notifications. */
export function parseResponse(text: string): RpcResponse | undefined {
  const malformed = 'malformed JSON-RPC response';
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw protocolError(malformed);
  }
  if (!isObject(value) || value.jsonrpc !== '2.0') throw protocolError(malformed);
  if (value.id === undefined && typeof value.method === 'string') return undefined;
  const { id, result, error } = value;
  if (typeof id !== 'number' || !Number.isSafeInteger(id)) {
    throw protocolError(`${malformed}: invalid response id`);
  }
  if (error === undefined && result !== undefined) return { id, result };
  if (!isObject(error) || result !== undefined) throw protocolError(malformed);
  const reason =
    typeof error.message === 'string' ? error.message : String(error.code ?? 'unknown');
  return { id, error: protocolError(`JSON-RPC error: ${truncateAnswer(reason, MAX_DIAGNOSTIC)}`) };
}

/** Bound incomplete frames before a peer can force readline-sized allocations. */
export class RpcLines {
  private partial = '';

  *feed(chunk: string): Generator<string> {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf('\n', start);
      const part = chunk.slice(start, end < 0 ? chunk.length : end);
      if (this.partial.length + part.length > MAX_CAPTURE) {
        throw protocolError(`MCP line exceeds ${MAX_CAPTURE} characters`);
      }
      this.partial += part;
      if (end < 0) return;
      yield this.partial.endsWith('\r') ? this.partial.slice(0, -1) : this.partial;
      this.partial = '';
      start = end + 1;
    }
  }
}
