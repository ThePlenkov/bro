import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  admitJsonPayload,
  canonicalJson,
  computeRepoStateHash,
  createHookContext,
  HOOK_PAYLOAD_MAX_BYTES,
  isJsonValue,
  TRACKED_DELETION_MARKER,
} from './hook-event.ts';
import { ioEnsureParent, ioWriteText } from './io.ts';
import { scrubEnv, testGit, testRepoInit } from './testkit.ts';
import { tmpDir } from './testtmp.ts';

after(scrubEnv());

function writeFixtureFile(repo: string, path: string, content: string): void {
  const file = join(repo, path);
  ioEnsureParent(file);
  ioWriteText(file, content);
}

function commitAll(repo: string, message: string): void {
  testGit(['-C', repo, 'add', '--all']);
  testGit(['-C', repo, '-c', 'commit.gpgsign=false', 'commit', '-qm', message], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  });
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function expectedRepoHash(head: string, entries: [string, string][]): string {
  const hash = createHash('sha256').update(head, 'utf8');
  for (const [path, entry] of entries) {
    hash.update(path, 'utf8');
    hash.update('\0', 'utf8');
    hash.update(entry, 'utf8');
    hash.update('\0', 'utf8');
  }
  return hash.digest('hex');
}

function committedFileHashFixture(prefix: string, content: string): { repo: string; head: string } {
  const repo = tmpDir(prefix);
  testRepoInit(repo);
  writeFixtureFile(repo, 'tracked.txt', content);
  commitAll(repo, 'track file');
  return { repo, head: testGit(['-C', repo, 'rev-parse', 'HEAD']).trim() };
}

function assertRepoHash(repo: string, head: string, entries: [string, string][]): void {
  assert.equal(computeRepoStateHash(repo), expectedRepoHash(head, entries));
}

test('isJsonValue admits only the closed JSON algebra', () => {
  assert.equal(isJsonValue({ a: [1, 'x', true, null, { b: 2 }] }), true);
  assert.equal(isJsonValue(new Date(0)), false);
  assert.equal(isJsonValue({ f: () => 1 }), false);
  assert.equal(isJsonValue(Number.NaN), false);
  assert.equal(isJsonValue(BigInt(1)), false);
  const accessor = {};
  Object.defineProperty(accessor, 'live', { enumerable: true, get: () => 1 });
  assert.equal(isJsonValue(accessor), false);
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.equal(isJsonValue(cyclic), false);
});

test('canonicalJson sorts object keys by UTF-16 code unit and drops whitespace', () => {
  assert.equal(
    canonicalJson({ z: 1, a: { b: 2, A: 3 }, arr: [true, null] }),
    '{"a":{"A":3,"b":2},"arr":[true,null],"z":1}'
  );
});

test('admitJsonPayload enforces the canonical 64 KiB ceiling', () => {
  const small = admitJsonPayload({ text: 'x' });
  assert.equal(small.ok, true);
  const large = admitJsonPayload({ text: 'x'.repeat(HOOK_PAYLOAD_MAX_BYTES) });
  assert.equal(large.ok, false);
  if (!large.ok) assert.equal(large.code, 'hook.payload_too_large');
  const invalid = admitJsonPayload({ when: new Date(0) });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.code, 'hook.payload_invalid');
});

