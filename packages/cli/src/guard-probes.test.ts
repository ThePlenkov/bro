/** `spec-drift` named probe — the cli-registered end of bro-nkn6.5.
 *  Pinned author+committer dates make staleness deterministic, same as
 *  commands/spec.test.ts's drift fixtures (spec@T0 < scope@T1 → STALE;
 *  spec recommitted at T2 → fresh). */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  registerConnector,
  scrubEnv,
  testGit,
  unregisterConnector,
  type ReviewFacade,
} from '@broject/core';
import {
  archiveEligibleProbeFor,
  defaultArchiveEligibleEdges,
  GUARD_PROBES,
  parseIdleFloor,
} from './guard-probes.ts';
import { SPEC_CONNECTORS } from './spec-connectors.ts';
import { initRepo, insideAsync, installFakeBd } from './commands/testrepo.ts';

// ambient repo/agent/store pins must not reach fixture git children
// or the code-under-test spawns — scrub once, restore after the file
after(scrubEnv());

// the probe resolves the specs facade through the registry — unit
// tests must register what the CLI entrypoint would
for (const c of SPEC_CONNECTORS) {
  registerConnector(c);
}

const T0 = '2026-01-01T00:00:00Z';
const T1 = '2026-01-02T00:00:00Z';
const T2 = '2026-01-03T00:00:00Z';

