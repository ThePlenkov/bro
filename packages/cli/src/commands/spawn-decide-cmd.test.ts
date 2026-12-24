import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import type { DecideResult, JudgeFacade } from '@broject/core';
import { getDecision, openStore, routerStorePath } from '@broject/router-store';
import {
  runSpawnDecision,
  spawnBinding,
  spawnConfigOf,
  spawnDecideArgs,
  SPAWN_DECIDE_USAGE,
  type SpawnAskInput,
} from './spawn-decide-cmd.ts';

const scratch = mkdtempSync(join(tmpdir(), 'spawn-cmd-'));
process.env['XDG_STATE_HOME'] = join(scratch, 'state');
process.env['XDG_CONFIG_HOME'] = join(scratch, 'config');
after(() => rmSync(scratch, { recursive: true, force: true }));

const FORMULA = `---
kind: spawn-formula
questions:
  isolate_worthwhile: { type: bool }
  capacity: { type: choice, options: [current, subagent, worker] }
  profile: { type: choice, options: [sweep, feature] }
  agent_kind: { type: choice }
  lane: { type: choice, options: [base, smart] }
lanes:
  base:
    - { provider: kilo, model: glm-flash, costWeight: 1 }
  smart:
    - { provider: typesafe, model: jev-latest, costWeight: 9 }
filters: { budget: true, capability: true }
---
Bounded work → subagent.
`;

function repo(spawn: unknown, withFormula = true): string {
  const dir = mkdtempSync(join(scratch, 'repo-'));
  mkdirSync(join(dir, 'docs'), { recursive: true });
  if (withFormula) {
    writeFileSync(join(dir, 'docs', 'brouter-spawn.formula.md'), FORMULA);
  }
  writeFileSync(join(dir, 'bro.config.json'), JSON.stringify({ brouter: { spawn } }));
  return dir;
}

function readConfig(dir: string): unknown {
  return JSON.parse(readFileSync(join(dir, 'bro.config.json'), 'utf8'));
}

function judge(choice: string, p = 0.9): JudgeFacade {
  return {
    decide: async () =>
      ({
        answers: {
          isolate_worthwhile: { type: 'noul', noul: 0.8, confidence: 0.8, decidedBy: 'x' },
          capacity: {
            type: 'choice',
            choice: 'worker',
            probabilities: { worker: p },
            confidence: p,
            decidedBy: 'x',
          },
          profile: {
            type: 'choice',
            choice: 'feature',
            probabilities: { feature: p },
            confidence: p,
            decidedBy: 'x',
          },
          agent_kind: {
            type: 'choice',
            choice: `${choice}/glm-flash`,
            probabilities: { [`${choice}/glm-flash`]: p },
            confidence: p,
            decidedBy: 'x',
          },
          lane: {
            type: 'choice',
            choice: 'base',
            probabilities: { base: p },
            confidence: p,
            decidedBy: 'x',
          },
        },
        model: 'jev-9.9',
        latencyMs: 5,
        lowConfidence: [],
      }) satisfies DecideResult,
  };
}

function ask(
  dir: string,
  over: Partial<SpawnAskInput> = {}
): Promise<Awaited<ReturnType<typeof runSpawnDecision>>> {
  return runSpawnDecision({
    dir,
    taskDigest: 'add a spawn route',
    config: readConfig(dir),
    providers: {
      kilo: { type: 'cli', command: 'agent {model}' },
      typesafe: { type: 'acp', command: 'agent' },
    },
    journal: false,
    ...over,
  });
}

