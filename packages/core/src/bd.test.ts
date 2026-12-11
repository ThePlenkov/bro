import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BdCompatError,
  checkBeads,
  isBdCompatError,
  isBdNotFound,
  probeBdCompat,
  initBeadsStealth,
  bdTimeoutMs,
  bdTryAsync,
} from './bd.ts';

const WIN32 = process.platform === 'win32';

/** Scripted bd — env knobs drive each failure mode. With no knob set it
 *  answers a healthy store: version, array-shaped reads, schema 1. */
const FAKE_BD = `#!/bin/sh
case "$1" in
  --version)
    [ "$FAKE_BD_VERSION_FAIL" = "1" ] && { echo 'Error: exec format error' >&2; exit 1; }
    echo 'bd version 1.3.0 (fake)' ;;
  list|ready)
    [ "$FAKE_BD_NO_STORE" = "1" ] && { echo 'Error: no beads database found' >&2; exit 1; }
    [ "$FAKE_BD_FLAG_DRIFT" = "1" ] && { echo 'Error: unknown flag: --json' >&2; exit 1; }
    [ "$1" = "ready" ] && [ "$FAKE_BD_READY_FAIL" = "1" ] && { echo 'Error: database is locked' >&2; exit 1; }
    [ "$FAKE_BD_SHAPE_DRIFT" = "1" ] && { echo '{"issues":[]}'; exit 0; }
    [ "$FAKE_BD_ROW_DRIFT" = "1" ] && { echo '[{"name":"x"}]'; exit 0; }
    echo '[]' ;;
  info)
    [ "$FAKE_BD_INFO_MISSING" = "1" ] && { echo 'Error: unknown command "info" for "bd"' >&2; exit 1; }
    echo "{\\"schema_version\\":\${FAKE_BD_SCHEMA:-1}}" ;;
  *) exit 1 ;;
esac
`;