const commit = (
  dir: string,
  subject: string,
  files: Record<string, string>,
  date: string
): void => {
  for (const [p, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), content);
  }
  testGit(['add', '--', ...Object.keys(files)], { cwd: dir });
  testGit(['commit', '-qm', subject], {
    cwd: dir,
    env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
};

const SCOPED_SPEC = '---\nscope:\n  - "src/**"\n---\n# spec\n';
const probe = GUARD_PROBES['spec-drift']!;

/** initRepo + spec@T0; `fn` runs inside with the main dir — async
 *  (insideAsync): the probe's tasks read spawns bd asynchronously, so
 *  the repo must outlive the returned promise. */
const withSpecRepo = (fn: (main: string) => Promise<void>): Promise<void> => {
  const { root, main } = initRepo('bro-probe-', dir => {
    commit(dir, 'spec lands', { 'specs/b1.md': SCOPED_SPEC }, T0);
  });
  return insideAsync(main, root, () => fn(main));
};

describe('spec-drift probe — args.spec (bead-free)', () => {
  test('STALE when scoped code landed after the spec', async () => {
    await withSpecRepo(async main => {
      commit(main, 'code moved on', { 'src/a.ts': 'x\n' }, T1);
      const r = await probe({ spec: 'specs/b1.md' }, main);
      assert.equal(typeof r === 'boolean' ? r : r.ok, true);
      assert.match(typeof r === 'boolean' ? '' : (r.detail ?? ''), /^STALE/);
    });
  });

  test('fresh when the spec landed after the code', async () => {
    await withSpecRepo(async main => {
      commit(main, 'code moved on', { 'src/a.ts': 'x\n' }, T1);
      commit(main, 'spec catches up', { 'specs/b1.md': `${SCOPED_SPEC}more\n` }, T2);
      const r = await probe({ spec: 'specs/b1.md' }, main);
      assert.equal(typeof r === 'boolean' ? r : r.ok, false);
      assert.match(typeof r === 'boolean' ? '' : (r.detail ?? ''), /^fresh/);
    });
  });

  test("args.ref cache keys keep undefined and '' apart — neither env poisons the other", async () => {
    await withSpecRepo(async main => {
      commit(main, 'code moved on', { 'src/a.ts': 'x\n' }, T1);
      // '' is a real (bogus) ref — driftEnv keeps it verbatim, so every
      // row is unverifiable; the (dir,'') env must not poison auto-detect
      const bogus = await probe({ spec: 'specs/b1.md', ref: '' }, main);
      assert.equal(typeof bogus === 'boolean' ? bogus : bogus.ok, false);
      assert.match(typeof bogus === 'boolean' ? '' : (bogus.detail ?? ''), /^unverifiable/);
      const auto = await probe({ spec: 'specs/b1.md' }, main);
      assert.equal(typeof auto === 'boolean' ? auto : auto.ok, true);
      assert.match(typeof auto === 'boolean' ? '' : (auto.detail ?? ''), /^STALE/);
      // and the cached auto env must not mask a later explicit ''
      const bogus2 = await probe({ spec: 'specs/b1.md', ref: '' }, main);
      assert.equal(typeof bogus2 === 'boolean' ? bogus2 : bogus2.ok, false);
      assert.match(typeof bogus2 === 'boolean' ? '' : (bogus2.detail ?? ''), /^unverifiable/);
    });
  });

  test('usage + safety: no args / missing file / escape fail closed', async () => {
    await withSpecRepo(async main => {
      for (const args of [
        undefined,
        {},
        { spec: 'specs/missing.md' },
        { spec: '../outside.md' },
        { spec: 'https://example.com/x.md' },
        { spec: 'specs' }, // a dir, not a file — drift must not date it
      ]) {
        const r = await probe(args, main);
        assert.equal(typeof r === 'boolean' ? r : r.ok, false, JSON.stringify(args));
      }
    });
  });
});

describe('spec-drift probe — args.id (bead-backed)', () => {
  test('STALE via the bead\u2019s spec: link; unknown bead fails closed', async () => {
    const { root, main } = initRepo('bro-probe-id-', dir => {
      commit(dir, 'spec lands', { 'specs/b1.md': SCOPED_SPEC }, T0);
      commit(dir, 'code moved on', { 'src/a.ts': 'x\n' }, T1);
    });
    const { binDir, db } = installFakeBd(root, [
      {
        id: 'b1',
        status: 'open',
        title: 't',
        issue_type: 'task',
        description: 'see spec: specs/b1.md',
      },
    ]);
    const prev = { PATH: process.env.PATH, DB: process.env.FAKE_BD_DB };
    process.env.PATH = `${binDir}:${prev.PATH ?? ''}`;
    process.env.FAKE_BD_DB = db;
    try {
      await insideAsync(main, root, async () => {
        const r = await probe({ id: 'b1' }, main);
        assert.equal(typeof r === 'boolean' ? r : r.ok, true);
        const miss = await probe({ id: 'ghost' }, main);
        assert.equal(typeof miss === 'boolean' ? miss : miss.ok, false);
        // fake bd's show-miss doesn't speak the real not-found phrase —
        // the probe reports the read failure, still failing closed
        assert.match(typeof miss === 'boolean' ? '' : (miss.detail ?? ''), /ghost/);
      });
    } finally {
      process.env.PATH = prev.PATH;
      if (prev.DB === undefined) delete process.env.FAKE_BD_DB;
      else process.env.FAKE_BD_DB = prev.DB;
    }
  });

  test('a declared spec: with no local file fails closed — no tree-pick substitution', async () => {
    const { root, main } = initRepo('bro-probe-id-', dir => {
      // both tree specs are stale under the audit — b1's broken link
      // must still NOT inherit b1's tree spec verdict
      commit(dir, 'specs land', { 'specs/b1.md': SCOPED_SPEC, 'specs/b2.md': SCOPED_SPEC }, T0);
      commit(dir, 'code moved on', { 'src/a.ts': 'x\n' }, T1);
    });
    const { binDir, db } = installFakeBd(root, [
      {
        id: 'b1',
        status: 'open',
        title: 't',
        issue_type: 'task',
        description: 'see spec: specs/missing.md',
      },
      { id: 'b2', status: 'open', title: 't', issue_type: 'task', description: 'no link declared' },
    ]);
    const prev = { PATH: process.env.PATH, DB: process.env.FAKE_BD_DB };
    process.env.PATH = `${binDir}:${prev.PATH ?? ''}`;
    process.env.FAKE_BD_DB = db;
    try {
      await insideAsync(main, root, async () => {
        const broken = await probe({ id: 'b1' }, main);
        assert.equal(typeof broken === 'boolean' ? broken : broken.ok, false);
        assert.match(
          typeof broken === 'boolean' ? '' : (broken.detail ?? ''),
          /no local spec file/
        );
        // undeclared beads keep the tree pick — b2's spec is STALE
        const picked = await probe({ id: 'b2' }, main);
        assert.equal(typeof picked === 'boolean' ? picked : picked.ok, true);
      });
    } finally {
      process.env.PATH = prev.PATH;
      if (prev.DB === undefined) delete process.env.FAKE_BD_DB;
      else process.env.FAKE_BD_DB = prev.DB;
    }
  });
});

describe('core-vendor probe', () => {
  const vendorProbe = GUARD_PROBES['core-vendor']!;

  const withTree = (
    files: Record<string, string>,
    fn: (dir: string) => Promise<void>
  ): Promise<void> => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-vendor-probe-'));
    return Promise.resolve()
      .then(() => {
        for (const [p, content] of Object.entries(files)) {
          mkdirSync(dirname(join(dir, p)), { recursive: true });
          writeFileSync(join(dir, p), content);
        }
      })
      .then(() => fn(dir))
      .finally(() => {
        rmSync(dir, { recursive: true, force: true });
      });
  };

  test('fires on a vendor token in shipped source, with file:line detail', async () => {
    await withTree({ 'src/x.ts': 'const cli = "devin"\n' }, async dir => {
      const r = await vendorProbe({ path: 'src', terms: ['devin'] }, dir);
      assert.equal(typeof r === 'boolean' ? r : r.ok, true);
      assert.match(typeof r === 'boolean' ? '' : (r.detail ?? ''), /src\/x\.ts:1 devin/);
    });
  });

  test('clean source, word-boundaries, and test fixtures all miss', async () => {
    await withTree(
      {
        // 'devinfra' contains but is NOT 'devin'; fixtures name vendors
        // as data — the boundary lives in shipped source only
        'src/a.ts': 'const name = "devinfra"\n',
        'src/a.test.ts': 'const cmd = "devin -p"\n',
      },
      async dir => {
        for (const args of [
          { path: 'src', terms: ['devin', 'tmux'] },
          { path: 'src' }, // no terms — unusable probe must not assert
          { path: 'src', terms: [] },
          { path: 'src', terms: [''] },
        ]) {
          const r = await vendorProbe(args, dir);
          assert.equal(typeof r === 'boolean' ? r : r.ok, false, JSON.stringify(args));
        }
      }
    );
  });

  test('an unscanable path fails closed — no assertion without a scan', async () => {
    await withTree({}, async dir => {
      const r = await vendorProbe({ path: 'does/not/exist', terms: ['devin'] }, dir);
      assert.equal(typeof r === 'boolean' ? r : r.ok, false);
      assert.match(typeof r === 'boolean' ? '' : (r.detail ?? ''), /scan failed/);
    });
  });
});

