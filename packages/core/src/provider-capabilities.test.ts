import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseProviderEntry } from './providers.ts';

describe('the provider entry capability matrix', () => {
  test('a declared capabilities list rides the entry', () => {
    const entry = parseProviderEntry('slacky', {
      type: 'acp',
      command: 'agent',
      capabilities: ['slack', 'atlassian'],
    });
    assert.deepEqual(entry?.capabilities, ['slack', 'atlassian']);
  });

  test('duplicates collapse — the matrix is a set', () => {
    const entry = parseProviderEntry('slacky', {
      type: 'cli',
      command: 'agent',
      capabilities: ['slack', 'slack'],
    });
    assert.deepEqual(entry?.capabilities, ['slack']);
  });

  test('an absent list stays absent — undeclared, never empty', () => {
    const entry = parseProviderEntry('bare', { type: 'cli', command: 'agent' });
    assert.equal(entry?.capabilities, undefined);
    assert.equal(Object.hasOwn(entry as object, 'capabilities'), false);
  });

  test('a malformed list drops the entry loudly, never a silent empty', () => {
    const entry = parseProviderEntry('bad', {
      type: 'cli',
      command: 'agent',
      capabilities: ['slack', 42],
    });
    assert.equal(entry, null);
  });

  test('a non-array drops the entry', () => {
    const entry = parseProviderEntry('bad', {
      type: 'cli',
      command: 'agent',
      capabilities: 'slack',
    });
    assert.equal(entry, null);
  });
});
