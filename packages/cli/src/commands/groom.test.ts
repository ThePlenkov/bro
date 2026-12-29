/** `bro groom` — repo reset ritual (spec: specs/bro-zml.spec.md).
 *  Fixtures ride the shared testrepo harness: real git, ambient env
 *  scrubbed, per-test throwaway repos. The success capture from the
 *  exits() harness is code -1 — runGroomCommand returns without
 *  process.exit on a clean run; refusals surface as CommandError codes. */
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { exits } from './command-test-harness.ts';
import { addAncestryEvidence, headIsMerged } from './groom-clean.ts';
import { runGroomCommand } from './groom.ts';
import { detachedHeadUnreachable, worktreeKeepReason, type WorktreeInfo } from './work.ts';
import { git, initRepo, inside, insideAsync } from './testrepo.ts';

const commit = (cwd: string, msg: string, file?: string): void => {
  if (file !== undefined) {
    writeFileSync(join(cwd, file), msg);
  }
  git(['add', '-A'], cwd);
  git(['commit', '-qm', msg], cwd);
};

/** Real bare origin wired as `origin`, main pushed with upstream —
 *  the diverged/remote-leg fixtures need an actual remote, not the
 *  tracking-ref-only shape initRepo fabricates. */
const bareOrigin = (root: string, main: string): string => {
  const bare = join(root, 'origin.git');
  git(['init', '-q', '--bare', '-b', 'main', bare], root);
  git(['remote', 'add', 'origin', bare], main);
  git(['push', '-q', '-u', 'origin', 'main'], main);
  return bare;
};

const refExists = (main: string, ref: string): boolean => {
  try {
    git(['rev-parse', '--verify', '--quiet', ref], main);
    return true;
  } catch {
    return false;
  }
};

const currentBranch = (cwd: string): string => git(['symbolic-ref', '--short', 'HEAD'], cwd).trim();

/** main @ origin/main; a merged branch `work/merged` carrying its own
 *  worktree; an unmerged branch `work/live` with a commit origin/main
 *  does not contain. */
const groomFixture = (prefix: string): { root: string; main: string; wt: string } => {
  const { root, main } = initRepo(prefix);
  const wt = join(root, `${prefix}-wt`);
  git(['worktree', 'add', wt, '-b', 'work/merged'], main);
  commit(wt, 'landed work', 'landed.txt');
  git(['merge', '--ff-only', 'work/merged'], main);
  git(['update-ref', 'refs/remotes/origin/main', 'HEAD'], main);
  git(['switch', '-q', '-c', 'work/live'], main);
  commit(main, 'wip', 'wip.txt');
  git(['switch', '-q', 'main'], main);
  return { root, main, wt };
};

