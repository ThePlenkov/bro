import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FakeTransport,
  eventSubject,
  meshInboxSubject,
  meshReplySubject,
  parseSubject,
} from './index.ts';
import type { MeshEnvelope } from './envelope.ts';

const rig = 'mesh://Acme/Worker';
const envelope: MeshEnvelope = {
  v: 'mesh/1',
  id: 'req-1',
  kind: 'request',
  thread: 'req-1',
  from: rig,
  to: 'mesh://Other/Inbox',
  title: 'hello',
  body: 'work',
  refs: [],
  terms: {},
  evidence: [],
};

test('comms and mesh subjects round trip structured identity', () => {
  const comms = eventSubject({ rig, plane: 'comms', topic: 'review', kind: 'opened' });
  assert.deepEqual(parseSubject(comms), {
    grammar: 'comms',
    rig: 'mesh://acme/worker',
    plane: 'comms',
    event: 'review:opened',
  });
  const addressed = eventSubject({
    rig,
    plane: 'comms',
    topic: 'review.opened',
    kind: 'started',
    to: 'agent.one',
  });
  assert.deepEqual(parseSubject(addressed), {
    grammar: 'comms',
    rig: 'mesh://acme/worker',
    plane: 'comms',
    to: 'agent.one',
    event: 'review.opened:started',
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
