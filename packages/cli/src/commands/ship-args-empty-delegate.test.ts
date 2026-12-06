import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseShipArgv } from './ship-args.ts';

const fail = (msg: string): never => {
  throw new Error(msg);
};

describe('parseShipArgv --delegate=', () => {
  test('rejects an empty inline delegate value and accepts a non-empty one', () => {
    assert.throws(() => parseShipArgv(['x', '--delegate='], fail), /--delegate needs a value/);
    assert.equal(parseShipArgv(['x', '--delegate=judge'], fail).delegate, 'judge');
  });
});
