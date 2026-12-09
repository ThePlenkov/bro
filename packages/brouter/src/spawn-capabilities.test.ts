import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { capabilityFilter, type SpawnCandidate } from './spawn-capabilities.ts';

const SLACKY: SpawnCandidate = {
  name: 'slacky',
  provider: 'acme',
  capabilities: ['slack', 'atlassian'],
};

describe('the capability filter', () => {
  test('a declared need the candidate carries passes with no reason', () => {
    const out = capabilityFilter([SLACKY], ['slack']);
    assert.deepEqual(out.kept.map(c => c.name), ['slacky']);
    assert.deepEqual(out.rejected, []);
    assert.deepEqual(out.pending, []);
  });

  test('a need the candidate lacks rejects it with the need named', () => {
    const out = capabilityFilter([SLACKY], ['browser']);
    assert.deepEqual(out.kept, []);
    assert.equal(out.rejected.length, 1);
    assert.equal(out.rejected[0]?.name, 'slacky');
    assert.match(out.rejected[0]?.reason ?? '', /lacks browser/);
  });

  test('an undeclared matrix is pending, never rejected', () => {
    const bare: SpawnCandidate = { name: 'bare', provider: 'acme' };
    const out = capabilityFilter([bare], ['browser']);
    assert.deepEqual(out.kept.map(c => c.name), ['bare']);
    assert.deepEqual(out.rejected, []);
    assert.deepEqual(out.pending, ['bare']);
  });

  test('no needs keeps everyone, untouched', () => {
    const bare: SpawnCandidate = { name: 'bare', provider: 'acme' };
    const out = capabilityFilter([SLACKY, bare], []);
    assert.deepEqual(out.kept.map(c => c.name), ['slacky', 'bare']);
    assert.deepEqual(out.rejected, []);
    assert.deepEqual(out.pending, []);
  });

  test('mixed candidates split three ways — kept, rejected, pending', () => {
    const bare: SpawnCandidate = { name: 'bare', provider: 'acme' };
    const out = capabilityFilter([SLACKY, bare], ['slack', 'browser']);
    assert.deepEqual(out.kept.map(c => c.name), ['bare']);
    assert.deepEqual(out.rejected.map(r => r.name), ['slacky']);
    assert.deepEqual(out.pending, ['bare']);
  });
});
