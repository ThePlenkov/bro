import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GIT_SYNC_PROBE_TIMEOUT_MS,
  procStat,
  stackSection,
  type ConnectorCtx,
} from '@broject/core';
import { git, initRepo, inside, installFakeBd } from './testrepo.ts';
import {
  claimWorktree,
  finishWorktreeEnter,
  hasSubmodules,
  isLinkedGitDir,
  parseWorktreePorcelain,
  removeMergedWorktree,
  resolveEnterBase,
  runWorkCommand,
  unquoteGitPath,
  workConnector,
  worktreePathFor,
} from './work.ts';

const PORCELAIN = `worktree /repo/main
HEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
branch refs/heads/main

worktree /repo/main--fix
HEAD bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
branch refs/heads/work/fix

worktree /repo/main--det
HEAD cccccccccccccccccccccccccccccccccccccccc
detached

worktree /repo/main--gone
HEAD dddddddddddddddddddddddddddddddddddddddd
branch refs/heads/work/gone
prunable gitdir file points to non-existent location
`;

// These cases exercise Linux /proc, process-group, or Darwin path semantics
// whose parity is not established on macOS (bro-0204b). Keep the Linux contract
// explicit rather than reporting a false product failure on the macOS leg.
const macosParity = { skip: process.platform !== 'linux' };

describe('parseWorktreePorcelain', () => {
  test('parses main, linked, detached and prunable entries', () => {
    const all = parseWorktreePorcelain(PORCELAIN);
    assert.equal(all.length, 4);
    assert.equal(all[0]!.path, '/repo/main');
    assert.equal(all[0]!.branch, 'main');
    assert.equal(all[1]!.branch, 'work/fix');
    assert.equal(all[2]!.detached, true);
    assert.equal(all[2]!.branch, undefined);
    assert.ok(all[3]!.prunable);
  });

  test('empty output parses to nothing', () => {
    assert.deepEqual(parseWorktreePorcelain(''), []);
    assert.deepEqual(parseWorktreePorcelain('\n'), []);
  });

  test('locked entries carry the flag and optional reason', () => {
    const text = `worktree /repo/main\nHEAD aaa\nbranch refs/heads/main\n\nworktree /repo/main--held\nHEAD bbb\nbranch refs/heads/work/held\nlocked user is debugging\n\nworktree /repo/main--held2\nHEAD ccc\nbranch refs/heads/work/held2\nlocked\n`;
    const [main, held, held2] = parseWorktreePorcelain(text);
    assert.equal(main!.locked, undefined);
    assert.equal(held!.locked, 'user is debugging');
    assert.equal(held2!.locked, '');
  });

  test('C-quoted paths are unquoted', () => {
    const text =
      'worktree "/repo/main--we\\"ird"\nHEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\ndetached\n';
    assert.equal(parseWorktreePorcelain(text)[0]!.path, '/repo/main--we"ird');
  });
});

describe('unquoteGitPath', () => {
  test('plain paths pass through; quotes unwrap escapes', () => {
    assert.equal(unquoteGitPath('/repo/x'), '/repo/x');
    assert.equal(unquoteGitPath('"/repo/a b"'), '/repo/a b');
    assert.equal(unquoteGitPath('"/repo/a\\\\b"'), '/repo/a\\b');
  });
});

describe('isLinkedGitDir', () => {
  test('linked worktrees carry a .git/worktrees/<name> shape', () => {
    assert.ok(isLinkedGitDir('/repo/main/.git/worktrees/main--fix'));
    assert.ok(!isLinkedGitDir('/repo/main/.git'));
    assert.ok(!isLinkedGitDir('/repo/main'));
  });

  test('a primary checkout living under a worktrees/ dir is not linked', () => {
    assert.ok(!isLinkedGitDir('/home/u/worktrees/repo/.git'));
  });
});

