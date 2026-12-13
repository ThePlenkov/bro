/** `bro sweep` e2e — the gated disposal pipeline against the fake bd
 *  store: status counts, distill materialization (auto-mark + molecule
 *  pour), and run's gate → archive → data-ref → prune → flatten. The
 *  archive lands on refs/bro/data, never in the branch — the test repo
 *  gitignores `.agents/` exactly like a real synced repo. */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  bead,
  FAKE_BEAD,
  git,
  initRepo,
  inside,
  installFakeBd,
  readBeads,
  runCli,
  writeBeads,
} from './testrepo.ts';

const DAY = 86_400_000;
const iso = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString();

const closed = (id: string, daysAgo: number, extra: Record<string, unknown> = {}) => ({
  ...FAKE_BEAD,
  id,
  title: `closed ${id}`,
  status: 'closed',
  close_reason: 'done',
  closed_at: iso(daysAgo),
  ...extra,
});

const open = (id: string, extra: Record<string, unknown> = {}) => ({
  ...FAKE_BEAD,
  id,
  title: `open ${id}`,
  status: 'open',
  ...extra,
});

const orphan = (id: string, status = 'open') => ({
  issue_id: id,
  title: `orphan ${id}`,
  status,
  latest_commit: 'abc1234',
  latest_commit_message: `landed ${id}`,
});

function fixture(
  rows: Array<Record<string, unknown>>,
  opts: {
    config?: Record<string, unknown>;
    kv?: Record<string, string>;
    prov?: Record<string, unknown[]>;
    provFail?: string[];
    orphans?: Array<Record<string, unknown>>;
  } = {}
) {
  const { root, main } = initRepo('bro-sweep-e2e-', dir => {
    writeFileSync(join(dir, '.gitignore'), '.agents/\n');
    writeFileSync(
      join(dir, 'bro.config.json'),
      JSON.stringify({ store: 'jsonl', ...(opts.config ?? {}) })
    );
  });
  const { binDir, db } = installFakeBd(root, []);
  writeBeads(db, rows, {
    kv: opts.kv ?? {},
    prov: opts.prov ?? {},
    provFail: opts.provFail ?? [],
    orphans: opts.orphans ?? [],
  });
  const env = {
    PATH: `${binDir}:${process.env.PATH ?? ''}`,
    FAKE_BD_DB: db,
    FAKE_BD_LOG: join(root, 'bd-calls.log'),
  };
  return {
    root,
    main,
    db,
    run: (args: string[], extraEnv: Record<string, string> = {}) =>
      runCli(['sweep', ...args], { cwd: main, env: { ...env, ...extraEnv } }),
  };
}

const labels = (db: string, id: string): string[] => {
  const row = readBeads(db).find(r => r.id === id);
  return Array.isArray(row?.labels) ? (row.labels as string[]) : [];
};

const dirLink = (link: { target: string; path: string }): void => {
  symlinkSync(link.target, link.path, process.platform === 'win32' ? 'junction' : 'dir');
};

/** The deterministic scan→write race fixture: the first `show` is the
 *  landed leg's scan read, the second its write-time re-read. Mutate exactly
 *  there — after the scan selected all three candidates, before
 *  closeOpenCandidates re-probes them. */
function writeReprobeHook(paths: { hook: string; main: string; loopPath: string }): void {
  writeFileSync(
    paths.hook,
    JSON.stringify({
      command: 'show',
      occurrence: 2,
      actions: [
        { op: 'writeFile', path: join(paths.main, 'amend-gone.ts'), content: 'export {};\n' },
        { op: 'writeFile', path: join(paths.main, 'skip-gone.ts'), content: 'export {};\n' },
        { op: 'setMetadataPath', id: 'fx-loop', value: paths.loopPath },
      ],
    })
  );
}

const lesson = (ref: string) =>
  JSON.stringify({
    id: 'learn-t1',
    trigger: { on: ['post-tool'] },
    lesson: 'harvest me',
    evidence: [{ kind: 'bead', ref }],
    confidence: 'tentative',
    source: 'manual',
    createdAt: '2026-01-01T00:00:00Z',
  });

