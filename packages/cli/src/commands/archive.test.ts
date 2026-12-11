import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { createAhpSessionStore } from '@broject/ahp-session-store';
import { sanitizeSessionKey, sidecarPath, readGitSidecar } from '@broject/acpx';
import {
  archiveLegs,
  archiveStatusRows,
  archiveStatusTable,
  pruneCandidates,
  runArchiveCommand,
  type ArchiveDeps,
  type ArchiveGitEdges,
  type ArchiveSession,
} from './archive.ts';

const roots: string[] = [];
const tempRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'bro-archive-cmd-'));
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

/** All-clean edges — every leg verifiable, nothing blocking. */
const cleanEdges = (): ArchiveGitEdges => ({
  gitClean: () => true,
  hasUnpushed: () => false,
  openPr: () => null,
  headSha: () => 'head1',
  baseSha: () => 'base0',
});

const capture = (): { lines: string[]; out: (line: string) => void } => {
  const lines: string[] = [];
  return { lines, out: line => lines.push(line) };
};

describe('archiveLegs — fail closed per leg', () => {
  test('clean legs are archivable', () => {
    const legs = archiveLegs(session(), cleanEdges());
    assert.deepEqual(legs, {
      gitClean: true,
      unpushed: false,
      prOpen: false,
      sessionActive: false,
    });
  });

  test('a dirty worktree blocks', () => {
    const legs = archiveLegs(session(), { ...cleanEdges(), gitClean: () => false });
    assert.equal(legs.gitClean, false);
  });

  test('unverifiable clean is never proof of clean', () => {
    const legs = archiveLegs(session(), { ...cleanEdges(), gitClean: () => undefined });
    assert.equal(legs.gitClean, false);
  });

  test('no upstream counts as unpushed; unverifiable unpushes fail closed', () => {
    assert.equal(
      archiveLegs(session(), { ...cleanEdges(), hasUnpushed: () => true }).unpushed,
      true
    );
    assert.equal(
      archiveLegs(session(), { ...cleanEdges(), hasUnpushed: () => undefined }).unpushed,
      true
    );
  });

  test('an unreachable review host fails the pr leg closed', () => {
    const legs = archiveLegs(session(), { ...cleanEdges(), openPr: () => undefined });
    assert.equal(legs.prOpen, true);
  });

  test('an open pr blocks; no branch is unverifiable', () => {
    assert.equal(archiveLegs(session(), { ...cleanEdges(), openPr: () => 42 }).prOpen, true);
    assert.equal(archiveLegs(session({ branch: null }), cleanEdges()).prOpen, true);
  });

  test('a missing worktree is unverifiable everything', () => {
    const legs = archiveLegs(session({ cwd: null }), cleanEdges());
    assert.deepEqual(legs, {
      gitClean: false,
      unpushed: true,
      prOpen: true,
      sessionActive: false,
    });
  });

  test('a live session is active', () => {
    assert.equal(archiveLegs(session({ active: true }), cleanEdges()).sessionActive, true);
  });
});

describe('archive status', () => {
  const deps = (sessions: ArchiveSession[], edges: ArchiveGitEdges = cleanEdges()) => {
    const cap = capture();
    const d: ArchiveDeps = {
      sessions: () => sessions,
      edges,
      out: cap.out,
      dir: tempRoot(),
    };
    return { deps: d, cap };
  };

  test('blocked rows name their reason and the exit is 1', async () => {
    const { deps: d, cap } = deps([
      session(),
      session({ key: 'codex:sess-2', sid: 'sess-2', active: true }),
    ]);
    const code = await runArchiveCommand(['status'], {
      ...d,
      edges: { ...cleanEdges(), gitClean: cwd => (cwd === '/repo' ? false : true) },
    });
    assert.equal(code, 1);
    const table = cap.lines.join('\n');
    assert.match(table, /claude:sess-1\s+blocked\s+dirty/);
    assert.match(table, /codex:sess-2\s+blocked\s+dirty,active/);
  });

  test('all archivable exits 0', async () => {
    const { deps: d, cap } = deps([session()]);
    const code = await runArchiveCommand(['status'], d);
    assert.equal(code, 0);
    assert.match(cap.lines.join('\n'), /archivable/);
  });

  test('filter narrows to a session prefix', async () => {
    const rows = archiveStatusRows(
      [session(), session({ key: 'codex:other', sid: 'other' })],
      cleanEdges(),
      'sess-1'
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.session.key, 'claude:sess-1');
  });

  test('--json carries the verdict legs', async () => {
    const { deps: d, cap } = deps([session()]);
    const code = await runArchiveCommand(['status', '--json'], d);
    assert.equal(code, 0);
    const parsed = JSON.parse(cap.lines.join('\n')) as {
      sessions: { key: string; archivable: boolean; legs: { gitClean: boolean } }[];
    };
    assert.equal(parsed.sessions[0]?.key, 'claude:sess-1');
    assert.equal(parsed.sessions[0]?.archivable, true);
  });

  test('table shape pins the columns', () => {
    const rows = archiveStatusRows([session()], cleanEdges());
    const lines = archiveStatusTable(rows);
    assert.match(lines[0] ?? '', /^SESSION\s+VERDICT\s+BLOCKED/);
    assert.match(lines[1] ?? '', /^claude:sess-1\s+archivable\s+—/);
  });
});

