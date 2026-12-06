/**
 * spec-slices — reads a brotocol/spec@2 body into the incept stage's
 * slice drafts (specs/BRO-21-ship.spec.md slice S4). The real BRO-21
 * spec is the fixture: its `### Slices` list is the shape incept plans.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { renderSpec } from './spec-author.ts';
import { specOwns, specRequirements, specRequirementTexts, specSlices } from './spec-slices.ts';

const BRO_21 = readFileSync(
  new URL('../../../../specs/BRO-21-ship.spec.md', import.meta.url),
  'utf8'
);

/** BRO-21's complete owns boundary, in declaration order. */
const BRO21_OWNS = [
  'formulas/ship.pipeline.toml',
  'formulas/contract.pipeline.toml',
  'packages/cli/src/commands/ship.ts',
  'packages/cli/src/commands/ship-args.ts',
  'packages/cli/src/commands/ship-args.test.ts',
  'packages/cli/src/commands/ship-intent.ts',
  'packages/cli/src/commands/ship-intent.test.ts',
  'packages/cli/src/commands/ship-intent-deps.ts',
  'packages/cli/src/ship-engines.ts',
  'packages/cli/src/ship-engines.test.ts',
  'packages/cli/src/ship-drive.ts',
  'packages/cli/src/ship-publish.ts',
  'packages/cli/src/ship-publish.test.ts',
  'packages/cli/src/commands/ship.test.ts',
  'packages/cli/src/commands/ship-config.ts',
  'packages/cli/src/commands/ship-store.ts',
  'packages/pipeline/src/stages/evidence.ts',
  'packages/pipeline/src/stages/evidence.test.ts',
  'packages/pipeline/src/questions.ts',
  'packages/pipeline/src/questions.test.ts',
  'packages/pipeline/src/delegation.ts',
  'packages/pipeline/src/delegation.test.ts',
  'packages/pipeline/src/stages/accept-delegation.test.ts',
  'packages/pipeline/src/stages/asked.ts',
  'packages/pipeline/src/stages/interview.ts',
  'packages/pipeline/src/stages/interview.test.ts',
  'packages/pipeline/src/stages/spec-author.ts',
  'packages/pipeline/src/stages/spec-author.test.ts',
  'packages/pipeline/src/stages/incept.ts',
  'packages/pipeline/src/stages/incept.test.ts',
  'packages/pipeline/src/stages/spec-slices.ts',
  'packages/pipeline/src/stages/spec-slices.test.ts',
  'packages/pipeline/src/stages/triage.ts',
  'packages/pipeline/src/stages/triage.test.ts',
  'packages/cli/src/spec-engines.ts',
  'packages/cli/src/spec-engines.test.ts',
  'packages/cli/src/incept-workspace.ts',
  'packages/cli/src/incept-workspace.test.ts',
  'packages/cli/src/spec-io.ts',
  'packages/pipeline/src/stages/fanout.ts',
  'packages/pipeline/src/stages/fanout.test.ts',
  'packages/pipeline/src/stages/work-order.ts',
  'packages/pipeline/src/stages/work-order.test.ts',
  'packages/pipeline/src/stages/push-guard.ts',
  'packages/pipeline/src/stages/push-guard.test.ts',
  'packages/pipeline/src/stages/bound-e2e.ts',
  'packages/pipeline/src/stages/bound-e2e.test.ts',
  'packages/cli/src/develop-workspace.ts',
  'packages/cli/src/develop-workspace.test.ts',
  'packages/pipeline/src/stages/compensation.ts',
  'packages/pipeline/src/stages/compensation.test.ts',
  'packages/pipeline/src/stages/regression.ts',
  'packages/pipeline/src/stages/regression.test.ts',
  'packages/cli/src/commands/ship-abandon.ts',
  'packages/cli/src/commands/ship-abandon.test.ts',
  'packages/cli/src/commands/ship-observe.ts',
  'site/content/docs/reference/ship.md',
  'site/content/docs/commands/ship.md',
  'skills/ship/SKILL.md',
  'skills/ship/agents/openai.yaml',
  'commands/ship.md',
  'scripts/skill-command.ts',
  'scripts/skill-command.test.ts',
];