test('createHookContext freezes payload and envelope and withholds emit from validate', () => {
  const payload = { nested: { value: 1 } };
  const validate = createHookContext({
    slotId: '@broject/event.command.pre',
    phase: 'validate',
    depth: 0,
    payload,
    repoStateHash: 'abc',
    eventId: '00000000-0000-4000-8000-000000000000',
  });
  assert.equal(Object.isFrozen(validate), true);
  assert.equal(Object.isFrozen(validate.payload), true);
  assert.equal(Object.isFrozen((validate.payload as { nested: object }).nested), true);
  assert.equal(validate.emit, undefined);

  const emitted: string[] = [];
  const transform = createHookContext({
    slotId: '@broject/event.command.pre',
    phase: 'transform',
    depth: 0,
    payload,
    repoStateHash: 'abc',
    eventId: '00000000-0000-4000-8000-000000000001',
    pluginId: '@broject/test-hooks',
    onEmit: (event, emittedBy) => emitted.push(`${emittedBy.pluginId}:${event.slotId}`),
  });
  transform.emit?.({ slotId: '@broject/event.signal', payload: {} });
  assert.deepEqual(emitted, ['@broject/test-hooks:@broject/event.signal']);
  assert.equal(typeof validate.eventId, 'string');
});

test('createHookContext enforces the depth/provenance invariant', () => {
  const base = {
    slotId: '@broject/event.test',
    phase: 'observe' as const,
    payload: {},
    repoStateHash: 'abc',
  };
  assert.throws(() =>
    createHookContext({
      ...base,
      depth: 0,
      emittedBy: { pluginId: 'p', eventId: 'e' },
    })
  );
  assert.throws(() => createHookContext({ ...base, depth: 1 }));
  const valid = createHookContext({
    ...base,
    depth: 1,
    emittedBy: { pluginId: 'p', eventId: 'e' },
  });
  assert.equal(valid.emittedBy?.eventId, 'e');
});

test('computeRepoStateHash of a clean worktree hashes only the HEAD commit id', () => {
  const repo = tmpDir('bro-hook-hash-clean-');
  testRepoInit(repo);
  const head = testGit(['-C', repo, 'rev-parse', 'HEAD']).trim();
  assert.equal(computeRepoStateHash(repo), sha256Text(head));
});

test('computeRepoStateHash is content-sensitive for an already-dirty file', () => {
  const repo = tmpDir('bro-hook-hash-content-');
  testRepoInit(repo);
  writeFixtureFile(repo, 'tracked.txt', 'one\n');
  commitAll(repo, 'track file');
  const head = testGit(['-C', repo, 'rev-parse', 'HEAD']).trim();

  writeFixtureFile(repo, 'tracked.txt', 'two\n');
  const first = computeRepoStateHash(repo);
  writeFixtureFile(repo, 'tracked.txt', 'three\n');
  const second = computeRepoStateHash(repo);
  assert.notEqual(first, second);
  assert.equal(first, expectedRepoHash(head, [['tracked.txt', sha256Text('two\n')]]));
});

test('computeRepoStateHash uses the literal deletion marker for tracked deletions', () => {
  const fixture = committedFileHashFixture('bro-hook-hash-delete-', 'gone\n');
  testGit(['-C', fixture.repo, 'rm', '-q', 'tracked.txt']);
  assertRepoHash(fixture.repo, fixture.head, [['tracked.txt', TRACKED_DELETION_MARKER]]);
});

test('computeRepoStateHash includes a rename source as a tracked deletion', () => {
  const content = 'renamed content\n';
  const fixture = committedFileHashFixture('bro-hook-hash-rename-', content);
  testGit(['-C', fixture.repo, 'mv', 'tracked.txt', 'renamed.txt']);
  assertRepoHash(fixture.repo, fixture.head, [
    ['renamed.txt', sha256Text(content)],
    ['tracked.txt', TRACKED_DELETION_MARKER],
  ]);
});

test('computeRepoStateHash includes untracked file bytes in UTF-8 byte-path order', () => {
  const repo = tmpDir('bro-hook-hash-untracked-');
  testRepoInit(repo);
  const head = testGit(['-C', repo, 'rev-parse', 'HEAD']).trim();
  writeFixtureFile(repo, 'z.txt', 'z');
  writeFixtureFile(repo, 'a.txt', 'a');
  assert.equal(
    computeRepoStateHash(repo),
    expectedRepoHash(head, [
      ['a.txt', sha256Text('a')],
      ['z.txt', sha256Text('z')],
    ])
  );
});
