import assert from 'node:assert/strict';
import test from 'node:test';
import type { MeshEnvelope } from './envelope.ts';
import {
  FakeTransport,
  eventSubject,
  meshInboxSubject,
  meshReplySubject,
  parseSubject,
} from './index.ts';

const rig = 'mesh://acme/worker';
const envelope: MeshEnvelope = {
  v: 'mesh/1',
  id: 'req-1',
  kind: 'request',
  thread: 'req-1',
  from: rig,
  to: 'mesh://other/inbox',
  title: 'hello',
  body: 'work',
  refs: [],
  terms: {},
  evidence: [],
};

test('comms and mesh subjects round trip structured identity', () => {
  const comms = eventSubject({
    rig,
    plane: 'comms',
    topic: 'review',
    kind: 'opened',
    to: 'agent-1',
  });
  assert.deepEqual(parseSubject(comms), {
    grammar: 'comms',
    rig: 'mesh://acme/worker',
    plane: 'comms',
    event: 'review:opened',
    to: 'agent-1',
  });
  assert.deepEqual(parseSubject(meshInboxSubject({ recipient: envelope.to })), {
    grammar: 'mesh',
    rig: 'mesh://other/inbox',
    kind: 'inbox',
  });
  assert.deepEqual(parseSubject(meshReplySubject({ recipient: envelope.from })), {
    grammar: 'mesh',
    rig: 'mesh://acme/worker',
    kind: 'reply',
  });
});

test('rejects malformed and wildcard recipients', () => {
  for (const subject of [
    'mesh.*.inbox',
    'mesh.acme~worker.>',
    'mesh.acme.inbox',
    'bro.acme~worker.comms.*',
    'mesh.acme~worker.inbox.extra',
  ]) {
    assert.throws(() => parseSubject(subject));
  }
  assert.throws(() => meshInboxSubject({ recipient: 'mesh://acme/*' }));
  assert.throws(() => meshInboxSubject({ recipient: 'mesh://acme/' }));
  assert.throws(() => meshInboxSubject({ recipient: 'mesh://Acme/worker' }));
  assert.throws(() => eventSubject({ rig, plane: 'comms', topic: 'review:done', kind: 'opened' }));
});

test('fake transport preserves payload and reports offline without a client', async () => {
  const transport = new FakeTransport({ rig });
  const published = await transport.sendMesh(envelope);
  assert.equal(published.status, 'published');
  assert.deepEqual(transport.records[0], {
    subject: 'mesh.other~inbox.inbox',
    payload: envelope,
  });

  transport.setOnline(false);
  const offline = await transport.sendMesh(envelope);
  assert.deepEqual(offline, {
    status: 'offline',
    published: false,
    reason: 'transport offline',
  });
  await transport.close();
});

test('subject codec preserves dotted rigs and separates addressed events', () => {
  const dotted = 'mesh://acme.tools/worker.one';
  const subject = eventSubject({ rig: dotted, plane: 'comms', topic: 'review', kind: 'opened' });
  assert.deepEqual(parseSubject(subject), {
    grammar: 'comms',
    rig: dotted,
    plane: 'comms',
    event: 'review:opened',
  });
  assert.notEqual(
    eventSubject({ rig: dotted, plane: 'comms', topic: 'review', kind: 'opened' }),
    eventSubject({ rig: dotted, plane: 'comms', topic: 'review', kind: 'opened', to: 'agent-1' })
  );
  assert.throws(() => parseSubject('bro.acme~worker.comms.review%3aopened.AGENT'));
});

test('fake transport routes lifecycle replies and snapshots envelopes', async () => {
  const transport = new FakeTransport({ rig });
  const lifecycle = { ...envelope, kind: 'accept' as const };
  await transport.sendMesh(lifecycle);
  assert.equal(transport.records[0]?.subject, 'mesh.acme~worker.reply');
  lifecycle.title = 'mutated';
  const recorded = transport.records[0]?.payload;
  if (recorded === undefined || !('title' in recorded)) {
    throw new Error('expected mesh envelope snapshot');
  }
  assert.equal(recorded.title, 'hello');
});
