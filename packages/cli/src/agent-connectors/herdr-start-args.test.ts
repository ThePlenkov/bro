import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { startAgentArgs } from './herdr-start-args.ts';

describe('startAgentArgs (herdr model knob)', () => {
  test('cursor keeps its trust separator with no model', () => {
    assert.deepEqual(startAgentArgs('cursor', undefined), ['--', '--trust']);
  });

  test('cursor appends the model after the separator', () => {
    assert.deepEqual(startAgentArgs('cursor', 'glm-5p3-flash'), [
      '--',
      '--trust',
      '--model',
      'glm-5p3-flash',
    ]);
  });

  test('a kind with no model starts bare', () => {
    assert.deepEqual(startAgentArgs('claude', undefined), []);
    assert.deepEqual(startAgentArgs('devin', undefined), []);
  });

  test('a model rides the separator for every kind', () => {
    assert.deepEqual(startAgentArgs('claude', 'claude-opus-5-5'), [
      '--',
      '--model',
      'claude-opus-5-5',
    ]);
    assert.deepEqual(startAgentArgs('devin', 'm-1'), ['--', '--model', 'm-1']);
  });

  test('an empty or whitespace model string is no model', () => {
    assert.deepEqual(startAgentArgs('claude', ''), []);
    assert.deepEqual(startAgentArgs('claude', '   '), []);
  });

  test('the pinned model is trimmed before it reaches argv', () => {
    assert.deepEqual(startAgentArgs('claude', '  opus-5  '), ['--', '--model', 'opus-5']);
  });
});
