import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { rmSync, symlinkSync } from 'node:fs';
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

interface FixtureFileInput {
  repo: string;
  path: string;
  content: string;
}

function writeFixtureFile(input: FixtureFileInput): void {
  const file = join(input.repo, input.path);
  ioEnsureParent(file);
  ioWriteText(file, input.content);
}

interface CommitInput {
  repo: string;
  message: string;
}

function commitAll(input: CommitInput): void {
  testGit(['-C', input.repo, 'add', '--all']);
  testGit(['-C', input.repo, '-c', 'commit.gpgsign=false', 'commit', '-qm', input.message], {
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

interface ExpectedRepoHashInput {
  head: string;
  entries: [string, string][];
}

function expectedRepoHash(input: ExpectedRepoHashInput): string {
  const hash = createHash('sha256').update(input.head, 'utf8');
  for (const [path, entry] of input.entries) {
    hash.update(path, 'utf8');
    hash.update('\0', 'utf8');
    hash.update(entry, 'utf8');
    hash.update('\0', 'utf8');
  }
  return hash.digest('hex');
}

interface CommittedFileFixtureInput {
  prefix: string;
  content: string;
}

function committedFileHashFixture(input: CommittedFileFixtureInput): {
  repo: string;
  head: string;
} {
  const repo = tmpDir(input.prefix);
  testRepoInit(repo);
  writeFixtureFile({ repo, path: 'tracked.txt', content: input.content });
  commitAll({ repo, message: 'track file' });
  return { repo, head: testGit(['-C', repo, 'rev-parse', 'HEAD']).trim() };
}

interface RepoHashAssertion {
  repo: string;
  head: string;
  entries: [string, string][];
}

function assertRepoHash(input: RepoHashAssertion): void {
  assert.equal(computeRepoStateHash(input.repo), expectedRepoHash(input));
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
  assert.equal(isJsonValue(new Array(2)), false);
  const accessorArray: unknown[] = [1];
  Object.defineProperty(accessorArray, '0', { enumerable: true, get: () => 1 });
  assert.equal(isJsonValue(accessorArray), false);
  const extraPropertyArray: unknown[] = [1];
  Object.defineProperty(extraPropertyArray, 'extra', { value: 2 });
  assert.equal(isJsonValue(extraPropertyArray), false);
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
  assert.throws(
    () =>
      createHookContext({
        ...base,
        depth: 0,
        onEmit: () => undefined,
      }),
    /requires pluginId/
  );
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
  writeFixtureFile({ repo, path: 'tracked.txt', content: 'one\n' });
  commitAll({ repo, message: 'track file' });
  const head = testGit(['-C', repo, 'rev-parse', 'HEAD']).trim();

  writeFixtureFile({ repo, path: 'tracked.txt', content: 'two\n' });
  const first = computeRepoStateHash(repo);
  writeFixtureFile({ repo, path: 'tracked.txt', content: 'three\n' });
  const second = computeRepoStateHash(repo);
  assert.notEqual(first, second);
  assert.equal(first, expectedRepoHash({ head, entries: [['tracked.txt', sha256Text('two\n')]] }));
});

test('computeRepoStateHash uses the literal deletion marker for tracked deletions', () => {
  const fixture = committedFileHashFixture({ prefix: 'bro-hook-hash-delete-', content: 'gone\n' });
  testGit(['-C', fixture.repo, 'rm', '-q', 'tracked.txt']);
  assertRepoHash({
    repo: fixture.repo,
    head: fixture.head,
    entries: [['tracked.txt', TRACKED_DELETION_MARKER]],
  });
});

test('computeRepoStateHash includes a rename source as a tracked deletion', () => {
  const content = 'renamed content\n';
  const fixture = committedFileHashFixture({ prefix: 'bro-hook-hash-rename-', content });
  testGit(['-C', fixture.repo, 'mv', 'tracked.txt', 'renamed.txt']);
  assertRepoHash({
    repo: fixture.repo,
    head: fixture.head,
    entries: [
      ['renamed.txt', sha256Text(content)],
      ['tracked.txt', TRACKED_DELETION_MARKER],
    ],
  });
});

test('computeRepoStateHash includes untracked file bytes in UTF-8 byte-path order', () => {
  const repo = tmpDir('bro-hook-hash-untracked-');
  testRepoInit(repo);
  const head = testGit(['-C', repo, 'rev-parse', 'HEAD']).trim();
  writeFixtureFile({ repo, path: 'z.txt', content: 'z' });
  writeFixtureFile({ repo, path: 'a.txt', content: 'a' });
  assert.equal(
    computeRepoStateHash(repo),
    expectedRepoHash({
      head,
      entries: [
        ['a.txt', sha256Text('a')],
        ['z.txt', sha256Text('z')],
      ],
    })
  );
});

test('computeRepoStateHash keeps symlink entries type-distinct from blob entries', () => {
  const repo = tmpDir('bro-hook-hash-link-collision-');
  testRepoInit(repo);
  const head = testGit(['-C', repo, 'rev-parse', 'HEAD']).trim();
  const path = join(repo, 'entry');
  const targetBytes = 'same bytes\n';

  writeFixtureFile({ repo, path: 'entry', content: targetBytes });
  const fileHash = computeRepoStateHash(repo);
  assert.equal(fileHash, expectedRepoHash({ head, entries: [['entry', sha256Text(targetBytes)]] }));

  rmSync(path);
  symlinkSync(targetBytes, path);
  const symlinkHash = computeRepoStateHash(repo);
  assert.equal(
    symlinkHash,
    expectedRepoHash({ head, entries: [['entry', `symlink:${sha256Text(targetBytes)}`]] })
  );
  assert.notEqual(fileHash, symlinkHash);
});

test('computeRepoStateHash hashes exact symlink target bytes', () => {
  const repo = tmpDir('bro-hook-hash-link-bytes-');
  testRepoInit(repo);
  const head = testGit(['-C', repo, 'rev-parse', 'HEAD']).trim();
  const target = Buffer.from([0xff, 0x61]);
  symlinkSync(target, join(repo, 'entry'));
  const targetHash = createHash('sha256').update(target).digest('hex');
  assertRepoHash({ repo, head, entries: [['entry', `symlink:${targetHash}`]] });
});

test('computeRepoStateHash encodes a dirty gitlink as its typed commit oid hash', () => {
  const inner = tmpDir('bro-hook-hash-inner-');
  testRepoInit(inner);
  writeFixtureFile({ repo: inner, path: 'inner.txt', content: 'one\n' });
  commitAll({ repo: inner, message: 'inner initial' });
  const repo = tmpDir('bro-hook-hash-submodule-');
  testRepoInit(repo);
  testGit(['-C', repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner, 'sub']);
  commitAll({ repo, message: 'add submodule' });
  const head = testGit(['-C', repo, 'rev-parse', 'HEAD']).trim();
  const subrepo = join(repo, 'sub');

  writeFixtureFile({ repo: subrepo, path: 'inner.txt', content: 'two\n' });
  const firstInnerHead = testGit(['-C', subrepo, 'rev-parse', 'HEAD']).trim();
  const uncommittedInnerEditHash = computeRepoStateHash(repo);
  assertRepoHash({
    repo,
    head,
    entries: [['sub', `gitlink:${sha256Text(firstInnerHead)}`]],
  });

  commitAll({ repo: subrepo, message: 'inner second' });
  const secondInnerHead = testGit(['-C', subrepo, 'rev-parse', 'HEAD']).trim();
  const advancedInnerHeadHash = computeRepoStateHash(repo);
  assertRepoHash({
    repo,
    head,
    entries: [['sub', `gitlink:${sha256Text(secondInnerHead)}`]],
  });
  assert.notEqual(uncommittedInnerEditHash, advancedInnerHeadHash);
});

test('computeRepoStateHash encodes an untracked embedded repository as a gitlink', () => {
  const repo = tmpDir('bro-hook-hash-embedded-parent-');
  testRepoInit(repo);
  const nested = join(repo, 'nested');
  testRepoInit(nested);
  const head = testGit(['-C', repo, 'rev-parse', 'HEAD']).trim();
  const nestedHead = testGit(['-C', nested, 'rev-parse', 'HEAD']).trim();
  assertRepoHash({
    repo,
    head,
    entries: [['nested/', `gitlink:${sha256Text(nestedHead)}`]],
  });
});
