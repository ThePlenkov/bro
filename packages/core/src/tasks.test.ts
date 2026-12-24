import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  closeSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bdActor,
  bdSyncTimeoutMs,
  claimRemote,
  getTasks,
  getTasksAsync,
  mergeSlotOwnerName,
  taskStore,
  type TaskStore,
  type TaskStoreAsync,
} from './tasks.ts';
import { GIT_SYNC_PROBE_TIMEOUT_MS } from './git.ts';
import { doltManifest, doltStoreCommit, scrubEnv, testGit } from './testkit.ts';

// ambient repo/agent/store pins must not reach fixture git children
// or the code-under-test spawns — scrub once, restore after the file
after(scrubEnv());

const WIN32 = process.platform === 'win32';

/** Scripted bd on PATH — records argv to $FAKE_BD_LOG, answers by $1. */
const FAKE_BD = `#!/bin/sh
echo "$@" >> "$FAKE_BD_LOG"
case "$1" in
  list) if [ "$FAKE_BD_DRIFT" = "envelope" ]; then echo '{"issues":[{"id":"t1"}]}'; else echo '[{"id":"t1","status":"open"}]'; fi ;;
  ready) echo '[{"id":"t1"}]' ;;
  show) if [ "$FAKE_BD_SHOW" = "missing" ]; then echo 'Issue t1 not found' >&2; exit 1;
        elif [ "$FAKE_BD_SHOW" = "broken" ]; then echo 'database is locked' >&2; exit 1;
        elif [ "$FAKE_BD_SHOW" = "slow" ]; then sleep 2; echo '[]';
        elif [ "$FAKE_BD_SHOW" = "allmiss" ]; then echo '{"error":"no issues found matching the provided IDs","schema_version":1}';
        elif [ "$FAKE_BD_SHOW" = "partial" ]; then echo '[{"id":"t2","status":"open"}]';
        elif [ "$FAKE_BD_DRIFT" = "norow" ]; then echo '[{"name":"t1"}]'; else printf '[{"id":"t1","status":"in_progress","assignee":"%s"}]\n' "$FAKE_BD_ASSIGNEE"; fi ;;
  create) if [ "$FAKE_BD_CREATE_EMPTY" = "1" ]; then echo '[]'; else echo '{"id":"t9","status":"open"}'; fi ;;
  dep) echo '[{"issue_id":"t2","depends_on_id":"t1","type":"parent-child"}]' ;;
  config) if [ "$FAKE_BD_CONFIG_FAIL" = "1" ]; then echo 'db gone' >&2; exit 1; fi
          echo "issue_prefix = $FAKE_BD_PREFIX" ;;
  dolt) if [ "$FAKE_BD_NO_DOLT" = "1" ]; then exit 1; fi
        if [ "$3" = "list" ]; then printf '%s\n' "\${FAKE_BD_REMOTES:-[]}"; fi ;;
  where) printf '{"path":"%s"}\n' "$FAKE_BD_BEADS" ;;
  sync) if [ "$FAKE_BD_SYNC_FAIL" = "1" ]; then echo 'dolt push rejected' >&2; exit 1; fi
        printf '%s\n' "$FAKE_BD_SYNC_OUT" ;;
  update|close|reopen|note|link) : ;;
  delete) : ;;
esac
`;

function withFakeBd(env: Record<string, string>, fn: (log: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'bro-fake-bd-'));
  const log = join(dir, 'bd.log');
  writeFileSync(log, '');
  writeFileSync(join(dir, 'bd'), FAKE_BD);
  chmodSync(join(dir, 'bd'), 0o755);
  const prevPath = process.env.PATH;
  const prevEnv = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  process.env.PATH = `${dir}:${prevPath}`;
  Object.assign(process.env, { FAKE_BD_LOG: log, ...env });
  try {
    fn(log);
  } finally {
    process.env.PATH = prevPath;
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    delete process.env.FAKE_BD_LOG;
    rmSync(dir, { recursive: true, force: true });
  }
}

function logLines(log: string): string[] {
  return readFileSync(log, 'utf8').trim().split('\n');
}

/** Row-shaped fixture data without repeating the id-string mapping at every
 *  fake store boundary. */
function rowsOf<T>(ids: readonly T[]): { id: T }[] {
  return ids.map(id => ({ id }));
}

type BoundedReadCall = { ids: string[]; ms: number };

