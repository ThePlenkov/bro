/** Worktree lifecycle e2e — `bro work enter|leave|list|prune` as spawned
 *  CLI calls on real repos. The assertion target is fs + refs + exit
 *  codes: refusal paths are data-loss guardrails (a dirty or locked tree
 *  must not vanish) and spawn/cleanup symmetry is what keeps `bro work`
 *  sessions from leaking worktrees. process.exit paths can't run
 *  in-process — spawning is the only honest coverage. */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { claimsFacade, pidAlive, procStat, sessionProject } from '@broject/core';
import {
  FAKE_BEAD,
  bead,
  git,
  hostFixture,
  initRepo,
  inside,
  installFakeBd,
  installFakeHost,
  runCli,
  tmpDir,
  writeBeads,
  writeHostState,
} from './testrepo.ts';
import { claimWorktree, isNxDaemonCmd } from './work.ts';

function workFixture(): { root: string; main: string } {
  return initRepo('bro-work-e2e-');
}

const originRemote = (root: string, main: string): void => {
  git(['init', '--bare', '-q', join(root, 'origin.git')], main);
  git(['remote', 'add', 'origin', join(root, 'origin.git')], main);
  git(['push', '-q', '-u', 'origin', 'main'], main);
};

const worktreeOf = (root: string, slug: string): string => join(root, `main--${slug}`);

/** loop/* litter made by hand — the sweep treats a closed bead as the
 *  verdict record: clean trees whose bead is done get reaped, anything
 *  else keeps. */
const litter = (root: string, main: string, slug: string, commit = false): string => {
  const wt = join(root, `main--${slug}`);
  git(['worktree', 'add', '-b', `loop/${slug}`, wt], main);
  if (commit) {
    git(['commit', '-q', '--allow-empty', '-m', 'wip'], wt);
  }
  return wt;
};

/** Label-namespace litter — a worktree on a work//feat//fix//devin/
 *  branch whose tail names (or prefix-matches) a bead; the widened
 *  sweep's new candidate class (bro-imvu3). The sibling dir keeps the
 *  <main>--<tail> convention so a lost registration still reads as
 *  litter-shaped. */
const labelLitter = (root: string, main: string, branch: string): string => {
  const wt = join(root, `main--${branch.split('/').pop()}`);
  git(['worktree', 'add', '-b', branch, wt], main);
  return wt;
};

/** A detached-HEAD worktree — `at` pins the commit-ish (default HEAD). */
const detLitter = (root: string, main: string, dir: string, at?: string): string => {
  const wt = join(root, dir);
  git(['worktree', 'add', '--detach', wt, ...(at === undefined ? [] : [at])], main);
  return wt;
};

const envOf = (binDir: string, db: string) => ({
  PATH: `${binDir}:${process.env.PATH ?? ''}`,
  FAKE_BD_DB: db,
});

/** A detached node process carrying the nx-daemon argv signature —
 *  the absolute path token inside the worktree is what every /proc
 *  occupancy plane roots it on, the same shape a dead fixer's
 *  orphaned daemon leaves (bro-7dgu3). */
const fakeNxDaemon = (wt: string): number => {
  // the real daemon's argv is `node <…>/nx/dist/src/daemon/server/
  // start.js` — the script must exist or node exits instantly, and it
  // must live OUTSIDE the worktree or the untracked file would read as
  // dirty and veto the reap the test exists to prove
  const script = join(
    mkdtempSync(join(tmpdir(), 'nx-fake-')),
    'node_modules/nx/dist/src/daemon/server/start.js'
  );
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, 'setInterval(() => {}, 1e9)\n');
  const p = spawn(process.execPath, [script], {
    cwd: wt,
    detached: true,
    stdio: 'ignore',
  });
  p.unref();
  return p.pid!;
};

/** Wait until /proc shows the spawned argv — the sweep's own rooted
 *  scan reads the same plane, so the fixture must be visible first. */
const waitCmdline = (pid: number, needle: string): void => {
  // /proc is linux-only — darwin reads the same argv through `ps`
  // (NUL- vs space-separated doesn't matter for an includes probe)
  const readCmd = (): string => {
    if (process.platform === 'linux') {
      return readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    }
    return spawnSync('ps', ['-o', 'command=', '-p', String(pid)]).stdout?.toString() ?? '';
  };
  for (let i = 0; i < 60; i++) {
    try {
      if (readCmd().includes(needle)) return;
    } catch {
      // not yet exec'd
    }
    spawnSync('sleep', ['0.05']);
  }
  throw new Error(`pid ${pid} argv not visible: ${needle}`);
};

const killQuiet = (pid: number): void => {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // already gone
  }
};

describe('bro work e2e — enter', () => {
  test('enter creates a sibling worktree on work/<slug>; re-enter fails', () => {
    const { root, main } = workFixture();
    inside(main, root, () => {
      const r = runCli(['work', 'enter', 'fix-x'], { cwd: main });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /worktree ready/);
      const wt = worktreeOf(root, 'fix-x');
      assert.equal(existsSync(wt), true);
      assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], wt).trim(), 'work/fix-x');

      const again = runCli(['work', 'enter', 'fix-x'], { cwd: main });
      assert.equal(again.code, 1);
      assert.match(again.stderr, /already exists/);
    });
  });

  test('enter on a bead slug claims it — the work/task seam', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [{ ...FAKE_BEAD, id: 'fx-w', title: 'claimable' }]);
    inside(main, root, () => {
      const r = runCli(['work', 'enter', 'fx-w'], {
        cwd: main,
        env: { PATH: `${binDir}:${process.env.PATH ?? ''}`, FAKE_BD_DB: db },
      });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /claimed bead fx-w/);
      const row = bead(db, 'fx-w');
      assert.equal(row?.status, 'in_progress');
      assert.equal(row?.assignee, 'tester');
    });
  });
});

describe('bro work e2e — enter base-ahead warning (bro-9cxhp)', () => {
  test('enter warns when the base branch is ahead of its upstream', () => {
    const { root, main } = workFixture();
    inside(main, root, () => {
      // a bare origin carrying main, then one unpushed local commit
      originRemote(root, main);
      writeFileSync(join(main, 'unpushed.txt'), 'x');
      git(['add', 'unpushed.txt'], main);
      git(['commit', '-q', '-m', 'unpushed'], main);
      const r = runCli(['work', 'enter', '--base', 'main', 'fix-upstream'], { cwd: main });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stderr, /base main is 1 commit\(s\) ahead of/);
    });
  });

  test('enter stays silent when the base is even with its upstream', () => {
    const { root, main } = workFixture();
    inside(main, root, () => {
      originRemote(root, main);
      const r = runCli(['work', 'enter', 'fix-even'], { cwd: main });
      assert.equal(r.code, 0, r.stderr);
      assert.doesNotMatch(r.stderr, /ahead of/);
    });
  });
});

