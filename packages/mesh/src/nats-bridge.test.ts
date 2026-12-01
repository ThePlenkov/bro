import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BusEnvelope } from '@broject/core';
import type { NatsConnection } from 'nats';
import {
  establishNats,
  type LocalBus,
  type LocalBusSubscription,
  NatsBridge,
} from './nats-bridge.ts';

const subscription: LocalBusSubscription = { close: () => {} };

test('adopts a listening endpoint and never creates a child', async () => {
  let spawned = false;
  const result = await establishNats({
    url: 'nats://127.0.0.1:4222',
    enabled: true,
    allowSpawn: true,
    probe: async () => true,
    spawn: (() => {
      spawned = true;
      throw new Error('must not spawn');
    }) as never,
  });
  assert.equal(result.mode, 'adopted');
  assert.equal(spawned, false);
});

test('spawns only after adoption probe fails and returns its child marker', async () => {
  let probes = 0;
  let killed = false;
  const child = {
    kill: () => {
      killed = true;
    },
  } as never;
  const result = await establishNats({
    url: 'nats://127.0.0.1:4222',
    enabled: true,
    allowSpawn: true,
    probe: async () => {
      probes += 1;
      return probes > 1;
    },
    spawn: (() => child) as never,
  });
  assert.equal(result.mode, 'spawned');
  assert.equal(result.child, child);
  assert.equal(killed, false);
});

test('rejects invalid endpoint ports before spawning', async () => {
  await assert.rejects(
    establishNats({
      url: 'nats://127.0.0.1:0',
      enabled: true,
      allowSpawn: true,
      probe: async () => false,
    }),
    /valid integer port/
  );
});

test('optional offline mode does not subscribe or throw', async () => {
  let subscribed = false;
  const bus: LocalBus = {
    subscribe: async () => {
      subscribed = true;
      return subscription;
    },
  };
  const bridge = new NatsBridge({
    url: 'nats://127.0.0.1:4222',
    rig: 'mesh://org/repo',
    bus,
    probe: async () => false,
  });
  assert.equal(await bridge.start(), 'offline');
  assert.equal(subscribed, false);
  await bridge.close();
});

test('bridge subscribes once, maps events, and drains on close', async () => {
  let onEvent: ((event: BusEnvelope) => void) | undefined;
  let drained = false;
  const bus: LocalBus = {
    subscribe: async (_filter, handlers) => {
      onEvent = handlers.onEvent;
      return subscription;
    },
  };
  const published: Array<{ subject: string; data: Uint8Array }> = [];
  const fake = {
    publish: (subject: string, data: Uint8Array) => published.push({ subject, data }),
    drain: async () => {
      drained = true;
    },
  } as unknown as NatsConnection;
  const bridge = new NatsBridge({
    url: 'nats://127.0.0.1:4222',
    rig: 'mesh://org/repo',
    bus,
    probe: async () => true,
    connect: async () => fake,
  });
  assert.equal(await bridge.start(), 'adopted');
  onEvent?.({ topic: 'agent', kind: 'started', ts: new Date().toISOString() });
  assert.equal(published[0]?.subject, 'bro.org~repo.evt.agent.started');
  await bridge.close();
  assert.equal(drained, true);
});

test('bridge drains a connected client when subscription fails', async () => {
  let drained = false;
  const bus: LocalBus = {
    subscribe: async () => {
      throw new Error('subscription failed');
    },
  };
  const fake = {
    publish: () => {},
    drain: async () => {
      drained = true;
    },
  } as unknown as NatsConnection;
  const bridge = new NatsBridge({
    url: 'nats://127.0.0.1:4222',
    rig: 'mesh://org/repo',
    bus,
    probe: async () => true,
    connect: async () => fake,
  });

  assert.equal(await bridge.start(), 'offline');
  assert.equal(drained, true);
});
