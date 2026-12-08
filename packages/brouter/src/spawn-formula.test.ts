import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  orderedLane,
  parseSpawnFormulaText,
  readSpawnFormula,
  SPAWN_QUESTIONS,
  SpawnFormulaError,
} from './spawn-formula.ts';

const scratch = mkdtempSync(join(tmpdir(), 'brouter-spawn-formula-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

const GOOD = `---
kind: spawn-formula
version: 1
questions:
  isolate_worthwhile:
    type: bool
  capacity:
    type: choice
    options: [current, subagent, worker]
  profile:
    type: choice
    options: [sweep, feature]
  agent_kind:
    type: choice
  lane:
    type: choice
    options: [base, smart]
lanes:
  base:
    - provider: kilo
      model: glm-5.3-flash
      costWeight: 1
    - provider: omp
      model: flash-2
      costWeight: 1.5
  smart:
    - provider: typesafe
      model: jev-latest
      costWeight: 9
filters:
  budget: true
  capability: true
---

Bounded single-file work belongs on a subagent; repo-wide multi-step work
belongs on a worker. Early in the period prefer the base lane; late in the
period spend down — the budget filter's arithmetic already knows the date.
`;

describe('the spawn formula loader', () => {
  test('parses the shipped shape — questions, lanes, filters, prose', () => {
    const f = parseSpawnFormulaText(GOOD, 'good.md');
    assert.equal(f.kind, 'spawn-formula');
    assert.equal(f.version, 1);
    assert.deepEqual(Object.keys(f.questions).sort(), [...SPAWN_QUESTIONS].sort());
    assert.equal(f.questions.isolate_worthwhile.type, 'bool');
    assert.deepEqual(Object.keys(f.lanes), ['base', 'smart']);
    assert.equal(f.lanes.base?.length, 2);
    assert.equal(f.lanes.smart?.[0]?.model, 'jev-latest');
    assert.deepEqual(f.filters, { budget: true, capability: true });
    assert.match(f.prose, /Bounded single-file work/);
  });

  test('a lane without declared options still declares its choice', () => {
    const f = parseSpawnFormulaText(GOOD, 'good.md');
    assert.equal(f.questions.agent_kind.type, 'choice');
  });

  test('reads the same contract off a file', () => {
    const path = join(scratch, 'spawn.md');
    writeFileSync(path, GOOD);
    const f = readSpawnFormula(path);
    assert.deepEqual(Object.keys(f.lanes), ['base', 'smart']);
  });

  test('a malformed frontmatter fails loudly with every problem', () => {
    const bad = GOOD.replace('kind: spawn-formula', 'kind: route')
      .replace('  budget: true\n', '  budget: "yes"\n')
      .replace('  capacity:\n    type: choice\n    options: [current, subagent, worker]\n', '');
    assert.throws(
      () => parseSpawnFormulaText(bad, 'bad.md'),
      (err: unknown) => {
        assert.ok(err instanceof SpawnFormulaError);
        assert.ok(err.problems.length >= 3, `problems: ${err.problems.join(' | ')}`);
        assert.ok(err.problems.some(p => p.includes('kind')));
        assert.ok(err.problems.some(p => p.includes('filters.budget')));
        assert.ok(err.problems.some(p => p.includes('questions.capacity')));
        return true;
      }
    );
  });

  test('a lane option naming an undeclared lane is a problem', () => {
    const bad = GOOD.replace('options: [base, smart]', 'options: [base, turbo]');
    assert.throws(
      () => parseSpawnFormulaText(bad, 'bad.md'),
      (err: unknown) => err instanceof SpawnFormulaError && err.problems.some(p => p.includes('turbo'))
    );
  });

  test('an unknown question id is a problem, never a silent extra', () => {
    const bad = GOOD.replace('  lane:\n', '  vibes:\n    type: bool\n  lane:\n');
    assert.throws(
      () => parseSpawnFormulaText(bad, 'bad.md'),
      (err: unknown) => err instanceof SpawnFormulaError && err.problems.some(p => p.includes('vibes'))
    );
  });

  test('no frontmatter block is a loud problem', () => {
    assert.throws(
      () => parseSpawnFormulaText('# just prose', 'bad.md'),
      (err: unknown) => err instanceof SpawnFormulaError && /frontmatter/.test(err.message)
    );
  });

  test('an empty lane list is a problem', () => {
    const bad = GOOD.replace(/lanes:\n[\s\S]*?\nfilters:/, 'lanes:\n  base: []\nfilters:');
    assert.throws(
      () => parseSpawnFormulaText(bad, 'bad.md'),
      (err: unknown) => err instanceof SpawnFormulaError && err.problems.some(p => p.includes('lanes'))
    );
  });

  test('the shipped formula parses — base and smart lanes, both filters on', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const shipped = join(here, '..', '..', '..', 'docs', 'brouter-spawn.formula.md');
    const f = readSpawnFormula(shipped);
    assert.equal(f.kind, 'spawn-formula');
    assert.deepEqual(Object.keys(f.lanes).sort(), ['base', 'smart']);
    assert.equal(f.lanes.base?.length, 2, 'two flash-class candidates');
    assert.equal(f.lanes.smart?.length, 2, 'two high-reasoning candidates');
    assert.deepEqual(f.filters, { budget: true, capability: true });
    assert.match(f.prose, /bounded/i);
    assert.match(f.prose, /fail-open/i);
  });

  test('orderedLane sorts by cost weight, keeping declaration order on ties', () => {
    const f = parseSpawnFormulaText(GOOD, 'good.md');
    const ordered = orderedLane(f.lanes.base ?? []);
    assert.deepEqual(
      ordered.map(c => c.provider),
      ['kilo', 'omp']
    );
  });
});