describe('bro sweep open', () => {
  const closeCalls = (root: string): string[] =>
    readFileSync(join(root, 'bd-calls.log'), 'utf8')
      .trim()
      .split('\n')
      .filter(l => l.startsWith('close '));

  test('closes stale open unassigned beads in one bulk close — claimed, foreign, and non-open rows survive', () => {
    const f = fixture(
      [
        open('fx-landed'),
        open('fx-claimed', { status: 'in_progress', assignee: 'agent' }),
        open('fx-assigned', { assignee: 'human' }),
        closed('fx-closed', 5),
        open('zz-foreign'),
        open('zz-debt-foreign', { labels: ['debt'], metadata: { path: 'gone.ts' } }),
        open('fx-debt-dead', { labels: ['debt'], metadata: { path: 'gone.ts', line: 9 } }),
        open('fx-debt-live', { labels: ['debt'], metadata: { path: 'live.ts' } }),
        open('fx-debt-no-path', { labels: ['debt'], metadata: { line: 9 } }),
        open('fx-debt-empty-path', { labels: ['debt'], metadata: { path: '' } }),
      ],
      {
        orphans: [
          orphan('fx-landed'),
          orphan('fx-claimed', 'in_progress'),
          orphan('fx-assigned'),
          orphan('fx-closed', 'closed'),
          orphan('zz-foreign'),
        ],
      }
    );
    inside(f.main, f.root, () => {
      writeFileSync(join(f.main, 'live.ts'), 'export {};\n');
      const r = f.run(['open']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /sweep open: 2 stale bead/);
      assert.match(r.stdout, /closed\tfx-landed\tlanded work referenced in commit abc1234/);
      assert.match(r.stdout, /closed\tfx-debt-dead\tdead file gone\.ts/);

      assert.equal(bead(f.db, 'fx-landed')?.status, 'closed');
      assert.match(
        String(bead(f.db, 'fx-landed')?.close_reason),
        /sweep open: landed work referenced in commit abc1234/
      );
      assert.equal(bead(f.db, 'fx-debt-dead')?.status, 'closed');
      assert.match(
        String(bead(f.db, 'fx-debt-dead')?.close_reason),
        /sweep open: dead file gone\.ts/
      );

      assert.equal(bead(f.db, 'fx-claimed')?.status, 'in_progress');
      assert.equal(bead(f.db, 'fx-assigned')?.status, 'open');
      assert.equal(bead(f.db, 'zz-foreign')?.status, 'open');
      assert.equal(bead(f.db, 'zz-debt-foreign')?.status, 'open');
      assert.equal(bead(f.db, 'fx-debt-live')?.status, 'open');
      assert.equal(bead(f.db, 'fx-debt-no-path')?.status, 'open');
      assert.equal(bead(f.db, 'fx-debt-empty-path')?.status, 'open');
      assert.equal(bead(f.db, 'fx-closed')?.close_reason, 'done');
      assert.ok(!r.stdout.includes('fx-debt-empty-path'), r.stdout);

      const closes = closeCalls(f.root);
      assert.equal(closes.length, 1, closes.join('\n'));
      assert.ok(closes[0]?.includes('fx-landed'), closes[0]);
      assert.ok(closes[0]?.includes('fx-debt-dead'), closes[0]);
      assert.ok(!closes[0]?.includes('zz-foreign'), closes[0]);
      assert.ok(!closes[0]?.includes('fx-claimed'), closes[0]);

      // Closing is the handoff into the existing closed-bead lifecycle:
      // the same rows now count as unharvested input to distill/run.
      const s = f.run(['status']);
      assert.equal(s.code, 0, s.stderr);
      assert.match(s.stdout, /closed: 3 {2}/);
      assert.match(s.stdout, /unharvested: 3 {2}/);
    });
  });

  test('a file present in a sibling worktree is live — absence here is not dead-file evidence', () => {
    const f = fixture([
      open('fx-debt-sibling', { labels: ['debt'], metadata: { path: 'live.ts' } }),
    ]);
    inside(f.main, f.root, () => {
      const sibling = join(f.root, 'sibling');
      git(['worktree', 'add', sibling, '-b', 'side'], f.main);
      writeFileSync(join(sibling, 'live.ts'), 'export {};\\n');
      const r = f.run(['open']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /sweep open: nothing stale/);
      assert.equal(bead(f.db, 'fx-debt-sibling')?.status, 'open');
      assert.equal(closeCalls(f.root).length, 0);
    });
  });

  test('a claim landing after the write-time reread beats the close — the CAS refuses it', () => {
    const f = fixture([open('fx-debt-race', { labels: ['debt'], metadata: { path: 'gone.ts' } })]);
    inside(f.main, f.root, () => {
      const r = f.run(['open'], { FAKE_BD_CLAIM_BEFORE_GUARD: 'fx-debt-race' });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /skipped\tfx-debt-race\tclaim or status changed while closing/);
      assert.equal(bead(f.db, 'fx-debt-race')?.status, 'in_progress');
      assert.equal(bead(f.db, 'fx-debt-race')?.assignee, 'racer');
      assert.equal(closeCalls(f.root).length, 0);
    });
  });

  test('--dry-run reports the same candidates without writing', () => {
    const f = fixture(
      [
        open('fx-landed'),
        open('fx-debt-dead', { labels: ['debt'], metadata: { path: 'gone.ts' } }),
      ],
      { orphans: [orphan('fx-landed')] }
    );
    inside(f.main, f.root, () => {
      const r = f.run(['open', '--dry-run']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /sweep open --dry-run: 2 stale bead.*no writes/);
      assert.match(r.stdout, /candidate\tfx-landed\tlanded work/);
      assert.match(r.stdout, /candidate\tfx-debt-dead\tdead file gone\.ts/);
      assert.equal(bead(f.db, 'fx-landed')?.status, 'open');
      assert.equal(bead(f.db, 'fx-debt-dead')?.status, 'open');
      assert.equal(closeCalls(f.root).length, 0);
    });
  });

  test('a bead detected by both staleness legs closes once with both facts in the reason', () => {
    const f = fixture([open('fx-both', { labels: ['debt'], metadata: { path: 'gone.ts' } })], {
      orphans: [orphan('fx-both')],
    });
    inside(f.main, f.root, () => {
      const r = f.run(['open']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /sweep open: 1 stale bead/);
      assert.equal((r.stdout.match(/closed\tfx-both\t/g) ?? []).length, 1);
      const reason = String(bead(f.db, 'fx-both')?.close_reason);
      assert.match(reason, /landed work referenced in commit abc1234/);
      assert.match(reason, /dead file gone\.ts/);
      const closes = closeCalls(f.root);
      assert.equal(closes.length, 1, closes.join('\n'));
      assert.equal(closes[0]?.split('fx-both').length - 1, 1);
    });
  });

  test('write-time re-probe amends independent evidence, skips reappeared files, and refuses inconclusive proof', () => {
    const longPath = `${'x/'.repeat(2200)}f`;
    const f = fixture(
      [
        open('fx-amend', { labels: ['debt'], metadata: { path: 'amend-gone.ts' } }),
        open('fx-skip', { labels: ['debt'], metadata: { path: 'skip-gone.ts' } }),
        open('fx-loop', { labels: ['debt'], metadata: { path: 'loop-gone.ts' } }),
      ],
      { orphans: [orphan('fx-amend')] }
    );
    inside(f.main, f.root, () => {
      const hook = join(f.root, 'bd-hook.json');
      writeReprobeHook({ hook, main: f.main, loopPath: longPath });
      const r = f.run(['open'], { FAKE_BD_HOOK: hook });
      assert.equal(r.code, 0, r.stderr);

      // independent landed evidence survives the dead-file fact going stale
      assert.equal(bead(f.db, 'fx-amend')?.status, 'closed');
      const reason = String(bead(f.db, 'fx-amend')?.close_reason);
      assert.match(reason, /landed work referenced in commit abc1234/);
      assert.doesNotMatch(reason, /dead file/);
      assert.match(r.stdout, /amended\tfx-amend\tdead-file evidence stale at write time/);

      // dead-file-only evidence going stale is no close licence
      assert.equal(bead(f.db, 'fx-skip')?.status, 'open');
      assert.match(r.stdout, /skipped\tfx-skip\tdead file reappeared since the scan/);

      // an overlong write-time path makes stat inconclusive (ENAMETOOLONG),
      // which must also refuse the close rather than reading it as absence
      assert.equal(bead(f.db, 'fx-loop')?.status, 'open');
      assert.match(r.stdout, /skipped\tfx-loop\tdead-file re-probe inconclusive/);

      const closes = closeCalls(f.root);
      assert.equal(closes.length, 1, closes.join('\n'));
      assert.ok(closes[0]?.includes('fx-amend'), closes[0]);
      assert.ok(!closes[0]?.includes('fx-skip'), closes[0]);
      assert.ok(!closes[0]?.includes('fx-loop'), closes[0]);
    });
  });

  test('large stale queues close in argv-bounded bulk chunks, never per bead', () => {
    const rows = Array.from({ length: 160 }, (_, i) =>
      open(`fx-debt-${i}`, {
        labels: ['debt'],
        metadata: { path: `missing/${i}-${'x'.repeat(120)}.ts` },
      })
    );
    const f = fixture(rows);
    inside(f.main, f.root, () => {
      const r = f.run(['open']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /sweep open: 160 stale bead/);
      const closes = closeCalls(f.root);
      assert.ok(closes.length >= 2, `${closes.length} close call(s)`);
      assert.ok(closes.length < 10, `${closes.length} close call(s)`);
      assert.equal(bead(f.db, 'fx-debt-0')?.status, 'closed');
      assert.equal(bead(f.db, 'fx-debt-159')?.status, 'closed');
    });
  });

  test('a failed multi-id close reports the rows the failed chunk still closed', () => {
    const f = fixture([
      open('fx-debt-0', { labels: ['debt'], metadata: { path: 'gone-0.ts' } }),
      open('fx-debt-1', { labels: ['debt'], metadata: { path: 'gone-1.ts' } }),
    ]);
    inside(f.main, f.root, () => {
      const r = f.run(['open'], { FAKE_BD_CLOSE_FAIL_AFTER: '1' });
      assert.notEqual(r.code, 0);
      assert.match(r.stderr, /bd close failed/);
      assert.match(r.stdout, /sweep open: 1 stale bead/);
      assert.match(r.stdout, /closed\tfx-debt-0\tdead file gone-0\.ts/);
      assert.doesNotMatch(r.stdout, /closed\tfx-debt-1/);
      assert.equal(bead(f.db, 'fx-debt-0')?.status, 'closed');
      assert.equal(bead(f.db, 'fx-debt-1')?.status, 'open');
    });
  });

  test('windows drive-absolute debt paths are rejected on every platform', () => {
    const f = fixture([
      open('fx-debt-drive', { labels: ['debt'], metadata: { path: 'C:/outside.ts' } }),
    ]);
    inside(f.main, f.root, () => {
      const r = f.run(['open']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /sweep open: nothing stale/);
      assert.match(r.stdout, /skipped\tfx-debt-drive\tmetadata.path is not repo-relative/);
      assert.equal(bead(f.db, 'fx-debt-drive')?.status, 'open');
      assert.equal(closeCalls(f.root).length, 0);
    });
  });

  test('non-repo-relative debt paths are reported and never closed', () => {
    const f = fixture([
      open('fx-debt-outside', { labels: ['debt'], metadata: { path: '../outside.ts' } }),
    ]);
    inside(f.main, f.root, () => {
      const r = f.run(['open']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /sweep open: nothing stale/);
      assert.match(r.stdout, /skipped\tfx-debt-outside\tmetadata.path is not repo-relative/);
      assert.equal(bead(f.db, 'fx-debt-outside')?.status, 'open');
      assert.equal(closeCalls(f.root).length, 0);
    });
  });

  test('debt paths through symlinks escaping the repo are rejected, even when the link target is missing', () => {
    const f = fixture([
      open('fx-link-live', { labels: ['debt'], metadata: { path: 'escape/live.ts' } }),
      open('fx-link-missing', { labels: ['debt'], metadata: { path: 'escape/missing.ts' } }),
      open('fx-link-dangling', { labels: ['debt'], metadata: { path: 'dangling/missing.ts' } }),
    ]);
    inside(f.main, f.root, () => {
      const outside = join(f.root, 'outside-checkout');
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, 'live.ts'), 'export {};\n');
      dirLink({ target: outside, path: join(f.main, 'escape') });
      // A dangling symlink is still a symlink: realpath resolution must not
      // fall back to its lexical in-repo location merely because the outside
      // target does not exist yet.
      dirLink({
        target: join(f.root, 'outside-target-not-created'),
        path: join(f.main, 'dangling'),
      });

      const r = f.run(['open']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /sweep open: nothing stale/);
      assert.equal(
        (r.stdout.match(/metadata\.path is not repo-relative/g) ?? []).length,
        3,
        r.stdout
      );
      for (const id of ['fx-link-live', 'fx-link-missing', 'fx-link-dangling']) {
        assert.equal(bead(f.db, id)?.status, 'open', id);
        assert.ok(
          r.stdout.includes(`skipped\t${id}\tmetadata.path is not repo-relative`),
          `${id}: ${r.stdout}`
        );
      }
      assert.equal(closeCalls(f.root).length, 0);
    });
  });

  test('an empty dry-run still says no writes', () => {
    const f = fixture([]);
    inside(f.main, f.root, () => {
      const r = f.run(['open', '--dry-run']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /sweep open --dry-run: 0 stale bead.*no writes/);
      assert.equal(closeCalls(f.root).length, 0);
    });
  });

  test('an orphans store failure is loud and closes nothing', () => {
    const f = fixture([open('fx-landed')], { orphans: [orphan('fx-landed')] });
    inside(f.main, f.root, () => {
      const wedge = join(f.root, 'wedged.txt');
      writeFileSync(wedge, 'orphans\n');
      const r = f.run(['open'], { FAKE_BD_WEDGE: wedge });
      assert.notEqual(r.code, 0);
      assert.match(r.stderr, /orphans|no beads database/);
      assert.equal(bead(f.db, 'fx-landed')?.status, 'open');
      assert.equal(closeCalls(f.root).length, 0);
    });
  });
});