describe('bro groom', () => {
  test('removes merged worktree and branch, keeps unmerged', async () => {
    const { root, main, wt } = groomFixture('bro-groom-1-');
    await insideAsync(main, root, async () => {
      const cap = await exits(() => runGroomCommand([]));
      assert.equal(cap.code, -1);
      assert.equal(existsSync(wt), false, 'merged worktree removed');
      assert.equal(refExists(main, 'refs/heads/work/merged'), false, 'merged branch retired');
      assert.equal(refExists(main, 'refs/heads/work/live'), true, 'unmerged branch kept');
      assert.ok(cap.out.join('').includes('work/live'), 'kept line names the unmerged branch');
    });
  });

  test('refuses when the main worktree is dirty', async () => {
    const { root, main, wt } = groomFixture('bro-groom-2-');
    writeFileSync(join(main, 'dirty.txt'), 'uncommitted');
    await insideAsync(main, root, async () => {
      const cap = await exits(() => runGroomCommand([]));
      assert.equal(cap.code, 1);
      assert.equal(existsSync(wt), true, 'nothing removed on refusal');
      assert.equal(refExists(main, 'refs/heads/work/merged'), true);
    });
  });

  test('dry-run prints the plan and deletes nothing', async () => {
    const { root, main, wt } = groomFixture('bro-groom-3-');
    await insideAsync(main, root, async () => {
      const cap = await exits(() => runGroomCommand(['--dry-run']));
      assert.equal(cap.code, -1);
      assert.equal(existsSync(wt), true, 'worktree kept under --dry-run');
      assert.equal(refExists(main, 'refs/heads/work/merged'), true, 'branch kept under --dry-run');
      const printed = cap.out.join('');
      assert.ok(printed.includes('work/merged'), 'plan lists the merged candidate');
      assert.ok(printed.includes('work/live'), 'plan lists the kept unmerged branch');
    });
  });

  test('checkout false skips switch and pull', async () => {
    const { root, main } = initRepo('bro-groom-4-', m => {
      writeFileSync(join(m, 'bro.config.json'), JSON.stringify({ groom: { checkout: false } }));
    });
    const wt = join(root, 'bro-groom-4-wt');
    git(['worktree', 'add', wt, '-b', 'work/merged'], main);
    commit(wt, 'landed work', 'landed.txt');
    git(['merge', '--ff-only', 'work/merged'], main);
    git(['update-ref', 'refs/remotes/origin/main', 'HEAD'], main);
    git(['switch', '-q', '-c', 'side-main'], main);
    await insideAsync(main, root, async () => {
      const cap = await exits(() => runGroomCommand([]));
      assert.equal(cap.code, -1);
      assert.equal(currentBranch(main), 'side-main', 'no switch happened');
      assert.equal(refExists(main, 'refs/heads/work/merged'), false, 'cleanup still ran');
    });
  });

  test('switches the main checkout when run from a linked worktree', async () => {
    const { root, main } = initRepo('bro-groom-5-');
    const wt = join(root, 'bro-groom-5-wt');
    git(['worktree', 'add', wt, '-b', 'work/live'], main);
    commit(wt, 'wip', 'wip.txt'); // unmerged — the caller's worktree survives
    git(['branch', 'side'], main); // checked out NOWHERE — main may take it
    await insideAsync(wt, root, async () => {
      const cap = await exits(() => runGroomCommand(['side']));
      assert.equal(cap.code, -1);
      assert.equal(currentBranch(main), 'side', 'the MAIN checkout took the positional');
      assert.ok(
        cap.out.join('').includes('acting on the main checkout'),
        'the cross-checkout move is announced'
      );
      assert.equal(existsSync(wt), true, 'the caller’s unmerged worktree kept');
      assert.equal(currentBranch(wt), 'work/live', 'the caller’s worktree keeps its branch');
    });
  });

  test('refuses loudly when upstream diverged', async () => {
    const { root, main, wt } = groomFixture('bro-groom-6-');
    const bare = bareOrigin(root, main);
    commit(main, 'local only', 'local.txt');
    const clone2 = join(root, 'clone2');
    git(['clone', '-q', bare, clone2], root);
    git(['config', 'user.email', 't@t'], clone2);
    git(['config', 'user.name', 't'], clone2);
    commit(clone2, 'remote only', 'remote.txt');
    git(['push', '-q', 'origin', 'main'], clone2);
    await insideAsync(main, root, async () => {
      const cap = await exits(() => runGroomCommand([]));
      assert.equal(cap.code, 1, 'diverged upstream refuses');
      assert.equal(existsSync(wt), true, 'nothing deleted on refusal');
      assert.equal(refExists(main, 'refs/heads/work/merged'), true);
    });
  });

  test('remote leg deletes merged remote branch, keeps unmerged', async () => {
    const { root, main, wt } = groomFixture('bro-groom-7-');
    const bare = bareOrigin(root, main);
    git(['push', '-q', 'origin', 'work/merged'], main);
    git(['push', '-q', 'origin', 'work/live'], main);
    await insideAsync(main, root, async () => {
      const cap = await exits(() => runGroomCommand(['--remote']));
      assert.equal(cap.code, -1);
      const heads = git(['ls-remote', '--heads', bare], main);
      assert.ok(!heads.includes('work/merged'), 'merged remote branch deleted');
      assert.ok(heads.includes('work/live'), 'unmerged remote branch kept');
      assert.equal(existsSync(wt), false, 'local surface retired too');
    });
  });

  test('sweep refusal does not fail groom', async () => {
    const { root, main, wt } = groomFixture('bro-groom-8-');
    await insideAsync(main, root, async () => {
      const cap = await exits(() => runGroomCommand(['--sweep']));
      assert.equal(cap.code, -1, 'sweep leg is best-effort');
      const printed = [...cap.out, ...cap.err].join('');
      assert.ok(printed.includes('sweep skipped'), 'the refusal is reported');
      assert.equal(existsSync(wt), false, 'git legs completed before the sweep leg');
    });
  });

  test('force keeps unmerged branches', async () => {
    const { root, main } = groomFixture('bro-groom-9-');
    writeFileSync(join(main, 'dirty.txt'), 'uncommitted');
    await insideAsync(main, root, async () => {
      const cap = await exits(() => runGroomCommand(['--force']));
      assert.equal(cap.code, -1, 'dirty pre-check bypassed by --force');
      assert.equal(refExists(main, 'refs/heads/work/live'), true, 'merge proofs are absolute');
      assert.equal(existsSync(join(main, 'dirty.txt')), true, 'dirty file untouched');
    });
  });

  test('clean false skips the clean legs entirely', async () => {
    const { root, main, wt } = groomFixture('bro-groom-10-');
    writeFileSync(join(main, 'bro.config.json'), JSON.stringify({ groom: { clean: false } }));
    commit(main, 'groom config');
    await insideAsync(main, root, async () => {
      const cap = await exits(() => runGroomCommand([]));
      assert.equal(cap.code, -1);
      assert.equal(existsSync(wt), true, 'no worktree retired under clean:false');
      assert.equal(refExists(main, 'refs/heads/work/merged'), true, 'no branch retired');
      const printed = cap.out.join('');
      assert.ok(printed.includes('worktrees 0 removed / 0 kept'), 'the clean legs never ran');
    });
  });

  test('headIsMerged — the one predicate every channel shares', () => {
    const { root, main } = initRepo('groom-him-');
    const base = git(['rev-parse', 'HEAD'], main).trim();
    git(['switch', '-q', '-c', 'work/squash'], main);
    commit(main, 'squash land', 's.txt');
    const squashTip = git(['rev-parse', 'HEAD'], main).trim();
    git(['switch', '-q', '-c', 'work/ahead'], main);
    commit(main, 'beyond', 'b.txt');
    const beyond = git(['rev-parse', 'HEAD'], main).trim();
    const proof = { remote: 'origin', ref: base };
    // isAncestor probes the git object store in cwd — the fixture's own
    // objects, not the host repo's
    inside(main, root, () => {
      // squash-merged: head equals the host's merged-PR head — no ancestry
      // needed (a squash merge creates a NEW commit, so the branch tip is
      // never an ancestor of the tracking base)
      assert.equal(
        headIsMerged(squashTip, 'work/squash', undefined, new Map([['work/squash', squashTip]])),
        true
      );
      // host evidence without ancestry does not leak to other heads
      assert.equal(
        headIsMerged(beyond, 'work/squash', undefined, new Map([['work/squash', squashTip]])),
        false
      );
      // offline ancestry channel against the tracking base
      assert.equal(headIsMerged(base, 'work/other', proof, new Map()), true);
      // no channel has evidence — kept
      assert.equal(headIsMerged(beyond, 'work/other', proof, new Map()), false);
      assert.equal(headIsMerged(beyond, 'work/other', undefined, new Map()), false);
    });
  });

  test('coderabbit round: dry-run plans the branch retirements a real run performs', async () => {
    const { root, main, wt } = groomFixture('bro-groom-11-');
    await insideAsync(main, root, async () => {
      const cap = await exits(() => runGroomCommand(['--dry-run']));
      assert.equal(cap.code, -1);
      assert.equal(existsSync(wt), true, 'dry run removed nothing');
      assert.equal(refExists(main, 'refs/heads/work/merged'), true);
      // the branch plan must not hold a branch whose worktree the same
      // plan removes — the old dry-run reported it kept (V17)
      const printed = cap.out.join('');
      assert.ok(printed.includes('would retire branch work/merged'), 'planned retirement');
      assert.ok(!printed.includes('kept branch work/merged'), 'not held back by its own worktree');
    });
  });

  test('coderabbit round: remote default branch never deleted regardless of target', async () => {
    const { root, main } = initRepo('bro-groom-12-');
    const bare = join(root, 'origin.git');
    git(['init', '-q', '--bare', '-b', 'main', bare], root);
    git(['remote', 'add', 'origin', bare], main);
    git(['push', '-q', '-u', 'origin', 'main'], main);
    // a dev branch ahead of main becomes the groom target
    git(['switch', '-q', '-c', 'dev'], main);
    commit(main, 'dev work', 'dev.txt');
    git(['push', '-q', '-u', 'origin', 'dev'], main);
    git(['switch', '-q', 'main'], main);
    await insideAsync(main, root, async () => {
      const cap = await exits(() => runGroomCommand(['--remote']));
      assert.equal(cap.code, -1);
      const heads = git(['ls-remote', '--heads', bare], main);
      assert.ok(heads.includes('refs/heads/main'), 'the remote default branch survives');
      assert.ok(heads.includes('refs/heads/dev'), 'the target itself survives');
    });
  });

  test('greptile round: the configured checkout target reaches the proof', async () => {
    const { root, main } = initRepo('bro-groom-14-', m => {
      writeFileSync(join(m, 'bro.config.json'), JSON.stringify({ groom: { checkout: 'dev' } }));
    });
    const bare = join(root, 'origin.git');
    git(['init', '-q', '--bare', '-b', 'main', bare], root);
    git(['remote', 'add', 'origin', bare], main);
    git(['push', '-q', '-u', 'origin', 'main'], main);
    // origin/dev = origin/main + one commit; a local branch AT the dev
    // tip (its tip IS the dev tip) retires only when the proof judges
    // against origin/dev — the old flatten proved against origin/main
    git(['switch', '-q', '-c', 'dev'], main);
    commit(main, 'dev work', 'dev.txt');
    git(['push', '-q', '-u', 'origin', 'dev'], main);
    git(['switch', '-q', '-c', 'work/merged'], main);
    await insideAsync(main, root, async () => {
      const cap = await exits(() => runGroomCommand([]));
      assert.equal(cap.code, -1);
      assert.equal(
        refExists(main, 'refs/heads/work/merged'),
        false,
        'merged-into-dev branch retires — the proof judged against origin/dev'
      );
    });
  });

  test('coderabbit round: remote delete skips a tip that moved past the proof', async () => {
    const { root, main, wt } = groomFixture('bro-groom-13-');
    const bare = join(root, 'origin.git');
    git(['init', '-q', '--bare', '-b', 'main', bare], root);
    git(['remote', 'add', 'origin', bare], main);
    git(['push', '-q', '-u', 'origin', 'main'], main);
    git(['push', '-q', 'origin', 'work/merged'], main);
    // release the local checkout: a branch hosting a worktree is never a
    // remote-retire candidate, independent of the live-tip lease under test
    git(['worktree', 'remove', wt], main);
    // keep the pull leg from refreshing every branch: the fixture needs
    // the tracking ref to stay at the proof sha while the live remote moves
    git(
      [
        'config',
        '--replace-all',
        'remote.origin.fetch',
        '+refs/heads/main:refs/remotes/origin/main',
      ],
      main
    );
    // a concurrent contributor advances the REMOTE branch past the sha
    // the local tracking ref (and this run's proof) still carries
    const clone2 = join(root, 'clone2');
    git(['clone', '-q', bare, clone2], root);
    git(['config', 'user.email', 't@t'], clone2);
    git(['config', 'user.name', 't'], clone2);
    git(['switch', '-q', '-c', 'work/merged', 'origin/work/merged'], clone2);
    commit(clone2, 'raced in', 'raced.txt');
    git(['push', '-q', 'origin', 'work/merged'], clone2);
    await insideAsync(main, root, async () => {
      const cap = await exits(() => runGroomCommand(['--remote']));
      assert.equal(cap.code, -1);
      const heads = git(['ls-remote', '--heads', bare], main);
      assert.ok(heads.includes('work/merged'), 'the moved remote branch is kept, never deleted');
      assert.ok(cap.out.join('').includes('the live tip moved past the proof'));
    });
  });

  test('coderabbit round: addAncestryEvidence overwrites a stale host head', () => {
    const { root, main } = initRepo('groom-anc-');
    // work/stale: c1 → merged (ff) into main → advanced again with c2 →
    // merged (ff) again. The host's recorded head stays c1 (stale) while
    // the branch tip c2 is provably inside the tracking base (c2) — the
    // stale host head must not block the retirement (coderabbit #1853).
    git(['switch', '-q', '-c', 'work/stale'], main);
    commit(main, 'pr work', 'h.txt');
    const hostSeen = git(['rev-parse', 'HEAD'], main).trim();
    git(['switch', '-q', 'main'], main);
    git(['merge', '--ff-only', 'work/stale'], main);
    git(['switch', '-q', 'work/stale'], main);
    commit(main, 'more work', 'm.txt');
    git(['switch', '-q', 'main'], main);
    git(['merge', '--ff-only', 'work/stale'], main);
    const proof = { remote: 'origin', ref: git(['rev-parse', 'HEAD'], main).trim() };
    inside(main, root, () => {
      const evidence = new Map([['work/stale', hostSeen]]);
      addAncestryEvidence(evidence, 'main', proof);
      assert.equal(evidence.get('work/stale'), proof.ref, 'stale host head overwritten');
      // a host head that still contains the tip is kept
      const kept = new Map([['work/keep', hostSeen]]);
      addAncestryEvidence(kept, 'main', { remote: 'origin', ref: hostSeen });
      assert.equal(kept.get('work/keep'), hostSeen, 'host head preserved when it proves the tip');
    });
  });

  test('bro-dnu: dry-run keeps a dirty merged worktree the old plan advertised for removal', async () => {
    const { root, main, wt } = groomFixture('bro-groom-15-');
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixture writes inside the test's own throwaway repo root
    writeFileSync(join(wt, 'uncommitted.txt'), 'precious\n');
    await insideAsync(main, root, async () => {
      const cap = await exits(() => runGroomCommand(['--dry-run']));
      assert.equal(cap.code, -1);
      const printed = cap.out.join('');
      assert.ok(printed.includes(`would keep worktree ${wt}`), 'planned keep, not removal');
      assert.ok(printed.includes('(dirty(1))'), 'the reason travels with the keep');
      assert.ok(
        !printed.includes(`would remove worktree ${wt}`),
        'no unauthorized removal advertised'
      );
      assert.ok(printed.includes('worktrees 0 removed / 1 kept'), 'the report counts the keep');
    });
  });

  test('bro-dnu: the real run keeps the dirty merged worktree the plan kept', async () => {
    const { root, main, wt } = groomFixture('bro-groom-16-');
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixture writes inside the test's own throwaway repo root
    writeFileSync(join(wt, 'uncommitted.txt'), 'precious\n');
    await insideAsync(main, root, async () => {
      const cap = await exits(() => runGroomCommand([]));
      assert.equal(cap.code, -1);
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixture reads inside the test's own throwaway repo root
      assert.equal(existsSync(wt), true, 'the dirty tree survived the real run');
      assert.equal(refExists(main, 'refs/heads/work/merged'), true, 'its branch stays held too');
    });
  });

  test('bro-dnu: dry-run keeps a locked merged worktree, and the real run agrees', async () => {
    const { root, main, wt } = groomFixture('bro-groom-17-');
    git(['worktree', 'lock', wt], main);
    await insideAsync(main, root, async () => {
      const cap = await exits(() => runGroomCommand(['--dry-run']));
      assert.equal(cap.code, -1);
      const printed = cap.out.join('');
      assert.ok(
        printed.includes(`would keep worktree ${wt} (locked)`),
        'lock state reaches the dry run'
      );
      assert.ok(!printed.includes(`would remove worktree ${wt}`), 'no removal advertised');
      const cap2 = await exits(() => runGroomCommand([]));
      assert.equal(cap2.code, -1);
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixture reads inside the test's own throwaway repo root
      assert.equal(existsSync(wt), true, 'the real run keeps the locked tree too');
    });
  });

  test('bro-dnu: worktreeKeepReason — the keep-verdict both modes consult', () => {
    const { root, main } = initRepo('groom-keep-');
    const dirty = join(root, 'groom-keep-dirty');
    git(['worktree', 'add', '-q', dirty, '-b', 'work/dirty'], main);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixture writes inside the test's own throwaway repo root
    writeFileSync(join(dirty, 'wip.txt'), 'wip\n');
    const locked = join(root, 'groom-keep-locked');
    git(['worktree', 'add', '-q', locked, '-b', 'work/locked'], main);
    git(['worktree', 'lock', locked], main);
    const dangling = git(['commit-tree', 'HEAD^{tree}', '-m', 'unreachable'], main).trim();
    const detached = join(root, 'groom-keep-detached');
    git(['worktree', 'add', '-q', '--detach', detached, dangling], main);
    const reachable = join(root, 'groom-keep-reach');
    git(['worktree', 'add', '-q', '--detach', reachable, 'HEAD'], main);
    const clean = join(root, 'groom-keep-clean');
    git(['worktree', 'add', '-q', clean, '-b', 'work/clean'], main);
    inside(main, root, () => {
      const mainInfo: WorktreeInfo = {
        path: main,
        head: git(['rev-parse', 'HEAD'], main).trim(),
        branch: 'main',
        bare: false,
        detached: false,
      };
      assert.equal(
        worktreeKeepReason(
          dirty,
          { path: dirty, head: '', branch: 'work/dirty', bare: false, detached: false },
          mainInfo
        ),
        'dirty(1)'
      );
      assert.equal(
        worktreeKeepReason(
          locked,
          {
            path: locked,
            head: '',
            branch: 'work/locked',
            bare: false,
            detached: false,
            locked: '',
          },
          mainInfo
        ),
        'locked'
      );
      assert.equal(
        worktreeKeepReason(
          detached,
          { path: detached, head: dangling, bare: false, detached: true },
          mainInfo
        ),
        'detached-unreachable'
      );
      assert.equal(
        worktreeKeepReason(
          reachable,
          { path: reachable, head: mainInfo.head, bare: false, detached: true },
          mainInfo
        ),
        undefined,
        'detachedness alone keeps nothing — only unreachability does'
      );
      assert.equal(
        worktreeKeepReason(
          clean,
          { path: clean, head: '', branch: 'work/clean', bare: false, detached: false },
          mainInfo
        ),
        undefined
      );
      assert.equal(
        detachedHeadUnreachable(join(root, 'nope'), {
          path: join(root, 'nope'),
          head: '',
          bare: false,
          detached: true,
        }),
        true,
        'a tip that cannot be attributed at decision time keeps the tree — fail-closed, no snapshot fallback'
      );
      // the pin kilo asked for: a REACHABLE snapshot head with an
      // unreadable fresh tip must still keep the tree — the old fallback
      // would have returned false (removable) here
      const corrupt = join(root, 'groom-keep-corrupt');
      git(['worktree', 'add', '-q', '--detach', corrupt, 'HEAD'], main);
      const snapshotTip = git(['rev-parse', 'HEAD'], main).trim();
      writeFileSync(
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixture corrupts its own throwaway worktree's admin HEAD
        join(main, '.git', 'worktrees', 'groom-keep-corrupt', 'HEAD'),
        'not a sha\n'
      );
      assert.equal(
        detachedHeadUnreachable(corrupt, {
          path: corrupt,
          head: snapshotTip,
          bare: false,
          detached: true,
        }),
        true,
        'a reachable snapshot head must not stand in for an unattributable fresh tip'
      );
    });
  });
});
