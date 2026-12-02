import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { capabilityToken, issueIdToken } from './pull.ts';

describe('replica SQL token validators', () => {
  test('capabilities and issue ids are separate domain tokens', () => {
    assert.equal(capabilityToken('bro-4kvtz'), 'bro-4kvtz');
    assert.equal(issueIdToken('bro-0ykhg.2'), 'bro-0ykhg.2');
    for (const unsafe of ["x' OR 1=1 --", "x\\' OR 1=1 --", '../x', 'a b', '']) {
      assert.equal(capabilityToken(unsafe), null, unsafe);
      assert.equal(issueIdToken(unsafe), null, unsafe);
    }
  });
});
