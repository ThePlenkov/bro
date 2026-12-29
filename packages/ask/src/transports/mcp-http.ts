import { RpcDocument } from './mcp-document.ts';
import { lineParts, protocolError, type RpcChannel, type RpcResponse } from './mcp-rpc.ts';
import { MAX_CAPTURE, TransportFailure } from './shared.ts';

const DATA_FIELD = 'data:';

/** A POST can return a single document or an event stream. Stop at the
 * matching response; an SSE server need not close the connection first. */
class EventStream {
  private readonly document: RpcDocument;
  private field = '';

  constructor(document: RpcDocument) {
    this.document = document;
  }

  append(chunk: string): RpcResponse | undefined {
    for (const { part, complete } of lineParts(chunk)) {
      this.appendLinePart(part);
      if (!complete) continue;
      const response = this.finishLine();
      if (response) return response;
    }
    return undefined;
  }

  // Buffer only the field prefix, even when a data line spans many chunks.
  private appendLinePart(part: string): void {
    const needed = DATA_FIELD.length - this.field.length;
    this.field += part.slice(0, needed);
    if (this.field === DATA_FIELD) this.document.append(part.slice(needed));
  }

  private finishLine(): RpcResponse | undefined {
    const field = this.field;
    this.field = '';
    if (field === DATA_FIELD) this.document.append('\n');
    if (field === '' || field === '\r') return this.document.finish();
    return undefined;
  }

  finish(): RpcResponse | undefined {
    return this.append('\n\n');
  }
}

/** JSON and SSE use the same UTF-8 decoder and non-answer byte budget.
 * Only framing determines whether a reply can complete before EOF. */
async function readFrames(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  headers: Headers,
  maxAnswerChars: number
): Promise<RpcResponse | undefined> {
  const document = new RpcDocument(maxAnswerChars);
  const sse = headers.get('content-type')?.toLowerCase().startsWith('text/event-stream');
  const frames = sse ? new EventStream(document) : document;
  const decoder = new TextDecoder();
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      const tail = frames.append(decoder.decode());
      if (tail) return tail;
      return frames.finish();
    }
    bytes += value.byteLength;
    const frame = frames.append(decoder.decode(value, { stream: true }));
    if (bytes - document.textBytes > MAX_CAPTURE) {
      throw protocolError(`HTTP response exceeds ${MAX_CAPTURE} bytes`);
    }
    if (frame) return frame;
  }
}

function readResponse(
  response: Response,
  maxAnswerChars: number
): Promise<RpcResponse | undefined> {
  const reader = response.body?.getReader();
  if (!reader) throw protocolError('missing JSON-RPC response body');
  return readFrames(reader, response.headers, maxAnswerChars).finally(() => {
    void reader.cancel().catch(() => undefined);
  });
}

const POST_HEADERS = {
  Accept: 'application/json, text/event-stream',
  'Content-Type': 'application/json',
};

function postHeaders(sessionId?: string, version?: string): Headers {
  const headers = new Headers(POST_HEADERS);
  if (sessionId) headers.set('Mcp-Session-Id', sessionId);
  if (version) headers.set('MCP-Protocol-Version', version);
  return headers;
}

/** Notifications and HTTP failures have no RPC reply to read. */
async function discardResponse(response: Response): Promise<undefined> {
  await response.body?.cancel();
  if (response.ok) return undefined;
  throw new TransportFailure(`HTTP ${response.status}`, {
    errorClass: 'Http',
    httpStatus: response.status,
  });
}

export function httpChannel(url: string, maxAnswerChars: number, onClose?: () => void): RpcChannel {
  let sessionId: string | undefined;
  return {
    close: onClose,
    async send(message, signal, version) {
      const response = await fetch(url, {
        method: 'POST',
        headers: postHeaders(sessionId, version),
        body: JSON.stringify(message),
        signal,
        redirect: 'error',
      });
      if (!response.ok || message.id === undefined) return discardResponse(response);
      const session = response.headers.get('Mcp-Session-Id');
      if (session) sessionId = session;
      return readResponse(response, maxAnswerChars);
    },
  };
}