describe('archive run', () => {
  const runDeps = (
    root: string,
    sessions: ArchiveSession[],
    over: Partial<ArchiveDeps> = {}
  ): {
    deps: ArchiveDeps;
    cap: ReturnType<typeof capture>;
    exported: string[];
    pruned: string[];
  } => {
    const cap = capture();
    const exported: string[] = [];
    const pruned: string[] = [];
    const deps: ArchiveDeps = {
      dir: root,
      archiveDir: join(root, 'archive'),
      sessions: () => sessions,
      edges: cleanEdges(),
      out: cap.out,
      archiveClient: {
        exportSession: async (s, dest) => {
          exported.push(`${s}→${dest}`);
          writeFileSync(dest, `{"export":"${s}"}\n`, 'utf8');
        },
        importSession: async () => ({}),
        pruneSession: async s => {
          pruned.push(s);
        },
      },
      ...over,
    };
    return { deps, cap, exported, pruned };
  };

  test('dry-run prints the plan and writes nothing', async () => {
    const root = tempRoot();
    const { deps, cap, exported } = runDeps(root, [session()]);
    const code = await runArchiveCommand(['run', '--dry-run'], deps);
    assert.equal(code, 0);
    assert.match(cap.lines.join('\n'), /would export claude:sess-1/);
    assert.equal(exported.length, 0);
    assert.equal(readdirSync(root).includes('archive'), false);
  });

  test('default backend exports through the acpx client AND writes the sidecar', async () => {
    const root = tempRoot();
    const { deps, exported } = runDeps(root, [session()]);
    const code = await runArchiveCommand(['run'], deps);
    assert.equal(code, 0);
    assert.equal(exported.length, 1);
    const carPath = sidecarPath(join(root, 'archive'), 'claude:sess-1');
    const car = readGitSidecar(carPath);
    assert.ok(car !== undefined);
    assert.equal(car.session, 'claude:sess-1');
    assert.equal(car.backend, 'jsonl');
    assert.equal(car.worktree, '/repo');
    assert.equal(car.branch, 'feat');
    assert.equal(car.headSha, 'head1');
    assert.equal(car.baseSha, 'base0');
    assert.deepEqual(car.legs, {
      gitClean: true,
      unpushed: false,
      prOpen: false,
      sessionActive: false,
    });
  });

  test('blocked sessions skip with their reason', async () => {
    const root = tempRoot();
    const { deps, cap, exported } = runDeps(root, [session({ active: true })]);
    const code = await runArchiveCommand(['run'], deps);
    assert.equal(code, 0);
    assert.equal(exported.length, 0);
    assert.match(cap.lines.join('\n'), /skipped claude:sess-1: blocked: active/);
  });

  test('ahp backend writes a valid AHP document through the composed store — round-trip', async () => {
    const root = tempRoot();
    const storeDir = join(root, 'ahp-store');
    const store = createAhpSessionStore({ dir: storeDir });
    const { deps, exported } = runDeps(root, [session()], {
      store: { backend: 'ahp', dir: storeDir, store },
      journalRows: () => [
        { kind: 'prompt', ts: '2026-12-11T00:00:00.000Z', text: 'hello' },
        {
          kind: 'turn',
          ts: '2026-12-11T00:00:01.000Z',
          phase: 'stop',
          stopReason: 'end_turn',
        },
      ],
    });
    const code = await runArchiveCommand(['run'], deps);
    assert.equal(code, 0);
    // the acpx export path is NOT the writer in ahp mode
    assert.equal(exported.length, 0);
    // round-trip: the store reads back what archive run wrote
    const stored = await store.read('claude:sess-1');
    assert.ok(stored !== undefined);
    assert.equal(stored.sessionId, 'claude:sess-1');
    // the document on disk is the AHP envelope — proof of shape
    const entries = await store.list();
    const diskPath = entries.find(e => e.sessionId === 'claude:sess-1')?.path;
    assert.ok(diskPath !== undefined, 'the store lists the written document');
    const raw = JSON.parse(readFileSync(diskPath, 'utf8')) as {
      ahpVersion: string;
      chatState: { turns: unknown[] };
    };
    assert.equal(raw.ahpVersion, '1.1');
    assert.ok(Array.isArray(raw.chatState.turns));
    // the sidecar still lands in the archive dir — even in ahp mode
    const car = readGitSidecar(sidecarPath(join(root, 'archive'), 'claude:sess-1'));
    assert.ok(car !== undefined);
    assert.equal(car.backend, 'ahp');
  });

  test('an export failure is reported, not silent', async () => {
    const root = tempRoot();
    const { deps, cap } = runDeps(root, [session()], {
      archiveClient: {
        exportSession: async () => {
          throw new Error('acpx exploded');
        },
        importSession: async () => ({}),
        pruneSession: async () => ({}),
      },
    });
    const code = await runArchiveCommand(['run'], deps);
    assert.equal(code, 1);
    assert.match(cap.lines.join('\n'), /export failed claude:sess-1: acpx exploded/);
  });
});

