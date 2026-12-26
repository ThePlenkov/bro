import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { eventsFile } from '@broject/acp-session';
import {
  AcpxArchiveRecordMissingError,
  gitSidecar,
  readGitSidecar,
  sanitizeSessionKey,
  sidecarPath,
  writeGitSidecar,
} from '@broject/acpx';
import { createAhpSessionStore } from '@broject/ahp-session-store';
import { type SessionRow, testGit, testRepoInit } from '@broject/core';
import type { SessionJournalRow, SessionStore } from '@broject/session-store';
import {
  type ArchiveDeps,
  type ArchiveGitEdges,
  type ArchiveSession,
  acpxArchiveLookupKey,
  acpxFusedSessionActive,
  archiveExportPlan,
  archiveJournalRows,
  archiveLegs,
  archiveRegistryAcpSessionId,
  archiveStatusRows,
  archiveStatusTable,
  defaultGitEdges,
  journalBackedSessionActive,
  pruneCandidates,
  runArchiveCommand,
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

const validSidecar = (
  key: string,
  exportFile: string,
  over: Record<string, unknown> = {}
): ReturnType<typeof gitSidecar> =>
  ({
    ...gitSidecar({
      session: key,
      backend: 'jsonl',
      exportFile,
      worktree: '/repo',
      branch: 'feat',
      baseSha: 'base0',
      headSha: 'head1',
      legs: { gitClean: true, unpushed: false, prOpen: false, sessionActive: false },
      blockedBy: [],
      archivedAt: '2026-12-11T00:00:00.000Z',
    }),
    ...over,
  }) as ReturnType<typeof gitSidecar>;

const capture = (): { lines: string[]; out: (line: string) => void } => {
  const lines: string[] = [];
  return { lines, out: line => lines.push(line) };
};

describe('archive acpx identity provenance', () => {
  const ledgerRow = (partial: Partial<SessionRow>): SessionRow => ({
    host: 'claude',
    sid: 'native-1',
    project: null,
    cwd: null,
    branch: null,
    mode: 'code',
    state: 'idle',
    pid: null,
    pidStart: null,
    started: null,
    lastSeen: 1000,
    spawnedBy: null,
    parentSid: null,
    parentHost: null,
    origin: null,
    traceId: null,
    ...partial,
  });

  test('spawnedBy joins the agent registry to positive acp session provenance', async () => {
    const root = tempRoot();
    testRepoInit(root, 'main');
    mkdirSync(join(root, '.git', 'bro'), { recursive: true });
    writeFileSync(
      join(root, '.git', 'bro', 'agents.json'),
      JSON.stringify({
        'bro-step': {
          agentId: 'agent-1',
          backend: 'acp',
          spawnedAt: '2026-12-11T00:00:00.000Z',
          acpSessionId: 'acp-1',
        },
      }),
      'utf8'
    );
    assert.equal(
      await archiveRegistryAcpSessionId(
        ledgerRow({ cwd: root, spawnedBy: 'agent-1', started: 1000 })
      ),
      'acp-1'
    );
    assert.equal(
      await archiveRegistryAcpSessionId(
        ledgerRow({ cwd: root, spawnedBy: 'other-agent', started: 1000 })
      ),
      undefined
    );
  });

  test('positive acp provenance binds only the newest row for a reused spawnedBy agent', async () => {
    const root = tempRoot();
    testRepoInit(root, 'main');
    mkdirSync(join(root, '.git', 'bro'), { recursive: true });
    writeFileSync(
      join(root, '.git', 'bro', 'agents.json'),
      JSON.stringify({
        'bro-step': {
          agentId: 'agent-1',
          backend: 'acp',
          spawnedAt: '2026-12-11T00:00:00.000Z',
          acpSessionId: 'acp-current',
        },
      }),
      'utf8'
    );
    const oldRow = ledgerRow({ cwd: root, spawnedBy: 'agent-1', started: 1000, lastSeen: 1000 });
    const currentRow = ledgerRow({
      cwd: root,
      spawnedBy: 'agent-1',
      started: 2000,
      lastSeen: 2000,
    });
    assert.equal(await archiveRegistryAcpSessionId(oldRow, [oldRow, currentRow]), undefined);
    assert.equal(
      await archiveRegistryAcpSessionId(currentRow, [oldRow, currentRow]),
      'acp-current'
    );
    const tiedRow = ledgerRow({
      cwd: root,
      spawnedBy: 'agent-1',
      started: 2000,
      lastSeen: 2001,
    });
    assert.equal(await archiveRegistryAcpSessionId(tiedRow, [currentRow, tiedRow]), undefined);
  });

  test('duplicate registry provenance for one spawnedBy agent is ambiguous and refused', async () => {
    const root = tempRoot();
    testRepoInit(root, 'main');
    mkdirSync(join(root, '.git', 'bro'), { recursive: true });
    writeFileSync(
      join(root, '.git', 'bro', 'agents.json'),
      JSON.stringify({
        'bro-step-a': {
          agentId: 'agent-1',
          backend: 'acp',
          spawnedAt: '2026-12-11T00:00:00.000Z',
          acpSessionId: 'acp-a',
        },
        'bro-step-b': {
          agentId: 'agent-1',
          backend: 'acp',
          spawnedAt: '2026-12-11T00:01:00.000Z',
          acpSessionId: 'acp-b',
        },
      }),
      'utf8'
    );
    // Ambiguity refuses this row's binding without throwing — a throw here
    // would escape session enumeration and break archive machine-wide. The
    // row needs a started stamp or the null-start guard would return before
    // the registry is even read, making this test vacuous.
    assert.equal(
      await archiveRegistryAcpSessionId(
        ledgerRow({ cwd: root, spawnedBy: 'agent-1', started: 2000 })
      ),
      undefined
    );
  });

  test('a null-started row never binds provenance — lastSeen is reuse-bumpable noise', async () => {
    const root = tempRoot();
    testRepoInit(root, 'main');
    mkdirSync(join(root, '.git', 'bro'), { recursive: true });
    writeFileSync(
      join(root, '.git', 'bro', 'agents.json'),
      JSON.stringify({
        'bro-step': {
          agentId: 'agent-1',
          backend: 'acp',
          spawnedAt: '2026-12-11T00:00:00.000Z',
          acpSessionId: 'acp-current',
        },
      }),
      'utf8'
    );
    const staleRow = ledgerRow({ cwd: root, spawnedBy: 'agent-1', started: null, lastSeen: 5000 });
    const currentRow = ledgerRow({
      cwd: root,
      spawnedBy: 'agent-1',
      started: 4000,
      lastSeen: 4000,
    });
    assert.equal(await archiveRegistryAcpSessionId(staleRow, [staleRow, currentRow]), undefined);
    assert.equal(
      await archiveRegistryAcpSessionId(currentRow, [staleRow, currentRow]),
      'acp-current'
    );
  });

  test('positive acp provenance is the acpx lookup key, never the archive identity', () => {
    const withAcp = session({ acpSessionId: 'acp-1' });
    assert.equal(acpxArchiveLookupKey(withAcp), 'claude:acp-1');
    assert.equal(withAcp.key, 'claude:sess-1');
    assert.equal(acpxArchiveLookupKey(session({ acpSessionId: '' })), 'claude:sess-1');
    assert.equal(acpxArchiveLookupKey(session()), 'claude:sess-1');
  });
});

describe('archiveLegs — fail closed per leg', () => {
  test('clean legs are archivable', async () => {
    const legs = await archiveLegs(session(), cleanEdges());
    assert.deepEqual(legs, {
      gitClean: true,
      unpushed: false,
      prOpen: false,
      sessionActive: false,
    });
  });

  test('a dirty worktree blocks', async () => {
    const legs = await archiveLegs(session(), { ...cleanEdges(), gitClean: () => false });
    assert.equal(legs.gitClean, false);
  });

  test('unverifiable clean is never proof of clean', async () => {
    const legs = await archiveLegs(session(), { ...cleanEdges(), gitClean: () => undefined });
    assert.equal(legs.gitClean, false);
  });

  test('no upstream counts as unpushed; unverifiable unpushes fail closed', async () => {
    assert.equal(
      (await archiveLegs(session(), { ...cleanEdges(), hasUnpushed: () => true })).unpushed,
      true
    );
    assert.equal(
      (await archiveLegs(session(), { ...cleanEdges(), hasUnpushed: () => undefined })).unpushed,
      true
    );
  });

  test('an unreachable review host fails the pr leg closed', async () => {
    const legs = await archiveLegs(session(), { ...cleanEdges(), openPr: () => undefined });
    assert.equal(legs.prOpen, true);
  });

  test('an open pr blocks; no branch is unverifiable', async () => {
    assert.equal(
      (await archiveLegs(session(), { ...cleanEdges(), openPr: () => 42 })).prOpen,
      true
    );
    assert.equal((await archiveLegs(session({ branch: null }), cleanEdges())).prOpen, true);
  });

  test('a missing worktree is unverifiable everything', async () => {
    const legs = await archiveLegs(session({ cwd: null }), cleanEdges());
    assert.deepEqual(legs, {
      gitClean: false,
      unpushed: true,
      prOpen: true,
      sessionActive: false,
    });
  });

  test('unpushed and PR legs probe the recorded session branch, not the checkout', async () => {
    const seen: string[] = [];
    const edges: ArchiveGitEdges = {
      ...cleanEdges(),
      hasUnpushed: (_cwd, branch) => {
        seen.push(`unpushed:${branch}`);
        return false;
      },
      openPr: (_cwd, branch) => {
        seen.push(`pr:${branch}`);
        return null;
      },
    };
    assert.equal((await archiveLegs(session({ branch: 'session-branch' }), edges)).unpushed, false);
    assert.deepEqual(seen, ['unpushed:session-branch', 'pr:session-branch']);
  });

  test('a live session is active', async () => {
    assert.equal((await archiveLegs(session({ active: true }), cleanEdges())).sessionActive, true);
  });
});

describe('default git edge branch identity', () => {
  test('a same-named tag never shadows the session branch', async () => {
    const root = tempRoot();
    testRepoInit(root, 'main');
    const baseSha = testGit(['-C', root, 'rev-parse', 'HEAD']).trim();
    testGit(['-C', root, 'checkout', '-q', '-b', 'colliding']);
    testGit(
      ['-C', root, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'branch work', '--allow-empty'],
      {
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 't',
          GIT_AUTHOR_EMAIL: 't@t',
          GIT_COMMITTER_NAME: 't',
          GIT_COMMITTER_EMAIL: 't@t',
        },
      }
    );
    const branchSha = testGit(['-C', root, 'rev-parse', 'HEAD']).trim();
    testGit(['-C', root, 'tag', 'colliding', baseSha]);
    testGit(['-C', root, 'branch', '--set-upstream-to=main', 'colliding']);
    assert.notEqual(branchSha, baseSha);
    const edges = defaultGitEdges();
    assert.equal(await edges.headSha(root, 'colliding'), branchSha);
    assert.equal(await edges.hasUnpushed(root, 'colliding'), true);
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
      edges: { ...cleanEdges(), gitClean: cwd => cwd !== '/repo' },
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
    const rows = await archiveStatusRows(
      [session(), session({ key: 'codex:other', sid: 'other' })],
      cleanEdges(),
      'sess-'
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.session.key, 'claude:sess-1');
  });

  test('a named filter matching zero sessions is not an all-clear verdict', async () => {
    const { deps: d, cap } = deps([session()]);
    const code = await runArchiveCommand(['status', 'missing-session'], d);
    assert.equal(code, 1);
    assert.match(cap.lines.join('\n'), /no sessions/);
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
    assert.deepEqual(parsed.sessions[0]?.legs, {
      gitClean: true,
      unpushed: false,
      prOpen: false,
      sessionActive: false,
    });
  });

  test('table shape pins the columns', async () => {
    const rows = await archiveStatusRows([session()], cleanEdges());
    const lines = archiveStatusTable(rows);
    assert.match(lines[0] ?? '', /^SESSION\s+VERDICT\s+BLOCKED/);
    assert.match(lines[1] ?? '', /^claude:sess-1\s+archivable\s+—/);
  });
});

