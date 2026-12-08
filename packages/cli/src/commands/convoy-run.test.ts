import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { LEARN_RETRO_CLOSEOUT } from '@broject/loop';
import { resolveStepClass } from '@broject/core';
import type { ConvoyNext } from '@broject/convoy';
import type { SpawnDecision } from '@broject/brouter';
import {
  convoySpawnAsk,
  runArgs,
  runnerPrompt,
  runnerSpawnReq,
  spawnConvoyWorker,
} from './convoy-run.ts';

// The molecule FSM (runMol/runQueue + the classification matrix) lives
// in @broject/rig's convoyPolicy — its tests moved to
// packages/rig/src/policies/convoy.test.ts (bro-u6fp5). This file keeps
// the adapter surface: argv parsing, the work-order prompt, and the
// spawn request.

describe('runArgs', () => {
  test('defaults', () => {
    assert.deepEqual(runArgs(['m-1']), {
      mols: ['m-1'],
      open: false,
      attempts: 4,
      pollSec: 15,
      retryDelaySec: 60,
      json: false,
    });
  });

  test('flags parse — both spellings', () => {
    const a = runArgs([
      'm-1',
      'm-2',
      '--open',
      '--attempts',
      '2',
      '--poll=5',
      '--retry-delay',
      '9',
      '--json',
    ]);
    assert.equal(a.open, true);
    assert.equal(a.attempts, 2);
    assert.equal(a.pollSec, 5);
    assert.equal(a.retryDelaySec, 9);
    assert.equal(a.json, true);
    assert.deepEqual(a.mols, ['m-1', 'm-2']);
  });
});

describe('runnerPrompt', () => {
  test('carries the mol id, repo, and the convoy contract', () => {
    const p = runnerPrompt('bro-mol-x', '/repo/here');
    assert.match(p, /molecule bro-mol-x/);
    assert.match(p, /bro convoy next --mol bro-mol-x/);
    assert.match(p, /\/repo\/here/);
    assert.match(p, /state: complete/);
    assert.match(p, /bro act merge/);
  });

  test('ends with the shared learn+retro closeout (bro-xkv42.1)', () => {
    const p = runnerPrompt('bro-mol-x', '/repo/here');
    assert.ok(p.includes(LEARN_RETRO_CLOSEOUT), 'closeout verbatim');
    assert.ok(p.trimEnd().endsWith(LEARN_RETRO_CLOSEOUT), 'closeout is the last word');
  });
});

describe('runnerSpawnReq', () => {
  test('runner spawns ride the fleet lane — BRO_BATCH marks the spawn so the provider wall and the fleet caps see it', () => {
    const req = runnerSpawnReq('m-1', '/repo', '/repo/.beads');
    assert.equal(req.molStep, 'm-1');
    assert.equal(req.worktree, '/repo');
    assert.equal(req.beadsDir, '/repo/.beads');
    assert.equal(req.lane, 'batch');
    assert.match(req.prompt ?? '', /m-1/);
  });
});

const active: ConvoyNext = {
  mol: 'm-opaque',
  state: 'step',
  ready: [],
  gates: [],
  inProgress: [],
  blocked: [],
  stuck: [],
  step: {
    id: 'm-step',
    title: 'Verify billing',
    description: 'Check the currency conversion. '.repeat(400),
    type: 'task',
    kind: 'agent',
    state: 'ready',
    blockedBy: [],
  },
};

const request = {
  dir: '/repo',
  env: { agents: {}, connectors: {} },
  molId: active.mol,
  beads: '/repo/.beads',
  next: active,
};
const context = (req: Parameters<typeof convoySpawnAsk>[0]) =>
  convoySpawnAsk(req, (_dir, id) =>
    id === active.step?.id ? { label: 'billing', needs: ['ledger'] } : {}
  );
const child: SpawnDecision = {
  status: 'decided',
  capacity: 'worker',
  kind: 'inferred',
  model: 'inferred-model',
  probabilities: {},
  filtersFired: [],
  ms: 1,
};

test('the convoy judge receives bounded active step context and declared needs', () => {
  const ask = context(request);
  assert.match(ask.taskDigest, /^Verify billing\nCheck the currency conversion/);
  assert.ok(ask.taskDigest.length <= 8_000);
  assert.ok(!ask.taskDigest.includes(active.mol));
  assert.deepEqual(ask.needs, ['ledger']);
});

test('enforce routes a labeled convoy step with its class pair, never the inferred pair', async t => {
  t.mock.method(console, 'error', () => {});
  const run = await spawnConvoyWorker(request, {
    loadConfig: () => ({ brouter: { spawn: { mode: 'enforce' } } }),
    convoySpawnAsk: context,
    runSpawnDecision: async input => {
      assert.deepEqual(input.needs, ['ledger']);
      return { mode: 'enforce', journaled: false, decision: child };
    },
    spawnStepAgent: async (_dir, _env, req) => {
      assert.equal(req.class, 'billing');
      assert.equal(req.provider, undefined);
      assert.equal(req.model, undefined);
      const route = resolveStepClass(
        { billing: { chain: [{ provider: 'pinned', model: 'class-model' }] } },
        { pinned: { type: 'acp', command: 'agent' } },
        { class: req.class }
      );
      return {
        id: 'worker',
        molStep: req.molStep,
        backend: 'native',
        state: 'running',
        provider: route.provider,
        model: route.model,
      };
    },
  });
  assert.equal(run.model, 'class-model');
  assert.equal(run.provider, 'pinned');
});

test('enforce void and current verdicts refuse as verdict-level SpawnErrors', async t => {
  t.mock.method(console, 'error', () => {});
  for (const decision of [
    { ...child, status: 'voided' as const },
    { ...child, capacity: 'current' as const },
  ]) {
    await assert.rejects(
      () =>
        spawnConvoyWorker(request, {
          loadConfig: () => ({ brouter: { spawn: { mode: 'enforce' } } }),
          convoySpawnAsk: context,
          runSpawnDecision: async () => ({ mode: 'enforce', journaled: false, decision }),
          spawnStepAgent: async () => assert.fail('spawn called despite refusal'),
        }),
      (err: unknown) => {
        assert.match(err instanceof Error ? err.message : String(err), /refused convoy/);
        assert.equal((err as { kind?: string }).kind, 'refused');
        return true;
      }
    );
  }
});