describe('bro sweep status', () => {
  test('reports closed/harvested/undated/old counts and the gate set', () => {
    const f = fixture([
      closed('fx-old-unharv', 60),
      closed('fx-old-harv', 60, { labels: ['sweep:distilled'] }),
      closed('fx-recent', 5),
      { ...FAKE_BEAD, id: 'fx-nodate', status: 'closed' },
      { ...FAKE_BEAD, id: 'fx-open' },
      closed('fx-eph', 90, { ephemeral: true }),
    ]);
    inside(f.main, f.root, () => {
      const r = f.run(['status']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /closed: 4 {2}/);
      assert.match(r.stdout, /harvested: 1 {2}/);
      assert.match(r.stdout, /unharvested: 3 {2}/);
      assert.match(r.stdout, /undated: 1/);
      assert.match(r.stdout, /older-than 30d: 2 \(1 unharvested\)/);
      assert.match(r.stdout, /would-burn now: 0/);
      assert.match(r.stdout, /undated \(gate-blocking\): fx-nodate/);
      assert.match(r.stdout, /unharvested\tfx-old-unharv/);
      // ephemeral rows are outside the closed set entirely
      assert.doesNotMatch(r.stdout, /fx-eph|fx-open/);
    });
  });

  test('all-harvested old set → would-burn counts them', () => {
    const f = fixture([closed('fx-old', 60, { labels: ['sweep:distilled'] })]);
    inside(f.main, f.root, () => {
      const r = f.run(['status']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /would-burn now: 1/);
      assert.doesNotMatch(r.stdout, /undated \(gate-blocking\)/);
    });
  });

  test('empty store → zeros, no gate rows', () => {
    const f = fixture([]);
    inside(f.main, f.root, () => {
      const r = f.run(['status']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /closed: 0/);
      assert.match(r.stdout, /would-burn now: 0/);
    });
  });
});

