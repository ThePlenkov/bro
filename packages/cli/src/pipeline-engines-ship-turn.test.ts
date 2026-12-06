/** Regression: ship.delegate tunes spec-author's synchronous delegate turn. */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { DelegateRequest } from './commands/delegate.ts';
import { initRepo } from './commands/testrepo.ts';
import { shipAgentTurn } from './pipeline-engines.ts';

test('shipAgentTurn passes the configured provider, model, and timeoutSec to delegate --wait', async () => {
  const { main } = initRepo('bro-ship-turn-', dir => {
    writeFileSync(
      join(dir, 'bro.config.json'),
      JSON.stringify({
        ship: {
          delegate: {
            provider: 'orcarouter',
            model: 'tencent/hy4-preview-free',
            timeoutSec: 360,
          },
        },
      })
    );
  });
  const requests: DelegateRequest[] = [];
  const turn = shipAgentTurn(main, { agents: {}, connectors: {} }, async (_dir, _env, req) => {
    requests.push(req);
    return {
      mode: 'wait',
      provider: 'orcarouter',
      model: 'tencent/hy4-preview-free',
      stopReason: 'stop',
      text: 'draft',
    };
  });

  assert.equal(await turn('draft the spec'), 'draft');
  assert.deepEqual(requests, [
    {
      prompt: 'draft the spec',
      mode: 'wait',
      provider: 'orcarouter',
      model: 'tencent/hy4-preview-free',
      timeoutSec: 360,
    },
  ]);
});
