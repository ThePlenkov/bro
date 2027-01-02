import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const commandsDir = dirname(fileURLToPath(import.meta.url));

/** The pilot scan is deliberately lexical and small: migrated command bodies
 *  may compose facades, but must not reopen the backend seams they replaced. */
for (const file of ['claim.ts', 'goal.ts']) {
  test(`${file} contains no direct bd/tracker/legacy-claims backend access`, () => {
    const source = readFileSync(join(commandsDir, file), 'utf8');
    const forbidden = [
      /\bclaimsFacade\b/,
      /\btaskStore\b/,
      /\bopenLedgerStore\b/,
      /\bbdTry\b/,
      /\brunBd\b/,
      /\btracker\b/i,
      /\.beads\/beads\.db/,
    ];
    for (const pattern of forbidden) {
      assert.equal(
        pattern.test(source),
        false,
        `${file} matches forbidden backend access ${pattern}`
      );
    }
  });
}

test('pilot commands visibly obtain coordinate-backed facades', () => {
  const claim = readFileSync(join(commandsDir, 'claim.ts'), 'utf8');
  const goal = readFileSync(join(commandsDir, 'goal.ts'), 'utf8');
  assert.match(claim, /createCoordinateClaimsFacade/);
  assert.match(goal, /createCoordinateFacade/);
  assert.match(goal, /op: 'gate\.create'/);
});

test('merge-slot migration uses the typed coordinate facade, not legacy task/bd access', () => {
  const mergeSlot = readFileSync(
    join(commandsDir, '..', '..', '..', 'act', 'src', 'merge-slot.ts'),
    'utf8'
  );
  const forbidden = [
    /\btaskStore\b/,
    /\btasksAsync\b/,
    /\bfacade\(['"]tasks['"]/,
    /\brunBd\b/,
    /\bbdTry\b/,
    /\bbdJson\b/,
    /spawnSync\(['"]bd['"]/,
  ];
  for (const pattern of forbidden) {
    assert.equal(pattern.test(mergeSlot), false, `merge-slot.ts matches ${pattern}`);
  }
  assert.match(mergeSlot, /createCoordinateFacade/);
  assert.match(mergeSlot, /op: 'merge\.acquire'/);
  assert.match(mergeSlot, /op: 'merge\.release'/);
  assert.match(mergeSlot, /op: 'merge\.heartbeat'/);

  for (const commandFile of ['act-land.ts', 'merge.ts', 'stack-merge.ts']) {
    const command = readFileSync(join(commandsDir, commandFile), 'utf8');
    assert.match(command, /acquireMergeSlot\b/);
    assert.match(command, /releaseMergeSlot\b/);
  }
});