describe('bro sweep distill', () => {
  test('--dry-run lists auto-mark and steps without mutating', () => {
    const f = fixture([closed('fx-cited', 60), closed('fx-plain', 60)], {
      kv: { 'learn/learn-t1': lesson('fx-cited') },
    });
    inside(f.main, f.root, () => {
      const r = f.run(['distill', '--dry-run']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /1 auto-mark, 1 step/);
      assert.match(r.stdout, /auto-mark\tfx-cited/);
      assert.match(r.stdout, /step\tfx-plain/);
      assert.deepEqual(labels(f.db, 'fx-cited'), []);
      assert.ok(!readBeads(f.db).some(b => String(b.id).startsWith('fx-mol-')));
    });
  });

  test('marks learn-cited beads, pours the rest as one molecule', () => {
    const f = fixture([closed('fx-cited', 60), closed('fx-plain', 60)], {
      kv: { 'learn/learn-t1': lesson('fx-cited') },
    });
    inside(f.main, f.root, () => {
      const r = f.run(['distill']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /marked\tfx-cited/);
      assert.match(r.stdout, /molecule fx-mol-\d+ poured — 1 step\(s\), 1 auto-marked/);
      assert.ok(labels(f.db, 'fx-cited').includes('sweep:distilled'));
      assert.ok(!labels(f.db, 'fx-plain').includes('sweep:distilled'));
      assert.ok(readBeads(f.db).some(b => String(b.id).startsWith('fx-mol-')));
    });
  });

  test('nothing unharvested → no-op', () => {
    const f = fixture([closed('fx-done', 60, { labels: ['sweep:distilled'] })]);
    inside(f.main, f.root, () => {
      const r = f.run(['distill']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /nothing unharvested/);
    });
  });
});