describe('worktreePathFor', () => {
  test('derives a sibling path named <repo>--<slug>', () => {
    assert.equal(worktreePathFor('/ws/bro', 'fix-x'), '/ws/bro--fix-x');
    assert.equal(worktreePathFor('/ws/bro', 'a.b-1'), '/ws/bro--a.b-1');
  });
});

describe('hasSubmodules', () => {
  test('true only when the worktree declares .gitmodules', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-work-'));
    assert.ok(!hasSubmodules(dir));
    writeFileSync(join(dir, '.gitmodules'), '[submodule "v"]\n\tpath = v\n');
    assert.ok(hasSubmodules(dir));
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('stackSection', () => {
  test('defaults to manual; auto opts in; junk warns and falls back', () => {
    assert.deepEqual(stackSection(undefined), { mode: 'manual' });
    assert.deepEqual(stackSection({}), { mode: 'manual' });
    assert.deepEqual(stackSection({ mode: 'auto' }), { mode: 'auto' });
    assert.deepEqual(stackSection({ mode: 'bogus' }), { mode: 'manual' });
  });
});

describe('resolveEnterBase', () => {
  test('explicit --base always wins', () => {
    assert.deepEqual(resolveEnterBase('origin/dev', true, true, 'work/a', 'main'), {
      base: 'origin/dev',
    });
    assert.deepEqual(resolveEnterBase('abc123', false, false, 'work/a', 'main'), {
      base: 'abc123',
    });
  });

  test('manual mode pins the main branch — no accidental stacking on HEAD', () => {
    assert.deepEqual(resolveEnterBase(undefined, false, false, 'work/a', 'origin/main'), {
      base: 'origin/main',
    });
  });

  test('auto mode bases on the current work branch, quiet on main', () => {
    assert.deepEqual(resolveEnterBase(undefined, false, true, 'work/a', 'main'), {
      base: 'work/a',
    });
    assert.deepEqual(resolveEnterBase(undefined, false, true, 'main', 'origin/main', 'main'), {
      base: 'origin/main',
    });
    assert.deepEqual(resolveEnterBase(undefined, false, true, undefined, 'origin/main', 'main'), {
      base: 'origin/main',
    });
  });

  test('explicit --stack errors on the default branch or detached', () => {
    assert.ok(resolveEnterBase(undefined, true, false, 'main', 'origin/main', 'main').err);
    assert.ok(resolveEnterBase(undefined, true, false, undefined, 'origin/main', 'main').err);
    assert.deepEqual(resolveEnterBase(undefined, true, false, 'work/a', 'main'), {
      base: 'work/a',
    });
  });

  test('a detached main still pins a base — its commit, not ambient HEAD', () => {
    assert.deepEqual(resolveEnterBase(undefined, false, false, 'work/a', 'origin/main', 'main'), {
      base: 'origin/main',
    });
    assert.deepEqual(resolveEnterBase(undefined, false, true, 'work/a', 'origin/main', 'main'), {
      base: 'work/a',
    });
  });
});

describe('claimWorktree', () => {
  test('a vanished worktree reports gone — no claim lands on a dead path', () => {
    assert.equal(claimWorktree(join(tmpdir(), 'bro-claim-gone-nope'), 'x'), 'gone');
  });

  test('a real worktree stamps its marker and reports stamped', () => {
    const { root, main } = initRepo('bro-claim-');
    const tree = join(root, 'main--w');
    git(['worktree', 'add', '-q', tree, '-b', 'work/w'], main);
    inside(main, root, () => {
      assert.equal(claimWorktree(tree, 'w'), 'stamped');
      const marker = join(main, '.git', 'worktrees', 'main--w', 'bro', 'work');
      assert.equal(readFileSync(marker, 'utf8').split('\n')[1], 'w');
    });
  });

  test('finishWorktreeEnter returns gone instead of reporting a dead path ready', () => {
    const { root, main } = initRepo('bro-gone-');
    inside(main, root, () => {
      const r = finishWorktreeEnter(
        {
          slug: 'w',
          branch: 'work/w',
          main: { path: main, head: '', bare: false, detached: false },
        },
        {
          path: join(root, 'vanished'),
          branch: 'work/w',
          branchExists: false,
          reused: false,
          stacked: false,
        }
      );
      assert.equal(r.gone, true);
    });
  });

  /** A claim.lock held by a live foreign owner — our own pid reads
   *  alive, so the lock is never stealable and the wait expires. */
  function heldClaimLock(main: string): void {
    const gd = join(main, '.git', 'worktrees', 'main--w');
    mkdirSync(join(gd, 'bro'), { recursive: true });
    writeFileSync(join(gd, 'bro', 'claim.lock'), `${process.pid}:cafe`);
  }

  const finishOpts = (main: string) => ({
    slug: 'w',
    branch: 'work/w',
    main: { path: main, head: '', bare: false, detached: false },
    claimWaitMs: 100,
  });

  const createdFor = (tree: string) => ({
    path: tree,
    branch: 'work/w',
    branchExists: false,
    reused: false,
    stacked: false,
  });

  test('a held claim lock times out — the fresh tree is retired so retry works (bro-0fiq)', () => {
    const { root, main } = initRepo('bro-claim-timeout-');
    const tree = join(root, 'main--w');
    git(['worktree', 'add', '-q', tree, '-b', 'work/w'], main);
    inside(main, root, () => {
      heldClaimLock(main);
      const r = finishWorktreeEnter(finishOpts(main), createdFor(tree));
      assert.equal(r.claimLockTimedOut, true);
      assert.equal(r.partialRemoved, true);
      assert.equal(existsSync(tree), false);
    });
  });

  test('a tree an agent moved into during the lock wait is kept (bro-0fiq)', () => {
    const { root, main } = initRepo('bro-claim-timeout-');
    const tree = join(root, 'main--w');
    git(['worktree', 'add', '-q', tree, '-b', 'work/w'], main);
    inside(main, root, () => {
      heldClaimLock(main);
      // a driver spawned a fixer here — its registry entry pins the path
      mkdirSync(join(main, '.git', 'bro'), { recursive: true });
      writeFileSync(
        join(main, '.git', 'bro', 'agents.json'),
        JSON.stringify({
          'fx-1': {
            agentId: 'native-x',
            backend: 'native',
            spawnedAt: new Date().toISOString(),
            runId: 'r1',
            worktree: tree,
          },
        })
      );
      const r = finishWorktreeEnter(finishOpts(main), createdFor(tree));
      assert.equal(r.claimLockTimedOut, true);
      assert.equal(r.partialRemoved, false);
      assert.equal(existsSync(tree), true);
    });
  });

  test('a tree a sibling enter claimed via its in-tree marker is kept', () => {
    const { root, main } = initRepo('bro-claim-timeout-');
    const tree = join(root, 'main--w');
    git(['worktree', 'add', '-q', tree, '-b', 'work/w'], main);
    inside(main, root, () => {
      heldClaimLock(main);
      // a racing enter won the stamp during our wait — sessions don't
      // write the agent registry, only the in-tree claim marker
      const gd = join(main, '.git', 'worktrees', 'main--w', 'bro');
      writeFileSync(join(gd, 'work'), `${Date.now()}\nw\n`);
      const r = finishWorktreeEnter(finishOpts(main), createdFor(tree));
      assert.equal(r.claimLockTimedOut, true);
      assert.equal(r.partialRemoved, false);
      assert.equal(existsSync(tree), true);
    });
  });
});

/** Real-repo enter: linked worktree on work/a + --stack/auto must base
 *  work/b on work/a and record the edge in <common>/bro/stack. */
describe('work enter --stack', () => {
  function fixture(): { root: string; main: string; linked: string } {
    const { root, main } = initRepo('bro-stack-');
    const linked = join(root, 'main--a');
    git(['worktree', 'add', '-q', linked, '-b', 'work/a'], main);
    git(['commit', '-qm', 'a-work', '--allow-empty'], linked);
    return { root, main, linked };
  }

  function headOf(root: string, ref: string): string {
    return git(['rev-parse', ref], root).trim();
  }

  test('--stack bases the new branch on the current worktree branch', () => {
    const { root, main, linked } = fixture();
    inside(linked, root, () => {
      runWorkCommand(['enter', 'b', '--stack']);
      // work/b points at work/a's tip, not at main
      assert.equal(headOf(main, 'work/b'), headOf(main, 'work/a'));
      const edge = join(main, '.git', 'bro', 'stack', encodeURIComponent('work/b'));
      assert.equal(readFileSync(edge, 'utf8').trim(), 'work/a');
    });
  });

  test('manual mode (default) pins main — no accidental stack on HEAD', () => {
    const { root, main, linked } = fixture();
    inside(linked, root, () => {
      runWorkCommand(['enter', 'b']);
      assert.equal(headOf(main, 'work/b'), headOf(main, 'main'));
    });
  });

  test('stack.mode=auto stacks without the flag', () => {
    const { root, main, linked } = fixture();
    writeFileSync(join(main, 'bro.config.json'), JSON.stringify({ stack: { mode: 'auto' } }));
    inside(linked, root, () => {
      runWorkCommand(['enter', 'b']);
      assert.equal(headOf(main, 'work/b'), headOf(main, 'work/a'));
    });
  });

  test('enter stamps the in-worktree claim marker the driver reads (bro-pywx)', () => {
    const { root, main, linked } = fixture();
    inside(linked, root, () => {
      runWorkCommand(['enter', 'b']);
      const marker = join(main, '.git', 'worktrees', 'main--b', 'bro', 'work');
      assert.equal(readFileSync(marker, 'utf8').split('\n')[1], 'b');
    });
  });

  test('an existing branch is checked out — the resolved default base must not block it', () => {
    const { root, main, linked } = fixture();
    git(['branch', 'work/b'], main);
    inside(linked, root, () => {
      runWorkCommand(['enter', 'b']);
      const tree = join(root, 'main--b');
      assert.ok(readFileSync(join(tree, '.git'), 'utf8').startsWith('gitdir:'));
      assert.equal(headOf(tree, 'HEAD'), headOf(main, 'work/b'));
    });
  });
});

/** Dirty checkout + a live foreign marker → hands-off warning naming the
 *  session, never a block (bro-bswx5). The marker's owner tag pins THIS
 *  test process so markerLive's pid verdict is "live". */
describe('work enter/leave occupancy warning (bro-bswx5)', () => {
  function foreignMarker(main: string, checkout: string, session: string): void {
    const hooks = join(main, '.git', 'bro', 'hooks');
    mkdirSync(hooks, { recursive: true });
    const st = procStat(process.pid);
    assert.ok(st);
    writeFileSync(
      join(hooks, `${session}.work`),
      `${Date.now()} ${process.pid} ${st.start}\ncheckout:${checkout}\n`
    );
  }

  function captureErr(fn: () => unknown): string[] {
    const errs: string[] = [];
    const orig = console.error;
    console.error = (...args: unknown[]) => errs.push(args.join(' '));
    try {
      fn();
    } finally {
      console.error = orig;
    }
    return errs;
  }

  test('enter warns when the current checkout is dirty and a foreign session owns it', macosParity, () => {
    const { root, main } = initRepo('bro-occ-');
    inside(main, root, () => {
      writeFileSync(join(main, 'wip.ts'), 'uncommitted\n');
      foreignMarker(main, main, 'foreign-1');
      const errs = captureErr(() => runWorkCommand(['enter', 'c']));
      assert.ok(errs.some(e => e.includes('foreign-1') && e.includes('hands off')));
      // warning, not a block — the worktree stands
      assert.ok(existsSync(join(root, 'main--c')));
    });
  });

  test('enter stays quiet when the dirty checkout has no live foreign owner', () => {
    const { root, main } = initRepo('bro-occ-quiet-');
    inside(main, root, () => {
      writeFileSync(join(main, 'wip.ts'), 'uncommitted\n');
      const errs = captureErr(() => runWorkCommand(['enter', 'c']));
      assert.ok(!errs.some(e => e.includes('hands off')));
    });
  });

  test('leave --force warns when the target is dirty and a foreign session owns it', macosParity, () => {
    const { root, main } = initRepo('bro-occ-leave-');
    const linked = join(root, 'main--d');
    git(['worktree', 'add', '-q', linked, '-b', 'work/d'], main);
    inside(main, root, () => {
      writeFileSync(join(linked, 'wip.ts'), 'uncommitted\n');
      foreignMarker(main, linked, 'foreign-2');
      const errs = captureErr(() => runWorkCommand(['leave', '--force', 'main--d']));
      assert.ok(errs.some(e => e.includes('foreign-2') && e.includes('hands off')));
      assert.equal(existsSync(linked), false);
    });
  });
});

describe('worktree cleanup liveness guard', () => {
  test('merged cleanup keeps a checkout claimed by a live session marker', () => {
    const { root, main } = initRepo('bro-live-cleanup-');
    const target = join(root, 'live');
    git(['worktree', 'add', target, '-b', 'work/live'], main);
    const hooks = join(main, '.git', 'bro', 'hooks');
    const st = procStat(process.pid);
    assert.ok(st);
    mkdirSync(hooks, { recursive: true });
    writeFileSync(
      join(hooks, 'live-session.work'),
      `${Date.now()} ${process.pid} ${st.start}\ncheckout:${target}\n`
    );
    const kept = removeMergedWorktree(
      target,
      {
        path: target,
        head: git(['rev-parse', 'HEAD'], target),
        branch: 'work/live',
        bare: false,
        detached: false,
      },
      {
        path: main,
        head: git(['rev-parse', 'HEAD'], main),
        branch: 'main',
        bare: false,
        detached: false,
      }
    );
    assert.equal(kept, false);
    assert.ok(existsSync(target));
    git(['worktree', 'remove', '--force', target], main);
    rmSync(root, { recursive: true, force: true });
  });
});

const WIN32 = process.platform === 'win32';

test('work connector hook probes bound the git lookups', { skip: WIN32 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bro-work-hanging-git-'));
  const prevPath = process.env.PATH;
  writeFileSync(join(dir, 'git'), '#!/bin/sh\nexec /bin/sleep 30\n');
  chmodSync(join(dir, 'git'), 0o755);
  process.env.PATH = `${dir}:${prevPath}`;
  try {
    const started = Date.now();
    const ctx = { dir, owner: null } as ConnectorCtx;
    const hooks = workConnector.hooks?.(ctx);
    assert.ok(hooks?.sessionStart && hooks.parallelWork && hooks.stopGate);
    assert.deepEqual(await hooks.sessionStart(ctx), []);
    assert.deepEqual(await hooks.parallelWork(ctx), []);
    assert.deepEqual(await hooks.stopGate(ctx), []);
    // four sequential probes worst case: gitDirOf ×2, toplevel, worktree list
    assert.ok(Date.now() - started < GIT_SYNC_PROBE_TIMEOUT_MS * 4 + 2_000);
  } finally {
    process.env.PATH = prevPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('claimBead soft leases (bro-r8y77.5 item 2)', () => {
  /** The fixture env dance, minimal: fake bd on PATH, scrubbed ambient
   *  pins, restored after. Returns the cleanup plus the beads dir the
   *  facade resolves. */
  function bdFixture(rows: Array<Record<string, unknown>>): {
    root: string;
    main: string;
    restore: () => void;
  } {
    const { root, main } = initRepo('bro-softlease-');
    const beadsDir = join(root, 'beads');
    mkdirSync(beadsDir, { recursive: true });
    const { binDir } = installFakeBd(beadsDir, rows);
    const prevPath = process.env.PATH ?? '';
    const scrubbed: Record<string, string | undefined> = {};
    for (const k of Object.keys(process.env)) {
      if (/^(GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_COMMON_DIR|BEADS_DIR|BRO_)/.test(k)) {
        scrubbed[k] = process.env[k];
        delete process.env[k];
      }
    }
    const prevFakeBdDb = process.env.FAKE_BD_DB;
    const prevActor = process.env.BEADS_ACTOR;
    process.env.PATH = `${binDir}:${prevPath}`;
    process.env.FAKE_BD_DB = join(beadsDir, 'beads.json');
    process.env.BEADS_ACTOR = 'tester';
    return {
      root,
      main,
      restore: () => {
        process.env.PATH = prevPath;
        if (prevFakeBdDb === undefined) {
          delete process.env.FAKE_BD_DB;
        } else {
          process.env.FAKE_BD_DB = prevFakeBdDb;
        }
        if (prevActor === undefined) {
          delete process.env.BEADS_ACTOR;
        } else {
          process.env.BEADS_ACTOR = prevActor;
        }
        for (const [k, v] of Object.entries(scrubbed)) {
          if (v === undefined) {
            delete process.env[k];
          } else {
            process.env[k] = v;
          }
        }
      },
    };
  }

  test('a claim acquires a live soft lease the spawn path can read', async () => {
    const { claimBead } = await import('./work.ts');
    const f = bdFixture([{ id: 'fx-1', status: 'open' }]);
    try {
      const { localLeaseStore, projectId } = await import('@broject/core');
      // resolved BEFORE the claim dance — the git probes behind
      // projectId cache per-dir and the claim's own cwd games must not
      // poison the read-back
      const pid0 = projectId(f.main);
      inside(f.main, f.root, () => {
        const r = claimBead('fx-1');
        assert.equal(r.claimed, 'fx-1');
        assert.equal(r.leaseWarning, undefined);
      });
      // the lease outlives the claim call: same-host liveness keys on
      // the PARENT pid (the claim process itself exits immediately)
      const lease = localLeaseStore(pid0).read('bead/fx-1');
      assert.ok(lease, 'soft lease must exist after the claim');
      assert.equal(lease.holder.pid, process.ppid);
    } finally {
      f.restore();
    }
  });

  test('a foreign live lease warns but never blocks; an own lease stays silent', async () => {
    const { claimBead } = await import('./work.ts');
    const f = bdFixture([{ id: 'fx-1', status: 'open' }]);
    try {
      const { localLeaseStore, projectId } = await import('@broject/core');
      const store = localLeaseStore(projectId(f.main));
      // foreign holder: different host entirely
      const foreign = store.acquire(
        'bead/fx-1',
        { host: 'other-host', pid: 1, rig: 'elsewhere' },
        600_000
      );
      assert.equal(foreign.ok, true);
      inside(f.main, f.root, () => {
        const r = claimBead('fx-1');
        assert.equal(r.claimed, 'fx-1', 'soft lease never blocks the claim');
        assert.match(r.leaseWarning ?? '', /soft-leased by elsewhere@other-host/);
      });

      // same host+ppid+session as this process would write — a re-enter,
      // not a collision
      const f2 = bdFixture([{ id: 'fx-2', status: 'open' }]);
      try {
        const store2 = localLeaseStore(projectId(f2.main));
        const own = store2.acquire(
          'bead/fx-2',
          { host: (await import('node:os')).hostname(), pid: process.ppid, rig: projectId(f2.main), sessionId: undefined as never },
          600_000
        );
        assert.equal(own.ok, true);
        inside(f2.main, f2.root, () => {
          const r = claimBead('fx-2');
          assert.equal(r.claimed, 'fx-2');
          assert.equal(r.leaseWarning, undefined);
        });
      } finally {
        f2.restore();
      }
    } finally {
      f.restore();
    }
  });
});
