import { join } from 'node:path';
import { after, beforeEach } from 'node:test';
import {
  type EventInput,
  type EventsFacade,
  registerConnector,
  unregisterConnector,
  writePrivateFileSync,
} from '@broject/core';
import { scrubEnv, tmpDir } from './testrepo.ts';

export function isolateAskTests(): void {
  // scrubEnv already pins XDG_CONFIG_HOME; give the fallback mailbox
  // its own disposable home as well, even if connector selection fails.
  after(scrubEnv(['XDG_STATE_HOME']));
  process.env.XDG_STATE_HOME = tmpDir('bro-ask-state-');
}

export function eventsStub() {
  const calls: EventInput[] = [];
  const facade: EventsFacade = {
    publish: async event => {
      calls.push(event);
      return { published: true };
    },
    subscribe: async () => ({ close: () => {} }),
    probe: async () => ({ events: [], gapped: false }),
  };
  return { calls, facade };
}

const ADVISORS = {
  g1: { role: 'advisor', transport: 'cli', command: ['echo', '{prompt}'], promptIn: 'argv' },
  g2: { role: 'advisor', transport: 'cli', command: ['cat'] },
};

/** Exercise the actual config → connector selection on all command and plane paths. */
export function askFixtures() {
  isolateAskTests();
  const { calls, facade } = eventsStub();
  const name = 'ask-test-events';
  registerConnector({ name, optIn: true, events: () => facade });
  after(() => unregisterConnector(name));
  beforeEach(() => {
    calls.length = 0;
  });

  function fixture(askers: Record<string, unknown> = ADVISORS, fullAnswers = false): string {
    const dir = tmpDir('bro-ask-');
    const config = { connectors: { events: name }, ask: { askers, events: { fullAnswers } } };
    writePrivateFileSync({ path: join(dir, 'bro.config.json'), data: JSON.stringify(config) });
    return dir;
  }
  return { calls, fixture };
}
