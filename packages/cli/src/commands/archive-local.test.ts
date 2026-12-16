import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { sanitizeSessionKey } from '@broject/acpx';
import { broArchiveRun, broArchiveStatus, type BroLocalDeps } from './archive-local.ts';
import type { ArchiveGitEdges, ArchiveSession } from './archive.ts';

const roots: string[] = [];
const tempRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'bro archive local-'));
  roots.push(root);
  return root;
};

after(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const session = (over: Partial<ArchiveSession> = {}): ArchiveSession => ({
  key: 'claude:sess-1',
  host: 'claude',
  sid: 'sess-1',
  agentId: 'agent-1',
  cwd: '/repo',
  branch: 'feat',
  active: false,
  lastSeen: 1000,
  ...over,
});

const cleanEdges = (): ArchiveGitEdges => ({
  gitClean: () => true,
  hasUnpushed: () => false,
  openPr: () => null,
  headSha: () => 'head1',
  baseSha: () => 'base0',
});

const depsFor = (sessions: ArchiveSession[], over: Partial<BroLocalDeps> = {}): BroLocalDeps => ({
  sessions: () => sessions,
  edges: cleanEdges(),
  // hermetic RPC composition: an ambient developer/sessionStore.backend
  // config must never flip these tests onto the AHP writer
  store: { backend: 'jsonl' },
  ...over,
});

describe('_bro/archiveStatus cwd confinement and exact identity', () => {
  test('a named session answers only that exact cwd-bound row', async () => {
    const rows = [session(), session({ key: 'claude:sess-2', sid: 'sess-2', active: true })];
    const one = await broArchiveStatus({ cwd: '/repo', sessionId: 'sess-1' }, depsFor(rows));
    assert.equal(one.archivable, true);
    const merged = await broArchiveStatus({ cwd: '/repo', sessionId: undefined }, depsFor(rows));
    assert.equal(merged.archivable, false);
    assert.deepEqual(merged.blockedBy, ['active']);
  });

  test('a foreign-worktree row with the same sid is never evidence', async () => {
    const foreign = session({ cwd: '/other' });
    await assert.rejects(
      broArchiveStatus({ cwd: '/repo', sessionId: 'sess-1' }, depsFor([foreign])),
      /not bound to \/repo/
    );
  });

  test('prefix identity does not select a session for the RPC surface', async () => {
    await assert.rejects(
      broArchiveStatus({ cwd: '/repo', sessionId: 'sess' }, depsFor([session()])),
      /not bound to \/repo/
    );
  });

  test('an empty cwd-bound enumeration fails closed instead of vacuously archiving nothing', async () => {
    const empty = await broArchiveStatus({ cwd: '/repo', sessionId: undefined }, depsFor([]));
    assert.equal(empty.archivable, false);
    assert.deepEqual(empty.blockedBy, ['no cwd-bound session evidence']);
    assert.equal(empty.led.state, 'unknown');
  });
});

describe('_bro/archive structured failure and path results', () => {
  const writingClient = () => ({
    exportSession: async (_key: string, dest: string) => {
      writeFileSync(dest, '{"export":true}\n', 'utf8');
    },
    importSession: async () => ({}),
    pruneSession: async () => ({}),
  });

  test('returns the complete export path when the archive dir contains spaces', async () => {
    const root = tempRoot();
    const archiveDir = join(root, 'archive dir with spaces');
    const result = await broArchiveRun(
      { cwd: '/repo', sessionId: 'sess-1' },
      {
        ...depsFor([session()]),
        archiveDir,
        archiveClient: writingClient(),
      }
    );
    const expected = join(archiveDir, `${sanitizeSessionKey('claude:sess-1')}.json`);
    assert.deepEqual(result.exported, [expected]);
    assert.deepEqual(JSON.parse(readFileSync(expected, 'utf8')) as { export: boolean }, {
      export: true,
    });
  });

  test('an all-blocked run is an error, never a success-shaped empty answer', async () => {
    const root = tempRoot();
    await assert.rejects(
      broArchiveRun(
        { cwd: '/repo', sessionId: 'sess-1' },
        {
          ...depsFor([session({ active: true })]),
          archiveDir: join(root, 'archive'),
          archiveClient: writingClient(),
        }
      ),
      /exported nothing.*blocked: active/
    );
  });

  test('partial export failure is an error even when another session exported', async () => {
    const root = tempRoot();
    const archiveDir = join(root, 'archive');
    mkdirSync(archiveDir, { recursive: true });
    const rows = [session(), session({ key: 'codex:sess-2', sid: 'sess-2' })];
    await assert.rejects(
      broArchiveRun(
        { cwd: '/repo', sessionId: undefined },
        {
          ...depsFor(rows),
          archiveDir,
          archiveClient: {
            exportSession: async (key: string, dest: string) => {
              if (key === 'codex:sess-2') throw new Error('exploded');
              writeFileSync(dest, '{"export":true}\n', 'utf8');
            },
            importSession: async () => ({}),
            pruneSession: async () => ({}),
          },
        }
      ),
      /codex:sess-2: exploded/
    );
  });

  test('the command receives only exact cwd-bound sessions', async () => {
    const root = tempRoot();
    const archiveDir = join(root, 'archive');
    const foreign = session({ key: 'codex:foreign', sid: 'foreign', cwd: '/other' });
    const result = await broArchiveRun(
      { cwd: '/repo', sessionId: undefined },
      {
        ...depsFor([session(), foreign]),
        archiveDir,
        archiveClient: writingClient(),
      }
    );
    assert.equal(result.exported.length, 1);
    assert.match(result.exported[0] ?? '', /claude%3Asess-1\.json$/);
  });
});
