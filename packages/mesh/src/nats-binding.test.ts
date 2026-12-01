import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MeshEnvelope } from './envelope.ts';
import { NatsMeshBinding, type NatsMeshConnection } from './nats-binding.ts';

const local = 'mesh://acme/worker';
const peer = 'mesh://acme/requester';

function envelope(id = 'req-1'): MeshEnvelope {
  return {
    v: 'mesh/1',
    id,
    kind: 'request',
    thread: id,
    from: peer,
    to: local,
    title: 'test',
    body: '',
    refs: [],
    terms: {},
    evidence: [],
  };
}

function fakeConnection(): NatsMeshConnection & {
  published: Array<{ subject: string; data: Uint8Array }>;
  stream: Array<{ subject: string; data: Uint8Array; acked: boolean }>;
} {
  const published: Array<{ subject: string; data: Uint8Array }> = [];
  const stream: Array<{ subject: string; data: Uint8Array; acked: boolean }> = [];
  const consumer = {
    consume: async () => ({
      async *[Symbol.asyncIterator]() {
        for (const message of stream) {
          yield {
            ...message,
            ack: () => {
              message.acked = true;
            },
          };
        }
      },
    }),
  };
  return {
    published,
    stream,
    publish: (subject, data) => published.push({ subject, data }),
    drain: async () => {},
    jetstreamManager: () => ({
      streams: { add: async () => {} },
      consumers: { add: async () => {}, get: async () => consumer },
    }),
    jetstream: () => ({
      publish: async (subject, data) => {
        published.push({ subject, data });
      },
      consumers: { get: async () => consumer },
    }),
  };
}

test('publishes unchanged mesh/1 JSON to the inbox and provisions a durable stream', async () => {
  const connection = fakeConnection();
  const binding = new NatsMeshBinding({
    rig: local,
    peerRig: peer,
    url: 'nats://127.0.0.1:4222',
    connection,
  });
  await binding.prepare();
  const outgoing = { ...envelope(), from: local, to: peer };
  const result = await binding.sendMesh(outgoing);
  assert.equal(result.status, 'published');
  assert.equal(result.subject, 'mesh.acme~requester.inbox');
  assert.deepEqual(JSON.parse(new TextDecoder().decode(connection.published[0]?.data)), outgoing);
});

test('rejects unauthorized subjects and from mismatches before ack', async () => {
  const connection = fakeConnection();
  const binding = new NatsMeshBinding({ rig: local, peerRig: peer, url: 'nats://x', connection });
  const body = new TextEncoder().encode(JSON.stringify(envelope()));
  assert.equal(binding.decode('mesh.other~worker.inbox', body), null);
  assert.equal(
    binding.decode(
      'mesh.acme~worker.inbox',
      new TextEncoder().encode(JSON.stringify({ ...envelope(), from: 'mesh://evil/rig' }))
    ),
    null
  );
});

test('rejoining consumes an offline request and duplicate ids are idempotent', async () => {
  const connection = fakeConnection();
  connection.stream.push({
    subject: 'mesh.acme~worker.inbox',
    data: new TextEncoder().encode(JSON.stringify(envelope())),
    acked: false,
  });
  const binding = new NatsMeshBinding({ rig: local, peerRig: peer, url: 'nats://x', connection });
  const received: string[] = [];
  await binding.consume(({ envelope: message, duplicate }) => {
    if (!duplicate) received.push(message.id);
  });
  assert.deepEqual(received, ['req-1']);
  assert.equal(connection.stream[0]?.acked, true);
  const duplicate = binding.decode(
    'mesh.acme~worker.inbox',
    connection.stream[0]?.data ?? new Uint8Array()
  );
  assert.equal(duplicate?.duplicate, true);
});