describe('bro work e2e — enter uses the remote default base (bro-k0kzv)', () => {
  test('a foreign current branch does not become the new worktree base', () => {
    const { root, main } = workFixture();
    inside(main, root, () => {
      originRemote(root, main);
      writeFileSync(join(main, 'foreign.txt'), 'foreign');
      git(['add', 'foreign.txt'], main);
      git(['commit', '-q', '-m', 'foreign WIP'], main);
      git(['branch', 'foreign-wip'], main);
      git(['checkout', '-q', 'foreign-wip'], main);

      const r = runCli(['work', 'enter', 'fix-origin-base'], { cwd: main });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stderr, /using origin\/main \(the default branch\)/);
      const wt = worktreeOf(root, 'fix-origin-base');
      const originMain = git(['rev-parse', 'origin/main'], main).trim();
      assert.equal(
        git(['merge-base', 'origin/main', 'work/fix-origin-base'], wt).trim(),
        originMain
      );
      assert.equal(git(['rev-parse', 'work/fix-origin-base'], wt).trim(), originMain);
    });
  });
});

describe('bro work e2e — enter clears inherited tracking (bro-48j)', () => {
  /** `git config --get` exits 1 on an unset key — only that miss is the
   *  pass condition, so the throwing git() is probed, not called; any
   *  other failure rethrows (a broken git call must not read as unset). */
  const configGet = (dir: string, key: string): string | null => {
    try {
      return git(['config', '--get', key], dir).trim();
    } catch (e) {
      if ((e as { status?: number }).status === 1) {
        return null; // rc=1 — the key is unset
      }
      throw e;
    }
  };

  /** bare-push probe — returns rc + stderr without throwing: a refused
   *  push is the expected outcome, not an error. */
  const pushProbe = (wt: string): { code: number; stderr: string } => {
    try {
      git(['push', '--dry-run'], wt);
      return { code: 0, stderr: '' };
    } catch (e) {
      const err = e as { status?: number; stderr?: string | Buffer };
      return { code: err.status ?? -1, stderr: String(err.stderr ?? '') };
    }
  };

  test('a fresh branch off a remote-tracking base tracks nothing (stock git config)', () => {
    const { root, main } = workFixture();
    inside(main, root, () => {
      originRemote(root, main);
      git(['config', 'push.default', 'upstream'], main);
      const r = runCli(['work', 'enter', '--base', 'origin/main', 'fix-track'], { cwd: main });
      assert.equal(r.code, 0, r.stderr);
      const wt = worktreeOf(root, 'fix-track');
      assert.equal(configGet(main, 'branch.work/fix-track.merge'), null);
      assert.equal(configGet(main, 'branch.work/fix-track.remote'), null);
      // the hazard, end to end: with the inherited merge target a bare
      // push walks onto origin/main; cleared, it refuses loudly
      const p = pushProbe(wt);
      assert.notEqual(p.code, 0);
      assert.match(p.stderr, /no upstream/);
    });
  });

  test('a local --base main under autoSetupMerge=inherit tracks nothing', () => {
    const { root, main } = workFixture();
    inside(main, root, () => {
      originRemote(root, main);
      git(['config', 'branch.autoSetupMerge', 'inherit'], main);
      const r = runCli(['work', 'enter', '--base', 'main', 'fix-inherit'], { cwd: main });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stderr, /cleared inherited tracking for work\/fix-inherit/);
      assert.equal(configGet(main, 'branch.work/fix-inherit.merge'), null);
      assert.equal(configGet(main, 'branch.work/fix-inherit.remote'), null);
    });
  });

  test('an existing branch checked out by name keeps its config', () => {
    const { root, main } = workFixture();
    inside(main, root, () => {
      originRemote(root, main);
      // a pre-existing branch polluted with the base's merge target —
      // enter checks it out rather than minting, and must not rewrite
      // config it does not own
      git(['branch', 'work/fix-existing', 'main'], main);
      git(['config', 'branch.work/fix-existing.merge', 'refs/heads/main'], main);
      git(['config', 'branch.work/fix-existing.remote', 'origin'], main);
      const r = runCli(['work', 'enter', 'fix-existing'], { cwd: main });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(configGet(main, 'branch.work/fix-existing.merge'), 'refs/heads/main');
      assert.equal(configGet(main, 'branch.work/fix-existing.remote'), 'origin');
    });
  });
});

describe('bro work e2e — leave', () => {
  /** Fixture with a linked worktree already entered. */
  const entered = (root: string, main: string, slug = 'fix-x'): string => {
    const r = runCli(['work', 'enter', slug], { cwd: main });
    assert.equal(r.code, 0, r.stderr);
    return worktreeOf(root, slug);
  };

  test('leave removes a clean tree and keeps the branch by default', () => {
    const { root, main } = workFixture();
    inside(main, root, () => {
      const wt = entered(root, main);
      const r = runCli(['work', 'leave', 'fix-x'], { cwd: main });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /removed worktree/);
      assert.equal(existsSync(wt), false);
      assert.equal(git(['branch', '--list', 'work/fix-x'], main).trim(), 'work/fix-x');
    });
  });

  test('leave --delete-branch retires the merged branch', () => {
    const { root, main } = workFixture();
    inside(main, root, () => {
      entered(root, main);
      const r = runCli(['work', 'leave', 'fix-x', '--delete-branch'], { cwd: main });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /deleted branch work\/fix-x/);
      assert.equal(git(['branch', '--list', 'work/fix-x'], main).trim(), '');
    });
  });

  test('leave refuses a dirty tree; --force removes it', () => {
    const { root, main } = workFixture();
    inside(main, root, () => {
      const wt = entered(root, main);
      writeFileSync(join(wt, 'dirty.txt'), 'uncommitted\n');
      const refused = runCli(['work', 'leave', 'fix-x'], { cwd: main });
      assert.equal(refused.code, 1);
      assert.match(refused.stderr, /uncommitted changes/);
      assert.equal(existsSync(wt), true);
      const forced = runCli(['work', 'leave', 'fix-x', '--force'], { cwd: main });
      assert.equal(forced.code, 0, forced.stderr);
      assert.equal(existsSync(wt), false);
    });
  });

  test('leave refuses the main worktree', () => {
    const { root, main } = workFixture();
    inside(main, root, () => {
      const r = runCli(['work', 'leave'], { cwd: main });
      assert.equal(r.code, 1);
      assert.match(r.stderr, /refusing to remove the main worktree/);
    });
  });

  test('leave refuses a locked worktree — unlock is explicit human intent', () => {
    const { root, main } = workFixture();
    inside(main, root, () => {
      const wt = entered(root, main);
      git(['worktree', 'lock', wt], main);
      const r = runCli(['work', 'leave', 'fix-x', '--force'], { cwd: main });
      assert.equal(r.code, 1);
      assert.match(r.stderr, /is locked/);
      assert.equal(existsSync(wt), true);
    });
  });

  test('leave from inside the worktree removes it and says where to go', () => {
    const { root, main } = workFixture();
    inside(main, root, () => {
      const wt = entered(root, main);
      const r = runCli(['work', 'leave'], { cwd: wt });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /this directory is gone/);
      assert.equal(existsSync(wt), false);
    });
  });
});

