import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  isCommandError,
  registerConnector,
  type ReviewFacade,
  type ReviewThreadMutation,
  unregisterConnector,
} from '@broject/core';
import {
  applyActPlan,
  cleanupAfterMerge,
  deferExternalRef,
  isDeferComment,
  resolvePr,
} from './act.ts';
import { sweepMergedPrLabels } from './act-land.ts';
import { cmdNotes } from './act-notes.ts';
import { git, initRepo, inside, insideAsync, tmpDir } from './testrepo.ts';

const repo = () =>
  initRepo('bro-act-cleanup-', m => writeFileSync(join(m, '.gitignore'), 'node_modules/\n'));

/** main checkout + linked worktree on `work/x` with one commit — the
 *  "merged head" a PR would have landed. */
function fixture(): { root: string; main: string; linked: string; sha: string } {
  const { root, main } = repo();
  const linked = join(root, 'main--x');
  git(['worktree', 'add', '-q', linked, '-b', 'work/x'], main);
  writeFileSync(join(linked, 'g.txt'), 'y');
  git(['add', 'g.txt'], linked);
  git(['commit', '-qm', 'work'], linked);
  const sha = git(['rev-parse', 'HEAD'], linked).trim();
  return { root, main, linked, sha };
}

// These cases exercise Linux /proc, process-group, or Darwin path semantics
// whose parity is not established on macOS (bro-0204b). Keep the Linux contract
// explicit rather than reporting a false product failure on the macOS leg.
const macosParity = { skip: process.platform !== 'linux' };

/** The host agent/IDE scans every fixture repository it notices
 *  (`git cat-file --batch-check` children parented to the session
 *  supervisor were observed rooted in these trees). That is a correct
 *  production veto, but external to the behavior under test — scan an
 *  empty process-table fixture so the cleanup verdict stays deterministic. */
const probe = { procDir: tmpDir('bro-act-empty-proc-') };

describe('cleanupAfterMerge', () => {
  test('removes the linked worktree and the merged branch', macosParity, () => {
    const { root, main, linked, sha } = fixture();
    inside(linked, root, () => {
      cleanupAfterMerge('work/x', sha, probe);
      assert.equal(existsSync(linked), false);
      assert.equal(git(['branch', '--list', 'work/x'], main).trim(), '');
      // the command re-roots itself in the main checkout
      assert.equal(process.cwd(), main);
    });
  });

  test('ignored debris (node_modules) does not block removal', () => {
    const { root, main, linked, sha } = fixture();
    mkdirSync(join(linked, 'node_modules'), { recursive: true });
    writeFileSync(join(linked, 'node_modules', 'x.js'), 'x');
    inside(linked, root, () => {
      cleanupAfterMerge('work/x', sha, probe);
      assert.equal(existsSync(linked), false);
      assert.equal(git(['branch', '--list', 'work/x'], main).trim(), '');
    });
  });

  test('an untracked file keeps the worktree and the branch', () => {
    const { root, main, linked, sha } = fixture();
    writeFileSync(join(linked, 'wip.txt'), 'not committed');
    inside(linked, root, () => {
      cleanupAfterMerge('work/x', sha, probe);
      assert.equal(existsSync(join(linked, 'wip.txt')), true);
      assert.notEqual(git(['branch', '--list', 'work/x'], main).trim(), '');
    });
  });

  test('run from a subdirectory still removes the containing worktree', () => {
    const { root, main, linked, sha } = fixture();
    const sub = join(linked, 'src', 'deep');
    mkdirSync(sub, { recursive: true });
    inside(sub, root, () => {
      cleanupAfterMerge('work/x', sha, probe);
      assert.equal(existsSync(linked), false);
      assert.equal(git(['branch', '--list', 'work/x'], main).trim(), '');
    });
  });

  test('run from the main checkout still retires the linked worktree on the merged branch (bro-23epf)', () => {
    const { root, main, linked, sha } = fixture();
    // the detached-wait shape: the watcher never stood inside the PR's
    // worktree — cleanup must find the branch holder on its own
    inside(main, root, () => {
      cleanupAfterMerge('work/x', sha, probe);
      assert.equal(existsSync(linked), false);
      assert.equal(git(['branch', '--list', 'work/x'], main).trim(), '');
    });
  });

  test('a registry agent occupant keeps the merged worktree (bro-giznr)', macosParity, () => {
    const { root, main, linked, sha } = fixture();
    mkdirSync(join(main, '.git', 'bro'), { recursive: true });
    writeFileSync(
      join(main, '.git', 'bro', 'agents.json'),
      JSON.stringify({
        'fx-1': {
          agentId: 'tmux-pane-agent',
          backend: 'tmux',
          spawnedAt: new Date().toISOString(),
          runId: 'r1',
          worktree: linked,
        },
      })
    );
    // a herdr pane's process lives outside the tree — /proc shows
    // nothing, yet the agent works inside; the registry is the only
    // witness and the cleanup must defer to it
    inside(linked, root, () => {
      cleanupAfterMerge('work/x', sha, probe);
      assert.equal(existsSync(linked), true);
      assert.notEqual(git(['branch', '--list', 'work/x'], main).trim(), '');
    });
  });

  test('a main checkout on the merged branch switches back to the default branch', () => {
    const { root, main } = repo();
    git(['switch', '-qc', 'work/x'], main);
    const sha = git(['rev-parse', 'HEAD'], main).trim();
    inside(main, root, () => {
      cleanupAfterMerge('work/x', sha, probe);
      assert.equal(git(['branch', '--show-current'], main).trim(), 'main');
      assert.equal(git(['branch', '--list', 'work/x'], main).trim(), '');
    });
  });

  test('a branch with commits beyond the merged head is not deleted', () => {
    const { root, main } = repo();
    const baseSha = git(['rev-parse', 'HEAD'], main).trim();
    git(['switch', '-qc', 'work/x'], main);
    writeFileSync(join(main, 'later.txt'), 'z');
    git(['add', 'later.txt'], main);
    git(['commit', '-qm', 'extra'], main);
    git(['switch', '-q', 'main'], main);
    inside(main, root, () => {
      // the "merged head" predates the branch tip — extra work is kept
      cleanupAfterMerge('work/x', baseSha, probe);
      assert.notEqual(git(['branch', '--list', 'work/x'], main).trim(), '');
    });
  });
});

