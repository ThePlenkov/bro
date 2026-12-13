import assert from 'node:assert/strict';
import test from 'node:test';
import type { AnyMessage } from '@agentclientprotocol/sdk/unstable';
import type { Outbound } from './acp-proxy-outbound.ts';
import { runPump } from './acp-proxy-pump.ts';

const settle = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** One-slot ledger whose room waiters the test releases explicitly. */
function oneSlotOutbound(): Outbound & { releaseOne: () => void } {
  let depth = 0;
  const roomWaiters: Array<() => void> = [];
  const spare = (): boolean => depth < 1;
  const release = (): void => {
    for (const wake of roomWaiters.splice(0)) wake();
  };
  return {
    send: () => Promise.resolve(),
    hold: () => {
      depth++;
      let freed = false;
      return () => {
        if (freed) return;
        freed = true;
        depth--;
        if (spare()) release();
      };
    },
    spare,
    room: () =>
      spare()
        ? Promise.resolve()
        : new Promise<void>(resolve => {
            roomWaiters.push(resolve);
          }),
    nextSettle: () => Promise.resolve(),
    lastProgressAt: () => 0,
    releaseOne: () => {
      depth = Math.max(0, depth - 1);
      if (spare()) release();
    },
  };
}

const request = (id: number, method: string): AnyMessage =>
  ({ jsonrpc: '2.0', id, method, params: {} }) as AnyMessage;

test('a newly held downstream owner joins the room wait while upstream stays saturated', async () => {
  const wire = new TransformStream<AnyMessage>();
  const writer = wire.writable.getWriter();
  const up = oneSlotOutbound();
  const down = oneSlotOutbound();
  const routed: string[] = [];
  let done = false;
  let finish!: () => void;
  const donePromise = new Promise<void>(resolve => {
    finish = () => {
      done = true;
      resolve();
    };
  });
  const pump = runPump({
    stream: { readable: wire.readable, writable: wire.writable },
    tag: 'test',
    out: down,
    outFor: m => (((m as { method?: string }).method ?? '').startsWith('_bro/') ? up : down),
    ctrl: () => false,
    held: [],
    isDone: () => done,
    done: donePromise,
    log: () => {},
    route: m => {
      const method = String((m as { method?: string }).method);
      routed.push(method);
      if (method.startsWith('_bro/')) up.hold();
      else down.hold();
    },
  });
  try {
    await writer.write(request(1, '_bro/status'));
    await writer.write(request(2, '_bro/status'));
    await settle(30);
    assert.deepEqual(routed, ['_bro/status']);
    // The first ordinary request consumes the only downstream slot. The
    // second stays held behind an UP-only room subscription that was armed
    // before any downstream owner existed in the hold.
    await writer.write(request(3, 'session/prompt'));
    await writer.write(request(4, 'session/prompt'));
    await settle(30);
    assert.deepEqual(routed, ['_bro/status', 'session/prompt']);
    down.releaseOne();
    await settle(30);
    assert.deepEqual(routed, ['_bro/status', 'session/prompt', 'session/prompt']);
  } finally {
    finish();
    await writer.close().catch(() => {});
    await pump;
  }
});
