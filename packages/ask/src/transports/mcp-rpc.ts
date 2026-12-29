import { MAX_DIAGNOSTIC, TransportFailure, truncateAnswer } from './shared.ts';

export interface RpcMessage {
  jsonrpc: '2.0';
  id?: number;
  method: string;
  params: Record<string, unknown>;
}

export interface RpcChannel {
  send(
    message: RpcMessage,
    signal: AbortSignal,
    version?: string
  ): Promise<RpcResponse | undefined>;
  close?(): void;
}

export interface RpcResponse {
  id: number;
  result?: unknown;
  /** Joined text captured separately from the JSON-RPC envelope. */
  text?: string;
  error?: Error;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function protocolError(message: string): TransportFailure {
  return new TransportFailure(message, { errorClass: 'McpProtocol' });
}

const MALFORMED = 'malformed JSON-RPC response';

/** Give both the retained envelope and streamed string fragments the same
 * payload-free diagnostic when the JSON decoder rejects them. */
export function parseRpcJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw protocolError(MALFORMED);
  }
}

function responseId(id: unknown): number {
  if (typeof id !== 'number' || !Number.isSafeInteger(id)) {
    throw protocolError(`${MALFORMED}: invalid response id`);
  }
  return id;
}

function rpcFailure(error: unknown): TransportFailure {
  if (!isObject(error)) throw protocolError(MALFORMED);
  const reason =
    typeof error.message === 'string' ? error.message : String(error.code ?? 'unknown');
  return protocolError(`JSON-RPC error: ${truncateAnswer(reason, MAX_DIAGNOSTIC)}`);
}

/** Only notifications may lack an id. A response has exactly one of
 * result (including null) and error. */
export function parseResponse(text: string): RpcResponse | undefined {
  const value = parseRpcJson(text);
  if (!isObject(value) || value.jsonrpc !== '2.0') throw protocolError(MALFORMED);
  if (value.id === undefined && typeof value.method === 'string') return undefined;
  const id = responseId(value.id);
  const { result, error } = value;
  if (result === undefined) return { id, error: rpcFailure(error) };
  if (error !== undefined) throw protocolError(MALFORMED);
  return { id, result };
}

/** Feed stdio and SSE incrementally: a single line may contain the whole answer. */
export function* lineParts(chunk: string) {
  let start = 0;
  while (start < chunk.length) {
    const end = chunk.indexOf('\n', start);
    yield { part: chunk.slice(start, end < 0 ? chunk.length : end), complete: end >= 0 };
    if (end < 0) return;
    start = end + 1;
  }
}
