/** `bro ship` argv + target resolution (BRO-21 §CLI surface, R11; bead
 *  bro-l42lx.2 — the dogfood argv used to exit 2). */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { classifyTarget, parseShipArgv } from './ship-args.ts';

const fail = (msg: string): never => {
  throw new Error(msg);
};

describe('parseShipArgv', () => {
  test('the dogfood argv parses', () => {
    const a = parseShipArgv(
      ['add a --since flag', '--delegate', 'judge', '--orchestrated', '--dry-run', '--json'],
      fail
    );
    assert.deepEqual(a, {
      target: 'add a --since flag',
      dryRun: true,
      json: true,
      mode: 'orchestrated',
      delegate: 'judge',
    });
  });

  test('every §CLI surface flag is accepted, inline or spaced', () => {
    const a = parseShipArgv(
      [
        'BRO-21',
        '--from=triage',
        '--delegate=judge=spec,develop',
        '--customer',
        'alice',
        '--interactive',
        '--max-slices',
        '3',
      ],
      fail
    );
    assert.deepEqual(a, {
      target: 'BRO-21',
      dryRun: false,
      json: false,
      mode: 'interactive',
      maxSlices: 3,
      from: 'triage',
      delegate: 'judge=spec,develop',
      customer: 'alice',
    });
  });

  test('refusals: unknown flag, both modes, bad --max-slices, missing value, two targets, repeats', () => {
    assert.throws(() => parseShipArgv(['7', '--admin'], fail), /unknown flag --admin/);
    assert.throws(() => parseShipArgv(['x', '--interactive', '--orchestrated'], fail), /exclusive/);
    assert.throws(() => parseShipArgv(['x', '--max-slices', '0'], fail), /positive integer/);
    assert.throws(() => parseShipArgv(['x', '--max-slices', '2.5'], fail), /positive integer/);
    assert.throws(() => parseShipArgv(['x', '--customer'], fail), /--customer needs a value/);
    assert.throws(() => parseShipArgv(['x', '--from', '--json'], fail), /--from needs a value/);
    assert.throws(() => parseShipArgv(['a', 'b'], fail), /exactly one target/);
    assert.throws(() => parseShipArgv(['x', '--from', 'a', '--from', 'b'], fail), /given twice/);
  });
});

describe('classifyTarget', () => {
  const beads = new Set(['bro-l42lx.2']);
  const known = (id: string) => beads.has(id);

  test('free text → interview path', () => {
    assert.deepEqual(classifyTarget(' add a --since flag to bro debt list ', known), {
      kind: 'text',
      text: 'add a --since flag to bro debt list',
    });
  });

  test('PR number, link and owner/repo#N → fast path', () => {
    for (const t of ['7', 'https://github.com/o/r/pull/7', 'o/r#7']) {
      assert.equal(classifyTarget(t, known).kind, 'pr', t);
    }
  });

  test('KEY-N → incept; a known bead → interview over the bead', () => {
    assert.deepEqual(classifyTarget('BRO-21', known), { kind: 'spec', key: 'BRO-21' });
    assert.deepEqual(classifyTarget('bro-l42lx.2', known), { kind: 'bead', id: 'bro-l42lx.2' });
  });

  test('a bead-shaped word the store does not know is free text', () => {
    assert.deepEqual(classifyTarget('fix-login', known), { kind: 'text', text: 'fix-login' });
  });
});