describe('bro work e2e — list + prune', () => {
  test('list reports main + linked with dirty state', () => {
    const { root, main } = workFixture();
    inside(main, root, () => {
      const wt = worktreeOf(root, 'fix-x');
      assert.equal(runCli(['work', 'enter', 'fix-x'], { cwd: main }).code, 0);
      writeFileSync(join(wt, 'dirty.txt'), 'x\n');
      const r = runCli(['work', 'list'], { cwd: main });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, new RegExp(`main\\s+${main.replaceAll('/', '\\/')}`));
      assert.match(r.stdout, /linked\s+\S*main--fix-x\s+work\/fix-x\s+dirty\(1\)/);
    });
  });

  test('prune drops the admin entry for a worktree deleted by hand', () => {
    const { root, main } = workFixture();
    inside(main, root, () => {
      const wt = worktreeOf(root, 'fix-x');
      assert.equal(runCli(['work', 'enter', 'fix-x'], { cwd: main }).code, 0);
      rmSync(wt, { recursive: true, force: true }); // out-of-band delete
      const r = runCli(['work', 'prune'], { cwd: main });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /pruned 1 stale entr/);
      // and the second prune finds nothing stale
      const again = runCli(['work', 'prune'], { cwd: main });
      assert.match(again.stdout, /nothing stale/);
    });
  });
});

describe('bro work e2e — prune --loop', () => {
  /** fake review host wired via bro.config.json — the PR-veto/land
   *  evidence plane the sweep consults. */
  const hostFixture = (main: string) => {
    const host = installFakeHost(main);
    writeFileSync(
      join(main, 'bro.config.json'),
      JSON.stringify({ plugins: ['./fakehost.ts'], connectors: { reviews: 'fakehost' } })
    );
    return host;
  };

  test('reaps a clean closed-bead worktree and retires its branch', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [{ ...FAKE_BEAD, id: 'fx-z', status: 'closed' }]);
    inside(main, root, () => {
      const wt = litter(root, main, 'fx-z');
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /reaped .*main--fx-z \[loop\/fx-z\]/);
      assert.match(r.stdout, /deleted branch loop\/fx-z/);
      assert.equal(existsSync(wt), false);
      assert.equal(git(['branch', '--list', 'loop/fx-z'], main).trim(), '');
    });
  });

  test('a live ledger worktree claim keeps closed-bead litter — the claims rung (bro-izpyk.10)', async () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [
      { ...FAKE_BEAD, id: 'fx-claim', status: 'closed' },
    ]);
    const wt = litter(root, main, 'fx-claim');
    // pin the state home so the seeded claim and the spawned CLI read
    // the same ledger db (e2eEnv mints a fresh one per call otherwise)
    const stateHome = tmpDir('bro-e2e-claims-');
    const env = { ...envOf(binDir, db), XDG_STATE_HOME: stateHome };
    const project = sessionProject(main);
    const res = await claimsFacade({
      env: { ...process.env, XDG_STATE_HOME: stateHome },
    }).claim(
      `worktree:${wt}`,
      { host: 'devin', sid: 'sess-keeper' },
      project === undefined ? {} : { project }
    );
    assert.equal(res.ok, true, 'claim seed failed');
    const r = runCli(['work', 'prune', '--loop'], { cwd: main, env });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /kept .*fx-claim \(session sess-kee claims worktree:/);
    assert.equal(existsSync(wt), true);
  });

  test('keeps open-bead, dirty, and locked litter — with the reason named', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [
      { ...FAKE_BEAD, id: 'fx-open', title: 'still cooking' },
      { ...FAKE_BEAD, id: 'fx-dirty', status: 'closed' },
      { ...FAKE_BEAD, id: 'fx-locked', status: 'closed' },
    ]);
    inside(main, root, () => {
      const openWt = litter(root, main, 'fx-open');
      const dirtyWt = litter(root, main, 'fx-dirty');
      writeFileSync(join(dirtyWt, 'wip.txt'), 'uncommitted\n');
      const lockedWt = litter(root, main, 'fx-locked');
      git(['worktree', 'lock', lockedWt], main);
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      for (const wt of [openWt, dirtyWt, lockedWt]) {
        assert.equal(existsSync(wt), true, wt);
      }
      assert.match(r.stdout, /kept .*fx-open \(bead open\)/);
      assert.match(r.stdout, /kept .*fx-dirty \(dirty\)/);
      assert.match(r.stdout, /kept .*fx-locked \(locked/);
      // the branches survive with the trees — a kept tree's branch is
      // still checked out and must not be deleted under it
      for (const b of ['loop/fx-open', 'loop/fx-dirty', 'loop/fx-locked']) {
        // --format: bare `branch --list` marks worktree'd branches with '+ '
        assert.equal(git(['branch', '--list', b, '--format=%(refname:short)'], main).trim(), b);
      }
    });
  });

  test('retires a bare closed-bead loop branch — no worktree needed', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [{ ...FAKE_BEAD, id: 'fx-bare', status: 'closed' }]);
    inside(main, root, () => {
      git(['branch', 'loop/fx-bare'], main);
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /deleted branch loop\/fx-bare/);
      assert.equal(git(['branch', '--list', 'loop/fx-bare'], main).trim(), '');
    });
  });

  test('an open PR vetoes the reap even with the bead closed', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [{ ...FAKE_BEAD, id: 'fx-o', status: 'closed' }]);
    const host = hostFixture(main);
    inside(main, root, () => {
      const wt = litter(root, main, 'fx-o', true);
      writeHostState(host.state, {
        prs: { 'loop/fx-o': { number: 9, state: 'OPEN', headRef: 'loop/fx-o' } },
      });
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /kept .*fx-o \(open PR — unmerged\)/);
      assert.equal(existsSync(wt), true);
      assert.equal(
        git(['branch', '--list', 'loop/fx-o', '--format=%(refname:short)'], main).trim(),
        'loop/fx-o'
      );
    });
  });

  test('a merged PR pins the branch delete past a squash-blind tip', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [{ ...FAKE_BEAD, id: 'fx-m', status: 'closed' }]);
    const host = hostFixture(main);
    inside(main, root, () => {
      const wt = litter(root, main, 'fx-m', true);
      // the squash-merge shape: the branch tip is nowhere in main's
      // history, so `branch -d` would refuse — only the host's merged
      // head can prove the landing
      const tip = git(['rev-parse', 'loop/fx-m'], main).trim();
      writeHostState(host.state, {
        prs: { 'loop/fx-m': { number: 9, state: 'MERGED', headSha: tip, headRef: 'loop/fx-m' } },
      });
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(existsSync(wt), false);
      assert.equal(git(['branch', '--list', 'loop/fx-m'], main).trim(), '');
    });
  });

  test('--dry-run reports the verdict and touches nothing', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [{ ...FAKE_BEAD, id: 'fx-z', status: 'closed' }]);
    inside(main, root, () => {
      const wt = litter(root, main, 'fx-z');
      const r = runCli(['work', 'prune', '--loop', '--dry-run'], {
        cwd: main,
        env: envOf(binDir, db),
      });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /would reap .*main--fx-z/);
      assert.match(r.stdout, /would delete branch loop\/fx-z/);
      assert.equal(existsSync(wt), true);
      assert.equal(
        git(['branch', '--list', 'loop/fx-z', '--format=%(refname:short)'], main).trim(),
        'loop/fx-z'
      );
    });
  });

  test('closed bead + commits never landed → tree reaps, branch keeps', () => {
    // the closed-bead verdict retires the scratch dir but git's own
    // origin/main diff check refuses the branch — 'closed' is a verdict,
    // not a landing proof; unpublished commits keep their ref
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [{ ...FAKE_BEAD, id: 'fx-u', status: 'closed' }]);
    inside(main, root, () => {
      const wt = litter(root, main, 'fx-u', true);
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /reaped .*main--fx-u \[loop\/fx-u\]/);
      assert.match(r.stdout, /kept loop\/fx-u \(unpublished commits\)/);
      assert.equal(existsSync(wt), false);
      assert.equal(
        git(['branch', '--list', 'loop/fx-u', '--format=%(refname:short)'], main).trim(),
        'loop/fx-u'
      );
    });
  });

  test('an unreadable agent registry keeps every tree — occupancy unknowable', () => {
    // readAgentRegistry deliberately throws on corruption rather than
    // report an empty world — the sweep must keep what it cannot verify
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [{ ...FAKE_BEAD, id: 'fx-r', status: 'closed' }]);
    inside(main, root, () => {
      const wt = litter(root, main, 'fx-r');
      mkdirSync(join(main, '.git', 'bro'), { recursive: true });
      writeFileSync(join(main, '.git', 'bro', 'agents.json'), '{ not json');
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /kept .*fx-r \(agent registry unreadable\)/);
      assert.equal(existsSync(wt), true);
    });
  });
});