describe('spec-slices — spec body → slice drafts (BRO-21 S4)', () => {
  test('the Requirements section yields its anchors in order', () => {
    assert.deepEqual(
      specRequirements(BRO_21),
      Array.from({ length: 12 }, (_, i) => `R${i + 1}`)
    );
  });

  test('requirement text folds its indented continuation lines', () => {
    const r8 = specRequirementTexts(BRO_21).find(r => r.id === 'R8');
    assert.equal(
      r8?.text,
      'Merges land only through the act gate on the evaluated head sha. ' +
        'No ship path bypasses or arms a blind merge.'
    );
  });

  test('frontmatter owns yields the complete scope boundary in declaration order', () => {
    assert.deepEqual(specOwns(BRO_21), BRO21_OWNS);
    assert.deepEqual(specOwns('---\nowns: [packages/x, "packages/y"]\n---\n# X\n'), [
      'packages/x',
      'packages/y',
    ]);
    assert.deepEqual(specOwns('# X\n'), []);
    assert.throws(() => specOwns('---\nowns: [packages/x, 7]\n---\n# X\n'), /frontmatter owns/);
    assert.throws(() => specOwns('---\nowns: ""\n---\n# X\n'), /frontmatter owns/);
    assert.throws(() => specOwns('---\nowns: "   "\n---\n# X\n'), /frontmatter owns/);
  });

  test('the ordered Slices list yields one draft per item, keys and anchors kept', () => {
    const slices = specSlices(BRO_21);
    assert.ok(slices[0]?.outcome?.startsWith('Adds `bro ship <PR>`'));
    assert.deepEqual(
      slices.map(s => s.key),
      ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8']
    );
    const s4 = slices[3];
    assert.equal(s4?.title, 'incept');
    assert.deepEqual(s4?.requirements, ['R5']);
    assert.match(s4?.ac ?? '', /^re-running creates no duplicates; /);
    assert.deepEqual(slices[0]?.requirements, ['R8', 'R9', 'R11']);
    // a slice citing no anchor carries none — never a prose false positive
    assert.deepEqual(slices[7]?.requirements, []);
  });

  test('an unkeyed Slices item is keyed by its list position', () => {
    const text =
      '## Design\n\n### Slices\n\n1. first step (R1)\n2. **S9 — named.** (R2)\n3. third step\n';
    assert.deepEqual(
      specSlices(text).map(s => s.key),
      ['S1', 'S9', 'S3']
    );
  });

  test('a tiny requirement-only spec plans ONE slice carrying every requirement', () => {
    const requirements = [
      '`bro spec key` prints the next KEY-N.',
      'Keys never collide.',
      'The output ends with a newline.',
      'An existing reservation is not reused.',
      'A missing specs directory is created.',
      'The regression test proves the one-line fix. test: `npm test -- spec-key`',
    ];
    const text = renderSpec(
      'BRO-42',
      {
        title: 'Keys',
        area: 'spec',
        owns: ['packages/spec/src/key.ts', 'packages/spec/src/key.test.ts'],
        problem: 'p',
        design: 'd',
        requirements,
        verify: 'v',
        openPoints: [],
      },
      []
    );
    assert.deepEqual(specRequirements(text), ['R1', 'R2', 'R3', 'R4', 'R5', 'R6']);
    assert.deepEqual(specSlices(text), [
      {
        key: 'S1',
        title: 'Keys',
        requirements: ['R1', 'R2', 'R3', 'R4', 'R5', 'R6'],
        outcome: '`bro spec key` prints the next KEY-N.',
      },
    ]);
  });

  test('broad or unknown scope keeps the conservative one-slice-per-requirement fallback', () => {
    const text = renderSpec(
      'BRO-43',
      {
        title: 'Broad keys',
        area: 'spec',
        owns: ['packages/spec/'],
        problem: 'p',
        design: 'd',
        requirements: ['First broad requirement.', 'Second broad requirement.'],
        verify: 'v',
        openPoints: [],
      },
      []
    );
    assert.deepEqual(specSlices(text), [
      {
        key: 'S1',
        title: 'First broad requirement.',
        requirements: ['R1'],
        outcome: 'First broad requirement.',
      },
      {
        key: 'S2',
        title: 'Second broad requirement.',
        requirements: ['R2'],
        outcome: 'Second broad requirement.',
      },
    ]);
  });

  test('a long requirement is cut to a bounded title', () => {
    const text = `## Requirements\n\n- R1: ${'word '.repeat(40)}\n`;
    const [s1] = specSlices(text);
    assert.ok((s1?.title.length ?? 0) <= 80);
  });

  test('a spec with neither slices nor requirements yields nothing', () => {
    assert.deepEqual(specSlices('# X\n\n## Problem\n\np\n'), []);
  });
});
