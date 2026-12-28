import {
  parseResponse,
  protocolError,
  RpcLines,
  type RpcChannel,
  type RpcResponse,
} from './mcp-rpc.ts';
import { MAX_CAPTURE, TransportFailure } from './shared.ts';

/** A POST can return a single document or an event stream. Stop at the
 * matching response; an SSE server need not close the connection first. */
class EventStream {
  private readonly lines = new RpcLines();
  private data: string[] = [];

  read(chunk: string): RpcResponse | undefined {
    for (const line of this.lines.feed(chunk)) {
      if (line.startsWith('data:')) this.data.push(line.slice(5).trimStart());
      if (line !== '') continue;
      const text = this.data.join('\n');
      this.data = [];
      if (!text) continue;
      const response = parseResponse(text);
      if (response) return response;
    }
    return undefined;
  }
}

function resultFor(response: RpcResponse | undefined, id: number): unknown {
  if (response?.id !== id) throw protocolError(`expected JSON-RPC response id ${id}`);
  if (response.error) throw response.error;
  return response.result;
}

async function readResponse(response: Response, id: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw protocolError('missing JSON-RPC response body');
  const contentType = response.headers.get('content-type') ?? '';
  const events = contentType.toLowerCase().startsWith('text/event-stream')
    ? new EventStream()
    : undefined;
  const decoder = new TextDecoder();
  let bytes = 0;
  let json = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_CAPTURE) throw protocolError(`HTTP response exceeds ${MAX_CAPTURE} bytes`);
      const chunk = decoder.decode(value, { stream: true });
      if (events) {
        const frame = events.read(chunk);
        if (frame) return resultFor(frame, id);
      } else {
        json += chunk;
      }
    }
    const tail = decoder.decode();
    return resultFor(events ? events.read(`${tail}\n\n`) : parseResponse(json + tail), id);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export function httpChannel(url: string): RpcChannel {
  const headers = new Headers({
    Accept: 'application/json, text/event-stream',
    'Content-Type': 'application/json',
  });
  return {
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
      return readResponse(response, message.id);
    },
  };
}
