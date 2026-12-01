import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { MeshEnvelope, MeshPeer } from '@broject/mesh';
import { receiveNats } from './mesh.ts';

function peer(alias: string): MeshPeer {
  return {
    alias,
    rig: `mesh://acme/${alias}`,
    remote: `nats://${alias}.example.test`,
    transport: 'nats',
  };
}

function envelope(id: string): MeshEnvelope {
  return {
    v: 'mesh/1',
    id,
    kind: 'request',
    thread: id,
    from: 'mesh://acme/source',
    to: 'mesh://acme/local',
    title: id,
    body: '',
    refs: [],
    terms: {},
    evidence: [],
  };
}

describe('mesh NATS receiving', () => {
  test('keeps messages from successful peers when another peer rejects', async () => {
    const good = peer('good');
    const bad = peer('bad');
    const result = await receiveNats([good, bad], 'mesh://acme/local', async currentPeer => {
      if (currentPeer.alias === 'bad') {
        throw new Error('connection refused');
      }
      return [{ peer: currentPeer, envelope: envelope('from-good') }];
    });

    assert.equal(result.messages.length, 1);
    assert.equal(result.messages[0]?.envelope.id, 'from-good');
    assert.deepEqual(result.errors, ['bad: nats receive failed — connection refused']);
  });
});
