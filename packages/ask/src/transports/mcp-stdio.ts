import { parseResponse, protocolError, RpcLines, type RpcChannel } from './mcp-rpc.ts';
import { spawnAdvisor } from './process.ts';
import { TransportFailure } from './shared.ts';

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export function stdioChannel(command: string[]): RpcChannel {
  if (command.length === 0) throw protocolError('stdio MCP server command is required');
  const label = command.join(' ');
  const pending = new Map<number, Pending>();
  const lines = new RpcLines();
  let closed: Error | undefined;

  const child = spawnAdvisor(command, label, {
    output(chunk) {
      for (const line of lines.feed(chunk)) {
        if (!line.trim()) continue;
        const response = parseResponse(line);
        if (!response) continue;
        const request = pending.get(response.id);
        if (!request) throw protocolError(`unexpected JSON-RPC response id ${response.id}`);
        pending.delete(response.id);
        if (response.error) request.reject(response.error);
        else request.resolve(response.result);
      }
    },
    finish(error) {
      closed =
        error ??
        new TransportFailure(`${label}: exited 0`, { errorClass: 'ProcessExit', exitCode: 0 });
      for (const request of pending.values()) request.reject(closed);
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
      const stop = () => child.stop(signal.reason);
      signal.addEventListener('abort', stop, { once: true });
      try {
        return await new Promise<unknown>((resolve, reject) => {
          pending.set(id, { resolve, reject });
          child.write(payload);
        });
      } finally {
        signal.removeEventListener('abort', stop);
        pending.delete(id);
      }
    },
    close: () => child.stop(),
  };
}