/** A facade exposing only what resolvePr reads — branch state, the
 *  optional open-PR listing, the repo. */
function fakeRev(o: {
  branch?: { pr: number; state: string; url: string } | null;
  open?: { pr: number; headRef: string }[];
}): ReviewFacade {
  return {
    resolveRepo: () => 'o/r',
    prLink: (_repo: string, pr: number) => `[#${pr}](https://example.test/pull/${pr})`,
    currentPr: () => o.branch ?? null,
    ...(o.open !== undefined ? { openPrs: () => o.open! } : {}),
  } as unknown as ReviewFacade;
}

test('sweepMergedPrLabels removes transient bro labels but keeps debt markers', () => {
  const removed: string[] = [];
  const rev = {
    labels: () => ['bro-review', 'bro-managed', 'bro:bead', 'debt:clean', 'team:cli'],
    removeLabel: (_t: { repo: string; pr: number }, label: string) => removed.push(label),
    prLink: (_repo: string, pr: number) => `[#${pr}](https://example.test/pull/${pr})`,
  } as unknown as ReviewFacade;

  sweepMergedPrLabels(rev, { repo: 'o/r', pr: 7 });

  assert.deepEqual(removed.sort(), ['bro-managed', 'bro-review', 'bro:bead'].sort());
});

function actNotesRev(sha: string): ReviewFacade {
  return {
    resolveRepo: () => 'o/r',
    prLink: (_repo: string, pr: number) => `[#${pr}](https://example.test/pull/${pr})`,
    currentPr: () => ({ pr: 7, state: 'OPEN', url: 'https://example.test/pull/7' }),
    prMeta: () => ({
      state: 'OPEN',
      isDraft: false,
      url: 'https://example.test/pull/7',
      headSha: sha,
      headRef: 'work/x',
      baseRef: 'main',
      mergeable: 'MERGEABLE',
      mergeState: 'CLEAN',
    }),
    commitTimeAsync: async () => '2026-01-01T00:00:00Z',
    reviewNotes: async () => [
      {
        id: 'old',
        author: 'svc-bot',
        bot: false,
        body: 'pre-head verdict',
        createdAt: '2025-12-31T00:00:00Z',
      },
      {
        id: 'new',
        author: 'svc-bot',
        bot: false,
        body: 'current verdict',
        createdAt: '2026-01-02T00:00:00Z',
      },
      {
        id: 'other',
        author: 'human',
        bot: false,
        body: 'other author',
        createdAt: '2026-01-02T00:00:00Z',
      },
    ],
  } as unknown as ReviewFacade;
}