describe('bro work e2e — prune --loop label + detached litter (bro-imvu3)', () => {
  /** fake review host wired via bro.config.json — same fixture the
   *  loop/* suite above installs (the testrepo hostFixture name is
   *  taken by the whole-fixture factory). */
  const hostFixture = (main: string) => {
    const host = installFakeHost(main);
    writeFileSync(
      join(main, 'bro.config.json'),
      JSON.stringify({ plugins: ['./fakehost.ts'], connectors: { reviews: 'fakehost' } })
    );
    return host;
  };

  test('reaps work//feat//fix//devin/ trees whose bead closed — branches retire', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [
      { ...FAKE_BEAD, id: 'fx-wt', status: 'closed' },
      { ...FAKE_BEAD, id: 'fx-ft', status: 'closed' },
      { ...FAKE_BEAD, id: 'fx-fx', status: 'closed' },
      { ...FAKE_BEAD, id: 'fx-dv', status: 'closed' },
    ]);
    inside(main, root, () => {
      const pairs = [
        ['work/fx-wt', labelLitter(root, main, 'work/fx-wt')],
        ['feat/fx-ft', labelLitter(root, main, 'feat/fx-ft')],
        ['fix/fx-fx', labelLitter(root, main, 'fix/fx-fx')],
        ['devin/fx-dv', labelLitter(root, main, 'devin/fx-dv')],
      ] as const;
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      for (const [b, wt] of pairs) {
        assert.match(
          r.stdout,
          new RegExp(`reaped .*main--${b.split('/').pop()} \\[${b.replaceAll('/', '\\/')}\\]`)
        );
        assert.match(r.stdout, new RegExp(`deleted branch ${b.replaceAll('/', '\\/')}`));
        assert.equal(existsSync(wt), false, wt);
        assert.equal(git(['branch', '--list', b, '--format=%(refname:short)'], main).trim(), '');
      }
    });
  });

  test('a label tail prefix-matches its bead — work/fx-pre-retry names fx-pre', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [{ ...FAKE_BEAD, id: 'fx-pre', status: 'closed' }]);
    inside(main, root, () => {
      const wt = labelLitter(root, main, 'work/fx-pre-retry');
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /reaped .*main--fx-pre-retry \[work\/fx-pre-retry\]/);
      assert.equal(existsSync(wt), false);
    });
  });

  test('a short label slug resolves through the store prefix — work/qq names fx-qq', () => {
    // `bro work enter <slug>` trees carry the bare slug, not the bead
    // id — the '<prefix>-<slug>' rung of the bead matcher closes the
    // gap the exact-slug read can't (fx is the fixture store's
    // issue_prefix)
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [{ ...FAKE_BEAD, id: 'fx-qq', status: 'closed' }]);
    inside(main, root, () => {
      const wt = labelLitter(root, main, 'work/qq');
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /reaped .*main--qq \[work\/qq\]/);
      assert.equal(existsSync(wt), false);
    });
  });

  test('a merged PR retires a label branch past a squash-blind tip', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [{ ...FAKE_BEAD, id: 'fx-m', status: 'closed' }]);
    const host = hostFixture(main);
    inside(main, root, () => {
      const wt = labelLitter(root, main, 'work/fx-m');
      git(['commit', '-q', '--allow-empty', '-m', 'wip'], wt);
      // the squash-merge shape: the branch tip is nowhere in main's
      // history — only the host's merged head proves the landing
      const tip = git(['rev-parse', 'work/fx-m'], main).trim();
      writeHostState(host.state, {
        prs: { 'work/fx-m': { number: 9, state: 'MERGED', headSha: tip, headRef: 'work/fx-m' } },
      });
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /reaped .*main--fx-m \[work\/fx-m\]/);
      assert.match(r.stdout, /deleted branch work\/fx-m/);
      assert.equal(existsSync(wt), false);
      assert.equal(git(['branch', '--list', 'work/fx-m'], main).trim(), '');
    });
  });

  test('a detached HEAD reaps on the <main>--<slug> sibling name', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [{ ...FAKE_BEAD, id: 'fx-det', status: 'closed' }]);
    inside(main, root, () => {
      const wt = detLitter(root, main, 'main--fx-det');
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      // no branch could be attributed — the tree reaps detached and
      // nothing branch-side is touched
      assert.match(r.stdout, /reaped .*main--fx-det \(detached\)/);
      assert.equal(existsSync(wt), false);
    });
  });

  test('a detached HEAD on a live in-tree claim is found and kept claimed', () => {
    // the claim marker names the slug for a tree whose dir breaks the
    // <main>--<slug> convention — discovery works, and the live claim
    // itself is the occupancy veto (a claimed tree is never litter)
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [
      { ...FAKE_BEAD, id: 'fx-claim1', status: 'closed' },
    ]);
    inside(main, root, () => {
      const wt = detLitter(root, main, 'stray-det');
      assert.equal(claimWorktree(wt, 'claim1'), 'stamped');
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /kept .*stray-det \(claimed\)/);
      assert.equal(existsSync(wt), true);
    });
  });

  test('a detached HEAD attributes its single eligible branch tip', () => {
    // exactly one candidate-eligible branch sits on the detached HEAD —
    // it names the tree: PR evidence and branch retire ride it, so the
    // reaped line shows the branch, not '(detached)'
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [{ ...FAKE_BEAD, id: 'fx-tip', status: 'closed' }]);
    inside(main, root, () => {
      git(['branch', 'work/fx-tip'], main);
      const wt = detLitter(root, main, 'main--tipdet', 'work/fx-tip');
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /reaped .*main--tipdet \[work\/fx-tip\]/);
      // the tip is main's own tip — git's merged check retires it
      assert.match(r.stdout, /deleted branch work\/fx-tip/);
      assert.equal(existsSync(wt), false);
      assert.equal(git(['branch', '--list', 'work/fx-tip'], main).trim(), '');
    });
  });

  test('an ambiguous label tail keeps — two bead owners means unverifiable', () => {
    // work/fx-amb-x-desc prefix-matches BOTH fx-amb and fx-amb-x —
    // beadForHead's ambiguity rule answers nothing and the tree keeps
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [
      { ...FAKE_BEAD, id: 'fx-amb', status: 'closed' },
      { ...FAKE_BEAD, id: 'fx-amb-x', status: 'closed' },
    ]);
    inside(main, root, () => {
      const wt = labelLitter(root, main, 'work/fx-amb-x-desc');
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /kept .*main--fx-amb-x-desc \(no bead — unverifiable\)/);
      assert.equal(existsSync(wt), true);
    });
  });

  test('an exact-tail bead hit still loses to ambiguity — work/fx-exact-x keeps', () => {
    // work/fx-exact-x names bead fx-exact-x exactly, but the shorter
    // bead fx-exact also prefix-matches the tail — beadForHead's
    // two-owner rule must win over the tidy-name shortcut, or the
    // closed bead would reap a tree the open one may own. The open
    // bead's own tidy-name tree keeps beside it under 'bead open' —
    // ambiguity blanks the attribution, it does not blanket the sweep.
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [
      { ...FAKE_BEAD, id: 'fx-exact', status: 'open' },
      { ...FAKE_BEAD, id: 'fx-exact-x', status: 'closed' },
    ]);
    inside(main, root, () => {
      const wt = labelLitter(root, main, 'work/fx-exact-x');
      const openWt = labelLitter(root, main, 'work/fx-exact');
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /kept .*main--fx-exact-x \(no bead — unverifiable\)/);
      assert.match(r.stdout, /kept .*main--fx-exact \(bead open\)/);
      assert.equal(existsSync(wt), true);
      assert.equal(existsSync(openWt), true);
    });
  });

  test('a detached HEAD whose tip no ref reaches keeps — closed bead is not land proof', () => {
    // the commit made inside the detached tree sits past every ref —
    // removing the worktree would orphan it (gc fodder), so the sweep
    // keeps even though the bead closed
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [
      { ...FAKE_BEAD, id: 'fx-orphan', status: 'closed' },
    ]);
    inside(main, root, () => {
      const wt = detLitter(root, main, 'main--fx-orphan');
      git(['commit', '-q', '--allow-empty', '-m', 'unlanded'], wt);
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /kept .*main--fx-orphan \(detached HEAD unreachable/);
      assert.equal(existsSync(wt), true);
    });
  });

  test('a nested-slash label branch is not litter-shaped — skipped, never a forever-keep', () => {
    // work/fx-nest/ed's tail carries a second '/' — no bead slug can
    // hold one, so the candidate filter drops it before the verdicts
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, []);
    inside(main, root, () => {
      const wt = join(root, 'main--nested');
      git(['worktree', 'add', '-b', 'work/fx-nest/ed', wt], main);
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stdout.includes('main--nested'), false);
      assert.equal(existsSync(wt), true);
    });
  });

  test('label trees fail the same guards — open bead, dirty, locked, live process, open PR, no bead', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [
      { ...FAKE_BEAD, id: 'fx-open', title: 'still cooking' },
      { ...FAKE_BEAD, id: 'fx-dirty', status: 'closed' },
      { ...FAKE_BEAD, id: 'fx-lock', status: 'closed' },
      { ...FAKE_BEAD, id: 'fx-proc', status: 'closed' },
      { ...FAKE_BEAD, id: 'fx-pr', status: 'closed' },
    ]);
    const host = hostFixture(main);
    inside(main, root, () => {
      const openWt = labelLitter(root, main, 'devin/fx-open');
      const dirtyWt = labelLitter(root, main, 'feat/fx-dirty');
      writeFileSync(join(dirtyWt, 'wip.txt'), 'uncommitted\n');
      const lockWt = labelLitter(root, main, 'feat/fx-lock');
      git(['worktree', 'lock', lockWt], main);
      const procWt = labelLitter(root, main, 'fix/fx-proc');
      const sleeper = spawn('sleep', ['300'], { cwd: procWt, detached: true, stdio: 'ignore' });
      sleeper.unref();
      const prWt = labelLitter(root, main, 'work/fx-pr');
      const noneWt = labelLitter(root, main, 'fix/fx-none');
      writeHostState(host.state, {
        prs: { 'work/fx-pr': { number: 9, state: 'OPEN', headRef: 'work/fx-pr' } },
      });
      try {
        const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
        assert.equal(r.code, 0, r.stderr);
        for (const wt of [openWt, dirtyWt, lockWt, procWt, prWt, noneWt]) {
          assert.equal(existsSync(wt), true, wt);
        }
        assert.match(r.stdout, /kept .*main--fx-open \(bead open\)/);
        assert.match(r.stdout, /kept .*main--fx-dirty \(dirty\)/);
        assert.match(r.stdout, /kept .*main--fx-lock \(locked/);
        assert.match(r.stderr, /hosts live process/);
        assert.match(r.stdout, /kept .*main--fx-pr \(open PR — unmerged\)/);
        assert.match(r.stdout, /kept .*main--fx-none \(no bead — unverifiable\)/);
      } finally {
        try {
          if (sleeper.pid !== undefined) {
            process.kill(sleeper.pid, 'SIGKILL');
          }
        } catch {
          // already gone
        }
      }
    });
  });
});