function withFakeBd(env: Record<string, string>, fn: () => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'bro-bd-compat-'));
  writeFileSync(join(dir, 'bd'), FAKE_BD);
  chmodSync(join(dir, 'bd'), 0o755);
  const prevPath = process.env.PATH;
  const prevEnv = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  process.env.PATH = `${dir}:${prevPath}`;
  Object.assign(process.env, env);
  try {
    fn();
  } finally {
    process.env.PATH = prevPath;
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Scripted GNU timeout — answers --version so `supervised()` adopts it,
 *  then plays exec-miss shapes. CI runs LANG=C.UTF-8, where gnulib
 *  quote() renders the command name with U+2018/U+2019 — this stub emits
 *  exactly that so the normalizer is pinned on every host. */
const FAKE_TIMEOUT = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "timeout (GNU coreutils) 9.4"; exit 0; fi
printf "%s\\n" "$FAKE_TIMEOUT_MISS" >&2
exit "$FAKE_TIMEOUT_CODE"
`;

function withFakeTimeout(env: Record<string, string>, fn: () => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'bro-bd-gnu-timeout-'));
  writeFileSync(join(dir, 'timeout'), FAKE_TIMEOUT);
  chmodSync(join(dir, 'timeout'), 0o755);
  const prevPath = process.env.PATH;
  const prevEnv = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  process.env.PATH = dir;
  Object.assign(process.env, env);
  try {
    fn();
  } finally {
    process.env.PATH = prevPath;
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

/** PATH with no bd at all — only the real git must stay reachable. */
function withoutBd(fn: () => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'bro-bd-absent-'));
  const prevPath = process.env.PATH;
  process.env.PATH = dir;
  try {
    fn();
  } finally {
    process.env.PATH = prevPath;
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('probeBdCompat', { skip: WIN32 }, () => {
  test('healthy bd — ok, version parsed, store reachable', () => {
    withFakeBd({}, () => {
      const c = probeBdCompat();
      assert.equal(c.ok, true);
      assert.equal(c.missing, false);
      assert.equal(c.version, '1.3.0');
      assert.equal(c.store, 'reachable');
      assert.deepEqual(c.problems, []);
    });
  });

  test('no bd on PATH — missing, not drift', () => {
    withoutBd(() => {
      const c = probeBdCompat();
      assert.equal(c.ok, false);
      assert.equal(c.missing, true);
    });
  });

  test('missing bd under the timeout supervisor still classifies as missing', () => {
    // PATH carries only a symlink to the real GNU timeout — bd absent.
    // The supervisor reports "failed to run command 'bd': No such file
    // or directory"; bdTry must normalize that to ENOENT so consumers
    // classify the setup gap exactly like a bare spawn.
    const timeoutPath = ['/usr/bin/timeout', '/bin/timeout', '/usr/local/bin/timeout'].find(
      existsSync
    );
    if (timeoutPath === undefined) {
      return; // no GNU timeout on this host — bare spawn already yields ENOENT
    }
    const dir = mkdtempSync(join(tmpdir(), 'bro-bd-supervised-miss-'));
    symlinkSync(timeoutPath, join(dir, 'timeout'));
    const prevPath = process.env.PATH;
    process.env.PATH = dir;
    try {
      const c = probeBdCompat();
      assert.equal(c.missing, true);
      assert.equal(c.broken, false);
    } finally {
      process.env.PATH = prevPath;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a UTF-8-quoted GNU supervisor miss still classifies as missing', () => {
    // Under a UTF-8 locale gnulib quote() emits U+2018/U+2019 around the
    // command name — the normalizer must not pin ASCII quotes or the
    // miss lands as broken, not missing (CI: ubuntu-latest, LANG=C.UTF-8).
    const miss = `timeout: failed to run command ${String.fromCodePoint(0x2018)}bd${String.fromCodePoint(0x2019)}: No such file or directory`;
    withFakeTimeout({ FAKE_TIMEOUT_MISS: miss, FAKE_TIMEOUT_CODE: '127' }, () => {
      const c = probeBdCompat();
      assert.equal(c.missing, true);
      assert.equal(c.broken, false);
    });
  });

  test('an EACCES supervisor miss is broken, not missing', () => {
    // "failed to run command 'bd': Permission denied" — the errno text
    // is not ENOENT, so normalizing to missing would lie about the gap.
    const denied = `timeout: failed to run command 'bd': Permission denied`;
    withFakeTimeout({ FAKE_TIMEOUT_MISS: denied, FAKE_TIMEOUT_CODE: '126' }, () => {
      const c = probeBdCompat();
      assert.equal(c.missing, false);
      assert.equal(c.broken, true);
    });
  });

  test('non-array --json payload is drift', () => {
    withFakeBd({ FAKE_BD_SHAPE_DRIFT: '1' }, () => {
      const c = probeBdCompat();
      assert.equal(c.ok, false);
      assert.ok(c.problems.some(p => /expected an array/.test(p)));
    });
  });

  test('rows without a string id are drift', () => {
    withFakeBd({ FAKE_BD_ROW_DRIFT: '1' }, () => {
      const c = probeBdCompat();
      assert.equal(c.ok, false);
      assert.ok(c.problems.some(p => /string `id`/.test(p)));
    });
  });

  test('rejected --json flag is drift', () => {
    withFakeBd({ FAKE_BD_FLAG_DRIFT: '1' }, () => {
      const c = probeBdCompat();
      assert.equal(c.ok, false);
      assert.ok(c.problems.some(p => /unknown flag/.test(p)));
    });
  });

  test('a newer store schema_version is drift', () => {
    withFakeBd({ FAKE_BD_SCHEMA: '2' }, () => {
      const c = probeBdCompat();
      assert.equal(c.ok, false);
      assert.ok(c.problems.some(p => /schema_version 2/.test(p)));
    });
  });

  test('missing bd info subcommand is drift', () => {
    withFakeBd({ FAKE_BD_INFO_MISSING: '1' }, () => {
      const c = probeBdCompat();
      assert.equal(c.ok, false);
      assert.ok(c.problems.some(p => /`bd info`/.test(p)));
    });
  });

  test('no store — ok but inconclusive, not drift', () => {
    withFakeBd({ FAKE_BD_NO_STORE: '1' }, () => {
      const c = probeBdCompat();
      assert.equal(c.ok, true);
      assert.equal(c.store, 'absent');
    });
  });

  test('a bd that cannot answer --version is broken, not drift', () => {
    withFakeBd({ FAKE_BD_VERSION_FAIL: '1' }, () => {
      const c = probeBdCompat();
      assert.equal(c.ok, false);
      assert.equal(c.broken, true);
      assert.equal(c.missing, false);
    });
  });

  test('a transient read failure is a store error, not drift', () => {
    withFakeBd({ FAKE_BD_READY_FAIL: '1' }, () => {
      const c = probeBdCompat();
      assert.equal(c.ok, true);
      assert.equal(c.store, 'error');
      assert.match(c.storeErr ?? '', /database is locked/);
      assert.deepEqual(c.problems, []);
    });
  });
});

describe('async timeout supervisor probe', { skip: WIN32 }, () => {
  test('concurrent calls share one in-flight timeout probe', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-bd-async-timeout-'));
    const count = join(dir, 'count');
    const timeout = join(dir, 'timeout');
    const bd = join(dir, 'bd');
    writeFileSync(
      timeout,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf x >> "$FAKE_TIMEOUT_COUNT"
  sleep 0.1
  echo "timeout (GNU coreutils) 9.4"
  exit 0
fi
exit 0
`
    );
    chmodSync(timeout, 0o755);
    // If the probe incorrectly falls through to an unsupervised bd call,
    // make that observable instead of depending on a host-installed bd.
    writeFileSync(bd, '#!/bin/sh\nexit 42\n');
    chmodSync(bd, 0o755);
    const previousPath = process.env.PATH;
    const previousCount = process.env.FAKE_TIMEOUT_COUNT;
    process.env.PATH = `${dir}:${previousPath}`;
    process.env.FAKE_TIMEOUT_COUNT = count;
    try {
      const results = await Promise.all(
        Array.from({ length: 8 }, () => bdTryAsync(['--version'], 1_000))
      );
      assert.deepEqual(
        results.map(result => result.code),
        Array.from({ length: 8 }, () => 0)
      );
      assert.equal(readFileSync(count, 'utf8'), 'x');
    } finally {
      process.env.PATH = previousPath;
      if (previousCount === undefined) delete process.env.FAKE_TIMEOUT_COUNT;
      else process.env.FAKE_TIMEOUT_COUNT = previousCount;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('bdTimeoutMs', () => {
  test('BRO_BD_TIMEOUT_MS overrides the default budget and invalid input fails loud', () => {
    const prev = process.env.BRO_BD_TIMEOUT_MS;
    try {
      delete process.env.BRO_BD_TIMEOUT_MS;
      assert.equal(bdTimeoutMs(), 15_000);
      process.env.BRO_BD_TIMEOUT_MS = '350';
      assert.equal(bdTimeoutMs(), 350);
      process.env.BRO_BD_TIMEOUT_MS = 'soon';
      assert.throws(() => bdTimeoutMs(), /positive millisecond number/);
    } finally {
      if (prev === undefined) delete process.env.BRO_BD_TIMEOUT_MS;
      else process.env.BRO_BD_TIMEOUT_MS = prev;
    }
  });
});

describe('isBdNotFound', () => {
  test('malformed thrown values are non-matches, never a throw', () => {
    assert.equal(isBdNotFound(null), false);
    assert.equal(isBdNotFound(undefined), false);
    assert.equal(isBdNotFound('Issue b1 not found'), true);
    assert.equal(isBdNotFound(new Error('Issue b1 not found')), true);
    assert.equal(
      isBdNotFound(
        Object.assign(new Error('exit 1'), {
          stdout: '{"error":"no issues found matching the provided IDs"}',
        })
      ),
      true
    );
    // `bd mol show <id>` reports an absent molecule on stdout's error payload
    assert.equal(
      isBdNotFound(
        Object.assign(new Error('exit 1'), {
          stdout: '{"error":"molecule \'bd-x\' not found"}',
        })
      ),
      true
    );
    assert.equal(isBdNotFound(new Error("molecule 'bd-x' not found")), true);
    assert.equal(isBdNotFound(new Error('database is locked')), false);
  });
});

describe('isBdCompatError', { skip: WIN32 }, () => {
  test('classifies drift vs operational failures', () => {
    assert.equal(isBdCompatError(new BdCompatError('x')), true);
    assert.equal(isBdCompatError(new Error('Error: unknown flag: --json')), true);
    assert.equal(isBdCompatError(new Error('bd returned malformed JSON — x')), true);
    assert.equal(isBdCompatError(new Error('Error: no beads database found')), false);
    assert.equal(isBdCompatError(new Error('socket hang up')), false);
  });
});

describe('checkBeads', { skip: WIN32 }, () => {
  test('drift throws a named compat error', () => {
    withFakeBd({ FAKE_BD_SHAPE_DRIFT: '1' }, () => {
      assert.throws(
        () => checkBeads(),
        (err: unknown) => {
          assert.ok(err instanceof BdCompatError);
          assert.match(err.message, /drifted off the contract/);
          return true;
        }
      );
    });
  });

  test('missing bd throws the install hint', () => {
    withoutBd(() => {
      assert.throws(() => checkBeads(), /bd not found/);
    });
  });

  test('absent store keeps the bd-init guidance', () => {
    withFakeBd({ FAKE_BD_NO_STORE: '1' }, () => {
      assert.throws(() => checkBeads(), /bd list failed.*bd init/s);
    });
  });

  test('broken bd fails as operational, not compat', () => {
    withFakeBd({ FAKE_BD_VERSION_FAIL: '1' }, () => {
      assert.throws(
        () => checkBeads(),
        (err: unknown) => {
          assert.ok(!(err instanceof BdCompatError));
          assert.match((err as Error).message, /bd unusable/);
          return true;
        }
      );
    });
  });

  test('transient read failure is operational, not compat', () => {
    withFakeBd({ FAKE_BD_READY_FAIL: '1' }, () => {
      assert.throws(
        () => checkBeads(),
        (err: unknown) => {
          assert.ok(!(err instanceof BdCompatError));
          assert.match((err as Error).message, /store probe failed.*database is locked/s);
          return true;
        }
      );
    });
  });
});

describe('initBeadsStealth — shared store resolution (bro-mjlzp)', () => {
  /** main repo + a linked worktree; `.beads` lives only in main. */
  function fixture(): { main: string; linked: string; cleanup: () => void } {
    const base = mkdtempSync(join(tmpdir(), 'bro-bd-init-'));
    const main = join(base, 'main');
    const linked = join(base, 'linked');
    mkdirSync(main, { recursive: true });
    const git = (args: string[]): void => {
      // CI runners carry no identity — pin one per command, never global
      execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@x', ...args], {
        cwd: main,
        stdio: 'pipe',
      });
    };
    git(['init', '-q']);
    git(['commit', '-q', '--allow-empty', '-m', 'x']);
    git(['worktree', 'add', '-q', linked]);
    mkdirSync(join(main, '.beads'));
    return {
      main,
      linked,
      cleanup: () => {
        try {
          execFileSync('git', ['-C', main, 'worktree', 'remove', '--force', linked], {
            stdio: 'pipe',
          });
        } catch {
          // residue is tmpdir's problem
        }
        rmSync(base, { recursive: true, force: true });
      },
    };
  }

  test('a linked worktree sees the shared store — no re-init against the shared server', () => {
    if (WIN32) {
      return; // git worktree fixture assumes a posix fs layout
    }
    const fx = fixture();
    const cwd = process.cwd();
    try {
      process.chdir(fx.linked);
      // cwd-local .beads is absent — but the common-dir resolution finds
      // main's, so no init runs at all
      assert.equal(existsSync(join(fx.linked, '.beads')), false);
      assert.equal(initBeadsStealth(), false);
    } finally {
      process.chdir(cwd);
      fx.cleanup();
    }
  });

  test('a stale BEADS_DIR does not hide the shared worktree store', () => {
    if (WIN32) {
      return;
    }
    const fx = fixture();
    const cwd = process.cwd();
    const previous = process.env.BEADS_DIR;
    try {
      process.chdir(fx.linked);
      process.env.BEADS_DIR = join(fx.linked, '.beads');
      assert.equal(existsSync(join(fx.linked, '.beads')), false);
      assert.equal(initBeadsStealth(), false);
    } finally {
      process.chdir(cwd);
      if (previous === undefined) {
        delete process.env.BEADS_DIR;
      } else {
        process.env.BEADS_DIR = previous;
      }
      fx.cleanup();
    }
  });
});
