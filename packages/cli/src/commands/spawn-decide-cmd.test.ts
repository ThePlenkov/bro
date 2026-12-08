import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import type { DecideResult, JudgeFacade } from '@broject/core';
import {
  runSpawnDecision,
  spawnBinding,
  spawnConfigOf,
  type SpawnAskInput,
} from './spawn-decide-cmd.ts';

const scratch = mkdtempSync(join(tmpdir(), 'spawn-cmd-'));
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
          capacity: { type: 'choice', choice: 'worker', probabilities: { worker: p }, confidence: p, decidedBy: 'x' },
          profile: { type: 'choice', choice: 'feature', probabilities: { feature: p }, confidence: p, decidedBy: 'x' },
          agent_kind: { type: 'choice', choice, probabilities: { [choice]: p }, confidence: p, decidedBy: 'x' },
          lane: { type: 'choice', choice: 'base', probabilities: { base: p }, confidence: p, decidedBy: 'x' },
        },
        model: 'jev-9.9',
        latencyMs: 5,
        lowConfidence: [],
      }) satisfies DecideResult,
  };
}

function ask(dir: string, over: Partial<SpawnAskInput> = {}): Promise<Awaited<ReturnType<typeof runSpawnDecision>>> {
  return runSpawnDecision({
    dir,
    taskDigest: 'add a spawn route',
    config: readConfig(dir),
    providers: { kilo: { type: 'cli', command: 'agent' }, typesafe: { type: 'cli', command: 'agent' } },
    journal: false,
    ...over,
  });
}

describe('the spawn mode gate', () => {
  test('mode off does not read the formula, ask, or journal', async () => {
    const dir = repo({ mode: 'off' }, false);
    const run = await ask(dir, { decider: judge('kilo') });
    assert.equal(run.mode, 'off');
    assert.equal(run.journaled, false);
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
  });

  test('an explicit model wins over the verdict', () => {
    const b = spawnBinding(decided, 'enforce', { model: 'pinned-1' });
    assert.equal(b.provider, 'kilo');
    assert.equal(b.model, undefined);
  });

  test('a voided verdict under enforce refuses the spawn', () => {
    const b = spawnBinding(
      { status: 'voided', probabilities: {}, filtersFired: [], ms: 3, reason: 'lane below the bar' },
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
        kilo: { type: 'cli', command: 'agent', capabilities: [] },
        typesafe: { type: 'cli', command: 'agent', capabilities: ['slack'] },
      },
    });
    assert.ok(
      run.decision.filtersFired.some(f => f.includes('kilo') && f.includes('slack')),
      `filters: ${run.decision.filtersFired.join(' | ')}`
    );
  });
});