describe('the spawn mode gate', () => {
  test('mode off does not read the formula, ask, or journal', async () => {
    const dir = repo({ mode: 'off' }, false);
    const run = await ask(dir, {
      journal: true,
      decider: { decide: async () => assert.fail('judge called in off mode') },
    });
    assert.equal(run.mode, 'off');
    assert.equal(run.journaled, false);
    assert.equal(run.decisionId, undefined);
    assert.match(run.decision.reason ?? '', /off/);
  });

  test('an absent spawn section reads as off', () => {
    assert.equal(spawnConfigOf({}).mode, 'off');
    assert.equal(spawnConfigOf({ brouter: {} }).mode, 'off');
  });

  test('shadow decides and journals but never binds', async () => {
    const dir = repo({ mode: 'shadow' });
    const run = await ask(dir, { decider: judge('kilo') });
    assert.equal(run.mode, 'shadow');
    assert.equal(run.decision.status, 'decided');
    assert.equal(run.decision.kind, 'kilo');
    assert.equal(spawnBinding(run.decision, 'shadow').provider, undefined);
  });

  test('a missing formula fails open, never throws', async () => {
    const dir = repo({ mode: 'enforce', formula: 'docs/nope.md' }, false);
    const run = await ask(dir, { decider: judge('kilo') });
    assert.equal(run.decision.status, 'fallback');
    assert.match(run.unavailable ?? '', /does not exist/);
  });

  test('a malformed formula throws — the operator’s config error', async () => {
    const dir = repo({ mode: 'enforce' }, false);
    mkdirSync(join(dir, 'docs'), { recursive: true });
    writeFileSync(join(dir, 'docs', 'brouter-spawn.formula.md'), '---\nkind: nope\n---\n');
    await assert.rejects(() => ask(dir, { decider: judge('kilo') }), /spawn-formula|kind/);
  });

  test('shadow degrades a malformed formula to the fallback — never blocks the spawn', async () => {
    const dir = repo({ mode: 'shadow' }, false);
    writeFileSync(join(dir, 'docs', 'brouter-spawn.formula.md'), '---\nkind: nope\n---\n');
    const run = await ask(dir, { decider: judge('kilo') });
    assert.equal(run.decision.status, 'fallback');
    assert.match(run.unavailable ?? '', /malformed/);
  });

  test('the shipped embedded formula answers when the repo ships no copy', async () => {
    const dir = repo({ mode: 'shadow' }, false); // default path, no repo file
    const run = await ask(dir, { decider: judge('kilo') });
    // the formula came from the installed package — the ask ran without a
    // formula-missing fallback even though this repo ships no copy. The
    // shipped formula's lanes name the real registry's ids, not this
    // fixture's providers, so the honest ask outcome is the candidate
    // fallback — the assertion that matters is the absent unavailability.
    assert.equal(run.unavailable, undefined);
    assert.equal(run.formulaPath, join(dir, 'docs', 'brouter-spawn.formula.md'));
    assert.equal(run.decision.status, 'fallback');
    assert.doesNotMatch(run.decision.reason ?? '', /does not exist/);
  });
});

describe('the enforce binding', () => {
  const decided = {
    status: 'decided' as const,
    capacity: 'worker' as const,
    kind: 'kilo',
    model: 'glm-flash',
    lane: 'base',
    probabilities: {},
    filtersFired: [],
    ms: 5,
  };

  test('enforce binds the verdict', () => {
    const b = spawnBinding(decided, 'enforce');
    assert.equal(b.spawn, true);
    assert.equal(b.provider, 'kilo');
    assert.equal(b.model, 'glm-flash');
  });

  test('an explicit provider wins over the verdict', () => {
    const b = spawnBinding(decided, 'enforce', { provider: 'omp' });
    assert.equal(b.provider, undefined, 'the operator pin is left alone');
    assert.equal(b.model, undefined, 'the other provider model is not inherited');
    assert.equal(spawnBinding(decided, 'enforce', { provider: 'kilo' }).model, 'glm-flash');
  });

  test('an explicit model wins over the verdict', () => {
    const b = spawnBinding(decided, 'enforce', { model: 'pinned-1' });
    assert.equal(b.provider, undefined);
    assert.equal(b.model, undefined);
  });

  test('an explicit profile wins over the verdict', () => {
    const b = spawnBinding(decided, 'enforce', { profile: 'sweep' });
    assert.equal(b.provider, undefined);
    assert.equal(b.model, undefined);
  });

  test('a voided verdict under enforce refuses the spawn', () => {
    const b = spawnBinding(
      {
        status: 'voided',
        probabilities: {},
        filtersFired: [],
        ms: 3,
        reason: 'lane below the bar',
      },
      'enforce'
    );
    assert.equal(b.spawn, false);
    assert.match(b.reason ?? '', /lane below the bar/);
  });

  test('a fallback never refuses — today’s behavior stands', () => {
    const b = spawnBinding(
      { status: 'fallback', probabilities: {}, filtersFired: [], ms: 0, reason: 'no model' },
      'enforce'
    );
    assert.equal(b.spawn, true);
    assert.equal(b.provider, undefined);
  });
});

