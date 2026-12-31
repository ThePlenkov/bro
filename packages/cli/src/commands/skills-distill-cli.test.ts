import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  missingApprovalTerminalStreams,
  terminalSafeDiagnostic,
  terminalSafeReviewText,
} from './skills-distill-cli.ts';

test('approval diff rendering escapes terminal control characters', () => {
  assert.equal(
    terminalSafeReviewText('safe\n\u001b[2Jhidden\u0007\u000d\u202e'),
    'safe\n\\u001b[2Jhidden\\u0007\\u000d\\u202e'
  );
});

test('diagnostic rendering escapes terminal controls and line breaks', () => {
  assert.equal(terminalSafeDiagnostic('bad\n\u001b[2Jhelper.sh'), 'bad\\n\\u001b[2Jhelper.sh');
});

test('approval requires terminal streams for both evidence and confirmation', () => {
  assert.deepEqual(missingApprovalTerminalStreams({ stdin: true, stdout: false, stderr: true }), [
    'stdout',
  ]);
  assert.deepEqual(missingApprovalTerminalStreams({ stdin: true, stdout: true, stderr: true }), []);
});