describe('bro work e2e — prune --loop dead-worker claims (bro-ho09d)', () => {
  /** a pid that was real and is now gone — a worker's corpse. */
  const deadPid = (): number => spawnSync('sh', ['-c', 'exit 0']).pid ?? 0;
  const writeRun = (main: string, slug: string, rec: Record<string, unknown>): void => {
    const dir = join(main, '.git', 'bro', 'loop');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${slug}.json`), `${JSON.stringify(rec)}\n`);
  };
  /** The run record a worker leaves — `over` carries the one varying
   *  leg (a live pid, a recycled pidStart). */
  const runRec = (
    slug: string,
    wt: string,
    over: Record<string, unknown> = {}
  ): Record<string, unknown> => ({
    beadId: slug,
    slug,
    pid: deadPid(),
    startedAt: new Date().toISOString(),
    worktree: wt,
    log: '',
    ...over,
  });
  const writeRegistry = (main: string, entries: Record<string, unknown>): void => {
    mkdirSync(join(main, '.git', 'bro'), { recursive: true });
    writeFileSync(join(main, '.git', 'bro', 'agents.json'), JSON.stringify(entries));
  };

  test('in_progress under a dead worker releases the claim and parks the tree', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [
      { ...FAKE_BEAD, id: 'fx-dead', status: 'in_progress', assignee: 'gone' },
    ]);
    inside(main, root, () => {
      const wt = litter(root, main, 'fx-dead');
      writeRun(main, 'fx-dead', runRec('fx-dead', wt));
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /released claim fx-dead/);
      assert.match(r.stdout, /kept .*fx-dead \(bead open\)/);
      assert.equal(bead(db, 'fx-dead')?.status, 'open');
      assert.match(String(bead(db, 'fx-dead')?.notes), /released orphaned claim/);
      // the released bead's tree is resume cache — kept under the cap,
      // branch survives either way
      assert.equal(existsSync(wt), true);
    });
  });

  test('in_progress with a live loop worker keeps the claim and tree', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [
      { ...FAKE_BEAD, id: 'fx-live', status: 'in_progress', assignee: 'me' },
    ]);
    inside(main, root, () => {
      const wt = litter(root, main, 'fx-live');
      writeRun(
        main,
        'fx-live',
        // this very test process is a live pid for the spawned CLI's
        // whole lifetime — the record reads 'running'
        runRec('fx-live', wt, { pid: process.pid })
      );
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /kept .*fx-live \(bead in_progress — loop worker pid \d+ live\)/);
      assert.equal(bead(db, 'fx-live')?.status, 'in_progress');
      assert.equal(existsSync(wt), true);
    });
  });

  test('a live registry agent keeps the claim — the respawn case', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [
      { ...FAKE_BEAD, id: 'fx-reg', status: 'in_progress', assignee: 'drive' },
    ]);
    inside(main, root, () => {
      litter(root, main, 'fx-reg');
      writeRegistry(main, {
        'fx-reg': {
          agentId: 'a-live',
          backend: 'native',
          pid: process.pid,
          spawnedAt: new Date().toISOString(),
        },
      });
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /kept .*fx-reg \(bead in_progress — agent a-live live\)/);
      assert.equal(bead(db, 'fx-reg')?.status, 'in_progress');
    });
  });

  test('a reused pid with a foreign start time still releases', () => {
    // pidAlive's pid+start identity — the pid is alive (this test
    // process) but the recorded starttime is not ours: it proves the
    // recorded worker is gone and the pid was recycled
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [
      { ...FAKE_BEAD, id: 'fx-reuse', status: 'in_progress', assignee: 'gone' },
    ]);
    inside(main, root, () => {
      const wt = litter(root, main, 'fx-reuse');
      writeRun(main, 'fx-reuse', runRec('fx-reuse', wt, { pid: process.pid, pidStart: '1' }));
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /released claim fx-reuse/);
      assert.equal(bead(db, 'fx-reuse')?.status, 'open');
    });
  });

  test('a live session marker keeps the claim', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [
      { ...FAKE_BEAD, id: 'fx-sess', status: 'in_progress', assignee: 'me' },
    ]);
    inside(main, root, () => {
      litter(root, main, 'fx-sess');
      const hooks = join(main, '.git', 'bro', 'hooks');
      mkdirSync(hooks, { recursive: true });
      // `<millis> <owner-pid> <start>` + detail lines — the owner pair
      // makes the marker live while this test process lives
      const start = procStat(process.pid)?.start ?? '';
      writeFileSync(join(hooks, 's-1.task'), `${Date.now()} ${process.pid} ${start}\nfx-sess\n`);
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /kept .*fx-sess \(bead in_progress — session armed fx-sess\)/);
      assert.equal(bead(db, 'fx-sess')?.status, 'in_progress');
    });
  });

  test('dead run record with no litter still releases the claim', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [
      { ...FAKE_BEAD, id: 'fx-gone', status: 'in_progress', assignee: 'gone' },
    ]);
    inside(main, root, () => {
      writeRun(main, 'fx-gone', runRec('fx-gone', join(root, 'main--fx-gone')));
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /released claim fx-gone/);
      assert.equal(bead(db, 'fx-gone')?.status, 'open');
    });
  });

  test('dry-run reports the release without touching the claim', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [
      { ...FAKE_BEAD, id: 'fx-dry', status: 'in_progress', assignee: 'gone' },
    ]);
    inside(main, root, () => {
      litter(root, main, 'fx-dry');
      writeRun(main, 'fx-dry', runRec('fx-dry', join(root, 'main--fx-dry')));
      const r = runCli(['work', 'prune', '--loop', '--dry-run'], {
        cwd: main,
        env: envOf(binDir, db),
      });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /would release claim fx-dry/);
      assert.equal(bead(db, 'fx-dry')?.status, 'in_progress');
      assert.equal(existsSync(join(root, 'main--fx-dry')), true);
    });
  });
});

describe('bro work e2e — prune --loop parked pool (bro-ho09d)', () => {
  /** Back-date a parked tree — dir mtime plus the gitdir activity files
   *  the idle clock reads. */
  const ageTree = (main: string, wt: string, days: number): void => {
    const t = new Date(Date.now() - days * 86_400_000);
    const gd = join(main, '.git', 'worktrees', basename(wt));
    for (const p of [wt, gd, join(gd, 'index'), join(gd, 'HEAD'), join(gd, 'logs', 'HEAD')]) {
      try {
        utimesSync(p, t, t);
      } catch {
        // a file that doesn't exist (e.g. no index) doesn't age
      }
    }
  };

  test('parkedKeep caps the resume cache — newest survive, extras reap', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [
      { ...FAKE_BEAD, id: 'fx-a' },
      { ...FAKE_BEAD, id: 'fx-b' },
      { ...FAKE_BEAD, id: 'fx-c' },
    ]);
    inside(main, root, () => {
      // TTL off — the cap alone must order this test's verdicts
      writeFileSync(
        join(main, 'bro.config.json'),
        JSON.stringify({ loop: { parkedKeep: 1, parkedTtlDays: 0 } })
      );
      const old = litter(root, main, 'fx-a');
      const mid = litter(root, main, 'fx-b');
      const fresh = litter(root, main, 'fx-c');
      ageTree(main, old, 30);
      ageTree(main, mid, 10);
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /kept .*fx-c \(bead open\)/);
      assert.match(r.stdout, /reaped .*fx-a .*over cap 1/);
      assert.match(r.stdout, /reaped .*fx-b .*over cap 1/);
      assert.equal(existsSync(old), false);
      assert.equal(existsSync(mid), false);
      assert.equal(existsSync(fresh), true);
    });
  });

  test('parkedTtlDays reaps stale trees regardless of the cap', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [
      { ...FAKE_BEAD, id: 'fx-old' },
      { ...FAKE_BEAD, id: 'fx-new' },
    ]);
    inside(main, root, () => {
      writeFileSync(join(main, 'bro.config.json'), JSON.stringify({ loop: { parkedTtlDays: 7 } }));
      const old = litter(root, main, 'fx-old');
      const fresh = litter(root, main, 'fx-new');
      ageTree(main, old, 30);
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /reaped .*fx-old .*idle past TTL/);
      assert.match(r.stdout, /kept .*fx-new \(bead open\)/);
      assert.equal(existsSync(old), false);
      assert.equal(existsSync(fresh), true);
    });
  });

  test('a dirty parked tree keeps its data and spends no pool slot', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [
      { ...FAKE_BEAD, id: 'fx-dirty' },
      { ...FAKE_BEAD, id: 'fx-p1' },
      { ...FAKE_BEAD, id: 'fx-p2' },
    ]);
    inside(main, root, () => {
      writeFileSync(
        join(main, 'bro.config.json'),
        JSON.stringify({ loop: { parkedKeep: 1, parkedTtlDays: 0 } })
      );
      const dirty = litter(root, main, 'fx-dirty');
      writeFileSync(join(dirty, 'wip.txt'), 'uncommitted\n');
      const p1 = litter(root, main, 'fx-p1');
      const p2 = litter(root, main, 'fx-p2');
      // the dirty tree is the OLDEST — it must not consume the one
      // pool slot, only the two clean parked trees compete for it
      ageTree(main, dirty, 30);
      ageTree(main, p1, 20);
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /kept .*fx-dirty \(dirty\)/);
      assert.match(r.stdout, /kept .*fx-p2 \(bead open\)/);
      assert.match(r.stdout, /reaped .*fx-p1 .*over cap 1/);
      assert.equal(existsSync(dirty), true);
      assert.equal(existsSync(p1), false);
      assert.equal(existsSync(p2), true);
    });
  });
});

describe('bro work e2e — prune --loop ghost dirs (bro-ho09d)', () => {
  /** Delete the worktree's admin entry, leaving the dir + .git file —
   *  the registered-dir-gone ghost shape (bro-oam4). */
  const unRegister = (main: string, wt: string): void => {
    rmSync(join(main, '.git', 'worktrees', basename(wt)), { recursive: true, force: true });
  };

  test('a ghost with a live branch re-registers and joins the verdicts', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [{ ...FAKE_BEAD, id: 'fx-g', status: 'closed' }]);
    inside(main, root, () => {
      const wt = join(root, 'main--fx-g');
      git(['worktree', 'add', '-b', 'loop/fx-g', wt], main);
      unRegister(main, wt);
      const listed = git(['worktree', 'list', '--porcelain'], main);
      assert.equal(listed.includes('main--fx-g'), false);
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /re-registered .*main--fx-g \[loop\/fx-g\]/);
      // closed bead + clean → the recovered ghost reaps through the
      // normal verdicts
      assert.match(r.stdout, /reaped .*main--fx-g \[loop\/fx-g\]/);
      assert.equal(existsSync(wt), false);
    });
  });

  test('an open-bead ghost re-registers and parks — nothing is lost', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [{ ...FAKE_BEAD, id: 'fx-go' }]);
    inside(main, root, () => {
      const wt = join(root, 'main--fx-go');
      git(['worktree', 'add', '-b', 'loop/fx-go', wt], main);
      git(['commit', '-q', '--allow-empty', '-m', 'wip'], wt);
      unRegister(main, wt);
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /re-registered .*main--fx-go \[loop\/fx-go\]/);
      assert.match(r.stdout, /kept .*fx-go \(bead open\)/);
      assert.equal(existsSync(wt), true);
      assert.equal(git(['worktree', 'list', '--porcelain'], main).includes('main--fx-go'), true);
    });
  });

  test('a ghost whose slug fits two namespaces keeps — binding would be a guess', () => {
    // main--fx-gh could have been loop/fx-gh's or work/fx-gh's
    // checkout — the dir name carries the slug, not the namespace, so
    // recovery refuses rather than hand the tree the wrong evidence
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [{ ...FAKE_BEAD, id: 'fx-gh', status: 'closed' }]);
    inside(main, root, () => {
      const wt = join(root, 'main--fx-gh');
      git(['worktree', 'add', '-b', 'loop/fx-gh', wt], main);
      unRegister(main, wt);
      git(['branch', 'work/fx-gh'], main);
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /kept .*main--fx-gh \(ghost — ambiguous branch binding/);
      assert.equal(existsSync(wt), true);
      assert.equal(git(['worktree', 'list', '--porcelain'], main).includes('main--fx-gh'), false);
    });
  });

  test('a ghost with no matching branch is kept and reported', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, []);
    inside(main, root, () => {
      const wt = join(root, 'main--fx-nobranch');
      git(['worktree', 'add', '-b', 'loop/fx-nobranch', wt], main);
      unRegister(main, wt);
      git(['branch', '-D', 'loop/fx-nobranch'], main);
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /kept .*main--fx-nobranch \(ghost — no branch to bind\)/);
      assert.equal(existsSync(wt), true);
    });
  });

  test('a dir with no .git keeps; an empty one reaps', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, []);
    inside(main, root, () => {
      const stray = join(root, 'main--stray');
      mkdirSync(join(stray, 'src'), { recursive: true });
      writeFileSync(join(stray, 'src', 'x.ts'), 'x\n');
      const empty = join(root, 'main--empty');
      mkdirSync(empty);
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /kept .*main--stray \(ghost — no \.git/);
      assert.match(r.stdout, /reaped .*main--empty \(empty ghost dir\)/);
      assert.equal(existsSync(stray), true);
      assert.equal(existsSync(empty), false);
    });
  });

  test('a foreign clone sibling is never touched', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, []);
    inside(main, root, () => {
      const clone = join(root, 'main--foreign');
      mkdirSync(join(clone, '.git'), { recursive: true });
      writeFileSync(join(clone, 'README'), 'x\n');
      const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /kept .*main--foreign \(ghost — separate clone\)/);
      assert.equal(existsSync(join(clone, '.git')), true);
    });
  });
});

describe('bro work e2e — prune --loop stale nx daemons (bro-7dgu3)', () => {
  test('isNxDaemonCmd — the script position is the daemon shape, not argv data', () => {
    const script = '/wt/node_modules/nx/dist/src/daemon/server/start.js';
    assert.equal(isNxDaemonCmd(`node ${script}`), true);
    assert.equal(isNxDaemonCmd(`/usr/bin/node --max-old-space-size=4096 ${script}`), true);
    // the path riding as DATA in a foreign argv must never be signalled
    assert.equal(isNxDaemonCmd(`vim ${script}`), false);
    assert.equal(isNxDaemonCmd(`node -e "require('x')" ${script}`), false);
    assert.equal(isNxDaemonCmd('sleep 300'), false);
    assert.equal(isNxDaemonCmd(''), false);
  });

  test('a tree pinned only by nx daemons reaps after they are killed', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [{ ...FAKE_BEAD, id: 'fx-nx', status: 'closed' }]);
    inside(main, root, () => {
      const wt = litter(root, main, 'fx-nx');
      const pid = fakeNxDaemon(wt);
      try {
        waitCmdline(pid, 'nx/dist/src/daemon');
        const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
        assert.equal(r.code, 0, r.stderr);
        assert.match(r.stdout, /killed nx daemon pid \d+ \(.*main--fx-nx\)/);
        assert.match(r.stdout, /reaped .*main--fx-nx \[loop\/fx-nx\]/);
        assert.equal(existsSync(wt), false);
        assert.equal(pidAlive(pid), false);
      } finally {
        killQuiet(pid);
      }
    });
  });

  test('a non-daemon co-occupant keeps the daemons and the tree', () => {
    // the kill step is bounded to trees where EVERY rooted process is
    // daemon-shaped — one foreign process keeps hands off the whole
    // tree, including the daemons themselves
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [{ ...FAKE_BEAD, id: 'fx-mix', status: 'closed' }]);
    inside(main, root, () => {
      const wt = litter(root, main, 'fx-mix');
      const dpid = fakeNxDaemon(wt);
      const other = spawn('sleep', ['300'], { cwd: wt, detached: true, stdio: 'ignore' });
      other.unref();
      const opid = other.pid!;
      try {
        waitCmdline(dpid, 'nx/dist/src/daemon');
        const r = runCli(['work', 'prune', '--loop'], { cwd: main, env: envOf(binDir, db) });
        assert.equal(r.code, 0, r.stderr);
        assert.doesNotMatch(r.stdout, /killed nx daemon/);
        assert.match(r.stderr, /hosts live process/);
        assert.equal(existsSync(wt), true);
        assert.equal(pidAlive(dpid), true);
      } finally {
        killQuiet(dpid);
        killQuiet(opid);
      }
    });
  });

  test('dry-run reports the would-kill and signals nothing', () => {
    const { root, main } = workFixture();
    const { binDir, db } = installFakeBd(root, [
      { ...FAKE_BEAD, id: 'fx-drynx', status: 'closed' },
    ]);
    inside(main, root, () => {
      const wt = litter(root, main, 'fx-drynx');
      const pid = fakeNxDaemon(wt);
      try {
        waitCmdline(pid, 'nx/dist/src/daemon');
        const r = runCli(['work', 'prune', '--loop', '--dry-run'], {
          cwd: main,
          env: envOf(binDir, db),
        });
        assert.equal(r.code, 0, r.stderr);
        assert.match(r.stdout, /would kill nx daemon pid \d+ \(.*main--fx-drynx\)/);
        assert.match(r.stdout, /would reap .*main--fx-drynx/);
        assert.equal(pidAlive(pid), true);
        assert.equal(existsSync(wt), true);
      } finally {
        killQuiet(pid);
      }
    });
  });
});

describe('bro work e2e — daemon tick litter sweep (bro-7dgu3)', () => {
  /** The daemon tick — `bro drive` (one pass, the supervisor's tick
   *  shape) runs the same reapLoopLitter the loop closeout and
   *  `work prune --loop` run, so merges landing without a cleanup
   *  caller (auto-merge, UI) stop stranding their worktrees. */

  test('a drive pass reaps closed-bead litter the merge stranded', () => {
    const f = hostFixture('bro-drivelitter-e2e-');
    writeBeads(f.db, [{ ...FAKE_BEAD, id: 'fx-tick', status: 'closed' }]);
    inside(f.main, f.root, () => {
      const wt = litter(f.root, f.main, 'fx-tick');
      const r = f.run(['drive', '--once']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /drive litter: reaped .*main--fx-tick \[loop\/fx-tick\]/);
      assert.match(r.stdout, /drive litter: deleted branch loop\/fx-tick/);
      assert.equal(existsSync(wt), false);
      assert.equal(git(['branch', '--list', 'loop/fx-tick'], f.main).trim(), '');
    });
  });

  test('a drive pass keeps unpublished commits after reaping their tree', () => {
    const f = hostFixture('bro-drivelitter-e2e-');
    writeBeads(f.db, [{ ...FAKE_BEAD, id: 'fx-unpublished', status: 'closed' }]);
    inside(f.main, f.root, () => {
      const wt = litter(f.root, f.main, 'fx-unpublished', true);
      const r = f.run(['drive', '--once']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /drive litter: reaped .*main--fx-unpublished/);
      assert.match(r.stdout, /drive litter: kept loop\/fx-unpublished \(unpublished commits\)/);
      assert.equal(existsSync(wt), false);
      assert.equal(
        git(
          ['branch', '--list', 'loop/fx-unpublished', '--format=%(refname:short)'],
          f.main
        ).trim(),
        'loop/fx-unpublished'
      );
    });
  });

  test('the same pass kills the orphaned nx daemon pinning a done tree', () => {
    const f = hostFixture('bro-drivelitter-e2e-');
    writeBeads(f.db, [{ ...FAKE_BEAD, id: 'fx-ticknx', status: 'closed' }]);
    inside(f.main, f.root, () => {
      const wt = litter(f.root, f.main, 'fx-ticknx');
      const pid = fakeNxDaemon(wt);
      try {
        waitCmdline(pid, 'nx/dist/src/daemon');
        const r = f.run(['drive', '--once']);
        assert.equal(r.code, 0, r.stderr);
        assert.match(r.stdout, /drive litter: killed nx daemon pid \d+ \(.*main--fx-ticknx\)/);
        assert.match(r.stdout, /drive litter: reaped .*main--fx-ticknx/);
        assert.equal(existsSync(wt), false);
        assert.equal(pidAlive(pid), false);
      } finally {
        killQuiet(pid);
      }
    });
  });

  test('the sweep context is the loop closeout context — parkedKeep caps the pool', () => {
    // the tick reads loop.parkedKeep/parkedTtlDays from config, the same
    // bounds `work prune --loop` and the closeout read
    const f = hostFixture('bro-drivelitter-e2e-');
    writeBeads(f.db, [
      { ...FAKE_BEAD, id: 'fx-p1' },
      { ...FAKE_BEAD, id: 'fx-p2' },
    ]);
    inside(f.main, f.root, () => {
      const cfg = JSON.parse(readFileSync(join(f.main, 'bro.config.json'), 'utf8'));
      cfg.loop = { parkedKeep: 1, parkedTtlDays: 0 };
      writeFileSync(join(f.main, 'bro.config.json'), JSON.stringify(cfg));
      const p1 = litter(f.root, f.main, 'fx-p1');
      const p2 = litter(f.root, f.main, 'fx-p2');
      // back-date p1 so the cap ordering doesn't ride same-mtime chance —
      // same aging the parked-pool tests use (dir + gitdir activity files)
      const t = new Date(Date.now() - 2 * 86_400_000);
      const gd = join(f.main, '.git', 'worktrees', basename(p1));
      for (const p of [p1, gd, join(gd, 'index'), join(gd, 'HEAD'), join(gd, 'logs', 'HEAD')]) {
        try {
          utimesSync(p, t, t);
        } catch {
          // a file that doesn't exist doesn't age
        }
      }
      const r = f.run(['drive', '--once']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /drive litter: reaped .*fx-p1 .*over cap 1/);
      assert.equal(existsSync(p1), false);
      assert.equal(existsSync(p2), true);
    });
  });

  test('drive.litterSweepSec: 0 leaves the sweep off', () => {
    const f = hostFixture('bro-drivelitter-e2e-');
    writeBeads(f.db, [{ ...FAKE_BEAD, id: 'fx-off', status: 'closed' }]);
    inside(f.main, f.root, () => {
      const cfg = JSON.parse(readFileSync(join(f.main, 'bro.config.json'), 'utf8'));
      cfg.drive = { litterSweepSec: 0 };
      writeFileSync(join(f.main, 'bro.config.json'), JSON.stringify(cfg));
      const wt = litter(f.root, f.main, 'fx-off');
      const r = f.run(['drive', '--once']);
      assert.equal(r.code, 0, r.stderr);
      assert.doesNotMatch(r.stdout, /drive litter: reaped/);
      assert.equal(existsSync(wt), true);
    });
  });
});