describe('archive journal evidence', () => {
  test('rows are read from the session worktree repository and can clear ledger-live idleness', async () => {
    const root = tempRoot();
    testGit(['init', '-q', '-b', 'main', root], { cwd: root });
    const journal = eventsFile(join(root, '.git'), 'agent-1');
    mkdirSync(dirname(journal), { recursive: true });
    writeFileSync(
      journal,
      `${JSON.stringify({ kind: 'turn', ts: '2026-12-11T00:00:01.000Z', phase: 'stop', stopReason: 'end_turn' })}\n`,
      'utf8'
    );
    const rows = await archiveJournalRows(session({ cwd: root, active: true }));
    assert.ok(rows !== undefined);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.kind, 'turn');
  });

  test('journal LED evidence is the minimal honest liveness leg', () => {
    const idle: SessionJournalRow[] = [
      { kind: 'turn', ts: '2026-12-11T00:00:01.000Z', phase: 'stop', stopReason: 'end_turn' },
    ];
    const working: SessionJournalRow[] = [
      { kind: 'turn', ts: '2026-12-11T00:00:01.000Z', phase: 'start' },
    ];
    assert.equal(journalBackedSessionActive(true, idle), false);
    assert.equal(journalBackedSessionActive(true, working), true);
    assert.equal(journalBackedSessionActive(true, undefined), true);
    assert.equal(journalBackedSessionActive(false, undefined), false);
    assert.equal(
      journalBackedSessionActive(true, [
        { kind: 'turn', ts: 'not-a-time', phase: 'stop', stopReason: 'end_turn' },
      ]),
      true
    );
    assert.equal(
      journalBackedSessionActive(false, [
        { kind: 'turn', ts: 'not-a-time', phase: 'stop', stopReason: 'end_turn' },
      ]),
      true
    );
  });

  test('a trailing prompt or unclassified row never reuses the prior idle verdict', () => {
    const idle = {
      kind: 'turn',
      ts: '2026-12-11T00:00:01.000Z',
      phase: 'stop',
      stopReason: 'end_turn',
    } as const;
    assert.equal(
      journalBackedSessionActive(true, [
        idle,
        { kind: 'prompt', ts: '2026-12-11T00:00:02.000Z', text: 'new work' },
      ]),
      true
    );
    assert.equal(
      journalBackedSessionActive(true, [idle, { kind: 'mystery', ts: '2026-12-11T00:00:02.000Z' }]),
      true
    );
  });

  test('journal corruption fails closed except for an incomplete final line', async () => {
    const root = tempRoot();
    testGit(['init', '-q', '-b', 'main', root], { cwd: root });
    const journal = eventsFile(join(root, '.git'), 'agent-1');
    mkdirSync(dirname(journal), { recursive: true });
    const valid = `${JSON.stringify({ kind: 'prompt', ts: '2026-12-11T00:00:00.000Z', text: 'hello' })}\n`;
    writeFileSync(journal, `${valid}{"kind":"turn"`, 'utf8');
    assert.equal((await archiveJournalRows(session({ cwd: root, active: true })))?.length, 1);
    writeFileSync(journal, `not-json\n${valid}`, 'utf8');
    assert.equal(await archiveJournalRows(session({ cwd: root, active: true })), undefined);
    writeFileSync(journal, 'null\n', 'utf8');
    assert.equal(await archiveJournalRows(session({ cwd: root, active: true })), undefined);
  });

  test('a missing journal in the session repository is absence of evidence, not invoking-repo evidence', async () => {
    const root = tempRoot();
    testGit(['init', '-q', '-b', 'main', root], { cwd: root });
    assert.equal(
      (await archiveJournalRows(session({ cwd: root, active: true })))?.length,
      undefined
    );
  });
  test('acpx runtime fusion decides acpx-native rows and fails closed when unverifiable', () => {
    const runtime = (state: 'active' | 'inactive' | 'unverifiable', observedAt = 1000) => ({
      state,
      observedAt,
      reason: 'test',
    });
    assert.equal(acpxFusedSessionActive(true, undefined, runtime('inactive')), false);
    assert.equal(acpxFusedSessionActive(false, undefined, runtime('active')), true);
    assert.equal(acpxFusedSessionActive(false, undefined, runtime('unverifiable')), true);
  });

  test('acpx runtime fusion puts live runtime first and uses the journal only for inactive runtime', () => {
    const idle: SessionJournalRow[] = [
      { kind: 'turn', ts: '2026-12-11T00:00:02.000Z', phase: 'stop', stopReason: 'end_turn' },
    ];
    const working: SessionJournalRow[] = [
      { kind: 'turn', ts: '2026-12-11T00:00:02.000Z', phase: 'start' },
    ];
    const runtimeAt = Date.parse('2026-12-11T00:00:01.000Z');
    const newerRuntime = Date.parse('2026-12-11T00:00:03.000Z');
    const active = { state: 'active' as const, observedAt: runtimeAt, reason: 'test' };
    const inactive = { state: 'inactive' as const, observedAt: runtimeAt, reason: 'test' };
    assert.equal(acpxFusedSessionActive(true, idle, active), true);
    assert.equal(acpxFusedSessionActive(false, working, inactive), true);
    assert.equal(acpxFusedSessionActive(true, idle, inactive), false);
    assert.equal(acpxFusedSessionActive(true, idle, { ...active, observedAt: newerRuntime }), true);
  });

  test('acpx runtime fusion fails closed on a malformed journal timestamp', () => {
    const inactive = {
      state: 'inactive' as const,
      observedAt: Date.parse('2026-12-11T00:00:01.000Z'),
      reason: 'test',
    };
    assert.equal(
      acpxFusedSessionActive(
        true,
        [{ kind: 'turn', phase: 'stop', stopReason: 'end_turn' }],
        inactive
      ),
      true
    );
    assert.equal(
      acpxFusedSessionActive(
        true,
        [{ kind: 'turn', ts: 'not-a-time', phase: 'stop', stopReason: 'end_turn' }],
        inactive
      ),
      true
    );
  });

  test('a newer non-verdict journal row is activity; missing acpx rows keep the journal path', () => {
    const prompt: SessionJournalRow[] = [
      { kind: 'prompt', ts: '2026-12-11T00:00:02.000Z', text: 'resumed' },
    ];
    const inactive = {
      state: 'inactive' as const,
      observedAt: Date.parse('2026-12-11T00:00:01.000Z'),
      reason: 'test',
    };
    assert.equal(acpxFusedSessionActive(false, prompt, inactive), true);
    assert.equal(
      acpxFusedSessionActive(true, undefined, { state: 'missing', reason: 'test' }),
      true
    );
    assert.equal(
      acpxFusedSessionActive(false, undefined, { state: 'missing', reason: 'test' }),
      false
    );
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
    const planned = archiveExportPlan(session(), join(root, 'archive'));
    assert.ok(cap.lines.some(line => line.includes(planned.exportPath)));
    assert.match(cap.lines.join('\n'), /claude%3Asess-1\.json \(backend jsonl\)/);
    assert.equal(exported.length, 0);
    assert.equal(readdirSync(root).includes('archive'), false);
  });

  test('default backend exports through the acpx client AND writes the sidecar', async () => {
    const root = tempRoot();
    const { deps } = runDeps(root, [session()]);
    const code = await runArchiveCommand(['run'], deps);
    assert.equal(code, 0);
    const exportPath = join(root, 'archive', `${sanitizeSessionKey('claude:sess-1')}.json`);
    assert.deepEqual(JSON.parse(readFileSync(exportPath, 'utf8')) as { export: string }, {
      export: 'claude:sess-1',
    });
    const carPath = sidecarPath({ exportDir: join(root, 'archive'), session: 'claude:sess-1' });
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

  test('the sidecar carries the exact verified acpx record id when export returns it', async () => {
    const root = tempRoot();
    const { deps } = runDeps(root, [session()], {
      archiveClient: {
        exportSession: async (_key, dest) => {
          writeFileSync(dest, '{"export":true}\n', 'utf8');
          return { recordId: 'rec-1', result: { action: 'session_exported' } };
        },
        importSession: async () => ({}),
        pruneSession: async () => ({}),
      },
    });
    const code = await runArchiveCommand(['run'], deps);
    assert.equal(code, 0);
    const car = readGitSidecar(
      sidecarPath({ exportDir: join(root, 'archive'), session: 'claude:sess-1' })
    );
    assert.equal(car?.acpxRecordId, 'rec-1');
  });

  test('export resolves positive acp provenance while archive identity stays the ledger key', async () => {
    const root = tempRoot();
    const { deps, exported } = runDeps(root, [session({ acpSessionId: 'acp-1' })]);
    const code = await runArchiveCommand(['run'], deps);
    assert.equal(code, 0);
    assert.equal(exported.length, 1);
    assert.match(exported[0] ?? '', /^claude:acp-1→/);
    assert.ok(readdirSync(join(root, 'archive', 'sidecars')).includes('claude%3Asess-1.git.json'));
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
    const storeDir = join(root, 'archive');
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
    const carPath = sidecarPath({ exportDir: join(root, 'archive'), session: 'claude:sess-1' });
    const car = readGitSidecar(carPath);
    assert.ok(car !== undefined);
    assert.equal(car.backend, 'ahp');
    assert.equal(car.exportFile, `${encodeURIComponent('claude:sess-1')}.ahp.json`);
    assert.equal(dirname(diskPath), join(root, 'archive'));
    assert.equal(dirname(carPath), join(root, 'archive', 'sidecars'));
  });

  test('ahp export must land at the complete canonical path, not merely inside the dir', async () => {
    const root = tempRoot();
    const archiveDir = join(root, 'archive');
    const roguePath = join(archiveDir, 'rogue.ahp.json');
    const rogueStore: SessionStore = {
      write: async input => {
        mkdirSync(archiveDir, { recursive: true });
        writeFileSync(roguePath, '{"ahpVersion":"1.1"}\n', 'utf8');
        return { sessionId: input.sessionId, path: roguePath, bytes: 2 };
      },
      read: async () => undefined,
      list: async () => [],
    };
    const { deps, cap } = runDeps(root, [session()], {
      store: { backend: 'ahp', dir: archiveDir, store: rogueStore },
      journalRows: () => [{ kind: 'prompt', ts: '2026-12-11T00:00:00.000Z', text: 'hello' }],
    });
    const code = await runArchiveCommand(['run'], deps);
    assert.equal(code, 1);
    assert.match(cap.lines.join('\n'), /canonical ahp export path/);
    assert.equal(
      readGitSidecar(sidecarPath({ exportDir: archiveDir, session: 'claude:sess-1' })),
      undefined
    );
  });

  test('an injected ahp store dir compares normalized and must be present', async () => {
    const root = tempRoot();
    const archiveDir = join(root, 'archive');
    const store = createAhpSessionStore({ dir: archiveDir });
    const normalized = runDeps(root, [session()], {
      store: { backend: 'ahp', dir: `${archiveDir}/`, store },
      journalRows: () => [{ kind: 'prompt', ts: '2026-12-11T00:00:00.000Z', text: 'hello' }],
    });
    assert.equal(await runArchiveCommand(['run', '--dry-run'], normalized.deps), 0);
    const missing = runDeps(root, [session()], {
      store: { backend: 'ahp', store },
      journalRows: () => [{ kind: 'prompt', ts: '2026-12-11T00:00:00.000Z', text: 'hello' }],
    });
    await assert.rejects(runArchiveCommand(['run', '--dry-run'], missing.deps), /store dir/);
  });

  test('ahp dry-run plans the backend path and applies the no-journal skip', async () => {
    const root = tempRoot();
    const archiveDir = join(root, 'archive');
    const store = createAhpSessionStore({ dir: archiveDir });
    const withJournal = runDeps(root, [session()], {
      store: { backend: 'ahp', dir: archiveDir, store },
      journalRows: () => [{ kind: 'prompt', ts: '2026-12-11T00:00:00.000Z', text: 'hello' }],
    });
    const code = await runArchiveCommand(['run', '--dry-run'], withJournal.deps);
    assert.equal(code, 0);
    assert.match(withJournal.cap.lines.join('\n'), /claude%3Asess-1\.ahp\.json \(backend ahp\)/);

    const withoutJournal = runDeps(root, [session()], {
      store: { backend: 'ahp', dir: archiveDir, store },
      journalRows: () => [],
    });
    const code2 = await runArchiveCommand(['run', '--dry-run'], withoutJournal.deps);
    assert.equal(code2, 0);
    assert.match(
      withoutJournal.cap.lines.join('\n'),
      /skipped claude:sess-1: no journal rows to project/
    );
  });

  test('a ledger session acpx does not own falls back to non-empty journal evidence', async () => {
    const root = tempRoot();
    const journal: SessionJournalRow[] = [
      { kind: 'prompt', ts: '2026-12-11T00:00:00.000Z', text: 'journal evidence' },
    ];
    const { deps } = runDeps(root, [session()], {
      journalRows: () => journal,
      archiveClient: {
        exportSession: async () => {
          throw new AcpxArchiveRecordMissingError('claude:sess-1');
        },
        importSession: async () => ({}),
        pruneSession: async () => ({}),
      },
    });
    const code = await runArchiveCommand(['run'], deps);
    assert.equal(code, 0);
    const exportPath = join(root, 'archive', `${sanitizeSessionKey('claude:sess-1')}.json`);
    assert.match(readFileSync(exportPath, 'utf8'), /journal evidence/);
  });

  test('a stale pre-existing export is not evidence when this run writes nothing', async () => {
    const root = tempRoot();
    const archiveDir = join(root, 'archive');
    mkdirSync(archiveDir, { recursive: true });
    const exportPath = join(archiveDir, `${sanitizeSessionKey('claude:sess-1')}.json`);
    writeFileSync(exportPath, '{"stale":true}\n', 'utf8');
    const { deps, cap } = runDeps(root, [session()], {
      journalRows: () => [],
      archiveClient: {
        exportSession: async () => ({}),
        importSession: async () => ({}),
        pruneSession: async () => ({}),
      },
    });
    const code = await runArchiveCommand(['run'], deps);
    assert.equal(code, 1);
    assert.match(cap.lines.join('\n'), /no file and no journal evidence/);
    assert.deepEqual(JSON.parse(readFileSync(exportPath, 'utf8')) as { stale: boolean }, {
      stale: true,
    });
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
  const pruneDeps = (
    root: string,
    archiveDir: string,
    sessions: ArchiveSession[],
    pruned: string[],
    cap: ReturnType<typeof capture>,
    edges: ArchiveGitEdges = cleanEdges(),
    pruneCwds?: (string | undefined)[]
  ): ArchiveDeps => ({
    dir: root,
    archiveDir,
    sessions: () => sessions,
    edges,
    out: cap.out,
    archiveClient: {
      exportSession: async () => ({}),
      importSession: async () => ({}),
      pruneSession: async (s, cwd) => {
        pruned.push(s);
        pruneCwds?.push(cwd);
      },
    },
  });

  const completePair = (
    archiveDir: string,
    key = 'claude:sess-1',
    carOver: Record<string, unknown> = {}
  ): void => {
    const leaf = `${sanitizeSessionKey(key)}.json`;
    writeFileSync(join(archiveDir, leaf), '{"x":1}\n', 'utf8');
    writeGitSidecar(archiveDir, validSidecar(key, leaf, { acpxRecordId: 'rec-1', ...carOver }));
  };

  const completePruneRun = async (
    options: {
      sessions?: ArchiveSession[];
      edges?: ArchiveGitEdges;
      argv?: string[];
      carOver?: Record<string, unknown>;
    } = {}
  ): Promise<{
    code: number;
    pruned: string[];
    cap: ReturnType<typeof capture>;
  }> => {
    const root = tempRoot();
    const archiveDir = join(root, 'archive');
    mkdirSync(archiveDir, { recursive: true });
    completePair(archiveDir, 'claude:sess-1', options.carOver ?? {});
    const pruned: string[] = [];
    const cap = capture();
    const code = await runArchiveCommand(
      options.argv ?? ['prune'],
      pruneDeps(
        root,
        archiveDir,
        options.sessions ?? [session()],
        pruned,
        cap,
        options.edges ?? cleanEdges()
      )
    );
    return { code, pruned, cap };
  };

  test('no archive no prune — sessions without export+sidecar are kept', async () => {
    const root = tempRoot();
    const cap = capture();
    const pruned: string[] = [];
    const code = await runArchiveCommand(
      ['prune'],
      pruneDeps(root, join(root, 'archive'), [session()], pruned, cap)
    );
    assert.equal(code, 0);
    assert.equal(pruned.length, 0);
    assert.match(cap.lines.join('\n'), /kept claude:sess-1: no completed export \+ sidecar/);
  });

  test('completed export + valid sidecar prunes; export alone does not', async () => {
    const root = tempRoot();
    const archiveDir = join(root, 'archive');
    mkdirSync(archiveDir, { recursive: true });
    completePair(archiveDir);
    writeFileSync(
      join(archiveDir, `${sanitizeSessionKey('codex:sess-2')}.json`),
      '{"x":1}\n',
      'utf8'
    );
    const pruned: string[] = [];
    const cap = capture();
    const code = await runArchiveCommand(
      ['prune'],
      pruneDeps(
        root,
        archiveDir,
        [session(), session({ key: 'codex:sess-2', sid: 'sess-2' })],
        pruned,
        cap
      )
    );
    assert.equal(code, 0);
    assert.deepEqual(pruned, ['claude:rec-1']);
  });

  test('prune passes the session worktree into acpx record resolution', async () => {
    const root = tempRoot();
    const archiveDir = join(root, 'archive');
    mkdirSync(archiveDir, { recursive: true });
    completePair(archiveDir);
    const pruned: string[] = [];
    const pruneCwds: (string | undefined)[] = [];
    const cap = capture();
    const code = await runArchiveCommand(
      ['prune'],
      pruneDeps(root, archiveDir, [session()], pruned, cap, cleanEdges(), pruneCwds)
    );
    assert.equal(code, 0);
    assert.deepEqual(pruned, ['claude:rec-1']);
    assert.deepEqual(pruneCwds, ['/repo']);
  });

  test('prune refuses positive acp provenance when no record-id sidecar exists', async () => {
    const run = await completePruneRun({
      sessions: [session({ acpSessionId: 'acp-1' })],
      carOver: { acpxRecordId: undefined },
    });
    assert.equal(run.code, 0);
    assert.deepEqual(run.pruned, []);
    assert.match(run.cap.lines.join('\n'), /no exact acpx record binding in sidecar/);
  });

  test('prune uses the sidecar-bound acpx record id as the deletion identity', async () => {
    const run = await completePruneRun({ carOver: { acpxRecordId: 'rec-1' } });
    assert.equal(run.code, 0);
    assert.deepEqual(run.pruned, ['claude:rec-1']);
  });

  test('prune refuses when the sidecar record binding changes after enumeration', async () => {
    const root = tempRoot();
    const archiveDir = join(root, 'archive');
    mkdirSync(archiveDir, { recursive: true });
    const key = 'claude:sess-1';
    const leaf = `${sanitizeSessionKey(key)}.json`;
    completePair(archiveDir, key, { acpxRecordId: 'rec-1' });
    const pruned: string[] = [];
    const cap = capture();
    const swappingEdges: ArchiveGitEdges = {
      ...cleanEdges(),
      headSha: () => {
        writeGitSidecar(archiveDir, validSidecar(key, leaf, { acpxRecordId: 'rec-2' }));
        return 'head1';
      },
    };
    const code = await runArchiveCommand(
      ['prune'],
      pruneDeps(root, archiveDir, [session()], pruned, cap, swappingEdges)
    );
    assert.equal(code, 0);
    assert.equal(pruned.length, 0);
    assert.match(cap.lines.join('\n'), /export evidence degraded/);
  });

  test('deletion re-verifies export evidence after enumeration-time completeness', async () => {
    const root = tempRoot();
    const archiveDir = join(root, 'archive');
    mkdirSync(archiveDir, { recursive: true });
    completePair(archiveDir);
    const exportPath = join(archiveDir, `${sanitizeSessionKey('claude:sess-1')}.json`);
    const pruned: string[] = [];
    const cap = capture();
    const degradingEdges: ArchiveGitEdges = {
      ...cleanEdges(),
      headSha: () => {
        writeFileSync(exportPath, '', 'utf8');
        return 'head1';
      },
    };
    const code = await runArchiveCommand(
      ['prune'],
      pruneDeps(root, archiveDir, [session()], pruned, cap, degradingEdges)
    );
    assert.equal(code, 0);
    assert.equal(pruned.length, 0);
    assert.match(cap.lines.join('\n'), /export evidence degraded/);
  });

  test('prune refuses when the session repo journal advanced after archiving', async () => {
    const root = tempRoot();
    testGit(['init', '-q', '-b', 'main', root], { cwd: root });
    const archiveDir = join(root, 'archive');
    mkdirSync(archiveDir, { recursive: true });
    completePair(archiveDir, 'claude:sess-1', {
      worktree: root,
      archivedAt: '2000-01-01T00:00:00.000Z',
    });
    const journal = eventsFile(join(root, '.git'), 'agent-1');
    mkdirSync(dirname(journal), { recursive: true });
    writeFileSync(
      journal,
      `${JSON.stringify({ kind: 'prompt', ts: '2026-12-12T00:00:00.000Z', text: 'resumed' })}\n`,
      'utf8'
    );
    const pruned: string[] = [];
    const cap = capture();
    const code = await runArchiveCommand(
      ['prune'],
      pruneDeps(root, archiveDir, [session({ cwd: root })], pruned, cap)
    );
    assert.equal(code, 0);
    assert.equal(pruned.length, 0);
    assert.match(cap.lines.join('\n'), /journal advanced since archive/);
  });

  test('ahp exports resolve through the sidecar in the same archive layout', () => {
    const root = tempRoot();
    const archiveDir = join(root, 'archive');
    mkdirSync(archiveDir, { recursive: true });
    const key = 'claude:sess-1';
    const leaf = `${encodeURIComponent(key)}.ahp.json`;
    writeFileSync(join(archiveDir, leaf), '{"ahp":true}\n', 'utf8');
    writeGitSidecar(archiveDir, validSidecar(key, leaf, { backend: 'ahp' }));
    const candidate = pruneCandidates(archiveDir, [session()])[0];
    assert.equal(candidate?.complete, true);
    assert.equal(candidate?.exportPath, join(archiveDir, leaf));
    assert.equal(candidate?.sidecarPath, sidecarPath({ exportDir: archiveDir, session: key }));
  });

  test('pruneCandidates requires non-empty export plus valid bound sidecar', () => {
    const root = tempRoot();
    const archiveDir = join(root, 'archive');
    mkdirSync(archiveDir, { recursive: true });
    const key = 'claude:sess-1';
    const leaf = `${sanitizeSessionKey(key)}.json`;
    assert.equal(pruneCandidates(archiveDir, [session()])[0]?.complete, false);
    writeFileSync(join(archiveDir, leaf), '', 'utf8');
    mkdirSync(join(archiveDir, 'sidecars'), { recursive: true });
    writeFileSync(
      sidecarPath({ exportDir: archiveDir, session: key }),
      JSON.stringify({ version: 1 }),
      'utf8'
    );
    assert.equal(pruneCandidates(archiveDir, [session()])[0]?.complete, false);
    writeFileSync(join(archiveDir, leaf), '{}\n', 'utf8');
    assert.equal(pruneCandidates(archiveDir, [session()])[0]?.complete, false);
    writeGitSidecar(archiveDir, validSidecar(key, leaf, { acpxRecordId: '' }));
    assert.equal(pruneCandidates(archiveDir, [session()])[0]?.complete, false);
    writeGitSidecar(archiveDir, validSidecar(key, leaf));
    assert.equal(pruneCandidates(archiveDir, [session()])[0]?.complete, true);
    writeGitSidecar(archiveDir, validSidecar(key, 'wrong-name.json'));
    assert.equal(pruneCandidates(archiveDir, [session()])[0]?.complete, false);
  });

  test('prune re-verifies the verdict and refuses when HEAD moved', async () => {
    const moved = { ...cleanEdges(), headSha: () => 'head2' };
    const run = await completePruneRun({ edges: moved });
    assert.equal(run.code, 0);
    assert.equal(run.pruned.length, 0);
    assert.match(run.cap.lines.join('\n'), /archive verdict stale: HEAD moved/);
  });

  test('prune re-verifies liveness and git legs before deletion', async () => {
    const run = await completePruneRun({ sessions: [session({ active: true })] });
    assert.equal(run.code, 0);
    assert.equal(run.pruned.length, 0);
    assert.match(run.cap.lines.join('\n'), /archive verdict stale: session active/);
  });

  test('dry-run prints without pruning', async () => {
    const run = await completePruneRun({ argv: ['prune', '--dry-run'] });
    assert.equal(run.code, 0);
    assert.equal(run.pruned.length, 0);
    assert.match(run.cap.lines.join('\n'), /would prune claude:sess-1/);
  });
});
