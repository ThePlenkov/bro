import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseNpmVersions } from './check-release-version.ts';
import { compareSemverVersions, releaseVersionViolations } from './release-version-core.ts';

test('orders release versions by semver rather than lexicographically', () => {
  assert.equal(compareSemverVersions('0.3.1', '0.3.0'), 1);
  assert.equal(compareSemverVersions('0.10.0', '0.9.9'), 1);
  assert.equal(compareSemverVersions('0.3.0', '0.3.0'), 0);
  assert.equal(compareSemverVersions('0.3.0-beta.1', '0.3.0'), -1);
  assert.equal(compareSemverVersions('0.3.0-beta.2', '0.3.0-beta.10'), -1);
});

test('reproduces the bro-wb7mi downgrade rejection', () => {
  assert.deepEqual(
    releaseVersionViolations({
      candidate: '0.2.6',
      disk: '0.3.0',
      gitTags: ['v0.2.5', 'v0.3.0'],
      npmVersions: ['0.2.5', '0.3.0'],
    }),
    [
      'candidate v0.2.6 is not greater than working-tree packages/cli/package.json v0.3.0',
      'candidate v0.2.6 is not greater than existing git tags v0.3.0',
      'candidate v0.2.6 is not greater than published npm versions v0.3.0',
    ]
  );
});

test('rejects duplicate versions even when they are not a downgrade', () => {
  const violations = releaseVersionViolations({
    candidate: '0.3.0',
    disk: '0.2.5',
    gitTags: ['v0.3.0'],
    npmVersions: [],
  });
  assert.deepEqual(violations, ['candidate v0.3.0 is not greater than existing git tags v0.3.0']);
});

test('accepts the next monotonic patch version', () => {
  assert.deepEqual(
    releaseVersionViolations({
      candidate: '0.3.1',
      disk: '0.3.0',
      gitTags: ['v0.2.5', 'v0.3.0'],
      npmVersions: ['0.2.5', '0.3.0'],
    }),
    []
  );
});

test('npm version parsing accepts valid string and array responses', () => {
  assert.deepEqual(parseNpmVersions('"0.3.0"', '@broject/bro'), ['0.3.0']);
  assert.deepEqual(parseNpmVersions('["0.2.5","0.3.0"]', '@broject/bro'), ['0.2.5', '0.3.0']);
});

test('npm version parsing fails loudly on malformed entries', () => {
  assert.throws(() => parseNpmVersions('["0.3.0",42]', '@broject/bro'), /malformed semver/);
  assert.throws(
    () => parseNpmVersions('["0.3.0","not-semver"]', '@broject/bro'),
    /malformed semver/
  );
  assert.throws(() => parseNpmVersions('{"version":"0.3.0"}', '@broject/bro'), /unexpected JSON/);
});

test('tagging mode allows equality but still rejects a higher external version', () => {
  const facts = {
    candidate: '0.3.1',
    disk: '0.0.0',
    gitTags: ['v0.3.1'],
    npmVersions: ['0.3.1'],
    allowEqualExternal: true,
  };
  assert.deepEqual(releaseVersionViolations(facts), []);
  assert.deepEqual(releaseVersionViolations({ ...facts, gitTags: ['v0.3.2'] }), [
    'candidate v0.3.1 is not greater than existing git tags v0.3.2',
  ]);
});