async function captureStdout(run: () => Promise<void>): Promise<string[]> {
  const out: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    out.push(args.join(' '));
  };
  try {
    await run();
  } finally {
    console.log = orig;
  }
  return out;
}

test('cmdNotes json filters top-level notes by author and current-head evidence', async () => {
  const connector = {
    name: 'act-notes-test',
    auth: () => null,
    reviews: () => actNotesRev('a'.repeat(40)),
  };
  registerConnector(connector);
  const { root, main } = initRepo('bro-act-notes-', m =>
    writeFileSync(
      join(m, 'bro.config.json'),
      JSON.stringify({
        connectors: { reviews: connector.name },
        act: { botPatterns: ['^svc[.-]'] },
      })
    )
  );
  let out: string[] = [];
  let separatorOut: string[] = [];
  let emptyAuthorError: unknown;
  try {
    await insideAsync(main, root, async () => {
      out = await captureStdout(() => cmdNotes(['--since-head', '--author', 'svc-bot', '--json']));
      separatorOut = await captureStdout(() => cmdNotes(['--', '--since-head', '--json']));
      emptyAuthorError = await cmdNotes(['--author=   ', '--json']).then(
        () => undefined,
        err => err
      );
    });
  } finally {
    unregisterConnector(connector.name);
  }
  const doc = JSON.parse(out.join('\n')) as {
    count: number;
    head_scoped: boolean;
    notes: { id: string; bot: boolean }[];
  };
  assert.equal(doc.count, 1);
  assert.equal(doc.head_scoped, true);
  assert.deepEqual(
    doc.notes.map(n => [n.id, n.bot]),
    [['new', true]]
  );
  assert.equal(separatorOut.length, 3);
  assert.match(separatorOut[0]!, /^old\t/);
  assert.match(String(emptyAuthorError), /--author must not be empty/);
});

test('defer refs carry every selected thread in one replay-readable ref', () => {
  assert.deepEqual(JSON.parse(deferExternalRef(['T2', 'T1'])), ['T2', 'T1']);
});

test('defer replies recognize both canonical arrow and legacy to markers', () => {
  assert.equal(isDeferComment('deferred -> bro-123'), true);
  assert.equal(isDeferComment('deferred to bro-123'), true);
  assert.equal(isDeferComment('please fix this'), false);
});

test('applyActPlan collects a plan into one facade batch instead of per-thread writes', () => {
  const batches: ReviewThreadMutation[][] = [];
  let directWrites = 0;
  const rev = {
    resolveRepo: () => 'o/r',
    prLink: (_repo: string, pr: number) => `[#${pr}](https://example.test/pull/${pr})`,
    applyThreadMutations: (mutations: readonly ReviewThreadMutation[]) => {
      batches.push([...mutations]);
      return mutations.map(() => ({ ok: true as const }));
    },
    resolveThread: () => {
      directWrites += 1;
    },
    replyThread: () => {
      directWrites += 1;
    },
  } as unknown as ReviewFacade;
  const connector = { name: 'act-plan-batch-test', auth: () => null, reviews: () => rev };
  registerConnector(connector);
  const { root, main } = initRepo('bro-act-plan-batch-', m =>
    writeFileSync(
      join(m, 'bro.config.json'),
      JSON.stringify({ connectors: { reviews: connector.name } })
    )
  );
  try {
    inside(main, root, () => {
      applyActPlan({
        pr: 7,
        threads: [
          { thread_id: 'THR_1', action: 'resolve', comment: 'fixed' },
          { thread_id: 'THR_2', action: 'reply', comment: 'noted' },
        ],
      });
    });
  } finally {
    unregisterConnector(connector.name);
  }
  assert.equal(directWrites, 0);
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0], [
    { action: 'reply', threadId: 'THR_1', body: 'fixed' },
    { action: 'resolve', threadId: 'THR_1' },
    { action: 'reply', threadId: 'THR_2', body: 'noted' },
  ]);
});

