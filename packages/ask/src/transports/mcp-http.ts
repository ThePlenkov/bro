import { RpcDocument } from './mcp-document.ts';
import { lineParts, protocolError, type RpcChannel, type RpcResponse } from './mcp-rpc.ts';
import { MAX_CAPTURE, TransportFailure } from './shared.ts';

/** A POST can return a single document or an event stream. Stop at the
 * matching response; an SSE server need not close the connection first. */
class EventStream {
  private field = '';

  read(chunk: string, document: RpcDocument): RpcResponse | undefined {
    for (const { part, complete } of lineParts(chunk)) {
      const needed = 'data:'.length - this.field.length;
      this.field += part.slice(0, needed);
      if (this.field === 'data:') document.append(part.slice(needed));
      if (!complete) continue;
      const field = this.field;
      this.field = '';
      if (field === 'data:') document.append('\n');
      if (field !== '' && field !== '\r') continue;
      const response = document.finish();
      if (response) return response;
    }
    return undefined;
  }
}

async function readResponse(
  response: Response,
  maxAnswerChars: number
): Promise<RpcResponse | undefined> {
  const reader = response.body?.getReader();
  if (!reader) throw protocolError('missing JSON-RPC response body');
  const contentType = response.headers.get('content-type') ?? '';
  const events = contentType.toLowerCase().startsWith('text/event-stream')
    ? new EventStream()
    : undefined;
  const decoder = new TextDecoder();
  const document = new RpcDocument(maxAnswerChars);
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      const chunk = decoder.decode(value, { stream: true });
      const frame = events?.read(chunk, document);
      if (!events) document.append(chunk);
      if (bytes - document.textBytes > MAX_CAPTURE) {
        throw protocolError(`HTTP response exceeds ${MAX_CAPTURE} bytes`);
      }
      if (frame) return frame;
    }
    const tail = decoder.decode();
    if (events) return events.read(`${tail}\n\n`, document);
    document.append(tail);
    return document.finish();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export function httpChannel(url: string, maxAnswerChars: number, onClose?: () => void): RpcChannel {
  const headers = new Headers({
    Accept: 'application/json, text/event-stream',
    'Content-Type': 'application/json',
  });
  return {
    close: onClose,
    async send(message, signal, version) {
      if (version) headers.set('MCP-Protocol-Version', version);
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(message),
        signal,
        redirect: 'error',
      });
      if (!response.ok || message.id === undefined) {
        await response.body?.cancel();
        if (response.ok) return;
        throw new TransportFailure(`HTTP ${response.status}`, {
          errorClass: 'Http',
          httpStatus: response.status,
        });
      }
      const session = response.headers.get('Mcp-Session-Id');
      if (session) headers.set('Mcp-Session-Id', session);
      return readResponse(response, maxAnswerChars);
    },
  };
}
