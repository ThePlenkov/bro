import { RpcDocument } from './mcp-document.ts';
import { lineParts, protocolError, type RpcChannel, type RpcResponse } from './mcp-rpc.ts';
import { spawnAdvisor } from './process.ts';
import { TransportFailure } from './shared.ts';

// Keep one late-reply allowance per recent cancellation. Older ids return
// to the normal unexpected-response rule even if the server never replied.
const MAX_EXPIRED_IDS = 256;

interface Pending {
  resolve: (value: RpcResponse) => void;
  reject: (error: Error) => void;
}

export function stdioChannel(
  command: string[],
  maxAnswerChars: number,
  onClose?: () => void
): RpcChannel {
  if (command.length === 0) throw protocolError('stdio MCP server command is required');
  const label = command.join(' ');
  const pending = new Map<number, Pending>();
  const expired = new Set<number>();
  const document = new RpcDocument(maxAnswerChars);
  let closed: Error | undefined;

  function cancel(id: number, reason: Error): void {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    expired.add(id);
    if (expired.size > MAX_EXPIRED_IDS) {
      const [oldest] = expired;
      expired.delete(oldest);
    }
    request.reject(reason);
  }

  function retire(reason: Error): void {
    const wasOpen = !closed;
    closed = reason;
    if (wasOpen) onClose?.();
  }

  // Exit rules out new writes, but buffered replies may still arrive before
  // close. Reap pipe-holding descendants once the last request settles.
  function stopIfDrained(): void {
    if (closed && pending.size === 0) child.stop();
  }

  function replyToServerRequest(response: RpcResponse): boolean {
    if (response.request !== 'ping') return false;
    child.write(`${JSON.stringify({ jsonrpc: '2.0', id: response.id, result: {} })}\n`);
    return true;
  }

  const child = spawnAdvisor({
    command,
    label,
    exit() {
      if (closed) return;
      retire(new TransportFailure(`${label}: exited`, { errorClass: 'ProcessExit' }));
      stopIfDrained();
    },
    output(chunk) {
      for (const { part, complete } of lineParts(chunk)) {
        document.append(part);
        if (!complete) continue;
        const response = document.finish();
        if (!response || expired.delete(response.id)) continue;
        if (replyToServerRequest(response)) continue;
        const request = pending.get(response.id);
        if (!request) throw protocolError(`unexpected JSON-RPC response id ${response.id}`);
        pending.delete(response.id);
        request.resolve(response);
      }
    },
    finish(error) {
      const reason =
        error ??
        new TransportFailure(`${label}: exited 0`, { errorClass: 'ProcessExit', exitCode: 0 });
      retire(reason);
      for (const request of pending.values()) request.reject(reason);
      pending.clear();
      expired.clear();
    },
  });

  return {
    async send(message, signal) {
      if (closed) throw closed;
      signal.throwIfAborted();
      const { id } = message;
      const payload = `${JSON.stringify(message)}\n`;
      if (id === undefined) {
        child.write(payload);
        return;
      }
      const abort = () => {
        cancel(id, signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      try {
        return await new Promise<RpcResponse>((resolve, reject) => {
          pending.set(id, { resolve, reject });
          child.write(payload);
        });
      } finally {
        signal.removeEventListener('abort', abort);
        pending.delete(id);
        stopIfDrained();
      }
    },
    close() {
      child.stop();
    },
  };
}
