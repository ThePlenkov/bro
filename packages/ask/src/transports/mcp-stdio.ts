import { RpcDocument } from './mcp-document.ts';
import { lineParts, protocolError, type RpcChannel, type RpcResponse } from './mcp-rpc.ts';
import { spawnAdvisor } from './process.ts';
import { TransportFailure } from './shared.ts';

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

  const child = spawnAdvisor(command, label, {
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
      // A late response to this id is valid, but cannot settle a new request.
      const cancel = () => {
        const request = pending.get(id);
        if (!request) return;
        pending.delete(id);
        expired.add(id);
        request.reject(signal.reason);
      };
      signal.addEventListener('abort', cancel, { once: true });
      try {
        return await new Promise<RpcResponse>((resolve, reject) => {
          pending.set(id, { resolve, reject });
          child.write(payload);
        });
      } finally {
        signal.removeEventListener('abort', cancel);
        pending.delete(id);
        stopIfDrained();
      }
    },
    close: () => child.stop(),
  };
}
