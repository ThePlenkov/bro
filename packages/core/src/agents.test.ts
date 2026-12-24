import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  acquireAgentRegistryLock,
  agentEntryBlocked,
  agentRegistryPath,
  agentsSection,
  claimStep,
  classifyExitCause,
  classifyExitCauseParts,
  mintAdhocStep,
  mintAgentId,
  patchAgentRegistry,
  probeStep,
  rateBackoffBaseMs,
  rateDeathBackoff,
  readAgentRegistry,
  readAgentRegistryAsync,
  removeAgentRegistryEntries,
  rebindStep,
  SpawnError,
  withAgentRegistryLock,
  writeAgentRegistry,
} from './agents.ts';
import { bdAt } from './bd.ts';
import { lockHolderPid } from './filelock.ts';
import { scrubEnv, testGit } from './testkit.ts';

// ambient repo/agent/store pins must not reach fixture git children
// or the code-under-test spawns — scrub once, restore after the file
after(scrubEnv());

const withRepo = (fn: (dir: string) => void): void => {
  const dir = mkdtempSync(join(tmpdir(), 'bro-agents-'));
  try {
    testGit(['init', '-q', dir]);
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const withRepoAsync = async (fn: (dir: string) => Promise<void>): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), 'bro-agents-'));
  try {
    testGit(['init', '-q', dir]);
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/** Minimal bd shim — a JSON-file store. `show`/`update --claim`/
 *  `update --assignee` cover the claim probes the facade makes. */
const FAKE_BD = `#!/usr/bin/env node
const fs = require('node:fs')
const DB = process.env.BEADS_DIR + '/store.json'
const load = () => { try { return JSON.parse(fs.readFileSync(DB, 'utf8')) } catch { return { rows: [] } } }
const save = (db) => fs.writeFileSync(DB, JSON.stringify(db))
const args = process.argv.slice(2).filter((a) => a !== '--json')
const row = (id) => load().rows.find((r) => r.id === id)
if (args[0] === 'show') {
  const r = row(args[1])
  if (!r) { console.error('not found: ' + args[1]); process.exit(1) }
  process.stdout.write(JSON.stringify([r]) + '\\n')
} else if (args[0] === 'update') {
  const db = load()
  const r = db.rows.find((x) => x.id === args[1])
  if (!r) { console.error('not found: ' + args[1]); process.exit(1) }
  for (let i = 2; i < args.length; i++) {
    const k = args[i].slice(2)
    if (k === 'claim') {
      if (r.status === 'in_progress') { console.error('already claimed'); process.exit(1) }
      r.status = 'in_progress'
      r.assignee = 'claimer'
    } else {
      r[k] = args[++i]
    }
  }
  save(db)
} else {
  console.error('unhandled: ' + args.join(' ')); process.exit(1)
}
`;

/** Child writer for the inter-process lock test — an independent
 *  process contending on one registry. argv: dir, module-url, molStep,
 *  iterations. No static imports: the file lands in a bare tmpdir so
 *  node runs it as CJS; dynamic import() loads the ESM source. */
const LOCK_WORKER = `const [dir, mod, me, iters] = process.argv.slice(2)
const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const main = async () => {
  const { patchAgentRegistry, readAgentRegistry, writeAgentRegistry, withAgentRegistryLock } = await import(mod)
  for (let i = 0; i < Number(iters); i++) {
    withAgentRegistryLock(dir, () => {
      const reg = readAgentRegistry(dir)
      nap(5) // hold the section so contenders really queue on the lock
      const n = (reg.counter?.n ?? 0) + 1
      reg.counter = { agentId: 'counter', backend: 'native', spawnedAt: 't', n }
      writeAgentRegistry(dir, reg)
    })
    patchAgentRegistry(dir, me, { agentId: me, backend: 'native', spawnedAt: 't', seq: i })
  }
}
main().then(
  () => process.exit(0),
  (e) => { console.error(e); process.exit(1) }
)
`;

const withFakeBd = (fn: (binDir: string) => void): void => {
  const dir = mkdtempSync(join(tmpdir(), 'bro-fakebd-'));
  try {
    writeFileSync(join(dir, 'bd'), FAKE_BD);
    execFileSync('chmod', ['+x', join(dir, 'bd')]);
    const prev = process.env.PATH;
    process.env.PATH = `${dir}:${prev}`;
    try {
      fn(dir);
    } finally {
      process.env.PATH = prev;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/** PATH with no bd on it at all — spawnSync reports ENOENT, which is
 *  the store being down, not a refused operation. */
const withNoBd = (fn: () => void): void => {
  const dir = mkdtempSync(join(tmpdir(), 'bro-nobd-'));
  try {
    const prev = process.env.PATH;
    process.env.PATH = dir;
    try {
      fn();
    } finally {
      process.env.PATH = prev;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const seedStore = (dir: string, rows: Record<string, unknown>[]): string => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'store.json'), JSON.stringify({ rows }));
  return dir;
};

const withStore = (rows: Record<string, unknown>[], fn: (store: string) => void): void => {
  const dir = mkdtempSync(join(tmpdir(), 'bro-beads-'));
  try {
    fn(seedStore(dir, rows));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe('agentRegistryPath', () => {
  test('resolves to <git-common-dir>/bro/agents.json', () => {
    withRepo(dir => {
      // macOS exposes the system temp directory through /tmp, while git
      // resolves the common dir. Compare the paths they name, not their
      // lexical spelling.
      assert.equal(agentRegistryPath(dir), join(realpathSync(dir), '.git', 'bro', 'agents.json'));
    });
  });

  test('null outside a git repo', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-agents-'));
    try {
      assert.equal(agentRegistryPath(dir), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('agent registry IO', () => {
  test('round-trips entries; absent dir reads empty', () => {
    withRepo(dir => {
      assert.deepEqual(readAgentRegistry(dir), {});
      writeAgentRegistry(dir, {
        'bro-x': {
          agentId: 'native-ab12',
          backend: 'native',
          spawnedAt: '2026-01-01T00:00:00Z',
          pid: 42,
        },
      });
      const reg = readAgentRegistry(dir);
      assert.equal(reg['bro-x']!.agentId, 'native-ab12');
      assert.equal(reg['bro-x']!.pid, 42);
    });
  });

  test('the async registry read round-trips the same entries without the sync path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-agents-async-'));
    try {
      testGit(['init', '-q', dir]);
      writeAgentRegistry(dir, {
        'bro-async': { agentId: 'native-async', backend: 'native', spawnedAt: 't', pid: 43 },
      });
      const reg = await readAgentRegistryAsync(dir);
      assert.equal(reg['bro-async']!.agentId, 'native-async');
      assert.equal(reg['bro-async']!.pid, 43);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('torn entries (no agentId/backend) are dropped on read', () => {
    withRepo(dir => {
      const path = agentRegistryPath(dir)!;
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(
        path,
        JSON.stringify({
          good: { agentId: 'a', backend: 'native', spawnedAt: 't' },
          bad: { pid: 1 },
        })
      );
      const reg = readAgentRegistry(dir);
      assert.equal(Object.keys(reg).length, 1);
      assert.equal(reg['good']!.agentId, 'a');
    });
  });

  test('malformed json throws — corruption is degradation, not emptiness', () => {
    withRepo(dir => {
      const path = agentRegistryPath(dir)!;
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, '{oops');
      assert.throws(() => readAgentRegistry(dir), SyntaxError);
    });
  });

  test('patch merges over the existing entry and preserves extras', () => {
    withRepo(dir => {
      patchAgentRegistry(dir, 'bro-x', {
        agentId: 'native-ab12',
        backend: 'native',
        spawnedAt: 't0',
        pid: 42,
      });
      patchAgentRegistry(dir, 'bro-x', { exitStatus: 3 });
      const e = readAgentRegistry(dir)['bro-x']!;
      assert.equal(e.pid, 42);
      assert.equal(e.exitStatus, 3);
      assert.equal(e.agentId, 'native-ab12');
    });
  });

  test('a stopped stamp cascades to retained attempts (spec bro-1x7p)', () => {
    withRepo(dir => {
      patchAgentRegistry(dir, 'bro-x', {
        agentId: 'native-ab12',
        backend: 'native',
        spawnedAt: 't0',
        attempts: [{ provider: 'kilo', cause: 'quota', spawnedAt: 't0' }],
      });
      patchAgentRegistry(dir, 'bro-x', { stopped: true });
      const e = readAgentRegistry(dir)['bro-x']!;
      assert.equal(e.stopped, true);
      assert.deepEqual(e.attempts, [
        { provider: 'kilo', cause: 'quota', spawnedAt: 't0', stopped: true },
      ]);
      // an ordinary patch leaves the attempts stamps alone
      patchAgentRegistry(dir, 'bro-x', { exitStatus: 3 });
      assert.deepEqual(readAgentRegistry(dir)['bro-x']!.attempts, e.attempts);
    });
  });

  test('remove skips an entry rewritten since the observed snapshot', () => {
    withRepo(dir => {
      patchAgentRegistry(dir, 'bro-x', {
        agentId: 'native-ab12',
        backend: 'native',
        spawnedAt: 't0',
        pid: 42,
      });
      // the fingerprint of what status saw — exit 0, pid 42
      const seen = new Map([['bro-x', { agentId: 'native-ab12', spawnedAt: 't0', pid: 42 }]]);
      // a respawn lands between snapshot and removal
      patchAgentRegistry(dir, 'bro-x', { agentId: 'native-ab12', spawnedAt: 't1', pid: 99 });
      assert.deepEqual(removeAgentRegistryEntries(dir, ['bro-x'], seen), []);
      assert.equal(readAgentRegistry(dir)['bro-x']!.pid, 99);
      // same entry still observed → removed
      const now = new Map([['bro-x', { agentId: 'native-ab12', spawnedAt: 't1', pid: 99 }]]);
      assert.deepEqual(removeAgentRegistryEntries(dir, ['bro-x'], now), ['bro-x']);
      assert.equal(readAgentRegistry(dir)['bro-x'], undefined);
    });
  });
});

describe('registry lock', () => {
  test('withAgentRegistryLock re-enters — a patch inside the section works', () => {
    withRepo(dir => {
      const order: string[] = [];
      withAgentRegistryLock(dir, () => {
        order.push('outer');
        patchAgentRegistry(dir, 'bro-x', {
          agentId: 'native-ab12',
          backend: 'native',
          spawnedAt: 't0',
        });
        order.push('inner');
      });
      assert.deepEqual(order, ['outer', 'inner']);
      assert.equal(readAgentRegistry(dir)['bro-x']!.agentId, 'native-ab12');
      // released — no lock file left behind
      assert.equal(existsSync(`${agentRegistryPath(dir)!}.lock`), false);
    });
  });

  test('a stale LEGACY lock file (crashed holder) is broken, not waited on', () => {
    withRepo(dir => {
      const lock = `${agentRegistryPath(dir)!}.lock`;
      mkdirSync(dirname(lock), { recursive: true });
      writeFileSync(lock, 'dead holder');
      const past = new Date(Date.now() - 120_000);
      utimesSync(lock, past, past);
      const release = acquireAgentRegistryLock(dir);
      release();
      assert.equal(existsSync(lock), false);
    });
  });

  test('a stale lock DIR (crashed holder) is broken, not waited on', () => {
    withRepo(dir => {
      const lock = `${agentRegistryPath(dir)!}.lock`;
      mkdirSync(lock, { recursive: true });
      writeFileSync(join(lock, 'h-99999999'), '99999999:gone');
      const release = acquireAgentRegistryLock(dir);
      release();
      assert.equal(existsSync(lock), false);
    });
  });

  test('a live holder’s LEGACY lock file is never stolen — the contender fails, the lock survives', () => {
    withRepo(dir => {
      const lock = `${agentRegistryPath(dir)!}.lock`;
      mkdirSync(dirname(lock), { recursive: true });
      // a real holder token is <pid>:<hex>; our own pid is alive and the
      // file is way past the old age-only break — a slow-but-alive
      // backend start (gascity's multi-minute section) must not be
      // double-entered
      writeFileSync(lock, `${process.pid}:cafe`);
      const past = new Date(Date.now() - 10 * 60_000);
      utimesSync(lock, past, past);
      assert.throws(() => acquireAgentRegistryLock(dir, { waitMs: 200 }), /lock held/);
      assert.equal(readFileSync(lock, 'utf8'), `${process.pid}:cafe`);
    });
  });

  test('a live holder’s lock DIR is never stolen — the contender fails, the dir survives', () => {
    withRepo(dir => {
      const lock = `${agentRegistryPath(dir)!}.lock`;
      mkdirSync(lock, { recursive: true });
      writeFileSync(join(lock, `h-${process.pid}`), `${process.pid}:alien`);
      const ino = statSync(lock).ino;
      assert.throws(() => acquireAgentRegistryLock(dir, { waitMs: 200 }), /lock held/);
      assert.equal(statSync(lock).ino, ino);
      assert.equal(readFileSync(join(lock, `h-${process.pid}`), 'utf8'), `${process.pid}:alien`);
    });
  });

  test('a dead-pid LEGACY lock file is broken — the contender recovers the section', () => {
    withRepo(dir => {
      const lock = `${agentRegistryPath(dir)!}.lock`;
      mkdirSync(dirname(lock), { recursive: true });
      // a pid that has already exited — spawnSync returns after death
      const dead = spawnSync(process.execPath, ['-e', '']).pid!;
      writeFileSync(lock, `${dead}:cafe`);
      const past = new Date(Date.now() - 120_000);
      utimesSync(lock, past, past);
      const release = acquireAgentRegistryLock(dir, { waitMs: 5_000 });
      assert.equal(lockHolderPid(lock), process.pid);
      release();
      assert.equal(existsSync(lock), false);
    });
  });

  test('a dead-pid lock DIR is broken — the contender recovers the section', () => {
    withRepo(dir => {
      const lock = `${agentRegistryPath(dir)!}.lock`;
      mkdirSync(lock, { recursive: true });
      const dead = spawnSync(process.execPath, ['-e', '']).pid!;
      writeFileSync(join(lock, `h-${dead}`), `${dead}:cafe`);
      const release = acquireAgentRegistryLock(dir, { waitMs: 5_000 });
      // the recovery must actually hold — a steal that skipped
      // acquisition would pass the absent-after-release check anyway
      assert.equal(lockHolderPid(lock), process.pid);
      release();
      assert.equal(existsSync(lock), false);
    });
  });

  test('release never removes a lock a contender re-acquired — legacy file successor', () => {
    withRepo(dir => {
      const lock = `${agentRegistryPath(dir)!}.lock`;
      mkdirSync(dirname(lock), { recursive: true });
      const release = acquireAgentRegistryLock(dir);
      // our section overran the stale window: the dir was broken and
      // the path re-claimed as a legacy file by another holder —
      // releasing must not delete THEIRS
      rmSync(lock, { recursive: true });
      writeFileSync(lock, 'other-holder');
      release();
      assert.equal(readFileSync(lock, 'utf8'), 'other-holder');
    });
  });

  test('release never removes a lock a contender re-acquired — dir successor', () => {
    withRepo(dir => {
      const lock = `${agentRegistryPath(dir)!}.lock`;
      mkdirSync(dirname(lock), { recursive: true });
      const release = acquireAgentRegistryLock(dir);
      // same race, successor is a dir instance: our release's
      // unlink-by-name misses inside a foreign dir and its conditional
      // rmdir refuses a non-empty, foreign-inode instance
      rmSync(lock, { recursive: true });
      mkdirSync(lock);
      writeFileSync(join(lock, 'h-99999999'), '99999999:other');
      release();
      assert.equal(readFileSync(join(lock, 'h-99999999'), 'utf8'), '99999999:other');
    });
  });

  test('a lost patch is impossible under the lock — independent processes serialize', async () => {
    await withRepoAsync(async dir => {
      const workerDir = mkdtempSync(join(tmpdir(), 'bro-lockworker-'));
      try {
        const worker = join(workerDir, 'worker.ts');
        writeFileSync(worker, LOCK_WORKER);
        const mod = new URL('./agents.ts', import.meta.url).href;
        const writers = 4;
        const iters = 8;
        const kids = Array.from({ length: writers }, (_, i) =>
          spawn(process.execPath, [worker, dir, mod, `w${i}`, String(iters)], {
            stdio: ['ignore', 'ignore', 'pipe'],
          })
        );
        const exits = await Promise.all(
          kids.map(
            k =>
              new Promise<{ code: number | null; err: string }>(resolve => {
                let err = '';
                // utf8 decode per-chunk would split multi-byte sequences
                // into U+FFFD — setEncoding joins them stream-aware
                k.stderr!.setEncoding('utf8');
                k.stderr!.on('data', (d: string) => (err += d));
                k.on('close', code => resolve({ code, err }));
              })
          )
        );
        exits.forEach((r, i) => assert.equal(r.code, 0, `writer w${i}: ${r.err}`));
        const reg = readAgentRegistry(dir);
        // every locked read-modify-write landed — a lost update drops the count
        assert.equal(reg['counter']!.n, writers * iters);
        for (let i = 0; i < writers; i++) {
          assert.equal(reg[`w${i}`]!.seq, iters - 1);
        }
        assert.equal(existsSync(`${agentRegistryPath(dir)!}.lock`), false);
      } finally {
        rmSync(workerDir, { recursive: true, force: true });
      }
    });
  });
});

describe('mintAgentId', () => {
  test('backend-prefixed hex, unique per call', () => {
    const a = mintAgentId('native');
    const b = mintAgentId('native');
    assert.match(a, /^native-[0-9a-f]{8}$/);
    assert.notEqual(a, b);
  });
});

describe('mintAdhocStep', () => {
  test('adhoc-<8hex>, unique per call; no registry outside a repo', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-adhoc-'));
    try {
      const a = mintAdhocStep(dir);
      const b = mintAdhocStep(dir);
      assert.match(a, /^adhoc-[0-9a-f]{8}$/);
      assert.notEqual(a, b);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('re-mints while the candidate keys a registry entry — the hit row is never rewritten', () => {
    withRepo(dir => {
      writeAgentRegistry(dir, {
        'adhoc-taken': { agentId: 'native-old', backend: 'native', spawnedAt: 't' },
        'bro-x1': { agentId: 'native-x', backend: 'native', spawnedAt: 't' },
      });
      const scripted = ['adhoc-taken', 'adhoc-taken', 'adhoc-free1'];
      let i = 0;
      const id = mintAdhocStep(dir, () => {
        // an under-seeded script must fail loudly, not mint `undefined`
        if (i >= scripted.length) throw new Error('scripted mint exhausted');
        return scripted[i++]!;
      });
      assert.equal(id, 'adhoc-free1');
      assert.equal(i, 3, 'both taken candidates re-minted');
      const reg = readAgentRegistry(dir);
      assert.equal(reg['adhoc-taken']!.agentId, 'native-old');
      assert.equal(Object.keys(reg).length, 2);
    });
  });
});

describe('shared-store claims', () => {
  test('probeStep reads status/assignee; missing bead → undefined', () => {
    withFakeBd(() => {
      withStore([{ id: 'fx-1', status: 'in_progress', assignee: 'me' }], store => {
        const p = probeStep(store, 'fx-1');
        assert.equal(p!.status, 'in_progress');
        assert.equal(p!.assignee, 'me');
        assert.equal(probeStep(store, 'fx-nope'), undefined);
      });
    });
  });

  test('claimStep flips to in_progress; a second claim throws SpawnError', () => {
    withFakeBd(() => {
      withStore([{ id: 'fx-1', status: 'open' }], store => {
        claimStep(store, 'fx-1');
        assert.equal(probeStep(store, 'fx-1')!.status, 'in_progress');
        assert.throws(
          () => claimStep(store, 'fx-1'),
          e => e instanceof SpawnError && e.kind === 'conflict'
        );
      });
    });
  });

  test('an unspawnable bd maps claim/rebind failures to unavailable, not conflict', () => {
    withNoBd(() => {
      const r = bdAt('/anywhere', ['show', 'fx-1', '--json']);
      assert.equal(r.ran, false);
      assert.throws(
        () => claimStep('/anywhere', 'fx-1'),
        e => e instanceof SpawnError && e.kind === 'unavailable'
      );
      assert.throws(
        () => rebindStep('/anywhere', 'fx-1', 'worker'),
        e => e instanceof SpawnError && e.kind === 'unavailable'
      );
    });
  });

  test('rebindStep moves the assignee without touching status', () => {
    withFakeBd(() => {
      withStore([{ id: 'fx-1', status: 'in_progress', assignee: 'dead-worker' }], store => {
        rebindStep(store, 'fx-1', 'new-worker');
        const p = probeStep(store, 'fx-1');
        assert.equal(p!.status, 'in_progress');
        assert.equal(p!.assignee, 'new-worker');
      });
    });
  });

  test('bdAt reports bd failure without throwing', () => {
    withFakeBd(() => {
      withStore([], store => {
        const r = bdAt(store, ['bogus']);
        assert.equal(r.code, 1);
        // bd ran and refused — a real non-zero exit, not degradation
        assert.equal(r.ran, true);
        assert.match(r.err, /unhandled/);
      });
    });
  });
});

describe('classifyExitCause', () => {
  test('exit 0 is ok regardless of the log text', () => {
    assert.equal(classifyExitCause('rate limit warnings everywhere', 0).cause, 'ok');
    assert.equal(classifyExitCause('', 0).cause, 'ok');
  });

  test('the same rc=1 splits crash from rate_limited on text, not code', () => {
    assert.equal(classifyExitCause('TypeError: x is not a function', 1).cause, 'crash');
    assert.equal(classifyExitCause('Reached free model rate limit', 1).cause, 'rate_limited');
    assert.equal(classifyExitCause('HTTP 429 too many requests', 1).cause, 'rate_limited');
    // identifier forms — the suffix continues with word chars
    assert.equal(classifyExitCause('rate_limit_exceeded', 1).cause, 'rate_limited');
    assert.equal(classifyExitCause('RateLimitError: slow down', 1).cause, 'rate_limited');
    // requests-per-window phrasing
    assert.equal(classifyExitCause('30 requests per minute exceeded', 1).cause, 'rate_limited');
  });

  test('quota and auth classify from their own phrasing', () => {
    assert.equal(classifyExitCause('insufficient credits — quota exhausted', 1).cause, 'quota');
    assert.equal(classifyExitCause('billing hard limit exceeded', 1).cause, 'quota');
    // a bare 'billing' mention is not a wall — transient billing-service
    // errors must not pin the quota block that only `bro agents down` lifts
    assert.equal(classifyExitCause('billing service unavailable — retrying', 1).cause, 'crash');
    assert.equal(classifyExitCause('account suspended — unpaid billing invoice', 1).cause, 'quota');
    // punctuation-separated wall words still reach billing — a colon is
    // a separator, not a wall between the keyword and its state
    assert.equal(classifyExitCause('billing: account disabled', 1).cause, 'quota');
    // Vague billing states require a payment-domain object. A webhook
    // missing an event id is an operational failure, not an account wall.
    assert.equal(classifyExitCause('billing webhook missing event id', 1).cause, 'crash');
    assert.equal(classifyExitCause('billing payment missing', 1).cause, 'quota');
    assert.equal(classifyExitCause('invoice invalid for billing account', 1).cause, 'quota');
    // Account information is also a billing wall even without a payment
    // noun: the operator must repair the billing profile.
    assert.equal(classifyExitCause('billing info missing', 1).cause, 'quota');
    assert.equal(classifyExitCause('401 Unauthorized: invalid api key', 1).cause, 'auth');
    assert.equal(classifyExitCause('token expired — not authenticated', 1).cause, 'auth');
    assert.equal(classifyExitCause('error: expired API key', 1).cause, 'auth');
  });

  test('a provider reset rides the classification', () => {
    const now = Date.parse('2026-10-05T20:00:00Z');
    assert.equal(
      classifyExitCause('rate limit — retry-after: 90', 1, now).resetAt,
      '2026-10-05T20:01:30.000Z'
    );
    assert.equal(
      classifyExitCause('rate limit, try again in 2 hours', 1, now).resetAt,
      '2026-10-05T22:01:30.000Z' // fuzzy prose forms carry the safety margin
    );
    assert.equal(
      classifyExitCause('quota resets at 2026-10-06T00:00:00Z', 1, now).resetAt,
      '2026-10-06T00:00:00.000Z'
    );
    assert.equal(
      classifyExitCause(
        'Reached free model rate limit. Please try again at 2026-10-06T00:00:00Z',
        1,
        now
      ).resetAt,
      '2026-10-06T00:10:00.000Z'
    );
    assert.equal(
      classifyExitCause('x-ratelimit-reset: 1759700000', 1, now).resetAt,
      new Date(1759700000 * 1000).toISOString()
    );
    // Retry-After's HTTP-date form parses too
    assert.equal(
      classifyExitCause('rate limit — retry-after: Wed, 07 Oct 2026 07:28:00 GMT', 1, now).resetAt,
      '2026-10-07T07:28:00.000Z'
    );
    // an absurd delay is out of Date range — no throw, no reset
    assert.equal(
      classifyExitCause('rate limit — retry-after: 99999999999999999', 1, now).resetAt,
      undefined
    );
    // no reset reported → undefined, the caller's block stays held
    assert.equal(classifyExitCause('rate limit reached', 1, now).resetAt, undefined);
  });

  test('crash carries no reset', () => {
    assert.deepEqual(classifyExitCause('segfault', 139), { cause: 'crash' });
  });

  test('multi-unit duration phrases sum every pair (bro-9eeld)', () => {
    const now = Date.parse('2026-10-27T17:04:50Z');
    // the observed truncation: '1 hour 55 minutes' parsed as +1h while
    // the quote meant 19:01 — every pair counts, plus the margin
    assert.equal(
      classifyExitCause('rate limit, try again in 1 hour 55 minutes', 1, now).resetAt,
      '2026-10-27T19:01:20.000Z'
    );
    assert.equal(
      classifyExitCause('rate limit, retry in 1 hour and 30 minutes', 1, now).resetAt,
      '2026-10-27T18:36:20.000Z'
    );
    assert.equal(
      classifyExitCause('rate limit, resets in 1h 30m', 1, now).resetAt,
      '2026-10-27T18:36:20.000Z'
    );
    // compact pairs carry no separator — '1h30m' is 90m, not 1h
    assert.equal(
      classifyExitCause('rate limit, try again in 1h30m', 1, now).resetAt,
      '2026-10-27T18:36:20.000Z'
    );
    // 'ms' is milliseconds — a sub-second reset, not minutes
    assert.equal(
      classifyExitCause('rate limit, retry in 500ms', 1, now).resetAt,
      '2026-10-27T17:06:20.500Z'
    );
  });

  test('an earlier non-duration phrase cannot hide a later reset (bro-9eeld)', () => {
    const now = Date.parse('2026-10-27T17:04:50Z');
    // 'retry in the app' matches the phrase regex but carries no
    // duration — the later 'try again in 5 minutes' still lands
    assert.equal(
      classifyExitCause('rate limit — retry in the app or try again in 5 minutes', 1, now).resetAt,
      '2026-10-27T17:11:20.000Z'
    );
    // an unrelated word after a number is not a unit — 'more' must
    // not add 5 minutes onto the 30-second hold
    assert.equal(
      classifyExitCause('rate limit, retry in 30 seconds or 5 more', 1, now).resetAt,
      '2026-10-27T17:06:50.000Z'
    );
    // and a bare 'h'/'s' word alone still parses, while prose like
    // '5 minutes' stays exact — 'mint' is not minutes
    assert.equal(
      classifyExitCause('rate limit, try again in 1 h', 1, now).resetAt,
      '2026-10-27T18:06:20.000Z'
    );
  });

  test('the quoted clock mark beats the relative paraphrase (bro-9eeld)', () => {
    // the churn message verbatim — 'in 54 minutes' read as 18:59:44
    // while the mark said 19:01; the mark wins, plus margin
    const now = Date.parse('2026-10-27T18:05:44Z');
    assert.equal(
      classifyExitCause('rate limit — try again in 54 minutes (reset at 19:01 UTC)', 1, now)
        .resetAt,
      '2026-10-27T19:02:30.000Z'
    );
    // bare 'at HH:MM' inside reset context parses too — absent zone is UTC
    assert.equal(
      classifyExitCause('rate limit — resets in 54 minutes (at 19:01)', 1, now).resetAt,
      '2026-10-27T19:02:30.000Z'
    );
  });

  test('a day-ambiguous clock mark resolves to the nearest occurrence', () => {
    // an hour ahead — today's mark wins
    assert.equal(
      classifyExitCause('rate limit — reset at 20:00 UTC', 1, Date.parse('2026-10-27T19:00:00Z'))
        .resetAt,
      '2026-10-27T20:01:30.000Z'
    );
    // past-midnight rollover — 23:50 with a 00:01 mark means tomorrow
    assert.equal(
      classifyExitCause('rate limit — reset at 00:01 UTC', 1, Date.parse('2026-10-27T23:50:00Z'))
        .resetAt,
      '2026-10-28T00:02:30.000Z'
    );
    // a mark already past reads as the lifted wall — lazy classification
    // lands hours after the death and must not roll a stale quote +24h
    assert.equal(
      classifyExitCause('rate limit — reset at 19:01 UTC', 1, Date.parse('2026-10-27T20:00:00Z'))
        .resetAt,
      '2026-10-27T19:02:30.000Z'
    );
    // a previous-EVENING mark read just after midnight belongs to
    // yesterday — rolling it to tonight would fabricate a day-long hold
    assert.equal(
      classifyExitCause('rate limit — reset at 23:30 UTC', 1, Date.parse('2026-10-28T00:15:00Z'))
        .resetAt,
      '2026-10-27T23:31:30.000Z'
    );
  });

  test('an exact protocol reset beats a fuzzy clock mark in the same message', () => {
    const now = Date.parse('2026-10-05T20:00:00Z');
    // retry-after is the provider's exact word — the paraphrased clock
    // mark (19:01+margin) must not win over it
    assert.equal(
      classifyExitCause('rate limit — retry-after: 90 (reset at 19:01 UTC)', 1, now).resetAt,
      '2026-10-05T20:01:30.000Z'
    );
  });

  test('a clock mark with an unsupported zone is not read as UTC', () => {
    const now = Date.parse('2026-10-27T18:05:44Z');
    assert.equal(classifyExitCause('rate limit — reset at 19:01 PST', 1, now).resetAt, undefined);
    // an offset after the zone is not part of the mark either
    assert.equal(classifyExitCause('rate limit — reset at 19:01 UTC+2', 1, now).resetAt, undefined);
  });

  test('a prose timestamp cannot fabricate a wall reset', () => {
    const now = Date.parse('2026-10-27T18:05:44Z');
    // 'at' outside reset context — a log timestamp, not a quoted mark
    assert.equal(
      classifyExitCause('rate limit hit, worker died at 18:05:44', 1, now).resetAt,
      undefined
    );
    // 'already at' must not anchor on 'ready'
    assert.equal(
      classifyExitCause('rate limit — already at 19:01 when it failed', 1, now).resetAt,
      undefined
    );
    // a parenthesized EVENT time is not a reset mark either — parens
    // alone are not context, the mark needs a reset-ish keyword
    assert.equal(
      classifyExitCause('rate limit hit, request failed (at 18:05)', 1, now).resetAt,
      undefined
    );
    // a full ISO date after 'at' stays isoReset's, exact — no margin
    assert.equal(
      classifyExitCause('quota resets at 2026-10-06T00:00:00Z', 1, now).resetAt,
      '2026-10-06T00:00:00.000Z'
    );
  });
});

describe('rateBackoffBaseMs', () => {
  test('BRO_RATE_BACKOFF_BASE_MS overrides the ramp unit and invalid input fails loud', () => {
    const prev = process.env.BRO_RATE_BACKOFF_BASE_MS;
    try {
      delete process.env.BRO_RATE_BACKOFF_BASE_MS;
      assert.equal(rateBackoffBaseMs(), 30_000);
      process.env.BRO_RATE_BACKOFF_BASE_MS = '250';
      assert.equal(rateBackoffBaseMs(), 250);
      process.env.BRO_RATE_BACKOFF_BASE_MS = 'fast';
      assert.throws(() => rateBackoffBaseMs(), /positive millisecond number/);
    } finally {
      if (prev === undefined) delete process.env.BRO_RATE_BACKOFF_BASE_MS;
      else process.env.BRO_RATE_BACKOFF_BASE_MS = prev;
    }
  });
});

describe('rateDeathBackoff', () => {
  const spawnedAt = '2026-10-27T18:05:33Z';
  const spawned = Date.parse(spawnedAt);
  const reported = '2026-10-27T19:02:30.000Z';

  test('an instant rate death escalates the recorded hold', () => {
    const exit = spawned + 11_000; // died 11s in — no real work happened
    const b = rateDeathBackoff({ spawnedAt }, 'rate_limited', reported, exit);
    assert.equal(b.streak, 1);
    assert.equal(b.resetAt, '2026-10-27T19:03:00.000Z'); // reported + 30s
  });

  test('the configured ramp unit drives the recorded hold', () => {
    const prev = process.env.BRO_RATE_BACKOFF_BASE_MS;
    process.env.BRO_RATE_BACKOFF_BASE_MS = '250';
    try {
      const spawned = '2026-10-27T17:59:59.000Z';
      const exit = Date.parse(spawned) + 1_000;
      const b = rateDeathBackoff({ spawnedAt: spawned }, 'rate_limited', undefined, exit);
      assert.equal(b.resetAt, undefined);
      const reported = '2026-10-27T18:00:01.000Z';
      const c = rateDeathBackoff({ spawnedAt: spawned }, 'rate_limited', reported, exit);
      assert.equal(Date.parse(c.resetAt!), Date.parse(reported) + 250);
    } finally {
      if (prev === undefined) delete process.env.BRO_RATE_BACKOFF_BASE_MS;
      else process.env.BRO_RATE_BACKOFF_BASE_MS = prev;
    }
  });

  test('the second consecutive instant death doubles the added wait', () => {
    const exit = spawned + 9_000;
    const b = rateDeathBackoff(
      { spawnedAt, rateStreak: 1 },
      'rate_limited',
      '2026-10-27T20:01:00.000Z',
      exit
    );
    assert.equal(b.streak, 2);
    assert.equal(b.resetAt, '2026-10-27T20:02:00.000Z'); // reported + 60s
  });

  test('a stale reported mark escalates from the death, not the past', () => {
    const exit = spawned + 12_000;
    const b = rateDeathBackoff({ spawnedAt }, 'rate_limited', '2026-10-27T18:00:00.000Z', exit);
    assert.equal(b.streak, 1);
    assert.equal(b.resetAt, new Date(exit + 30_000).toISOString());
  });

  test('a slower death did real work — reported passes through, streak clears', () => {
    const exit = spawned + 300_000; // 5 minutes in
    const b = rateDeathBackoff({ spawnedAt, rateStreak: 3 }, 'rate_limited', reported, exit);
    assert.deepEqual(b, { streak: 0, resetAt: reported });
    // any other cause clears too — a crash is not a rate-wall datapoint
    assert.equal(
      rateDeathBackoff({ spawnedAt, rateStreak: 3 }, 'crash', undefined, spawned + 5_000).streak,
      0
    );
  });

  test('no reported reset stays indefinite — the manual clear is the contract', () => {
    const exit = spawned + 10_000;
    const b = rateDeathBackoff({ spawnedAt }, 'rate_limited', undefined, exit);
    assert.equal(b.streak, 1);
    assert.equal(b.resetAt, undefined);
  });
});

describe('classifyExitCauseParts', () => {
  test('a wall token can never be fabricated across the tail boundary', () => {
    // '…4' + '29…' joined reads '429' — the tails classify on their own
    assert.equal(
      classifyExitCauseParts(['worker output ends with phase 4', '29 rows processed'], 1).cause,
      'crash'
    );
    assert.equal(classifyExitCauseParts(['request', ' per second exceeded'], 1).cause, 'crash');
    // …while a real wall in EITHER tail still classifies
    assert.equal(
      classifyExitCauseParts(['clean shutdown', 'HTTP 429 too many requests'], 1).cause,
      'rate_limited'
    );
    assert.equal(
      classifyExitCauseParts(['rate limit reached', 'clean shutdown'], 1).cause,
      'rate_limited'
    );
  });

  test('cause precedence follows pattern order, resetAt from the winning tail', () => {
    const now = Date.parse('2026-10-05T20:00:00Z');
    assert.equal(
      classifyExitCauseParts(['invalid api key', 'rate limit hit'], 1).cause,
      'rate_limited'
    );
    assert.equal(
      classifyExitCauseParts(['rate limit — retry-after: 90', 'rate limit'], 1, now).resetAt,
      '2026-10-05T20:01:30.000Z'
    );
    assert.equal(classifyExitCauseParts(['', ''], 0).cause, 'ok');
  });
});

describe('agentEntryBlocked', () => {
  const entry = (over: Record<string, unknown>) => ({
    agentId: 'native-ab12',
    backend: 'native',
    spawnedAt: 't',
    exitStatus: 1,
    ...over,
  });

  test('rate_limited blocks until resetAt passes', () => {
    const future = entry({ cause: 'rate_limited', resetAt: '2999-01-01T00:00:00Z' });
    assert.equal(agentEntryBlocked(future), true);
    const past = entry({ cause: 'rate_limited', resetAt: '2000-01-01T00:00:00Z' });
    assert.equal(agentEntryBlocked(past), false);
    // no reset reported — blocked until an operator clears it
    assert.equal(agentEntryBlocked(entry({ cause: 'rate_limited' })), true);
  });

  test('quota blocks until an operator clears it — resetAt does not lift it', () => {
    assert.equal(agentEntryBlocked(entry({ cause: 'quota' })), true);
    const past = entry({ cause: 'quota', resetAt: '2000-01-01T00:00:00Z' });
    assert.equal(agentEntryBlocked(past), true);
  });

  test('stopped lifts the block — down is the manual clear', () => {
    assert.equal(agentEntryBlocked(entry({ cause: 'rate_limited', stopped: true })), false);
  });

  test('crash, auth, ok and unclassified entries never block', () => {
    for (const cause of ['crash', 'auth', 'ok']) {
      assert.equal(agentEntryBlocked(entry({ cause })), false);
    }
    assert.equal(agentEntryBlocked(entry({})), false);
  });
});

describe('agentsSection', () => {
  test('keeps per-backend object bags, drops scalars and arrays', () => {
    const s = agentsSection({
      native: { command: 'agent-cli --run' },
      fleet: { configDir: '~/.fleet' },
      bad: 'string',
      worse: [1, 2],
    });
    assert.deepEqual(s, {
      native: { command: 'agent-cli --run' },
      fleet: { configDir: '~/.fleet' },
    });
  });

  test('missing/non-object section → empty', () => {
    assert.deepEqual(agentsSection(undefined), {});
    assert.deepEqual(agentsSection('nope'), {});
    assert.deepEqual(agentsSection([]), {});
  });
});
