import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { outbound } from './acp-proxy-outbound.ts';
import { ACP_PROXY_WRITE_HIGH_WATER, latch } from './acp-proxy-types.ts';
import type { AnyMessage } from '@agentclientprotocol/sdk/unstable';

const msg = (): AnyMessage => ({ jsonrpc: '2.0', method: 'x', params: {} }) as never;

/** A writer whose writes never settle until told — the leg stays at
 *  depth until release() lets each write complete. */
function hungWriter() {
  const gates: Array<() => void> = [];
  const stream = new WritableStream<AnyMessage>({
    write: () =>
      new Promise<void>(resolve => {
        gates.push(resolve);
      }),
  });
  return {
    writer: stream.getWriter(),
    flush: () => {
      for (const g of gates.splice(0)) g();
    },
  };
}

describe('outbound room() waiter sharing', () => {
  test('repeated room() calls within one full period share one promise object', async () => {
    const { writer } = hungWriter();
    const dead = latch();
    const leg = outbound(writer, dead, 60_000);
    // fill the leg: hold() charges do not need writes in flight
    const releases: Array<() => void> = [];
    for (let i = 0; i < ACP_PROXY_WRITE_HIGH_WATER; i++) {
      releases.push(leg.hold());
    }
    assert.equal(leg.spare(), false);
    const first = leg.room();
    const second = leg.room();
    const third = leg.room();
    assert.equal(first, second);
    assert.equal(second, third);
    // release the period: freeing holds drops below high water
    for (const r of releases) r();
    await first;
    // after the period ends, a fresh full period arms a fresh promise
    for (let i = 0; i < ACP_PROXY_WRITE_HIGH_WATER; i++) {
      releases.push(leg.hold());
    }
    const nextPeriod = leg.room();
    assert.notEqual(nextPeriod, first);
    for (const r of releases) r();
    await nextPeriod;
  });

  test('room() resolves immediately when the leg has room', async () => {
    const { writer } = hungWriter();
    const dead = latch();
    const leg = outbound(writer, dead, 60_000);
    await leg.room();
  });
});
