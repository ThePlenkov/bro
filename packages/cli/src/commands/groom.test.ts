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
import { headIsMerged } from './groom-clean.ts';
import { runGroomCommand } from './groom.ts';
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
});