describe('bro sweep run', () => {
  test('--dry-run prints every stage and mutates nothing', () => {
    const f = fixture([closed('fx-old-unharv', 60)]);
    inside(f.main, f.root, () => {
      const r = f.run(['run', '--dry-run']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /gate:\s+REFUSE — 1/);
      assert.match(r.stdout, /archive: bd export/);
      assert.match(r.stdout, /prune:.*1 bead/);
      assert.match(r.stdout, /flatten: bd flatten/);
      assert.equal(existsSync(join(f.main, '.agents')), false);
      assert.equal(readBeads(f.db).length, 1);
    });
  });

  test('gate refuses while old unharvested beads exist — the refusal is the feature', () => {
    const f = fixture([closed('fx-old-unharv', 60)]);
    inside(f.main, f.root, () => {
      const r = f.run(['run']);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /1 unharvested\/undated bead.*older than 30d/);
      assert.match(r.stderr, /fx-old-unharv/);
      assert.equal(readBeads(f.db).length, 1);
      assert.equal(existsSync(join(f.main, '.agents')), false);
    });
  });

  test('undated closed beads block the gate — cannot prove safe', () => {
    const f = fixture([{ ...FAKE_BEAD, id: 'fx-nodate', status: 'closed' }]);
    inside(f.main, f.root, () => {
      const r = f.run(['run']);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /fx-nodate/);
      assert.equal(readBeads(f.db).length, 1);
    });
  });

  test('harvested old beads pass the gate; young unharvested survive', () => {
    const f = fixture([
      closed('fx-old', 60, { labels: ['sweep:distilled'] }),
      closed('fx-recent', 5),
    ]);
    inside(f.main, f.root, () => {
      const r = f.run(['run']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /archive: \.agents\/sweep\/\S+\.jsonl/);
      assert.match(r.stdout, /prune:/);
      assert.match(r.stdout, /flatten:/);
      const rows = readBeads(f.db);
      assert.equal(
        rows.find(b => b.id === 'fx-old'),
        undefined
      );
      assert.ok(rows.find(b => b.id === 'fx-recent'));
      // the archive lives on the data ref, not the branch
      const archives = readdirSync(join(f.main, '.agents', 'sweep')).filter(n =>
        n.endsWith('.jsonl')
      );
      assert.ok(archives.length >= 2, 'issues + provenance dumps');
      // git() throws on non-zero — the file reaching the data ref is
      // the archive-really-synced assertion
      git(['cat-file', '-e', `refs/bro/data:.agents/sweep/${archives[0]}`], f.main);
      assert.equal(git(['status', '--porcelain'], f.main).trim(), '');
    });
  });

  test('a failed provenance dump preserves the archive but refuses prune', () => {
    const f = fixture([closed('fx-old', 60, { labels: ['sweep:distilled'] })], {
      provFail: ['fx-old'],
    });
    inside(f.main, f.root, () => {
      const r = f.run(['run']);
      assert.equal(r.code, 1, r.stderr);
      assert.match(r.stderr, /provenance dump failed.*fx-old/);
      // the bead survives — an incomplete archive never reaches prune
      assert.ok(readBeads(f.db).some(b => b.id === 'fx-old'));
      // and the archive, failure marker included, still reached the ref
      const prov = readdirSync(join(f.main, '.agents', 'sweep')).find(n =>
        n.endsWith('.provenance.jsonl')
      );
      assert.ok(prov);
      assert.match(
        git(['show', `refs/bro/data:.agents/sweep/${prov}`], f.main),
        /provenance dump failed/
      );
    });
  });

  test('--force overrides the gate and prunes', () => {
    const f = fixture([closed('fx-old-unharv', 60)]);
    inside(f.main, f.root, () => {
      const r = f.run(['run', '--force']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /prune:/);
      assert.equal(readBeads(f.db).length, 0);
    });
  });

  test('--no-flatten suppresses the flatten stage', () => {
    const f = fixture([closed('fx-old', 60, { labels: ['sweep:distilled'] })]);
    inside(f.main, f.root, () => {
      const r = f.run(['run', '--no-flatten']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /flatten: skipped/);
    });
  });

  test('sweep.dir outside the synced set refuses before archiving or pruning', () => {
    for (const dir of ['docs/sweep', '.agents/../docs/sweep']) {
      const f = fixture([closed('fx-old', 60, { labels: ['sweep:distilled'] })], {
        config: { sweep: { dir } },
      });
      inside(f.main, f.root, () => {
        const r = f.run(['run']);
        assert.equal(r.code, 1, `dir=${dir}: ${r.stderr}`);
        assert.match(r.stderr, /outside the synced set/);
        assert.equal(existsSync(join(f.main, 'docs')), false);
        assert.equal(readBeads(f.db).length, 1);
      });
    }
  });

  test('a symlinked .agents/sweep escaping the repo refuses and writes nothing outside', () => {
    const f = fixture([closed('fx-old', 60, { labels: ['sweep:distilled'] })]);
    inside(f.main, f.root, () => {
      const outside = join(f.root, 'outside-sweep-target');
      mkdirSync(outside, { recursive: true });
      mkdirSync(join(f.main, '.agents'), { recursive: true });
      dirLink({ target: outside, path: join(f.main, '.agents', 'sweep') });

      const r = f.run(['run']);
      assert.equal(r.code, 1, r.stderr);
      assert.match(r.stderr, /resolves outside the repository root/);
      // nothing landed outside the repo, and the bead survives — no prune
      assert.equal(readdirSync(outside).length, 0);
      assert.ok(readBeads(f.db).some(b => b.id === 'fx-old'));
    });
  });

  test('a symlinked sweep dir staying inside the repo is not confinement-refused', () => {
    const f = fixture([closed('fx-old', 60, { labels: ['sweep:distilled'] })]);
    inside(f.main, f.root, () => {
      const insideTarget = join(f.main, 'in-repo-vault');
      mkdirSync(insideTarget, { recursive: true });
      mkdirSync(join(f.main, '.agents'), { recursive: true });
      dirLink({ target: insideTarget, path: join(f.main, '.agents', 'sweep') });

      const r = f.run(['run']);
      // the confinement check passes — in-repo resolution is fine. git
      // itself cannot commit through the symlink, so the sync-verify
      // backstop refuses prune instead: nothing burns, nothing escapes.
      assert.equal(r.code, 1, r.stderr);
      assert.doesNotMatch(r.stderr, /resolves outside the repository root/);
      assert.ok(readBeads(f.db).some(b => b.id === 'fx-old'));
    });
  });

  test('nothing old enough → done without touching the archive', () => {
    const f = fixture([closed('fx-recent', 5)]);
    inside(f.main, f.root, () => {
      const r = f.run(['run']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /nothing older than 30d/);
      assert.equal(existsSync(join(f.main, '.agents')), false);
    });
  });
});
