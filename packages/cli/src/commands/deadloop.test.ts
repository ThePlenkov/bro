import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import {
  DEAD_LOOP_REPEAT,
  deadLoopMarkerExists,
  deadLoopPostTool,
  deadLoopPreTool,
  deadSignature,
  trailingFailingStreak,
  trailingLoop,
} from './deadloop.ts';
import { journalTrace } from './hooks.ts';
import { git, initRepo, insideAsync } from './testrepo.ts';

const BASH = { tool_name: 'Bash', tool_input: { command: 'npm test' } };
const BASH2 = { tool_name: 'Bash', tool_input: { command: 'npm run build' } };
const EDIT = { tool_name: 'Edit', tool_input: { file_path: 'src/a.ts' } };

function markerFile(main: string, session: string): string {
  const common = resolve(main, git(['rev-parse', '--git-common-dir'], main).trim());
  return join(common, 'bro', 'hooks', 'trace', `${session}.deadloop.json`);
}

describe('deadloop', () => {
  test('signature: stable for identical input, distinct for distinct payloads', () => {
    assert.equal(
      deadSignature({ tool_name: 'Bash', tool_input: { command: 'a b c' } }),
      deadSignature({ tool_name: 'Bash', tool_input: { command: 'a b c' } })
    );
    assert.notEqual(
      deadSignature({ tool_name: 'Bash', tool_input: { command: 'a' } }),
      deadSignature({ tool_name: 'Bash', tool_input: { command: 'b' } })
    );
    assert.notEqual(deadSignature(BASH), deadSignature(EDIT));
    // shell-significant whitespace must not collapse away — `printf 'a b'`
    // and `printf 'a  b'` are different programs (macroscope, PR #1038)
    assert.notEqual(
      deadSignature({ tool_name: 'Bash', tool_input: { command: "printf 'a b'" } }),
      deadSignature({ tool_name: 'Bash', tool_input: { command: "printf 'a  b'" } })
    );
    // long commands sharing a 400-char prefix are distinct — no truncation window
    const prefix = 'x'.repeat(500);
    assert.notEqual(
      deadSignature({ tool_name: 'Bash', tool_input: { command: `${prefix}1` } }),
      deadSignature({ tool_name: 'Bash', tool_input: { command: `${prefix}2` } })
    );
    // two edits to the same file with different content are different calls
    assert.notEqual(
      deadSignature({
        tool_name: 'Edit',
        tool_input: { file_path: 'a.ts', old_string: 'x', new_string: 'y' },
      }),
      deadSignature({
        tool_name: 'Edit',
        tool_input: { file_path: 'a.ts', old_string: 'x', new_string: 'z' },
      })
    );
    // object key order is not part of the identity
    assert.equal(
      deadSignature({
        tool_name: 'Edit',
        tool_input: { file_path: 'a.ts', new_string: 'y', old_string: 'x' },
      }),
      deadSignature({
        tool_name: 'Edit',
        tool_input: { old_string: 'x', new_string: 'y', file_path: 'a.ts' },
      })
    );
  });

  test('trailingLoop counts only the identical tail run', async () => {
    const { root, main } = initRepo('bro-deadloop-tail-');
    await insideAsync(main, root, async () => {
      for (let i = 0; i < DEAD_LOOP_REPEAT - 1; i++) journalTrace(BASH, 's1');
      journalTrace(BASH2, 's1');
      journalTrace(BASH, 's1');
      // run of 1 at the tail — under threshold
      assert.equal(trailingLoop({ dir: main, sessionId: 's1' }), null);
      for (let i = 0; i < DEAD_LOOP_REPEAT - 1; i++) journalTrace(BASH, 's1');
      const loop = trailingLoop({ dir: main, sessionId: 's1' });
      assert.ok(loop);
      assert.equal(loop.count, DEAD_LOOP_REPEAT);
      assert.equal(loop.signature, deadSignature(BASH));
    });
  });

  test('failing streak: varying failing args warn once at threshold; no veto, no FP on success', async () => {
    const { root, main } = initRepo('bro-deadloop-streak-');
    await insideAsync(main, root, async () => {
      const fail = (cmd: string) => ({
        tool_name: 'Bash',
        tool_input: { command: cmd },
        tool_response: { success: false },
      });
      // a mixed-success run never arms — probing is not a wedge
      journalTrace(fail('try-a'), 's9');
      journalTrace(
        { tool_name: 'Bash', tool_input: { command: 'check' }, tool_response: { success: true } },
        's9'
      );
      assert.equal(trailingFailingStreak({ dir: main, sessionId: 's9' }), null);

      // a failing run with varying args — the semantic loop the exact
      // signature never matches — arms the advisory
      for (let i = 0; i < DEAD_LOOP_REPEAT; i++) journalTrace(fail(`try-${i}`), 's9');
      const streak = trailingFailingStreak({ dir: main, sessionId: 's9' });
      assert.ok(streak);
      assert.equal(streak.tool, 'Bash');
      assert.equal(streak.count, DEAD_LOOP_REPEAT);

      // exactly at the threshold the advisory fires once …
      const warn = deadLoopPostTool({ dir: main, sessionId: 's9' }, fail('try-3'));
      assert.equal(warn.length, 1);
      assert.match(warn[0]!, /failing streak/);
      // … and the pre-tool gate stays silent: a failure streak proves
      // nothing about the next call, so nothing is vetoed
      assert.equal(deadLoopPreTool({ dir: main, sessionId: 's9' }, fail('try-4')), null);

      // past the threshold the same streak does not re-warn
      journalTrace(fail('try-4'), 's9');
      assert.deepEqual(deadLoopPostTool({ dir: main, sessionId: 's9' }, fail('try-4')), []);

      // a different tool is untouched
      assert.deepEqual(
        deadLoopPostTool(
          { dir: main, sessionId: 's9' },
          { tool_name: 'Read', tool_input: { path: 'x' } }
        ),
        []
      );
    });
  });

  test('post-tool arms marker + warns once; pre-tool vetoes the same signature only', async () => {
    const { root, main } = initRepo('bro-deadloop-gate-');
    await insideAsync(main, root, async () => {
      for (let i = 0; i < DEAD_LOOP_REPEAT; i++) journalTrace(BASH, 's2');
      const warn = deadLoopPostTool({ dir: main, sessionId: 's2' }, BASH);
      assert.equal(warn.length, 1);
      assert.match(warn[0] as string, /dead loop detected/);
      assert.ok(deadLoopMarkerExists({ dir: main, sessionId: 's2' }));
      assert.ok(existsSync(markerFile(main, 's2')));

      // the gate: same signature → veto; anything else → pass
      const veto = deadLoopPreTool({ dir: main, sessionId: 's2' }, BASH);
      assert.ok(veto);
      assert.match(veto as string, /dead loop gate/);
      assert.equal(deadLoopPreTool({ dir: main, sessionId: 's2' }, BASH2), null);
      assert.equal(deadLoopPreTool({ dir: main, sessionId: 's2' }, EDIT), null);

      // second post-tool on the same loop does not re-warn
      journalTrace(BASH, 's2');
      assert.deepEqual(deadLoopPostTool({ dir: main, sessionId: 's2' }, BASH), []);
    });
  });

  test('under threshold: no marker, no veto, no warning', async () => {
    const { root, main } = initRepo('bro-deadloop-under-');
    await insideAsync(main, root, async () => {
      for (let i = 0; i < DEAD_LOOP_REPEAT - 1; i++) journalTrace(BASH, 's3');
      assert.deepEqual(deadLoopPostTool({ dir: main, sessionId: 's3' }, BASH), []);
      assert.equal(deadLoopPreTool({ dir: main, sessionId: 's3' }, BASH), null);
      assert.equal(deadLoopMarkerExists({ dir: main, sessionId: 's3' }), false);
    });
  });

  test('journal tail and live payload must agree — foreign repeats do not arm', async () => {
    const { root, main } = initRepo('bro-deadloop-foreign-');
    await insideAsync(main, root, async () => {
      for (let i = 0; i < DEAD_LOOP_REPEAT; i++) journalTrace(BASH, 's4');
      // the live event is a DIFFERENT call — the loop belongs to
      // whatever wrote those journal lines, not this session's action
      assert.deepEqual(deadLoopPostTool({ dir: main, sessionId: 's4' }, BASH2), []);
      assert.equal(deadLoopPreTool({ dir: main, sessionId: 's4' }, BASH), null);
    });
  });

  test('expired marker does not veto; fresh marker does', async () => {
    const { root, main } = initRepo('bro-deadloop-ttl-');
    await insideAsync(main, root, async () => {
      for (let i = 0; i < DEAD_LOOP_REPEAT; i++) journalTrace(BASH, 's5');
      deadLoopPostTool({ dir: main, sessionId: 's5' }, BASH);
      const marker = JSON.parse(readFileSync(markerFile(main, 's5'), 'utf8')) as {
        ts: number;
      };
      // age the marker past the TTL
      const aged = { ...marker, ts: Date.now() - 16 * 60_000 };
      const { writeFileSync } = await import('node:fs');
      writeFileSync(markerFile(main, 's5'), `${JSON.stringify(aged)}\n`);
      assert.equal(deadLoopPreTool({ dir: main, sessionId: 's5' }, BASH), null);
    });
  });
});
