import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  agentProviderModule,
  agentProviderModules,
  clearAgentProviderModules,
  registerAgentProviderModule,
  type AgentProviderModule,
  type ProviderSession,
} from './agents.ts';

const session: ProviderSession = { id: 'fake-1', status: 'running' };

afterEach(() => {
  clearAgentProviderModules();
});

describe('provider session registry', () => {
  it('supports a provider-neutral fake without loading a provider package', async () => {
    let stopped = false;
    const fake: AgentProviderModule = {
      id: 'fake',
      sessions: {
        create: () => session,
        list: () => [session],
        status: () => session,
        stop: () => {
          stopped = true;
        },
      },
    };

    const dispose = registerAgentProviderModule(fake);
    assert.equal(agentProviderModule('fake'), fake);
    assert.deepEqual(agentProviderModules(), [fake]);
    assert.deepEqual(await fake.sessions.list(), [session]);
    await fake.sessions.stop({ id: session.id });
    assert.equal(stopped, true);
    dispose?.();
    assert.equal(agentProviderModule('fake'), undefined);
  });

  it('keeps first registration and preserves registration order', () => {
    const first: AgentProviderModule = {
      id: 'same',
      sessions: { create: () => session, list: () => [], status: () => session, stop: () => {} },
    };
    const second: AgentProviderModule = { ...first };
    assert.equal(typeof registerAgentProviderModule(first), 'function');
    assert.equal(registerAgentProviderModule(second), undefined);
    assert.deepEqual(agentProviderModules(), [first]);
  });
});