/** One recording fake for bounded batch reads — the tests vary the clock
 *  interaction through `onRead` rather than duplicating the store seam. */
function boundedReadStore(calls: BoundedReadCall[], onRead?: () => void): TaskStore {
  const readBounded = (ids: string[], ms: number) => {
    calls.push({ ids, ms });
    onRead?.();
    return rowsOf(ids);
  };
  return {
    getManyWithTimeout: readBounded,
    getMany: () => {
      throw new Error('plain getMany must not run when the bounded read exists');
    },
    get: () => {
      throw new Error('get must not run when a batch exists');
    },
  } as unknown as TaskStore;
}

describe('taskStore', { skip: WIN32 }, () => {
  test('list maps the filter onto bd list args', () => {
    withFakeBd({}, log => {
      const rows = taskStore().list({
        status: 'open',
        labels: ['debt'],
        excludeLabels: ['wisp'],
        all: true,
        limit: 0,
        type: 'bug',
      });
      assert.equal(rows[0]?.id, 't1');
      const call = logLines(log)[0] ?? '';
      for (const part of [
        'list',
        '--json',
        '--status open',
        '-l debt',
        '--exclude-label wisp',
        '--all',
        '-n 0',
        '--type bug',
      ]) {
        assert.ok(call.includes(part), `missing "${part}" in: ${call}`);
      }
    });
  });

  test('get unwraps the array bd show returns', () => {
    withFakeBd({}, () => {
      assert.equal(taskStore().get('t1')?.status, 'in_progress');
    });
  });

  test('get returns undefined for a missing id', () => {
    withFakeBd({ FAKE_BD_SHOW: 'missing' }, () => {
      assert.equal(taskStore().get('t1'), undefined);
    });
  });

  test('get propagates a backend failure — never reports it as absent', () => {
    withFakeBd({ FAKE_BD_SHOW: 'broken' }, () => {
      assert.throws(() => taskStore().get('t1'), /locked|Command failed/);
    });
  });

  test('getMany answers the found rows in ONE bd show', () => {
    withFakeBd({ FAKE_BD_SHOW: 'partial' }, log => {
      const rows = taskStore().getMany?.(['t1', 't2']) ?? [];
      assert.deepEqual(
        rows.map(r => r.id),
        ['t2']
      );
      const calls = logLines(log).filter(l => l.startsWith('show '));
      assert.equal(calls.length, 1);
      assert.ok(calls[0]!.includes('t1') && calls[0]!.includes('t2'), calls[0]);
    });
  });

  test('getMany folds a total miss to [] — the error envelope is not drift', () => {
    withFakeBd({ FAKE_BD_SHOW: 'allmiss' }, () => {
      assert.deepEqual(taskStore().getMany?.(['t9', 't8']), []);
    });
  });

  test('getMany folds a single-id miss to [] — same contract as get', () => {
    withFakeBd({ FAKE_BD_SHOW: 'missing' }, () => {
      assert.deepEqual(taskStore().getMany?.(['t1']), []);
    });
  });

  test('getMany propagates a backend failure like get does', () => {
    withFakeBd({ FAKE_BD_SHOW: 'broken' }, () => {
      assert.throws(() => taskStore().getMany?.(['t1', 't2']), /locked|Command failed/);
    });
  });

  test('getMany on empty ids never spawns', () => {
    withFakeBd({}, log => {
      assert.deepEqual(taskStore().getMany?.([]), []);
      assert.equal(logLines(log).filter(l => l.startsWith('show')).length, 0);
    });
  });

  test('getManyWithTimeout keeps the same row and miss semantics in one bulk show', () => {
    withFakeBd({ FAKE_BD_SHOW: 'partial' }, log => {
      const rows = taskStore().getManyWithTimeout?.(['t1', 't2'], 5_000) ?? [];
      assert.deepEqual(
        rows.map(r => r.id),
        ['t2']
      );
      assert.equal(logLines(log).filter(l => l.startsWith('show ')).length, 1);
    });
    withFakeBd({ FAKE_BD_SHOW: 'allmiss' }, () => {
      assert.deepEqual(taskStore().getManyWithTimeout?.(['t9', 't8'], 5_000), []);
    });
  });

  test('getManyWithTimeout kills a wedged bulk show at the caller budget', () => {
    withFakeBd({ FAKE_BD_SHOW: 'slow' }, () => {
      const started = Date.now();
      assert.throws(() => taskStore().getManyWithTimeout?.(['t1'], 100), /bd show failed/);
      assert.ok(Date.now() - started < 1_500, 'the bounded read must not wait for the slow bd');
    });
  });

  test('getTasks degrades to serial get without the capability', () => {
    const calls: string[] = [];
    const serial = {
      get: (id: string) => {
        calls.push(id);
        return id === 'gone' ? undefined : { id };
      },
    } as unknown as TaskStore;
    assert.deepEqual(
      getTasks(serial, ['a', 'gone', 'b']).map(r => r.id),
      ['a', 'b']
    );
    assert.deepEqual(calls, ['a', 'gone', 'b']);
    // and a store WITH the verb never falls back to get
    const batched = {
      getMany: (ids: string[]) => rowsOf(ids),
      get: () => {
        throw new Error('get must not run when getMany exists');
      },
    } as unknown as TaskStore;
    assert.deepEqual(
      getTasks(batched, ['x', 'y']).map(r => r.id),
      ['x', 'y']
    );
  });

  test('getTasks bounds the ids per getMany call — argv has an OS cap', () => {
    const calls: string[][] = [];
    const batched = {
      getMany: (ids: string[]) => {
        calls.push(ids);
        return rowsOf(ids);
      },
      get: () => {
        throw new Error('get must not run when getMany exists');
      },
    } as unknown as TaskStore;
    const ids = Array.from({ length: 1201 }, (_, i) => `t${i}`);
    assert.equal(getTasks(batched, ids).length, 1201);
    assert.deepEqual(
      calls.map(c => c.length),
      [500, 500, 201]
    );
    // every id reached the backend exactly once, in request order
    assert.deepEqual(calls.flat(), ids);
  });

  test('getTasks with a timeout uses the bounded batch capability chunk-wise', () => {
    const realNow = Date.now;
    let now = 1_000;
    Date.now = () => now;
    const calls: BoundedReadCall[] = [];
    const batched = boundedReadStore(calls);
    try {
      const ids = Array.from({ length: 501 }, (_, i) => `t${i}`);
      assert.equal(getTasks(batched, ids, 12_345).length, 501);
      assert.deepEqual(
        calls.flatMap(c => c.ids),
        ids
      );
    } finally {
      Date.now = realNow;
    }
    assert.deepEqual(
      calls.map(c => c.ids.length),
      [500, 1]
    );
    assert.equal(calls[0]?.ms, 12_345);
    assert.equal(calls[1]?.ms, 12_345);
  });

  test('getTasks timeout is one batch deadline across chunks, not a per-chunk budget', () => {
    const realNow = Date.now;
    let now = 1_000;
    Date.now = () => now;
    const calls: BoundedReadCall[] = [];
    const batched = boundedReadStore(calls, () => {
      now += 4_000;
    });
    try {
      const ids = Array.from({ length: 501 }, (_, i) => `t${i}`);
      assert.equal(getTasks(batched, ids, 10_000).length, 501);
    } finally {
      Date.now = realNow;
    }
    assert.equal(calls[0]?.ms, 10_000);
    assert.equal(calls[1]?.ms, 6_000);
  });

  test('getTasks with a timeout keeps the plain batch when no bounded capability exists', () => {
    const calls: string[][] = [];
    const batched = {
      getMany: (ids: string[]) => {
        calls.push(ids);
        return rowsOf(ids);
      },
      get: () => {
        throw new Error('get must not run when getMany exists');
      },
    } as unknown as TaskStore;
    assert.deepEqual(
      getTasks(batched, ['x', 'y'], 12_345).map(r => r.id),
      ['x', 'y']
    );
    assert.deepEqual(calls, [['x', 'y']]);
  });

  test('getTasksAsync degrades to overlapping get without the capability', async () => {
    const calls: string[] = [];
    const serial = {
      get: (id: string) => {
        calls.push(id);
        return Promise.resolve(id === 'gone' ? undefined : { id });
      },
    } as unknown as TaskStoreAsync;
    assert.deepEqual(
      (await getTasksAsync(serial, ['a', 'gone', 'b'])).map(r => r.id),
      ['a', 'b']
    );
    assert.deepEqual(calls, ['a', 'gone', 'b']);
    // and a store WITH the verb never falls back to get
    const batched = {
      getMany: (ids: string[]) => Promise.resolve(rowsOf(ids)),
      get: () => Promise.reject(new Error('get must not run when getMany exists')),
    } as unknown as TaskStoreAsync;
    assert.deepEqual(
      (await getTasksAsync(batched, ['x', 'y'])).map(r => r.id),
      ['x', 'y']
    );
  });

  test('getTasksAsync bounds and overlaps a batched read', async () => {
    const calls: string[][] = [];
    const batched = {
      getMany: (ids: string[]) => {
        calls.push(ids);
        return Promise.resolve(rowsOf(ids));
      },
      get: () => Promise.reject(new Error('get must not run when getMany exists')),
    } as unknown as TaskStoreAsync;
    const ids = Array.from({ length: 1201 }, (_, i) => `t${i}`);
    assert.deepEqual(
      (await getTasksAsync(batched, ids)).map(r => r.id),
      ids
    );
    assert.deepEqual(
      calls.map(c => c.length),
      [500, 500, 201]
    );
  });

  test('create maps the typed input onto bd create args', () => {
    withFakeBd({}, log => {
      const row = taskStore().create({
        title: 'fix it',
        description: 'd',
        type: 'bug',
        priority: 2,
        labels: ['debt', 'p1'],
        deps: ['discovered-from:t1'],
        parent: 't0',
        externalRef: 'th_1',
        metadata: { k: 'v' },
        noInheritLabels: true,
      });
      assert.equal(row.id, 't9');
      const call = logLines(log)[0] ?? '';
      for (const part of [
        'create',
        '--title fix it',
        '-d d',
        '-t bug',
        '-p 2',
        '-l debt',
        '--deps discovered-from:t1',
        '--parent t0',
        '--no-inherit-labels',
        '--external-ref th_1',
        '--metadata {"k":"v"}',
      ]) {
        assert.ok(call.includes(part), `missing "${part}" in: ${call}`);
      }
    });
  });

  test("update emits 'true' as a bare flag, strings as --k v", () => {
    withFakeBd({}, log => {
      taskStore().update('t1', { status: 'open', claim: 'true', priority: 1 });
      const call = logLines(log)[0] ?? '';
      assert.ok(call.includes('--status open'), call);
      assert.ok(call.includes('--claim'), call);
      assert.ok(!call.includes('--claim true'), call);
      assert.ok(call.includes('--priority 1'), call);
    });
  });

  test('reopen releases via update --status open, never `bd reopen` (bro-aqjji)', () => {
    withFakeBd({}, log => {
      taskStore().reopen('t1');
      const call = logLines(log)[0] ?? '';
      // `bd reopen` no-ops on an in_progress claim — a quota-refused
      // spawn's settle would strand the bead in_progress forever
      assert.ok(call.includes('update t1 --status open --assignee'), call);
      assert.ok(!call.includes('reopen'), call);
    });
  });

  test('forceClose uses bd close --force and keeps the reason', () => {
    withFakeBd({}, log => {
      taskStore().forceClose?.('t1', 'duplicate carries the work');
      // exact argv — a substring check would accept a malformed
      // `--forceful` or a reason carrying extra trailing text
      assert.equal(logLines(log)[0], 'close t1 --force --reason duplicate carries the work');
    });
  });

  test('deps narrows by type and direction', () => {
    withFakeBd({}, log => {
      taskStore().deps(['t1', 't2'], { rel: 'parent', direction: 'up' });
      const call = logLines(log)[0] ?? '';
      assert.ok(call.includes('dep list t1 t2'), call);
      assert.ok(call.includes('-t parent-child'), call);
      assert.ok(call.includes('--direction=up'), call);
    });
  });

  test('create on an empty-array reply throws, not crashes on .id', () => {
    withFakeBd({ FAKE_BD_CREATE_EMPTY: '1' }, () => {
      assert.throws(() => taskStore().create({ title: 'x' }), /bd create returned no row/);
    });
  });

  test('drifted list payload throws a compat error, not a TypeError', () => {
    withFakeBd({ FAKE_BD_DRIFT: 'envelope' }, () => {
      assert.throws(
        () => taskStore().list(),
        (err: unknown) => {
          assert.equal((err as Error).name, 'BdCompatError');
          assert.match((err as Error).message, /expected an array/);
          return true;
        }
      );
    });
  });

  test('drifted show row (missing id) throws a compat error', () => {
    withFakeBd({ FAKE_BD_DRIFT: 'norow' }, () => {
      assert.throws(() => taskStore().get('t1'), /non-row shape/);
    });
  });

  test('actor resolves the bd claim identity', () => {
    withFakeBd({ BEADS_ACTOR: 'agent-x' }, () => {
      assert.equal(taskStore().actor?.(), 'agent-x');
    });
  });

  test('claimCapability declares an exclusive, actor-scoped claim — per store', () => {
    withFakeBd({}, log => {
      const s = taskStore();
      assert.deepEqual(s.claimCapability?.(), {
        strength: 'exclusive',
        identity: 'actor',
        authority: 'store',
      });
      s.claim('t1');
      assert.ok(
        logLines(log).some(l => l === 'update t1 --claim'),
        logLines(log).join('\n')
      );
    });
  });

  test('prefix parses the config value', () => {
    withFakeBd({ FAKE_BD_PREFIX: 'bro' }, () => {
      assert.equal(taskStore().prefix(), 'bro');
    });
  });

  test('prefix returns undefined when unset', () => {
    withFakeBd({ FAKE_BD_PREFIX: '' }, () => {
      assert.equal(taskStore().prefix(), undefined);
    });
  });

  test('prefix throws on backend failure — fail closed', () => {
    withFakeBd({ FAKE_BD_CONFIG_FAIL: '1' }, () => {
      assert.throws(() => taskStore().prefix(), /task store unreachable/);
    });
  });

  test('sync runs bare bd sync when remotes cannot be listed', () => {
    withFakeBd({ FAKE_BD_NO_DOLT: '1', FAKE_BD_SYNC_OUT: 'synced' }, log => {
      const out = taskStore().sync?.() ?? '';
      const call = logLines(log).find(l => l.startsWith('sync')) ?? '';
      assert.equal(call, 'sync');
      assert.match(out, /synced/);
    });
  });

  test('sync targets a bridged file-mirror remote with --remote', () => {
    // a real bare upstream + mirror on local paths — no network needed
    const dir = mkdtempSync(join(tmpdir(), 'bro-sync-bridge-'));
    try {
      const upstream = join(dir, 'upstream.git');
      const mirror = join(dir, 'mirror.git');
      const git = (...a: string[]) => testGit(a, { encoding: 'utf8' });
      git('init', '--bare', '-q', upstream);
      const tree = testGit(['-C', upstream, 'mktree', '--missing', '-z'], {
        encoding: 'utf8',
        input: '',
      }).trim();
      const head = git(
        '-C',
        upstream,
        '-c',
        'user.email=t@t',
        '-c',
        'user.name=t',
        'commit-tree',
        tree,
        '-m',
        'x'
      ).trim();
      git('-C', upstream, 'update-ref', 'refs/dolt/data', head);
      git('init', '--bare', '-q', mirror);
      git('-C', mirror, 'remote', 'add', 'origin', upstream);
      const remotes = JSON.stringify([{ name: 'origin', url: `git+file://${mirror}` }]);
      withFakeBd(
        { FAKE_BD_REMOTES: remotes, FAKE_BD_SYNC_OUT: 'synced', FAKE_BD_BEADS: dir },
        log => {
          const out = taskStore().sync?.() ?? '';
          const call = logLines(log).find(l => l.startsWith('sync')) ?? '';
          assert.equal(call, 'sync --remote origin');
          assert.match(out, /synced/);
          // the bridge's fetch leg landed the upstream dolt ref in the mirror
          assert.equal(git('-C', mirror, 'rev-parse', 'refs/dolt/data').trim(), head);
          // and no repoint — an already-file remote is honored in place
          assert.ok(
            !logLines(log).some(l => /remote (add|remove)/.test(l)),
            logLines(log).join('\n')
          );
        }
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('sync repoints a git+https remote at a managed mirror', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-sync-repoint-'));
    try {
      // a guaranteed-unresolvable host — the fetch leg fails on DNS in
      // ms, not on a connect timeout (filtered ports stall for minutes)
      const remotes = JSON.stringify([
        { name: 'origin', url: 'git+https://nonexistent.invalid/x.git' },
      ]);
      withFakeBd(
        { FAKE_BD_REMOTES: remotes, FAKE_BD_SYNC_OUT: 'synced', FAKE_BD_BEADS: dir },
        log => {
          const out = taskStore().sync?.() ?? '';
          const lines = logLines(log);
          assert.ok(
            lines.some(l => l === 'dolt remote remove origin'),
            lines.join('\n')
          );
          const add = lines.find(l => l.startsWith('dolt remote add origin ')) ?? '';
          const mirror = join(dir, 'dolt-mirror-origin.git');
          assert.equal(add, `dolt remote add origin git+file://${mirror}`);
          assert.ok(
            readFileSync(join(mirror, 'config'), 'utf8').includes('nonexistent.invalid/x.git')
          );
          const call = lines.find(l => l.startsWith('sync')) ?? '';
          assert.equal(call, 'sync --remote origin');
          // the dead upstream's fetch leg warns without breaking the sync
          assert.match(out, /bridge fetch .* failed|repointed origin/);
        }
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // spec bro-orcdv fixtures — upstream + bridge mirror pair, wired so
  // sync believes the mirror is remote "origin"
  const doltMirrorPair = (dir: string) => {
    const upstream = join(dir, 'upstream.git');
    const mirror = join(dir, 'mirror.git');
    const git = (...a: string[]) => testGit(a, { encoding: 'utf8' });
    git('init', '--bare', '-q', upstream);
    git('init', '--bare', '-q', mirror);
    git('-C', mirror, 'remote', 'add', 'origin', upstream);
    const remotes = JSON.stringify([{ name: 'origin', url: `git+file://${mirror}` }]);
    return { upstream, mirror, git, remotes };
  };

  test('sync withholds a mirror head whose manifest names missing tables', () => {
    // publishing an unbootstrappable head corrupts the store for every
    // replica's next bootstrap
    const dir = mkdtempSync(join(tmpdir(), 'bro-sync-corrupt-'));
    try {
      const { upstream, mirror, git, remotes } = doltMirrorPair(dir);
      // what a buggy dolt push leaves behind: manifest names a table
      // the tree lacks
      const t = 'a'.repeat(32);
      const gone = 'b'.repeat(32);
      doltStoreCommit(mirror, { manifest: doltManifest({ [t]: 1, [gone]: 1 }), [t]: 'x' });
      withFakeBd(
        { FAKE_BD_REMOTES: remotes, FAKE_BD_SYNC_OUT: 'synced', FAKE_BD_BEADS: dir },
        () => {
          const out = taskStore().sync?.() ?? '';
          assert.match(out, /publish withheld/);
          assert.ok(out.includes(gone), out);
          // the corrupt head never reached upstream
          assert.equal(git('ls-remote', upstream, 'refs/dolt/data'), '');
        }
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('sync publishes a mirror head whose manifest verifies', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-sync-healthy-'));
    try {
      const { upstream, mirror, git, remotes } = doltMirrorPair(dir);
      const t = 'a'.repeat(32);
      const head = doltStoreCommit(mirror, { manifest: doltManifest({ [t]: 1 }), [t]: 'x' });
      withFakeBd(
        { FAKE_BD_REMOTES: remotes, FAKE_BD_SYNC_OUT: 'synced', FAKE_BD_BEADS: dir },
        () => {
          const out = taskStore().sync?.() ?? '';
          assert.doesNotMatch(out, /withheld|unverifiable/);
          assert.equal(git('ls-remote', upstream, 'refs/dolt/data').split(/\s+/)[0], head);
        }
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('actor resolution', { skip: WIN32 }, () => {
  test('bdActor bounds the git config fallback — a wedged git drops to $USER', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-actor-hanging-git-'));
    writeFileSync(join(dir, 'git'), '#!/bin/sh\nexec /bin/sleep 30\n');
    chmodSync(join(dir, 'git'), 0o755);
    try {
      withFakeBd({}, () => {
        const prevPath = process.env.PATH;
        const prevUser = process.env.USER;
        process.env.PATH = `${dir}:${prevPath}`;
        process.env.USER = 'hook-user';
        try {
          const started = Date.now();
          assert.equal(bdActor(dir), 'hook-user');
          assert.ok(Date.now() - started < GIT_SYNC_PROBE_TIMEOUT_MS + 3_500);
        } finally {
          process.env.PATH = prevPath;
          if (prevUser === undefined) delete process.env.USER;
          else process.env.USER = prevUser;
        }
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('claimRemote', { skip: WIN32 }, () => {
  const SYNC_ENV = {
    FAKE_BD_NO_DOLT: '1',
    FAKE_BD_SYNC_OUT: 'synced',
    BEADS_ACTOR: 'worker-1',
  };

  test('won — the merged head still names us after publish', () => {
    withFakeBd({ ...SYNC_ENV, FAKE_BD_ASSIGNEE: 'worker-1' }, log => {
      assert.equal(claimRemote(taskStore(), 't1'), true);
      const calls = logLines(log);
      assert.ok(
        calls.some(l => l.includes('update t1 --claim')),
        calls.join('\n')
      );
      assert.ok(
        calls.some(l => l.startsWith('sync')),
        calls.join('\n')
      );
    });
  });

  test('raced — the merged head carries another owner; never reopen their claim', () => {
    withFakeBd({ ...SYNC_ENV, FAKE_BD_ASSIGNEE: 'worker-2' }, log => {
      assert.equal(claimRemote(taskStore(), 't1'), false);
      assert.ok(
        !logLines(log).some(l => l.includes('--status open')),
        'a raced claim must not reopen the winner row'
      );
    });
  });

  test('replicas sharing a git actor do not both verify the merged claim', () => {
    withFakeBd(
      { ...SYNC_ENV, BEADS_ACTOR: '', BD_ACTOR: '', FAKE_BD_ASSIGNEE: 'replica-a' },
      log => {
        try {
          process.env.BRO_SESSION_ID = 'replica-a';
          const first = claimRemote(taskStore(), 't1');
          process.env.BRO_SESSION_ID = 'replica-b';
          const second = claimRemote(taskStore(), 't1');
          assert.equal(first, true);
          assert.equal(second, false);
          const claims = logLines(log).filter(line => line.includes('--assignee'));
          assert.equal(claims.length, 2);
          assert.notEqual(claims[0], claims[1]);
        } finally {
          delete process.env.BRO_SESSION_ID;
        }
      }
    );
  });

  test('unprovable — sync failure undoes the local draft and rethrows', () => {
    withFakeBd({ ...SYNC_ENV, FAKE_BD_SYNC_FAIL: '1' }, log => {
      assert.throws(() => claimRemote(taskStore(), 't1'), /sync failed/);
      assert.ok(
        logLines(log).some(l => l.includes('update t1 --status open')),
        'an unpublished claim must be undone locally'
      );
    });
  });
});

describe('bdSyncTimeoutMs (bro-lvj0j)', () => {
  test('a small store keeps the 120s default', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-sync-ms-'));
    writeFileSync(join(dir, 'f'), 'x');
    assert.equal(bdSyncTimeoutMs(dir), 120_000);
    rmSync(dir, { recursive: true, force: true });
  });

  test('the budget scales past the first GiB', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-sync-ms-'));
    // sparse file — 1.5GiB of store without paying the write
    const fd = openSync(join(dir, 'big'), 'w');
    ftruncateSync(fd, Math.floor(1.5 * 1024 * 1024 * 1024));
    closeSync(fd);
    const ms = bdSyncTimeoutMs(dir);
    assert.ok(ms > 120_000, `expected scaling, got ${ms}`);
    rmSync(dir, { recursive: true, force: true });
  });

  test('BRO_BD_SYNC_TIMEOUT_MS wins over everything', () => {
    process.env.BRO_BD_SYNC_TIMEOUT_MS = '47000';
    try {
      assert.equal(bdSyncTimeoutMs(undefined), 47_000);
    } finally {
      delete process.env.BRO_BD_SYNC_TIMEOUT_MS;
    }
  });
});

describe('mergeSlotOwnerName', () => {
  test('strong process identity uses the bro-pid holder contract', () => {
    const name = mergeSlotOwnerName('devin', 'host a', process.pid, 'machine-x');
    if (name === 'devin') {
      // platforms without a numeric starttime/machine token intentionally
      // keep the legacy holder rather than risking a false stale-owner verdict
      assert.equal(process.platform === 'linux', false);
      return;
    }
    const fields = name.split('|');
    assert.equal(fields[0], 'bro-pid');
    assert.equal(fields[1], 'machine-x');
    assert.equal(fields[2], String(process.pid));
    assert.notEqual(decodeURIComponent(fields[3] ?? ''), '');
    assert.equal(fields[4], 'devin');
  });
});
