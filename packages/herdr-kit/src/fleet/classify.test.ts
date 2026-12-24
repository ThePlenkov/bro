import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { labelFor, projectTree, type TreeInput } from './classify.ts';

const base = (): TreeInput => ({
  path: '/repo/.work/bro-x',
  markerArmed: false,
  runs: [],
  agents: [],
  beads: [],
  act: [],
  now: 1_000,
  stallMin: 30,
});

describe('projectTree agentOwned (bro-2dc)', () => {
  test('a live registry agent marks the tree agent-owned — any provider', () => {
    const i = base();
    i.agents.push({
      key: 'bro-x:impl',
      live: true,
      silentMs: 0,
      agent: 'cursor',
      provider: 'cursor',
      at: 900,
    });
    const { projection } = projectTree(i);
    assert.equal(projection.agentOwned, true);
  });

  test('a live foreign session row does not mark the tree agent-owned', () => {
    const i = base();
    i.agents.push({
      key: 'session:4242',
      live: true,
      silentMs: null,
      session: { id: 'pid:4242' },
      at: 900,
    });
    const { projection } = projectTree(i);
    assert.equal(projection.agentOwned, undefined);
  });

  test('no live agent — not agent-owned', () => {
    const i = base();
    i.agents.push({
      key: 'bro-x:impl',
      live: false,
      silentMs: null,
      terminal: 'exited',
      at: 900,
    });
    const { projection } = projectTree(i);
    assert.equal(projection.agentOwned, undefined);
  });
});

describe('labelFor (bro-2dc)', () => {
  test('an agent-owned non-acp tree wears the robot', () => {
    assert.equal(labelFor('/repo/.work/bro-x', { agentOwned: true }), '🤖 bro-x');
  });

  test('an acp tree keeps the robot', () => {
    assert.equal(labelFor('/repo/.work/bro-x', { acp: true }), '🤖 bro-x');
  });

  test('a plain armed human tree stays gear', () => {
    assert.equal(labelFor('/repo/.work/scratch', {}), '⚙️ scratch');
  });
});
