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

export interface RpcRequest {
  id: number;
  method: string;
}

export interface RpcResponse {
  id: number;
  result?: unknown;
  /** Joined text captured separately from the JSON-RPC envelope. */
  text?: string;
  error?: Error;
  request?: string;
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

/** A reply carries exactly one of result (including null) and error. */
function responseOutcome(id: number, { result, error }: Record<string, unknown>): RpcResponse {
  if (result === undefined) return { id, error: rpcFailure(error) };
  if (error !== undefined) throw protocolError(MALFORMED);
  return { id, result };
}

function requestMessage(value: Record<string, unknown>): RpcRequest | undefined {
  if (value.id === undefined || typeof value.method !== 'string') return undefined;
  return { id: responseId(value.id), method: value.method };
}

/** Validate the envelope before ignoring id-less notifications. */
export function parseResponse(text: string): RpcResponse | undefined {
  const value = parseRpcJson(text);
  if (!isObject(value) || value.jsonrpc !== '2.0') throw protocolError(MALFORMED);
  const request = requestMessage(value);
  if (request) return { id: request.id, request: request.method };
  if (value.id === undefined && typeof value.method === 'string') return undefined;
  return responseOutcome(responseId(value.id), value);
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
