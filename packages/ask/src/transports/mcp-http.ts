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

/** The two framers over one JSON/SSE response share this shape. `append`
 * may complete a reply mid-stream (SSE) or never (JSON replies complete
 * at EOF via `finish`). */
interface HttpFramer {
  append(chunk: string): RpcResponse | undefined;
  finish(): RpcResponse | undefined;
}

/** The non-answer byte budget for one streamed response: framing
 * overhead (SSE fields, comments, pings) must stay capped even when the
 * answer itself is capped separately by the document. */
class CaptureBudget {
  private raw = 0;
  private text = 0;

  charge(rawByteLength: number, textBytes: number): void {
    this.raw += rawByteLength;
    this.text = textBytes;
    if (this.raw - this.text > MAX_CAPTURE) {
      throw protocolError(`HTTP response exceeds ${MAX_CAPTURE} bytes`);
    }
  }
}

/** EOF: flush the decoder, then let framing decide whether a reply
 * completes without the stream closing first. */
function finishReading(frames: HttpFramer, decoder: TextDecoder): RpcResponse | undefined {
  const tail = frames.append(decoder.decode());
  return tail ?? frames.finish();
}

/** The framing pump: decode → append → charge → first completed reply.
 * A rejected read is typed here and rethrown to the caller. */
async function pump(
  stream: ReadableStream<Uint8Array>,
  session: {
    frames: HttpFramer;
    budget: CaptureBudget;
    document: RpcDocument;
    decoder: TextDecoder;
  }
): Promise<RpcResponse | undefined> {
  try {
    for await (const chunk of stream) {
      const frame = session.frames.append(session.decoder.decode(chunk, { stream: true }));
      session.budget.charge(chunk.byteLength, session.document.textBytes);
      if (frame) return frame;
    }
    return finishReading(session.frames, session.decoder);
  } catch (error) {
    if (error instanceof TransportFailure) throw error;
    throw protocolError(`HTTP stream read failed: ${String(error)}`);
  }
}

/** JSON and SSE use the same UTF-8 decoder and non-answer byte budget.
 * Only framing determines whether a reply can complete before EOF. */
function readFrames(
  stream: ReadableStream<Uint8Array>,
  headers: Headers,
  maxAnswerChars: number
): Promise<RpcResponse | undefined> {
  const document = new RpcDocument(maxAnswerChars);
  const frames: HttpFramer = headers
    .get('content-type')
    ?.toLowerCase()
    .startsWith('text/event-stream')
    ? new EventStream(document)
    : document;
  return pump(stream, {
    frames,
    budget: new CaptureBudget(),
    document,
    decoder: new TextDecoder(),
  });
}

function readResponse(
  response: Response,
  maxAnswerChars: number
): Promise<RpcResponse | undefined> {
  if (!response.body) throw protocolError('missing JSON-RPC response body');
  return readFrames(response.body, response.headers, maxAnswerChars);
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