/** Run fn with CommandError captured — returns the code it would exit
 *  with, or fails when fn returns normally. */
function exitCodeOf(fn: () => unknown): number {
  try {
    fn();
    assert.fail('expected CommandError');
  } catch (e) {
    if (isCommandError(e)) return e.code;
    throw e;
  }
}

/** stderr written by fn, with console.error restored. */
function stderrOf(fn: () => unknown): string {
  const orig = console.error;
  const lines: string[] = [];
  console.error = (...a: unknown[]) => {
    lines.push(a.join(' '));
  };
  try {
    fn();
  } finally {
    console.error = orig;
  }
  return lines.join('\n');
}

describe('resolvePr', () => {
  test('an explicit number wins over branch and auto', () => {
    const rev = fakeRev({
      branch: { pr: 11, state: 'OPEN', url: 'u' },
      open: [{ pr: 99, headRef: 'x' }],
    });
    assert.deepEqual(resolvePr(rev, ['--pr', '5']), {
      repo: 'o/r',
      pr: 5,
      source: 'explicit',
    });
    assert.deepEqual(resolvePr(rev, ['7']), { repo: 'o/r', pr: 7, source: 'explicit' });
  });

  test('the open PR of the current branch beats the auto row', () => {
    const rev = fakeRev({
      branch: { pr: 11, state: 'OPEN', url: 'u' },
      open: [{ pr: 99, headRef: 'x' }],
    });
    assert.deepEqual(resolvePr(rev, []), { repo: 'o/r', pr: 11, source: 'branch' });
    // no notice when the target came from the branch
    assert.equal(
      stderrOf(() => resolvePr(rev, [])),
      ''
    );
  });

  test('read mode falls back to the most recently updated open PR, announced as a link', () => {
    const rev = fakeRev({ branch: null, open: [{ pr: 42, headRef: 'w' }] });
    const err = stderrOf(() => {
      assert.deepEqual(resolvePr(rev, []), { repo: 'o/r', pr: 42, source: 'auto' });
    });
    assert.match(err, /resolved current PR \[#42\]\(https:\/\/example\.test\/pull\/42\)/);
    // a non-OPEN branch PR is no target either
    const closed = fakeRev({
      branch: { pr: 3, state: 'MERGED', url: 'u' },
      open: [{ pr: 42, headRef: 'w' }],
    });
    assert.deepEqual(resolvePr(closed, []), { repo: 'o/r', pr: 42, source: 'auto' });
  });

  test('record mode tags the auto row without a notice — the caller decides', () => {
    const rev = fakeRev({ branch: null, open: [{ pr: 42, headRef: 'w' }] });
    const err = stderrOf(() => {
      assert.deepEqual(resolvePr(rev, [], 'record'), {
        repo: 'o/r',
        pr: 42,
        source: 'auto',
      });
    });
    assert.equal(err, '');
    // a branch PR in record mode is silently attributable
    const br = fakeRev({ branch: { pr: 11, state: 'OPEN', url: 'u' } });
    assert.equal(
      stderrOf(() => resolvePr(br, [], 'record')),
      ''
    );
  });

  test('strict mode refuses the auto row with exit 2', () => {
    const rev = fakeRev({ branch: null, open: [{ pr: 42, headRef: 'w' }] });
    let code = 0;
    let err = '';
    err = stderrOf(() => {
      code = exitCodeOf(() => resolvePr(rev, [], 'strict'));
    });
    assert.equal(code, 2);
    assert.match(err, /refusing to act on auto-resolved PR \[#42\]/);
    // strict still takes an explicit number and a branch PR
    assert.deepEqual(resolvePr(rev, ['42'], 'strict'), {
      repo: 'o/r',
      pr: 42,
      source: 'explicit',
    });
  });

  test('with no auto source at all the resolution exits 2 with guidance', () => {
    const noList = fakeRev({ branch: null });
    let code = 0;
    let err = '';
    err = stderrOf(() => {
      code = exitCodeOf(() => resolvePr(noList, []));
    });
    assert.equal(code, 2);
    assert.match(err, /no open PR for current branch/);
    assert.match(err, /bro watch/);
    const empty = fakeRev({ branch: null, open: [] });
    assert.equal(
      exitCodeOf(() => resolvePr(empty, [])),
      2
    );
  });
});