describe('archive prune', () => {
  test('no archive no prune — sessions without export+sidecar are kept', async () => {
    const root = tempRoot();
    const cap = capture();
    const pruned: string[] = [];
    const deps: ArchiveDeps = {
      dir: root,
      archiveDir: join(root, 'archive'),
      sessions: () => [session()],
      edges: cleanEdges(),
      out: cap.out,
      archiveClient: {
        exportSession: async () => ({}),
        importSession: async () => ({}),
        pruneSession: async s => {
          pruned.push(s);
        },
      },
    };
    const code = await runArchiveCommand(['prune'], deps);
    assert.equal(code, 0);
    assert.equal(pruned.length, 0);
    assert.match(cap.lines.join('\n'), /kept claude:sess-1: no completed export \+ sidecar/);
  });

  test('completed export + sidecar prunes; export alone does not', async () => {
    const root = tempRoot();
    const archiveDir = join(root, 'archive');
    mkdirSync(archiveDir, { recursive: true });
    const key = sanitizeSessionKey('claude:sess-1');
    // complete pair for sess-1
    writeFileSync(join(archiveDir, `${key}.json`), '{"x":1}\n', 'utf8');
    writeFileSync(
      sidecarPath(archiveDir, 'claude:sess-1'),
      JSON.stringify({ version: 1, session: 'claude:sess-1' }),
      'utf8'
    );
    // export WITHOUT sidecar for sess-2 — never prunes
    writeFileSync(
      join(archiveDir, `${sanitizeSessionKey('codex:sess-2')}.json`),
      '{"x":1}\n',
      'utf8'
    );
    const pruned: string[] = [];
    const cap = capture();
    const deps: ArchiveDeps = {
      dir: root,
      archiveDir,
      sessions: () => [session(), session({ key: 'codex:sess-2', sid: 'sess-2' })],
      edges: cleanEdges(),
      out: cap.out,
      archiveClient: {
        exportSession: async () => ({}),
        importSession: async () => ({}),
        pruneSession: async s => {
          pruned.push(s);
        },
      },
    };
    const code = await runArchiveCommand(['prune'], deps);
    assert.equal(code, 0);
    assert.deepEqual(pruned, ['claude:sess-1']);
  });

  test('pruneCandidates requires a non-empty export AND the sidecar', () => {
    const root = tempRoot();
    const archiveDir = join(root, 'archive');
    mkdirSync(archiveDir, { recursive: true });
    const key = sanitizeSessionKey('claude:sess-1');
    const c0 = pruneCandidates(archiveDir, [session()]);
    assert.equal(c0[0]?.complete, false);
    writeFileSync(join(archiveDir, `${key}.json`), '', 'utf8');
    writeFileSync(sidecarPath(archiveDir, 'claude:sess-1'), JSON.stringify({ version: 1 }), 'utf8');
    // empty export is not a completed export
    assert.equal(pruneCandidates(archiveDir, [session()])[0]?.complete, false);
    writeFileSync(join(archiveDir, `${key}.json`), '{}\n', 'utf8');
    assert.equal(pruneCandidates(archiveDir, [session()])[0]?.complete, true);
  });

  test('dry-run prints without pruning', async () => {
    const root = tempRoot();
    const archiveDir = join(root, 'archive');
    mkdirSync(archiveDir, { recursive: true });
    writeFileSync(join(archiveDir, `${sanitizeSessionKey('claude:sess-1')}.json`), '{}\n', 'utf8');
    writeFileSync(sidecarPath(archiveDir, 'claude:sess-1'), JSON.stringify({ version: 1 }), 'utf8');
    const pruned: string[] = [];
    const cap = capture();
    const code = await runArchiveCommand(['prune', '--dry-run'], {
      dir: root,
      archiveDir,
      sessions: () => [session()],
      edges: cleanEdges(),
      out: cap.out,
      archiveClient: {
        exportSession: async () => ({}),
        importSession: async () => ({}),
        pruneSession: async s => {
          pruned.push(s);
        },
      },
    });
    assert.equal(code, 0);
    assert.equal(pruned.length, 0);
    assert.match(cap.lines.join('\n'), /would prune claude:sess-1/);
  });
});