describe('the ask path', () => {
  test('journals in shadow and enforce alike', async () => {
    for (const mode of ['shadow', 'enforce'] as const) {
      const dir = repo({ mode });
      const run = await ask(dir, { decider: judge('kilo'), journal: true });
      assert.equal(run.journaled, true, `${mode} journals`);
      assert.ok(run.decisionId !== undefined);
    }
  });

  test('the budget source rides the decider input', async () => {
    const dir = repo({ mode: 'shadow', budget: { source: 'gateway' } });
    process.env['BROUTER_BUDGET_QUOTA_JSON'] = JSON.stringify({ spent: 1, cap: 100 });
    try {
      const run = await ask(dir, { decider: judge('kilo') });
      assert.equal(run.budget?.state, 'ok');
    } finally {
      delete process.env['BROUTER_BUDGET_QUOTA_JSON'];
    }
  });

  test('declared capabilities reach the filter, so a need can reject', async () => {
    const dir = repo({ mode: 'shadow' });
    const run = await ask(dir, {
      decider: judge('kilo'),
      needs: ['slack'],
      providers: {
        kilo: { type: 'cli', command: 'agent {model}', capabilities: [] },
        typesafe: { type: 'acp', command: 'agent', capabilities: ['slack'] },
      },
    });
    assert.ok(
      run.decision.filtersFired.some(f => f.includes('kilo') && f.includes('slack')),
      `filters: ${run.decision.filtersFired.join(' | ')}`
    );
  });

  test('missing providers and unbindable models never become judge candidates', async () => {
    const dir = repo({ mode: 'enforce' });
    const run = await ask(dir, {
      providers: { kilo: { type: 'cli', command: 'agent', model: 'fixed' } },
      decider: { decide: async () => assert.fail('judge called with no candidates') },
    });
    assert.equal(run.decision.status, 'fallback');
    assert.deepEqual(
      run.decision.filtered?.map(candidate => candidate.name),
      ['kilo/glm-flash', 'typesafe/jev-latest']
    );
  });

  test('judge construction failures journal the actual reason and preserve declared needs', async () => {
    const dir = repo({ mode: 'enforce', provider: 'ambiguous' });
    const run = await ask(dir, {
      journal: true,
      needs: ['browser'],
      providers: {
        kilo: { type: 'cli', command: 'agent {model}' },
        ambiguous: {
          type: 'api',
          baseUrl: 'http://example.test',
          models: { first: 'systemone', second: 'systemone' },
        },
      },
    });
    assert.equal(run.decision.status, 'fallback');
    assert.match(run.decision.reason ?? '', /ambiguous.*serves 2 models/);
    assert.match(run.unavailable ?? '', /serves 2 models/);
    await assertJournalNeeds(run.decisionId, ['browser']);
  });

  test('missing-formula fallback journals the declared needs', async () => {
    const dir = repo({ mode: 'shadow' }, false);
    const run = await ask(dir, { journal: true, needs: ['slack'] });
    await assertJournalNeeds(run.decisionId, ['slack']);
  });
});

async function assertJournalNeeds(decisionId: string | undefined, expected: string[]) {
  assert.ok(decisionId);
  const handle = openStore(routerStorePath());
  assert.ok(handle.ok);
  try {
    const row = await getDecision(handle.db, decisionId);
    assert.deepEqual(JSON.parse(row?.taskJson ?? '{}').needs, expected);
  } finally {
    handle.close();
  }
}

test('the router ask bounds and redacts the operator task text', () => {
  const raw = `deploy token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456 ${'x'.repeat(9000)}`;
  const args = spawnDecideArgs(['--task', raw]);
  assert.ok(args.taskDigest.length <= 8000);
  assert.doesNotMatch(args.taskDigest, /ghp_/);
  assert.notEqual(args.taskDigest, raw);
});

test('spawn-decide uses the router namespace, off default, and fails closed on repeats', () => {
  assert.match(SPAWN_DECIDE_USAGE, /^bro router spawn-decide/);
  assert.match(SPAWN_DECIDE_USAGE, /off by default/);
  // the shared core parser's scalar contract — a repeat is a usage
  // error, never a silently-dropped value
  assert.throws(() => spawnDecideArgs(['--task', 'first', '--task=last']), /only once/);
  assert.throws(() => spawnDecideArgs(['--task', 'first', '--task']), /only once/);
  assert.deepEqual(spawnDecideArgs(['--task', 'last', '--needs', 'a,b', '--json']), {
    taskDigest: 'last',
    needs: ['a', 'b'],
    json: true,
  });
});