describe('archive-eligible probe — the retention verdict as a guard predicate', () => {
  const edges = (over: Record<string, unknown> = {}) => ({
    gitClean: () => true as boolean | undefined,
    hasUnpushed: () => false as boolean | undefined,
    openPr: () => null as number | null | undefined,
    branch: () => 'main' as string | undefined,
    activeSessions: () => 0 as number | undefined,
    journalMtimes: () => [] as number[],
    now: () => 1_000_000_000_000,
    ...over,
  });
  const probeFor = (e: ReturnType<typeof edges>) => archiveEligibleProbeFor(e);

  test('registered in the closed GUARD_PROBES registry', () => {
    assert.equal(typeof GUARD_PROBES['archive-eligible'], 'function');
  });

  test('clean + pushed + no PR + floor satisfied fires the suggestion', async () => {
    const r = await probeFor(edges())({ minIdle: '7d' }, '/wt');
    assert.equal(typeof r === 'boolean' ? r : r.ok, true);
    assert.match(typeof r === 'boolean' ? '' : (r.detail ?? ''), /worktree clean/);
  });

  test('a dirty worktree never fires', async () => {
    const r = await probeFor(edges({ gitClean: () => false }))({}, '/wt');
    assert.equal(typeof r === 'boolean' ? r : r.ok, false);
    assert.match(typeof r === 'boolean' ? '' : (r.detail ?? ''), /dirty/);
  });

  test('unverifiable clean fails closed', async () => {
    const r = await probeFor(edges({ gitClean: () => undefined }))({}, '/wt');
    assert.equal(typeof r === 'boolean' ? r : r.ok, false);
    assert.match(typeof r === 'boolean' ? '' : (r.detail ?? ''), /unverifiable/);
  });

  test('unpushed or no upstream blocks', async () => {
    const r = await probeFor(edges({ hasUnpushed: () => true }))({}, '/wt');
    assert.equal(typeof r === 'boolean' ? r : r.ok, false);
    assert.match(typeof r === 'boolean' ? '' : (r.detail ?? ''), /unpushed/);
  });

  test('an open PR blocks; an unreachable host fails closed the same way', async () => {
    const r = await probeFor(edges({ openPr: () => 42 }))({}, '/wt');
    assert.equal(typeof r === 'boolean' ? r : r.ok, false);
    assert.match(typeof r === 'boolean' ? '' : (r.detail ?? ''), /open PR #42/);
    const r2 = await probeFor(edges({ openPr: () => undefined }))({}, '/wt');
    assert.equal(typeof r2 === 'boolean' ? r2 : r2.ok, false);
  });

  test('minIdle holds a recently-active session back — age alone never qualifies', async () => {
    const now = 1_000_000_000_000;
    const recent = now - 2 * 86_400_000; // 2d ago
    const r = await probeFor(edges({ journalMtimes: () => [recent], now: () => now }))(
      { minIdle: '7d' },
      '/wt'
    );
    assert.equal(typeof r === 'boolean' ? r : r.ok, false);
    assert.match(typeof r === 'boolean' ? '' : (r.detail ?? ''), /idle 2d < minIdle 7d/);
    // same legs, no floor → fires
    const r2 = await probeFor(edges({ journalMtimes: () => [recent], now: () => now }))({}, '/wt');
    assert.equal(typeof r2 === 'boolean' ? r2 : r2.ok, true);
  });

  test('session liveness is a fail-closed leg of the verdict', async () => {
    const live = await probeFor(edges({ activeSessions: () => 1 }))({}, '/wt');
    assert.equal(typeof live === 'boolean' ? live : live.ok, false);
    assert.match(typeof live === 'boolean' ? '' : (live.detail ?? ''), /1 active session/);
    const unknown = await probeFor(edges({ activeSessions: () => undefined }))({}, '/wt');
    assert.equal(typeof unknown === 'boolean' ? unknown : unknown.ok, false);
    assert.match(
      typeof unknown === 'boolean' ? '' : (unknown.detail ?? ''),
      /liveness unverifiable/
    );
  });

  test('an unverifiable journal scan blocks minIdle instead of reading as infinite idle', async () => {
    const r = await probeFor(edges({ journalMtimes: () => undefined }))({ minIdle: '7d' }, '/wt');
    assert.equal(typeof r === 'boolean' ? r : r.ok, false);
    assert.match(typeof r === 'boolean' ? '' : (r.detail ?? ''), /journal activity unverifiable/);
  });

  test('async edge implementations are first-class probe inputs', async () => {
    const r = await probeFor(
      edges({
        gitClean: async () => true,
        hasUnpushed: async () => false,
        openPr: async () => null,
        branch: async () => 'main',
        activeSessions: async () => 0,
        journalMtimes: async () => [],
      })
    )({}, '/wt');
    assert.equal(typeof r === 'boolean' ? r : r.ok, true);
  });

  test('the production openPr edge reads its connector pin through async config discovery', async () => {
    const name = 'archive-probe-config-fixture';
    const reads: string[] = [];
    const host = {
      prsForBranchAsync: async (branch: string) => {
        reads.push(branch);
        return branch === 'feature' ? [42] : [];
      },
    } as unknown as ReviewFacade;
    const connector = { name, reviews: () => host };
    const { root, main } = initRepo('bro-archive-openpr-config-', dir => {
      writeFileSync(
        join(dir, 'bro.config.ts'),
        `export default { connectors: { reviews: ${JSON.stringify(name)} } };\n`
      );
    });
    registerConnector(connector);
    try {
      await insideAsync(main, root, async () => {
        const openPr = defaultArchiveEligibleEdges().openPr;
        assert.equal(await openPr(main, 'feature'), 42);
        assert.equal(await openPr(main, 'main'), null);
        assert.deepEqual(reads, ['feature', 'main']);
      });
    } finally {
      unregisterConnector(name);
    }
  });

  test('the production registry entry executes on a real path instead of only the injected factory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-archive-probe-prod-'));
    try {
      const probe = GUARD_PROBES['archive-eligible'];
      assert.ok(probe !== undefined);
      const r = await probe({}, dir);
      assert.equal(typeof r === 'boolean' ? r : r.ok, false);
      assert.equal(typeof (typeof r === 'boolean' ? '' : r.detail), 'string');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an invalid minIdle fails loud, never a silent no-op', async () => {
    const r = await probeFor(edges())({ minIdle: 'weekly' }, '/wt');
    assert.equal(typeof r === 'boolean' ? r : r.ok, false);
    assert.match(typeof r === 'boolean' ? '' : (r.detail ?? ''), /minIdle/);
    assert.throws(() => parseIdleFloor('7x'), /minIdle/);
  });
});
