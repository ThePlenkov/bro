import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  doctorExitCode,
  runDoctorChecks,
  sessionLedgerChecks,
  type DoctorCheck,
} from './doctor.ts';
import {
  doltManifest,
  doltStoreCommit,
  ledgerDbPath,
  ledgerFacade,
  openLedgerStore,
  procStat,
  scrubEnv,
  testGit,
  type LedgerFacade,
} from '@broject/core';

// ambient repo/agent/store pins must not reach fixture git children
// or the code-under-test spawns — scrub once, restore after the file
after(scrubEnv());

/** Scripted tools — PATH is set to the shim dir ONLY, so nothing real
 *  leaks in: git is a symlink to the real binary (repo probes need it);
 *  bd/gh/bro/npx are env-scripted shims, or absent entirely. */
const BD_SHIM = `#!/bin/sh
case "$1" in
  --version) echo 'bd version 1.3.0 (fake)' ;;
  dolt)
    if [ "$2" = "remote" ] && [ "$3" = "list" ]; then
      if [ "\${FAKE_BD_DOLT_FAIL:-0}" = "1" ]; then echo 'unknown command' >&2; exit 1; fi
      printf '%s' "\${FAKE_BD_DOLT:-}"
      exit 0
    fi
    exit 1 ;;
  list|ready)
    [ "\${FAKE_BD_LIST_FAIL:-0}" = "1" ] && { echo 'no beads database' >&2; exit 1; }
    [ "\${FAKE_BD_DRIFT:-0}" = "1" ] && { echo '{"issues":[]}'; exit 0; }
    [ "\${FAKE_BD_FLAG_DRIFT:-0}" = "1" ] && { echo 'Error: unknown flag: --json' >&2; exit 1; }
    echo '[]' ;;
  info) echo "{\\"schema_version\\":\${FAKE_BD_SCHEMA:-1}}" ;;
  *) exit 1 ;;
esac
`;
const GH_SHIM = `#!/bin/sh
case "$1" in
  --version) echo 'gh version 2.80.0 (fake)' ;;
  auth) exit \${FAKE_GH_AUTH:-0} ;;
  *) exit 1 ;;
esac
`;
const FAIL_SHIM = '#!/bin/sh\nexit 1\n';
const BRO_SHIM = '#!/bin/sh\n[ "$1" = "--version" ] && { echo "0.2.3"; exit 0; }\nexit 0\n';
const CURL_SHIM = '#!/bin/sh\necho "curl 8.5.0 (fake)"\n';
const CLAUDE_SHIM =
  '#!/bin/sh\n[ "$1" = "--version" ] && { echo "2.0.0 (Claude Code, fake)"; exit 0; }\nexit 0\n';

interface EnvOpts {
  /** object → JSON.stringify'd; string → written verbatim (invalid JSON tests) */
  config?: object | string;
  /** written verbatim as bro.config.ts */
  configTs?: string;
  /** object → bro.config.local.json (gitignored local layer) */
  configLocal?: object;
  /** object → $XDG_CONFIG_HOME/bro/config.json (global user layer) */
  configGlobal?: object;
  beadsDir?: boolean;
  /** true → a placeholder origin; a string → used verbatim as the origin url */
  remote?: boolean | string;
  /** shims to drop into bin/ — absent name = binary missing from PATH */
  bins?: Array<'bd' | 'gh' | 'bro' | 'npx' | 'curl' | 'claude'>;
  env?: Record<string, string>;
}

function withEnv(opts: EnvOpts, fn: (dir: string) => void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'bro-doctor-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  symlinkSync(realGit, join(bin, 'git'));
  const shims: Record<string, string> = {
    bd: BD_SHIM,
    gh: GH_SHIM,
    bro: BRO_SHIM,
    npx: FAIL_SHIM,
    curl: CURL_SHIM,
    claude: CLAUDE_SHIM,
  };
  for (const name of opts.bins ?? []) {
    const path = join(bin, name);
    writeFileSync(path, shims[name]!);
    chmodSync(path, 0o755);
  }
  testGit(['init', '-q', dir]);
  if (opts.remote) {
    const url = typeof opts.remote === 'string' ? opts.remote : 'https://example.com/x.git';
    testGit(['-C', dir, 'remote', 'add', 'origin', url]);
  }
  if (opts.beadsDir) {
    mkdirSync(join(dir, '.beads'));
  }
  if (opts.config !== undefined) {
    writeFileSync(
      join(dir, 'bro.config.json'),
      typeof opts.config === 'string' ? opts.config : JSON.stringify(opts.config)
    );
  }
  if (opts.configTs !== undefined) {
    writeFileSync(join(dir, 'bro.config.ts'), opts.configTs);
  }
  if (opts.configLocal !== undefined) {
    writeFileSync(join(dir, 'bro.config.local.json'), JSON.stringify(opts.configLocal));
  }
  if (opts.configGlobal !== undefined) {
    const gdir = join(dir, 'xdg', 'bro');
    mkdirSync(gdir, { recursive: true });
    writeFileSync(join(gdir, 'config.json'), JSON.stringify(opts.configGlobal));
  }
  const prevPath = process.env.PATH;
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  // the global config layer (~/.config/bro or $XDG_CONFIG_HOME/bro) must
  // not leak the dev machine's real user config into probes
  saved.XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(dir, 'xdg');
  // ambient credentials must not leak into probes — unless the test
  // itself provides the var via opts.env
  for (const k of [
    'DEVIN_PLUGIN_ROOT',
    'CLAUDE_PLUGIN_ROOT',
    'PLUGIN_ROOT',
    'BEADS_DIR',
    'SONAR_TOKEN',
    'CODACY_API_TOKEN',
    'CODACY_PROJECT_TOKEN',
    'CODESCENE_TOKEN',
    'CODESCENE_PROJECT_ID',
    // session pins — a leaked BRO_/DEVIN_SESSION_ID would let the
    // ambient session claim the fixture's build stamp
    'BRO_SESSION_ID',
    'BRO_AGENT_ID',
    'DEVIN_SESSION_ID',
    'CLAUDE_SESSION_ID',
    'CODEX_SESSION_ID',
    'OPENCODE_SESSION_ID',
    // client/conductor evidence — the dev machine's real claude env and
    // serve pins must not leak into the classifier-guard probe
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_MODEL',
    'ANTHROPIC_SMALL_FAST_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'BRO_PROVIDER_BACKEND',
    // fast-lane evidence (bro-6asnu) — an ambient upstream key must not
    // downgrade the warn; the /proc leg reads the test's own environ
    'BRO_PROVIDER_API_KEY',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'BRO_PROVIDER_UPSTREAM',
    'BRO_PROVIDER_FAST_LANE',
    'BRO_PROVIDER_FAST_MODEL',
    'BRO_PROVIDER_FAST_MAX_TOKENS',
  ].filter(k => opts.env === undefined || !(k in opts.env))) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  // absent CLAUDE_CONFIG_DIR the conductor probe reads the real
  // ~/.claude — pin it at an empty fixture dir instead
  if (opts.env === undefined || !('CLAUDE_CONFIG_DIR' in opts.env)) {
    saved.CLAUDE_CONFIG_DIR ??= process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(dir, 'xdg', 'claude-home');
  }
  // absent XDG_DATA_HOME the devin-wiring probe reads the real
  // ~/.local/share — pin it at an empty fixture dir instead
  if (opts.env === undefined || !('XDG_DATA_HOME' in opts.env)) {
    saved.XDG_DATA_HOME ??= process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = join(dir, 'xdg', 'data');
  }
  const run = async (): Promise<void> => {
    process.env.PATH = bin;
    await fn(dir);
  };
  return run().finally(() => {
    process.env.PATH = prevPath;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });
}

/** The two-file fixture the conductor guard reads as "live endpoint +
 *  client riding it": serve.json under .git/bro, the client's
 *  ANTHROPIC_BASE_URL under .claude — `baseUrl` may differ from
 *  serveUrl when the test exercises loopback-alias equality, extraEnv
 *  merges into the client settings. */
function liveServeClient(
  dir: string,
  serveUrl: string,
  baseUrl = serveUrl,
  extraEnv: Record<string, string> = {}
): void {
  mkdirSync(join(dir, '.git', 'bro'), { recursive: true });
  writeFileSync(
    join(dir, '.git', 'bro', 'serve.json'),
    JSON.stringify({ pid: process.pid, url: serveUrl, dir, startedAt: 'x', token: 't' })
  );
  mkdirSync(join(dir, '.claude'), { recursive: true });
  writeFileSync(
    join(dir, '.claude', 'settings.local.json'),
    JSON.stringify({ env: { ANTHROPIC_BASE_URL: baseUrl, ...extraEnv } })
  );
}

const byName = (checks: DoctorCheck[], name: string): DoctorCheck =>
  checks.find(c => c.name === name) as DoctorCheck;

/** The conductor fixture these tests boot: an acp-served devin provider
 *  with PATH gh — repeated verbatim in six tests before it earned a
 *  name (Sonar: duplicated lines). Tests that layer extra env spread it. */
const CONDUCTOR_ACP: EnvOpts = {
  config: {
    providers: { 'devin-acp': { type: 'acp', command: 'devin acp --model swe-2-max' } },
  },
  bins: ['gh'],
};

/** A fixture dolt store — a git repo holding `refs/dolt/data` whose head
 *  tree is manifest + table files. `missing` names tables the manifest
 *  claims but the tree never gets (the bro-orcdv corruption). */
function doltStore(base: string, missing: string[] = []): { dir: string; head: string } {
  const dir = join(base, 'doltstore');
  testGit(['init', '-q', dir]);
  const ok = 'a'.repeat(32);
  const files: Record<string, string> = {
    manifest: doltManifest(Object.fromEntries([ok, ...missing].map(t => [t, 1]))),
    [ok]: 'x',
  };
  const head = doltStoreCommit(dir, files);
  return { dir, head };
}

/** A fake bro dev checkout — packages/cli/dist + the @broject/bro
 *  package.json inside its own git repo (nested under the env dir's repo;
 *  --show-toplevel still resolves to the nested root). */
function fakeCheckout(base: string): { checkout: string; entry: string } {
  const checkout = join(base, 'bro-checkout');
  const distDir = join(checkout, 'packages', 'cli', 'dist');
  mkdirSync(distDir, { recursive: true });
  writeFileSync(join(checkout, 'packages', 'cli', 'package.json'), '{"name":"@broject/bro"}');
  const entry = join(distDir, 'index.js');
  writeFileSync(entry, '// dist\n');
  execFileSync('git', ['init', '-q', checkout]);
  return { checkout, entry };
}

const GIT_ID = ['-c', 'user.email=t@t', '-c', 'user.name=t'];

/** Empty commit; an ISO date pins author+committer time. The reflog file's
 *  mtime still comes from the host clock — pair this with pinFileTime when
 *  the test asserts ref-move↔build ordering. */
function commitAt(checkout: string, isoDate?: string): void {
  const env =
    isoDate === undefined
      ? process.env
      : { ...process.env, GIT_AUTHOR_DATE: isoDate, GIT_COMMITTER_DATE: isoDate };
  execFileSync('git', ['-C', checkout, ...GIT_ID, 'commit', '-q', '--allow-empty', '-m', 'x'], {
    env,
  });
}

/** Pin a fixture file's atime+mtime. Ordering-sensitive probes must read
 *  timestamps the test constructed, not whatever fraction of a millisecond
 *  the wall clock happened to record around a child-process exit. */
function pinFileTime(path: string, isoDate: string): void {
  const at = new Date(isoDate);
  utimesSync(path, at, at);
}

const headReflogPath = (checkout: string): string => join(checkout, '.git', 'logs', 'HEAD');

/** A resolved plugin entry in Devin's plugin lockfile under the test's
 *  XDG_DATA_HOME — the plugin half of the duplicate wiring. `name`
 *  defaults to bro; any other name resolves foreign plugins only. */
function resolvedBroPlugin(dir: string, name = 'bro'): void {
  const data = join(dir, 'data');
  process.env.XDG_DATA_HOME = data;
  mkdirSync(join(data, 'devin', 'cli', 'plugins'), { recursive: true });
  writeFileSync(
    join(data, 'devin', 'cli', 'plugins', 'lock.json'),
    JSON.stringify({ resolved: [{ name }] })
  );
}

/** The project-local `.devin/hooks.v1.json` chain — the file half. */
function writeDevinChain(dir: string, chain: object): void {
  mkdirSync(join(dir, '.devin'));
  writeFileSync(join(dir, '.devin', 'hooks.v1.json'), JSON.stringify(chain));
}

/** A live recorded supervisor — daemon.json pins a real child's pid
 *  against its /proc start, so daemonProbe reports live while the test
 *  controls which entry the "daemon" exec'd. Kill the returned child
 *  when done. */
function fakeDaemon(dir: string, argv: string[]): ReturnType<typeof spawn> {
  const child = spawn(argv[0]!, argv.slice(1), { stdio: 'ignore' });
  mkdirSync(join(dir, '.git', 'bro'), { recursive: true });
  writeFileSync(
    join(dir, '.git', 'bro', 'daemon.json'),
    JSON.stringify({
      pid: child.pid,
      everySec: 60,
      spawnedAt: new Date().toISOString(),
      cmd: 'bro daemon run --every 60',
      pidStart: procStat(child.pid!)?.start,
    })
  );
  return child;
}

/** Spawn a stand-in daemon, run doctor once inside the try, kill it on
 *  the way out — the harness every daemon test copy-pasted before it
 *  earned a name (Sonar: duplicated lines). The body reads the check
 *  itself, in its own order. */
const withFakeDaemon = (dir: string, argv: string[], body: () => void): void => {
  const child = fakeDaemon(dir, argv);
  try {
    body();
  } finally {
    child.kill();
  }
};

/** A source-entry checkout: packages/cli/src with a 0.2.5 package.json,
 *  a runnable entry and a committed HEAD — the setup every source-entry
 *  daemon test copy-pasted (Sonar: duplicated lines). Returns the entry. */
const fakeSourceFiles = (dir: string): string => {
  mkdirSync(join(dir, 'packages', 'cli', 'src'), { recursive: true });
  writeFileSync(
    join(dir, 'packages', 'cli', 'package.json'),
    '{"name":"@broject/bro","version":"0.2.5"}'
  );
  const entry = join(dir, 'packages', 'cli', 'src', 'index.ts');
  writeFileSync(entry, 'setTimeout(() => {}, 1e9)\n');
  return entry;
};

/** The same checkout with its HEAD committed — tests that touch refs
 *  (or nothing else) use this; a test with extra files to commit first
 *  takes `fakeSourceFiles` and calls `commitAt` itself. */
const fakeSourceCheckout = (dir: string): string => {
  const entry = fakeSourceFiles(dir);
  commitAt(dir);
  return entry;
};

// --- session-ledger rows (bro-izpyk.1.3) ------------------------------------
// The ledger checks take deps.env/deps.ledger/deps.now so fixtures pin
// every probe path inside the tmp dir — the dev machine's real
// ~/.cursor, ~/.codex, ~/.claude and XDG state can't leak verdicts.

/** Env for sessionLedgerChecks — an explicit allowlist, never a
 *  `...process.env` spread: ambient BRO_* pins (watchdog, spool) and
 *  whatever else the dev shell carries must not leak verdicts. Every
 *  homedir() fallback the probes can hit is pinned under `dir` —
 *  os.homedir() reads the real home, not env.HOME, so the adapter
 *  dirs get their own keys (XDG_CONFIG_HOME for opencode/kilo,
 *  PI_CODING_AGENT_DIR/OMP_AGENT_DIR for pi/omp). `over` tweaks one key. */
function ledgerEnv(dir: string, over: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    HOME: dir,
    XDG_STATE_HOME: join(dir, 'state'),
    XDG_DATA_HOME: join(dir, 'data'),
    XDG_CONFIG_HOME: join(dir, 'config'),
    CLAUDE_CONFIG_DIR: join(dir, 'claude'),
    CODEX_HOME: join(dir, 'codex'),
    PI_CODING_AGENT_DIR: join(dir, 'pi-agent'),
    OMP_AGENT_DIR: join(dir, 'omp-agent'),
    BRO_HOOK_SPOOL: join(dir, 'state', 'bro', 'hooks.spool'),
    ...over,
  };
}

/** A real sqlite ledger at the env-pinned path — reads drain the
 *  (absent) fixture spool as a no-op, so only appended rows show. */
function fixtureLedger(env: NodeJS.ProcessEnv): LedgerFacade {
  return ledgerFacade({ dbPath: ledgerDbPath(env), env });
}

/** Every facade read rejects — the fail-open probe must degrade to a
 *  skip row, never throw. */
const brokenLedger = (): LedgerFacade => ({
  append: async () => {
    throw new Error('boom');
  },
  sessions: async () => {
    throw new Error('boom');
  },
  installs: async () => {
    throw new Error('boom');
  },
  stats: async () => {
    throw new Error('boom');
  },
  setMode: async () => {
    throw new Error('boom');
  },
});

/** Claude wiring evidence — `plugins/installed_plugins.json` under the
 *  pinned CLAUDE_CONFIG_DIR, the registry shape the real client writes. */
function claudeWiring(dir: string): void {
  const plugins = join(dir, 'claude', 'plugins');
  mkdirSync(plugins, { recursive: true });
  writeFileSync(
    join(plugins, 'installed_plugins.json'),
    JSON.stringify({ plugins: { 'bro@bro': { installPath: '/x' } } })
  );
}

/** v1 spool rows — `ts` is epoch seconds per the wire format. */
const spoolStart = (tsSec: number, id: string, host: string, event: string): string =>
  `v1\t${tsSec}\tstart\t${id}\t${host}\t${event}\t/w\n`;
const spoolEnd = (tsSec: number, id: string, host: string, event: string): string =>
  `v1\t${tsSec}\tend\t${id}\t${host}\t${event}\t0\tok\t/w\n`;

/** Write the fixture spool (parent dirs included) at the env-pinned
 *  BRO_HOOK_SPOOL path. */
function writeSpool(dir: string, content: string): string {
  const path = join(dir, 'state', 'bro', 'hooks.spool');
  mkdirSync(join(dir, 'state', 'bro'), { recursive: true });
  writeFileSync(path, content);
  return path;
}

describe('bro doctor', () => {
  test('healthy env — every probe ok, exit 0', () => {
    // the dolt remote is a local fixture — a git+https URL would make
    // the dolt-store probe do a real network fetch in the test suite
    const base = mkdtempSync(join(tmpdir(), 'bro-doctor-store-'));
    try {
      const { dir: store } = doltStore(base);
      return withEnv(
        {
          config: { stores: ['jsonl', 'beads'] },
          beadsDir: true,
          remote: true,
          bins: ['bd', 'gh', 'bro'],
          env: { FAKE_BD_DOLT: `origin\tgit+file://${store}\n` },
        },
        dir => {
          const checks = runDoctorChecks(dir);
          for (const name of [
            'node',
            'git',
            'repo',
            'gh',
            'bd',
            'bd-compat',
            'bd-backend',
            'bd-store',
            'hooks',
            'hooks-wiring',
            'config',
            'git-remote',
            'dolt-remote',
            'dolt-store',
          ]) {
            assert.equal(
              byName(checks, name)?.status,
              'ok',
              `${name}: ${JSON.stringify(byName(checks, name))}`
            );
          }
          assert.equal(doctorExitCode(checks), 0);
        }
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('a host-shaped dolt remote is not probed without --network (bro-krpu5)', () =>
    withEnv(
      {
        config: { stores: ['jsonl', 'beads'] },
        beadsDir: true,
        remote: true,
        bins: ['bd', 'gh', 'bro'],
        env: { FAKE_BD_DOLT: 'origin\tgit+https://169.254.169.254/x.git\n' },
      },
      dir => {
        const checks = runDoctorChecks(dir);
        const row = byName(checks, 'dolt-store');
        assert.equal(row.status, 'skip');
        assert.match(row.detail ?? '', /--network/);
      }
    ));

  test('missing bd fails when beads is an active store', () =>
    withEnv({ config: {}, beadsDir: true, bins: ['gh'] }, dir => {
      const checks = runDoctorChecks(dir);
      assert.equal(byName(checks, 'bd').status, 'fail');
      assert.equal(byName(checks, 'dolt-remote').status, 'skip');
      assert.equal(doctorExitCode(checks), 1);
    }));

  test('missing bd only warns under jsonl-only stores', () =>
    withEnv({ config: { stores: ['jsonl'] }, bins: ['gh', 'bro'] }, dir => {
      const checks = runDoctorChecks(dir);
      assert.equal(byName(checks, 'bd').status, 'warn');
      assert.equal(doctorExitCode(checks), 0);
    }));

  test('env-scope — an allowlist without strictEnv is an inert warn, never an enabled scope', () =>
    withEnv(
      { config: { agents: { native: { envAllowlist: ['PATH'] } } }, bins: ['gh', 'bro'] },
      dir => {
        const checks = runDoctorChecks(dir);
        const inert = byName(checks, 'env-scope-inert');
        assert.equal(inert?.status, 'warn', JSON.stringify(inert));
        assert.ok(inert?.detail.includes('native'), inert?.detail);
        assert.equal(byName(checks, 'env-scope'), undefined);
      }
    ));

  test('env-scope — strictEnv (or credentialScope) reports the explicit trust boundary', () =>
    withEnv(
      {
        config: {
          agents: {
            native: { envAllowlist: ['PATH'], strictEnv: true },
            docker: { credentialScope: {} },
          },
        },
        bins: ['gh', 'bro'],
      },
      dir => {
        const c = byName(runDoctorChecks(dir), 'env-scope');
        assert.equal(c?.status, 'ok', JSON.stringify(c));
        assert.ok(c?.detail.includes('native') && c?.detail.includes('docker'), c?.detail);
      }
    ));

  test('tasks row names the serving backend — beads by default', () =>
    withEnv(
      {
        config: { stores: ['jsonl', 'beads'] },
        beadsDir: true,
        remote: true,
        bins: ['bd', 'gh', 'bro'],
      },
      dir => {
        const c = byName(runDoctorChecks(dir), 'tasks');
        assert.equal(c.status, 'ok');
        assert.match(c.detail, /^beads/);
      }
    ));

  test('tasks row mirrors bd health when beads serves', () =>
    withEnv(
      { config: { stores: ['jsonl', 'beads'] }, beadsDir: true, bins: ['gh', 'bro'] },
      dir => {
        const c = byName(runDoctorChecks(dir), 'tasks');
        assert.equal(c.status, 'fail');
        assert.match(c.detail, /beads.*bd/);
      }
    ));

  test('connectors.tasks=github makes the tasks row healthy without bd', () =>
    withEnv(
      {
        config: { stores: ['jsonl'], connectors: { tasks: 'github' } },
        remote: 'git@github.com:acme/widgets.git',
        bins: ['gh', 'bro'],
      },
      dir => {
        // githubConnector is registered by ../plugins.ts (doctor.ts
        // imports it) — the pin resolves through the real registry
        const checks = runDoctorChecks(dir);
        const tasks = byName(checks, 'tasks');
        assert.equal(tasks.status, 'ok', JSON.stringify(tasks));
        assert.match(tasks.detail, /github.*connectors\.tasks=github/);
        // and the absence of bd never gates the run
        assert.equal(byName(checks, 'bd').status, 'warn');
        assert.equal(doctorExitCode(checks), 0);
      }
    ));

  test('gh present but unauthenticated fails', () =>
    withEnv({ bins: ['gh'], env: { FAKE_GH_AUTH: '1' } }, dir => {
      const checks = runDoctorChecks(dir);
      assert.equal(byName(checks, 'gh').status, 'fail');
      assert.match(byName(checks, 'gh').hint ?? '', /gh auth login/);
      assert.equal(doctorExitCode(checks), 1);
    }));

  test('gh missing entirely fails', () =>
    withEnv({ bins: [] }, dir => {
      assert.equal(byName(runDoctorChecks(dir), 'gh').status, 'fail');
    }));

  test('present-but-broken binary says "not usable", never "not found"', () =>
    withEnv({ bins: [] }, dir => {
      // gh exists on PATH but isn't executable — EACCES, not ENOENT
      writeFileSync(join(dir, 'bin', 'gh'), FAIL_SHIM);
      const c = byName(runDoctorChecks(dir), 'gh');
      assert.equal(c.status, 'fail');
      assert.match(c.detail, /not usable/);
      assert.doesNotMatch(c.detail, /not found/);
    }));

  test('invalid bro.config.json fails the config check', () =>
    withEnv({ config: '{ not json', bins: [] }, dir => {
      const checks = runDoctorChecks(dir);
      assert.equal(byName(checks, 'config').status, 'fail');
      assert.equal(doctorExitCode(checks), 1);
    }));

  test('a throwing bro.config.ts fails — loadable, not just present', () =>
    withEnv({ configTs: 'throw new Error("boom")\n', bins: ['gh'] }, dir => {
      const checks = runDoctorChecks(dir);
      assert.equal(byName(checks, 'config').status, 'fail');
      assert.equal(doctorExitCode(checks), 1);
    }));

  test('unknown config keys warn — typoed sections silently no-op', () =>
    withEnv({ config: { stores: ['jsonl'], sdd2: { mode: 'gate' } }, bins: ['gh'] }, dir => {
      const c = byName(runDoctorChecks(dir), 'config');
      assert.equal(c.status, 'warn');
      assert.match(c.detail, /sdd2/);
    }));

  test('config layers: provenance names the winning layer per section', () =>
    withEnv(
      {
        config: { stores: ['jsonl'], sdd: { mode: 'gate' } },
        configLocal: { fleet: { maxConcurrent: 1 } },
        configGlobal: { providers: { p: { type: 'cli', command: 'x' } } },
        bins: ['gh'],
      },
      dir => {
        const rows = runDoctorChecks(dir).filter(c => c.name === 'config');
        assert.ok(
          rows.some(
            c =>
              /project bro\.config\.json/.test(c.detail) &&
              /local bro\.config\.local\.json/.test(c.detail)
          ),
          JSON.stringify(rows)
        );
        const prov = rows.find(c => c.detail.startsWith('sections:'));
        assert.ok(prov, JSON.stringify(rows));
        assert.match(prov.detail, /sdd←project/);
        assert.match(prov.detail, /fleet←local/);
        assert.match(prov.detail, /providers←global/);
        assert.equal(doctorExitCode(runDoctorChecks(dir)), 0);
      }
    ));

  test('operator sections in the committed file warn — they leak to every clone', () =>
    withEnv({ config: { providers: { p: { type: 'cli', command: 'x' } } }, bins: ['gh'] }, dir => {
      const rows = runDoctorChecks(dir).filter(c => c.name === 'config' && c.status === 'warn');
      assert.ok(
        rows.some(c => /operator sections in committed config: providers/.test(c.detail)),
        JSON.stringify(rows)
      );
    }));

  test('policy sections in the global file warn — they hit every project', () =>
    withEnv({ configGlobal: { sdd: { mode: 'gate' } }, bins: ['gh'] }, dir => {
      const rows = runDoctorChecks(dir).filter(c => c.name === 'config' && c.status === 'warn');
      assert.ok(
        rows.some(c => /policy sections in global config: sdd/.test(c.detail)),
        JSON.stringify(rows)
      );
    }));

  test('core-only sections are known — no plugin declares them (retro bro-8ccl)', () =>
    withEnv(
      {
        config: {
          stores: ['jsonl'],
          connectors: { github: {} },
          providers: [{ name: 'orcarouter', type: 'api', baseUrl: 'https://x' }],
          fleet: { maxConcurrent: 4 },
          query: { concurrency: 4, env: {} },
          pack: 'packs',
        },
        bins: ['gh'],
      },
      dir => {
        const c = byName(runDoctorChecks(dir), 'config');
        assert.equal(c.status, 'ok');
        assert.doesNotMatch(c.detail, /unknown keys/);
      }
    ));

  test('drifted bd output shape fails when beads is an active store', () =>
    withEnv(
      {
        config: { stores: ['jsonl', 'beads'] },
        beadsDir: true,
        bins: ['bd', 'gh'],
        env: { FAKE_BD_DRIFT: '1' },
      },
      dir => {
        const c = byName(runDoctorChecks(dir), 'bd-compat');
        assert.equal(c.status, 'fail');
        assert.match(c.detail, /expected an array/);
        assert.equal(doctorExitCode(runDoctorChecks(dir)), 1);
      }
    ));

  test('drifted bd only warns under jsonl-only stores', () =>
    withEnv(
      { config: { stores: ['jsonl'] }, bins: ['bd', 'gh'], env: { FAKE_BD_FLAG_DRIFT: '1' } },
      dir => {
        const c = byName(runDoctorChecks(dir), 'bd-compat');
        assert.equal(c.status, 'warn');
        assert.match(c.detail, /unknown flag/);
        assert.equal(doctorExitCode(runDoctorChecks(dir)), 0);
      }
    ));

  test('bd store schema newer than bro knows warns/fails via compat', () =>
    withEnv(
      { config: { stores: ['jsonl'] }, bins: ['bd', 'gh'], env: { FAKE_BD_SCHEMA: '2' } },
      dir => {
        const c = byName(runDoctorChecks(dir), 'bd-compat');
        assert.equal(c.status, 'warn');
        assert.match(c.detail, /schema_version 2/);
      }
    ));

  test('no store — compat is unproven but ok', () =>
    withEnv(
      {
        config: { stores: ['jsonl', 'beads'] },
        bins: ['bd', 'gh'],
        env: { FAKE_BD_LIST_FAIL: '1' },
      },
      dir => {
        const c = byName(runDoctorChecks(dir), 'bd-compat');
        assert.equal(c.status, 'ok');
        assert.match(c.detail, /unproven/);
      }
    ));

  test('pre-Dolt bd — backend warns, store probe skips', () =>
    withEnv(
      { beadsDir: true, remote: true, bins: ['bd', 'gh'], env: { FAKE_BD_DOLT_FAIL: '1' } },
      dir => {
        const checks = runDoctorChecks(dir);
        assert.equal(byName(checks, 'bd-backend').status, 'warn');
        assert.equal(byName(checks, 'dolt-remote').status, 'skip');
      }
    ));

  test('.beads without a dolt remote warns — state stays local-only', () =>
    withEnv(
      { beadsDir: true, remote: true, bins: ['bd', 'gh'], env: { FAKE_BD_DOLT: '' } },
      dir => {
        const checks = runDoctorChecks(dir);
        assert.equal(byName(checks, 'dolt-remote').status, 'warn');
      }
    ));

  test('dolt-store fails on a manifest naming missing tables — and names the last good head', () => {
    const base = mkdtempSync(join(tmpdir(), 'bro-doctor-corrupt-'));
    try {
      const store = join(base, 'doltstore');
      testGit(['init', '-q', store]);
      const t = 'a'.repeat(32);
      const gone = 'b'.repeat(32);
      const good = doltStoreCommit(store, { manifest: doltManifest({ [t]: 1 }), [t]: 'x' });
      doltStoreCommit(store, { manifest: doltManifest({ [t]: 1, [gone]: 1 }), [t]: 'x' }, good);
      return withEnv(
        {
          beadsDir: true,
          remote: true,
          bins: ['bd', 'gh'],
          env: { FAKE_BD_DOLT: `origin\tgit+file://${store}\n` },
        },
        dir => {
          const c = byName(runDoctorChecks(dir), 'dolt-store');
          assert.equal(c.status, 'fail', JSON.stringify(c));
          assert.ok(c.detail.includes(gone), c.detail);
          assert.ok(c.detail.includes(good.slice(0, 12)), `last good head: ${c.detail}`);
          assert.match(c.hint ?? '', /refs\/dolt\/data/);
          assert.equal(doctorExitCode(runDoctorChecks(dir)), 1);
        }
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('dolt-store is ok when the remote published no data ref yet', () => {
    const base = mkdtempSync(join(tmpdir(), 'bro-doctor-empty-'));
    try {
      const store = join(base, 'doltstore');
      testGit(['init', '-q', store]); // repo exists, refs/dolt/data never pushed
      return withEnv(
        {
          beadsDir: true,
          remote: true,
          bins: ['bd', 'gh'],
          env: { FAKE_BD_DOLT: `origin\tgit+file://${store}\n` },
        },
        dir => {
          const c = byName(runDoctorChecks(dir), 'dolt-store');
          assert.equal(c.status, 'ok', JSON.stringify(c));
          assert.match(c.detail, /nothing published/);
        }
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('dolt-store warns when the remote is unreachable — transport is not corruption', () =>
    withEnv(
      {
        beadsDir: true,
        remote: true,
        bins: ['bd', 'gh'],
        env: { FAKE_BD_DOLT: 'origin\tgit+file:///nonexistent/gone.git\n' },
      },
      dir => {
        const c = byName(runDoctorChecks(dir), 'dolt-store');
        assert.equal(c.status, 'warn', JSON.stringify(c));
        assert.match(c.detail, /unverifiable/);
      }
    ));

  test('dolt-store skips non-git remotes', () =>
    withEnv(
      {
        beadsDir: true,
        remote: true,
        bins: ['bd', 'gh'],
        env: { FAKE_BD_DOLT: 'hub\tdolthub://org/db\n' },
      },
      dir => {
        assert.equal(byName(runDoctorChecks(dir), 'dolt-store').status, 'skip');
      }
    ));

  test('dolt-store verifies a plain noms dir remote in place', () => {
    const base = mkdtempSync(join(tmpdir(), 'bro-doctor-noms-'));
    try {
      const noms = join(base, 'noms');
      mkdirSync(noms);
      const gone = 'b'.repeat(32);
      writeFileSync(join(noms, 'manifest'), doltManifest({ [gone]: 2 }));
      return withEnv(
        {
          beadsDir: true,
          remote: true,
          bins: ['bd', 'gh'],
          env: { FAKE_BD_DOLT: `local\tfile://${noms}\n` },
        },
        dir => {
          const c = byName(runDoctorChecks(dir), 'dolt-store');
          assert.equal(c.status, 'fail', JSON.stringify(c));
          assert.ok(c.detail.includes(gone), c.detail);
        }
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('.beads present but unreadable fails the store probe', () =>
    withEnv({ beadsDir: true, bins: ['bd', 'gh'], env: { FAKE_BD_LIST_FAIL: '1' } }, dir => {
      const checks = runDoctorChecks(dir);
      assert.equal(byName(checks, 'bd-store').status, 'fail');
      assert.equal(doctorExitCode(checks), 1);
    }));

  test('hooks: no bro, no npx → warn "no resolution"; bro on PATH → ok', () =>
    withEnv({ bins: ['gh'] }, dir => {
      const c = byName(runDoctorChecks(dir), 'hooks');
      assert.equal(c.status, 'warn');
      assert.match(c.detail, /no resolution/);
    }).then(() =>
      withEnv({ bins: ['gh', 'bro'] }, dir => {
        const c = byName(runDoctorChecks(dir), 'hooks');
        assert.equal(c.status, 'ok');
        assert.match(c.detail, /PATH/);
      })
    ));

  test('hooks-wiring: bro chain + resolved bro plugin → warn', () =>
    withEnv({ bins: ['gh'] }, dir => {
      resolvedBroPlugin(dir);
      writeDevinChain(dir, {
        PostToolUse: [
          {
            matcher: '^exec$',
            hooks: [{ type: 'command', command: '"$DEVIN_PROJECT_DIR/hooks/run.sh" post-tool' }],
          },
        ],
      });
      const c = byName(runDoctorChecks(dir), 'hooks-wiring');
      assert.equal(c.status, 'warn');
      assert.match(c.detail, /two hook launchers/);
      assert.match(c.hint ?? '', /drop \.devin\/hooks\.v1\.json/);
    }));

  test('hooks-wiring: mixed bro + foreign chain → warn scopes to bro events, hint keeps the file', () =>
    withEnv({ bins: ['gh'] }, dir => {
      resolvedBroPlugin(dir);
      writeDevinChain(dir, {
        PostToolUse: [
          {
            matcher: '^exec$',
            hooks: [{ type: 'command', command: '"$DEVIN_PROJECT_DIR/hooks/run.sh" post-tool' }],
          },
        ],
        Stop: [
          {
            matcher: '',
            hooks: [{ type: 'command', command: '"$DEVIN_PROJECT_DIR/tools/lint.sh" || true' }],
          },
        ],
      });
      const c = byName(runDoctorChecks(dir), 'hooks-wiring');
      assert.equal(c.status, 'warn');
      assert.match(c.detail, /PostToolUse/);
      assert.doesNotMatch(c.detail, /Stop/);
      assert.doesNotMatch(c.hint ?? '', /drop/);
      assert.match(c.hint ?? '', /remove the bro hook entries/);
    }));

  test('hooks-wiring: bro chain with no resolved plugin → ok sole wiring', () =>
    withEnv({ bins: ['gh'] }, dir => {
      writeDevinChain(dir, {
        Stop: [
          {
            matcher: '',
            hooks: [{ type: 'command', command: 'bro hooks stop || true; exit 0' }],
          },
        ],
      });
      const c = byName(runDoctorChecks(dir), 'hooks-wiring');
      assert.equal(c.status, 'ok');
      assert.match(c.detail, /sole bro wiring/);
    }));

  test('hooks-wiring: no project chain → ok', () =>
    withEnv({ bins: ['gh'] }, dir => {
      const c = byName(runDoctorChecks(dir), 'hooks-wiring');
      assert.equal(c.status, 'ok');
      assert.match(c.detail, /no project-local/);
    }));

  test('hooks-wiring: a foreign-tool chain + resolved plugin → ok, not duplicate', () =>
    withEnv({ bins: ['gh'] }, dir => {
      resolvedBroPlugin(dir);
      writeDevinChain(dir, {
        Stop: [
          {
            matcher: '',
            hooks: [{ type: 'command', command: '"$DEVIN_PROJECT_DIR/tools/lint.sh" || true' }],
          },
        ],
      });
      const c = byName(runDoctorChecks(dir), 'hooks-wiring');
      assert.equal(c.status, 'ok');
      assert.match(c.detail, /no bro hooks/);
    }));

  test('hooks-wiring: unparseable chain + resolved plugin → warn keeps the safe hint', () =>
    withEnv({ bins: ['gh'] }, dir => {
      resolvedBroPlugin(dir);
      mkdirSync(join(dir, '.devin'));
      // truncated JSON — the shape probe cannot prove the chain is
      // all-bro, so the hint must be strip-entries, never drop-file
      writeFileSync(
        join(dir, '.devin', 'hooks.v1.json'),
        '{"Stop":[{"hooks":[{"command":"$DEVIN_PROJECT_DIR/hooks/run.sh'
      );
      const c = byName(runDoctorChecks(dir), 'hooks-wiring');
      assert.equal(c.status, 'warn');
      assert.match(c.detail, /two hook launchers/);
      assert.match(c.hint ?? '', /remove the bro hook entries/);
      assert.doesNotMatch(c.hint ?? '', /drop \.devin\/hooks\.v1\.json/);
    }));

  test('hooks-wiring: lockfile resolving only foreign plugins → ok sole wiring', () =>
    withEnv({ bins: ['gh'] }, dir => {
      resolvedBroPlugin(dir, 'other-tool');
      writeDevinChain(dir, {
        Stop: [
          {
            matcher: '',
            hooks: [{ type: 'command', command: 'bro hooks stop || true; exit 0' }],
          },
        ],
      });
      const c = byName(runDoctorChecks(dir), 'hooks-wiring');
      assert.equal(c.status, 'ok');
      assert.match(c.detail, /sole bro wiring/);
    }));

  test('hooks-wiring: off-schema event counts as foreign → warn keeps the file', () =>
    withEnv({ bins: ['gh'] }, dir => {
      resolvedBroPlugin(dir);
      writeDevinChain(dir, {
        PostToolUse: [
          {
            matcher: '^exec$',
            hooks: [{ type: 'command', command: '"$DEVIN_PROJECT_DIR/hooks/run.sh" post-tool' }],
          },
        ],
        // not the hooks.v1.json group shape — unprovable, counts foreign
        Stop: 'not-a-group-list',
      });
      const c = byName(runDoctorChecks(dir), 'hooks-wiring');
      assert.equal(c.status, 'warn');
      assert.match(c.detail, /PostToolUse/);
      assert.doesNotMatch(c.detail, /Stop/);
      assert.match(c.hint ?? '', /remove the bro hook entries/);
      assert.doesNotMatch(c.hint ?? '', /drop \.devin\/hooks\.v1\.json/);
    }));

  test('bro-dist: PATH-bro into a dev checkout warns when dist predates HEAD', () =>
    withEnv({ bins: ['gh'] }, dir => {
      const { checkout, entry } = fakeCheckout(dir);
      commitAt(checkout); // HEAD committer time = now
      const stale = new Date(Date.now() - 3_600_000);
      utimesSync(entry, stale, stale);
      symlinkSync(entry, join(dir, 'bin', 'bro'));
      const c = byName(runDoctorChecks(dir), 'bro-dist');
      assert.equal(c.status, 'warn');
      assert.match(c.detail, /predates HEAD/);
      assert.match(c.hint ?? '', /npm run build/);
    }));

  test('bro-dist: fresh dist over an old HEAD is ok', () =>
    withEnv({ bins: ['gh'] }, dir => {
      const { checkout, entry } = fakeCheckout(dir);
      commitAt(checkout, '2000-01-01T00:00:00Z');
      // dist rebuilt after the ref moved — the backdated commit's %ct is
      // old, and the pinned reflog move already happened before the build
      pinFileTime(headReflogPath(checkout), '2000-01-01T00:00:00Z');
      pinFileTime(entry, '2000-01-02T00:00:00Z');
      symlinkSync(entry, join(dir, 'bin', 'bro'));
      const c = byName(runDoctorChecks(dir), 'bro-dist');
      assert.equal(c.status, 'ok');
      assert.match(c.detail, /covers HEAD/);
    }));

  test('bro-dist: a backdated commit still warns — ref-move time is the signal, not %ct', () =>
    withEnv({ bins: ['gh'] }, dir => {
      const { checkout, entry } = fakeCheckout(dir);
      // commit dated 2000 but the ref move is pinned after the dist write.
      // Commit time says "covered"; the ref actually moved after the build
      commitAt(checkout, '2000-01-01T00:00:00Z');
      pinFileTime(entry, '2000-01-02T00:00:00Z');
      pinFileTime(headReflogPath(checkout), '2000-01-03T00:00:00Z');
      symlinkSync(entry, join(dir, 'bin', 'bro'));
      const c = byName(runDoctorChecks(dir), 'bro-dist');
      assert.equal(c.status, 'warn');
      assert.match(c.detail, /predates HEAD/);
    }));

  test('bro-dist: an upstream ahead of a covered HEAD still warns — the merge landed after the build', () =>
    withEnv({ bins: ['gh'] }, dir => {
      const { checkout, entry } = fakeCheckout(dir);
      const bare = join(dir, 'origin.git');
      execFileSync('git', ['init', '-q', '--bare', bare]);
      execFileSync('git', ['-C', checkout, 'remote', 'add', 'origin', bare]);
      commitAt(checkout, '2000-01-01T00:00:00Z');
      const branch = execFileSync('git', ['-C', checkout, 'branch', '--show-current'], {
        encoding: 'utf8',
      }).trim();
      execFileSync('git', ['-C', checkout, 'push', '-qu', 'origin', `HEAD:${branch}`]);
      // a second clone lands a backdated commit on origin — commit time
      // (2001) predates the dist build, but the fetch moves @{u} after it
      const other = join(dir, 'other');
      execFileSync('git', ['clone', '-q', bare, other]);
      commitAt(other, '2001-01-01T00:00:00Z');
      execFileSync('git', ['-C', other, 'push', '-q', 'origin', `HEAD:${branch}`]);
      execFileSync('git', ['-C', checkout, 'fetch', '-q', 'origin']);
      // Pin the ordering the prose describes: HEAD moved first, the dist
      // build covered it, then the fetch moved the upstream ref. Reflog
      // mtimes otherwise inherit whatever wall-clock fraction the child
      // processes happened to cross.
      pinFileTime(headReflogPath(checkout), '2000-01-01T00:00:00Z');
      pinFileTime(entry, '2001-06-01T00:00:00Z');
      pinFileTime(
        join(checkout, '.git', 'logs', 'refs', 'remotes', 'origin', branch),
        '2001-07-01T00:00:00Z'
      );
      symlinkSync(entry, join(dir, 'bin', 'bro'));
      const c = byName(runDoctorChecks(dir), 'bro-dist');
      assert.equal(c.status, 'warn');
      assert.match(c.detail, /predates @\{u\}/);
      assert.match(c.hint ?? '', /npm run build/);
    }));

  test('daemon: down is ordinary — no supervisor, recorded dead', () =>
    withEnv({ bins: ['gh'] }, dir => {
      const c = byName(runDoctorChecks(dir), 'daemon');
      assert.equal(c.status, 'ok');
      assert.match(c.detail, /down — no supervisor/);
    }).then(() =>
      withEnv({ bins: ['gh'] }, dir => {
        mkdirSync(join(dir, '.git', 'bro'), { recursive: true });
        writeFileSync(
          join(dir, '.git', 'bro', 'daemon.json'),
          JSON.stringify({ pid: 999999, everySec: 60, spawnedAt: new Date().toISOString() })
        );
        const c = byName(runDoctorChecks(dir), 'daemon');
        assert.equal(c.status, 'ok');
        assert.match(c.detail, /recorded pid 999999 is dead/);
      })
    ));

  test(
    "daemon: this repo's dist borrows the bro-dist verdict — fresh covers, stale warns",
    { skip: process.platform !== 'linux' },
    () =>
      withEnv({ bins: ['gh'] }, dir => {
        // dir itself is the bro checkout — the daemon exec'd its own dist
        const distDir = join(dir, 'packages', 'cli', 'dist');
        mkdirSync(distDir, { recursive: true });
        writeFileSync(
          join(dir, 'packages', 'cli', 'package.json'),
          '{"name":"@broject/bro","version":"0.2.5"}'
        );
        const entry = join(distDir, 'index.js');
        writeFileSync(entry, 'setTimeout(() => {}, 1e9)\n');
        commitAt(dir);
        withFakeDaemon(dir, [process.execPath, entry], () => {
          const stale = new Date(Date.now() - 3_600_000);
          utimesSync(entry, stale, stale);
          let c = byName(runDoctorChecks(dir), 'daemon');
          assert.equal(c.status, 'warn');
          assert.match(c.detail, /predates HEAD/);
          // covering without "rebuilt after spawn": the ref move is
          // backdated under the (also stale) dist mtime — both before the
          // daemon started, so only the dist↔HEAD relation decides
          const old = new Date(Date.now() - 7_200_000);
          utimesSync(join(dir, '.git', 'logs', 'HEAD'), old, old);
          c = byName(runDoctorChecks(dir), 'daemon');
          assert.equal(c.status, 'ok');
          assert.match(c.detail, /covers HEAD/);
          // a rebuild landing while the daemon runs — fresh on disk, but
          // the process still holds the pre-build code it exec'd
          const future = new Date(Date.now() + 60_000);
          utimesSync(entry, future, future);
          c = byName(runDoctorChecks(dir), 'daemon');
          assert.equal(c.status, 'warn');
          assert.match(c.detail, /rebuilt after the daemon started/);
        });
      })
  );

  test(
    "daemon: a source entry inside this checkout is the checkout's code, not an install",
    { skip: process.platform !== 'linux' },
    () =>
      withEnv({ bins: ['gh'] }, dir => {
        // `node packages/cli/src/index.ts` — the supported source entry —
        // must not read as "installed, not this repo's build"
        const entry = fakeSourceCheckout(dir);
        // the ref move backdated under the spawn — only the classification
        // decides
        const old = new Date(Date.now() - 7_200_000);
        utimesSync(join(dir, '.git', 'logs', 'HEAD'), old, old);
        withFakeDaemon(dir, [process.execPath, entry], () => {
          const c = byName(runDoctorChecks(dir), 'daemon');
          assert.equal(c.status, 'ok');
          assert.match(c.detail, /this checkout's source entry/);
        });
      })
  );

  test(
    'daemon: a source entry warns when HEAD moved after the daemon started',
    { skip: process.platform !== 'linux' },
    () =>
      withEnv({ bins: ['gh'] }, dir => {
        const entry = fakeSourceCheckout(dir);
        withFakeDaemon(dir, [process.execPath, entry], () => {
          // a commit landing after the spawn — the reflog pushed into the
          // future so proc-start quantization can't eat the ordering
          commitAt(dir);
          const future = new Date(Date.now() + 60_000);
          utimesSync(join(dir, '.git', 'logs', 'HEAD'), future, future);
          const c = byName(runDoctorChecks(dir), 'daemon');
          assert.equal(c.status, 'warn');
          assert.match(c.detail, /HEAD moved since it started/);
        });
      })
  );

  test(
    'daemon: an installed binary in a bro checkout warns — protections not live',
    { skip: process.platform !== 'linux' },
    () =>
      withEnv({ bins: ['gh'] }, dir => {
        // this repo builds bro v0.2.5; the daemon runs a published v0.2.4
        mkdirSync(join(dir, 'packages', 'cli'), { recursive: true });
        writeFileSync(
          join(dir, 'packages', 'cli', 'package.json'),
          '{"name":"@broject/bro","version":"0.2.5"}'
        );
        const pkg = join(dir, 'lib', 'node_modules', '@broject', 'bro');
        mkdirSync(join(pkg, 'dist'), { recursive: true });
        writeFileSync(join(pkg, 'package.json'), '{"name":"@broject/bro","version":"0.2.4"}');
        const entry = join(pkg, 'dist', 'index.js');
        writeFileSync(entry, 'setTimeout(() => {}, 1e9)\n');
        withFakeDaemon(dir, [process.execPath, entry], () => {
          const c = byName(runDoctorChecks(dir), 'daemon');
          assert.equal(c.status, 'warn');
          assert.match(c.detail, /installed, not this repo's build \(v0\.2\.5\)/);
          assert.match(c.detail, /v0\.2\.4/);
          assert.match(c.hint ?? '', /rebuilt/);
        });
      })
  );

  test(
    "daemon: a different bro checkout's dist warns",
    { skip: process.platform !== 'linux' },
    () =>
      withEnv({ bins: ['gh'] }, dir => {
        const { entry } = fakeCheckout(dir);
        writeFileSync(entry, 'setTimeout(() => {}, 1e9)\n');
        withFakeDaemon(dir, [process.execPath, entry], () => {
          const c = byName(runDoctorChecks(dir), 'daemon');
          assert.equal(c.status, 'warn');
          assert.match(c.detail, /different bro checkout/);
        });
      })
  );

  test(
    'daemon: outside a bro repo, entry = resolved bro → ok; foreign → warn',
    { skip: process.platform !== 'linux' },
    () =>
      withEnv({ bins: ['gh'] }, dir => {
        const entry = join(dir, 'installed-bro.js');
        writeFileSync(entry, 'setTimeout(() => {}, 1e9)\n');
        symlinkSync(entry, join(dir, 'bin', 'bro'));
        withFakeDaemon(dir, [process.execPath, entry], () => {
          const c = byName(runDoctorChecks(dir), 'daemon');
          assert.equal(c.status, 'ok');
          assert.match(c.detail, /up — pid/);
        });
      }).then(() =>
        withEnv({ bins: ['gh', 'bro'] }, dir => {
          // PATH-bro is the shim; the daemon runs a different file
          const entry = join(dir, 'other-bro.js');
          writeFileSync(entry, 'setTimeout(() => {}, 1e9)\n');
          withFakeDaemon(dir, [process.execPath, entry], () => {
            const c = byName(runDoctorChecks(dir), 'daemon');
            assert.equal(c.status, 'warn');
            assert.match(c.detail, /`bro` resolves/);
          });
        })
      )
  );

  test('daemon: an argv that names no entry skips honestly', () =>
    withEnv({ bins: ['gh'] }, dir => {
      withFakeDaemon(dir, [process.execPath, '-e', 'setTimeout(() => {}, 1e9)'], () => {
        const c = byName(runDoctorChecks(dir), 'daemon');
        assert.equal(c.status, 'skip');
        assert.match(c.detail, /unverifiable/);
      });
    }));

  test(
    'daemon: runtime options before the entry still name the entry',
    { skip: process.platform !== 'linux' },
    () =>
      withEnv({ bins: ['gh'] }, dir => {
        // `node --require reg.js packages/cli/src/index.ts` — the option
        // and its value must not read as the entry
        const entry = fakeSourceFiles(dir);
        const reg = join(dir, 'reg.js');
        writeFileSync(reg, '// preload\n');
        commitAt(dir);
        const old = new Date(Date.now() - 7_200_000);
        utimesSync(join(dir, '.git', 'logs', 'HEAD'), old, old);
        withFakeDaemon(dir, [process.execPath, '--require', reg, entry], () => {
          const c = byName(runDoctorChecks(dir), 'daemon');
          assert.equal(c.status, 'ok');
          assert.match(c.detail, /this checkout's source entry/);
        });
      })
  );

  test(
    'daemon: a source entry warns when HEAD drift is unverifiable — no reflog',
    { skip: process.platform !== 'linux' },
    () =>
      withEnv({ bins: ['gh'] }, dir => {
        // core.logAllRefUpdates=false repos carry no logs/HEAD — absent
        // evidence must not read as "HEAD did not move"
        const entry = fakeSourceCheckout(dir);
        rmSync(join(dir, '.git', 'logs', 'HEAD'));
        withFakeDaemon(dir, [process.execPath, entry], () => {
          const c = byName(runDoctorChecks(dir), 'daemon');
          assert.equal(c.status, 'warn');
          assert.match(c.detail, /drift unverifiable \(no reflog\)/);
        });
      })
  );

  test(
    'daemon: an upstream reflog never stands in for a missing HEAD reflog',
    { skip: process.platform !== 'linux' },
    () =>
      withEnv({ bins: ['gh'], remote: true }, dir => {
        // @{u}'s reflog proves the tracking ref moved, not HEAD — with
        // logs/HEAD gone the drift stays unverifiable, never ok
        const entry = fakeSourceCheckout(dir);
        execFileSync('git', ['-C', dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD']);
        execFileSync('git', ['-C', dir, 'branch', '--set-upstream-to=origin/main']);
        rmSync(join(dir, '.git', 'logs', 'HEAD'));
        withFakeDaemon(dir, [process.execPath, entry], () => {
          const c = byName(runDoctorChecks(dir), 'daemon');
          assert.equal(c.status, 'warn');
          assert.match(c.detail, /drift unverifiable \(no reflog\)/);
        });
      })
  );

  test(
    'daemon: a sibling worktree on another HEAD is a different checkout',
    { skip: process.platform !== 'linux' },
    () =>
      withEnv({ bins: ['gh'] }, dir => {
        // shared common dir but diverged HEADs — the running binary can
        // lack what this HEAD carries, so it is not this checkout's build
        commitAt(dir);
        const wt = join(dir, 'wt');
        execFileSync('git', ['-C', dir, ...GIT_ID, 'worktree', 'add', '-q', '-b', 'wt1', wt]);
        const distDir = join(wt, 'packages', 'cli', 'dist');
        mkdirSync(distDir, { recursive: true });
        writeFileSync(
          join(wt, 'packages', 'cli', 'package.json'),
          '{"name":"@broject/bro","version":"0.2.5"}'
        );
        const entry = join(distDir, 'index.js');
        writeFileSync(entry, 'setTimeout(() => {}, 1e9)\n');
        commitAt(wt);
        withFakeDaemon(dir, [process.execPath, entry], () => {
          const c = byName(runDoctorChecks(dir), 'daemon');
          assert.equal(c.status, 'warn');
          assert.match(c.detail, /different bro checkout/);
        });
      })
  );

  test('providers: configured entries are listed as name (kind, model)', () =>
    withEnv(
      {
        config: {
          providers: {
            orca: {
              type: 'api',
              baseUrl: 'http://x/v1',
              models: { ['qwen3-coder']: 'openai-compat' },
            },
            local: { type: 'cli', command: 'devin -p' },
          },
        },
        bins: ['gh'],
      },
      dir => {
        const c = byName(runDoctorChecks(dir), 'providers');
        assert.equal(c.status, 'ok');
        assert.match(c.detail, /orca \(api, qwen3-coder\)/);
        assert.match(c.detail, /local \(cli\)/);
      }
    ));

  test('providers: an apiKeyEnv naming an unset var warns — the name is never echoed', () =>
    withEnv(
      {
        config: {
          providers: {
            orca: {
              type: 'api',
              baseUrl: 'http://x/v1',
              apiKeyEnv: 'ORCA_UNSET_KEY',
              models: { ['m']: 'openai-compat' },
            },
          },
        },
        bins: ['gh'],
      },
      dir => {
        const rows = runDoctorChecks(dir).filter(c => c.name === 'providers');
        const warn = rows.find(c => c.status === 'warn');
        assert.ok(warn, JSON.stringify(rows));
        assert.match(warn.detail, /providers\.orca\.apiKeyEnv/);
        // an all-caps pasted key passes isEnvName — the value is never echoed
        assert.doesNotMatch(warn.detail, /ORCA_UNSET_KEY/);
      }
    ));

  test('providers: a set auth env reports ok', () =>
    withEnv(
      {
        config: {
          providers: {
            orca: {
              type: 'api',
              baseUrl: 'http://x/v1',
              apiKeyEnv: 'ORCA_SET_KEY',
              models: { ['m']: 'openai-compat' },
            },
          },
        },
        bins: ['gh'],
        env: { ORCA_SET_KEY: 'sk-test' },
      },
      dir => {
        const rows = runDoctorChecks(dir).filter(c => c.name === 'providers' && c.status === 'ok');
        assert.ok(rows.some(c => /auth env set/.test(c.detail)));
      }
    ));

  test('providers: consumer refs to missing entries warn — even with an empty registry', () =>
    withEnv(
      {
        config: {
          judge: { provider: 'ghost' },
          agents: { native: { provider: 'also-ghost' } },
        },
        bins: ['gh'],
      },
      dir => {
        const rows = runDoctorChecks(dir).filter(c => c.name === 'providers');
        assert.match(rows[0]!.detail, /none configured/);
        const warns = rows.filter(c => c.status === 'warn');
        assert.ok(warns.some(c => c.detail.includes("judge.provider names 'ghost'")));
        assert.ok(warns.some(c => c.detail.includes("agents.native.provider names 'also-ghost'")));
      }
    ));

  test('providers: a call-surface kind named for spawn warns', () =>
    withEnv(
      {
        config: {
          providers: {
            typesafe: {
              type: 'api',
              baseUrl: 'https://api.typesafe.ai',
              apiKeyEnv: 'TYPESAFE_API_KEY',
              models: { ['jev-1']: 'systemone' },
            },
          },
          agents: { native: { provider: 'typesafe' } },
        },
        bins: ['gh'],
        env: { TYPESAFE_API_KEY: 'sk-test' },
      },
      dir => {
        const rows = runDoctorChecks(dir).filter(c => c.name === 'providers');
        const warn = rows.find(c => c.status === 'warn');
        assert.ok(warn, JSON.stringify(rows));
        assert.ok(
          warn.detail.includes('agents.native.provider') &&
            warn.detail.includes('no spawn surface'),
          warn.detail
        );
      }
    ));

  test('providers: judge.provider resolving a synthesized alias does not warn', () =>
    withEnv({ config: { judge: { provider: 'systemone' } }, bins: ['gh'] }, dir => {
      const rows = runDoctorChecks(dir).filter(c => c.name === 'providers');
      assert.ok(!rows.some(c => c.status === 'warn'), JSON.stringify(rows));
    }));

  test('providers: claude on PATH with no provider running it nudges the preset (bro-yslbm)', () =>
    withEnv({ config: {}, bins: ['gh', 'claude'] }, dir => {
      const rows = runDoctorChecks(dir).filter(c => c.name === 'providers');
      const nudge = rows.find(c => c.detail.includes('claude CLI on PATH'));
      assert.ok(nudge !== undefined, JSON.stringify(rows));
      assert.equal(nudge.status, 'ok');
      assert.match(nudge.hint ?? '', /bro providers add claude/);
    }));

  test('providers: a provider already running claude gets no nudge', () =>
    withEnv(
      {
        config: { providers: { claude: { type: 'cli', command: 'claude -p < {promptFile}' } } },
        bins: ['gh', 'claude'],
      },
      dir => {
        const rows = runDoctorChecks(dir).filter(c => c.name === 'providers');
        assert.ok(!rows.some(c => c.detail.includes('claude CLI on PATH')), JSON.stringify(rows));
      }
    ));

  test('providers: a claude-acp-only provider does not suppress the nudge', () =>
    withEnv(
      {
        config: { providers: { 'claude-acp': { type: 'acp', command: 'claude-code-acp' } } },
        bins: ['gh', 'claude'],
      },
      dir => {
        const rows = runDoctorChecks(dir).filter(c => c.name === 'providers');
        assert.ok(
          rows.some(c => c.detail.includes('claude CLI on PATH')),
          JSON.stringify(rows)
        );
      }
    ));

  test('providers: no claude on PATH, no nudge', () =>
    withEnv({ config: {}, bins: ['gh'] }, dir => {
      const rows = runDoctorChecks(dir).filter(c => c.name === 'providers');
      assert.ok(!rows.some(c => c.detail.includes('claude CLI on PATH')), JSON.stringify(rows));
    }));

  test('build row: absent stamp is ok; a foreign session or a stamp behind HEAD warns (bro-fatja)', () =>
    withEnv({ bins: ['gh'] }, dir => {
      // git init ran with no commit — a stamp needs HEAD, make one
      testGit(['-C', dir, 'config', 'user.email', 't@t']);
      testGit(['-C', dir, 'config', 'user.name', 't']);
      testGit(['-C', dir, 'commit', '-qm', 'init', '--allow-empty']);
      const head = testGit(['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      assert.match(byName(runDoctorChecks(dir), 'build').detail, /no stamped build/);

      const stampFile = join(dir, '.git', 'bro', 'last-build.json');
      mkdirSync(join(dir, '.git', 'bro'), { recursive: true });
      const write = (s: object) => writeFileSync(stampFile, JSON.stringify(s));

      // unresolvable current session: a foreign-named stamp still
      // reports attribution without claiming "not yours"
      write({
        session: 'other-sess',
        ts: Date.now(),
        head,
        inputs: 'x'.repeat(64),
        via: 'post-merge',
      });
      let c = byName(runDoctorChecks(dir), 'build');
      assert.equal(c.status, 'ok', JSON.stringify(c));
      assert.match(c.detail, /other-sess.*post-merge/);

      // resolved session + foreign stamp → the bead's headline warn
      process.env.BRO_SESSION_ID = 'me';
      c = byName(runDoctorChecks(dir), 'build');
      assert.equal(c.status, 'warn');
      assert.match(c.detail, /another session rebuilt since your write/);

      // own stamp → ok
      write({ session: 'me', ts: Date.now(), head, inputs: 'x'.repeat(64), via: 'build' });
      assert.equal(byName(runDoctorChecks(dir), 'build').status, 'ok');

      // stamp behind HEAD warns — even when it was mine
      write({
        session: 'me',
        ts: Date.now(),
        head: 'deadbeef',
        inputs: 'x'.repeat(64),
        via: 'build',
      });
      c = byName(runDoctorChecks(dir), 'build');
      assert.equal(c.status, 'warn');
      assert.match(c.detail, /behind HEAD/);
    }));

  test('not a git repo — repo warns, remote probes are skipped', () =>
    withEnv({ bins: ['gh'] }, dir => {
      const bare = mkdtempSync(join(tmpdir(), 'bro-doctor-bare-'));
      try {
        const checks = runDoctorChecks(bare);
        assert.equal(byName(checks, 'repo').status, 'warn');
        assert.equal(byName(checks, 'git-remote'), undefined);
      } finally {
        rmSync(bare, { recursive: true, force: true });
      }
    }));

  test('mesh rows: absent when unconfigured; census + dolt probe when peers exist', async () => {
    // no mesh section at all — the group stays silent
    await withEnv({ remote: true, bins: ['gh', 'bd'] }, dir => {
      const checks = runDoctorChecks(dir);
      assert.equal(
        checks.find(c => c.name === 'mesh'),
        undefined
      );
      assert.equal(
        checks.find(c => c.name === 'mesh-peers'),
        undefined
      );
    });
    // configured peers: rig derived from origin, census counts
    // transports, dolt missing (PATH is shims only) → warn
    await withEnv(
      {
        remote: 'https://github.com/acme/widgets.git',
        bins: ['gh', 'bd'],
        config: {
          mesh: {
            peers: {
              // a github.com remote now derives the `github` plane —
              // a non-github host keeps this a beads-remote census
              rigb: { rig: 'mesh://acme/rigb', remote: 'https://gitlab.com/acme/rigb.git' },
              local: { rig: 'mesh://acme/local', remote: '/nonexistent' },
            },
          },
        },
      },
      dir => {
        const checks = runDoctorChecks(dir);
        assert.equal(byName(checks, 'mesh').status, 'ok');
        assert.match(byName(checks, 'mesh').detail, /rig mesh:\/\/acme\/widgets/);
        assert.match(byName(checks, 'mesh-peers').detail ?? '', /2 peer\(s\), 2 beads-remote/);
        assert.equal(byName(checks, 'mesh-dolt').status, 'warn');
      }
    );
    // peers configured but no rig pin and no origin → unaddressable warn
    await withEnv(
      {
        bins: ['gh', 'bd'],
        config: {
          mesh: {
            peers: {
              rigb: { rig: 'mesh://acme/rigb', remote: 'https://github.com/acme/rigb.git' },
            },
          },
        },
      },
      dir => {
        const checks = runDoctorChecks(dir);
        assert.equal(byName(checks, 'mesh').status, 'warn');
      }
    );
    // a binding the section passes but parsePeer rejects (bogus
    // explicit transport) → the census warns instead of miscounting
    await withEnv(
      {
        remote: 'https://github.com/acme/widgets.git',
        bins: ['gh', 'bd'],
        config: {
          mesh: {
            peers: {
              bad: { rig: 'mesh://a/b', remote: 'x', transport: 'bogus' },
              good: { rig: 'mesh://a/b', remote: '/p' },
            },
          },
        },
      },
      dir => {
        assert.equal(byName(runDoctorChecks(dir), 'mesh-peers').status, 'warn');
      }
    );
    // github-derived peer without login warns
    await withEnv(
      {
        remote: 'https://github.com/acme/widgets.git',
        bins: ['gh', 'bd'],
        config: {
          mesh: {
            peers: {
              badlogin: { rig: 'mesh://acme/other', remote: 'https://github.com/acme/other.git' },
            },
          },
        },
      },
      dir => {
        const c = byName(runDoctorChecks(dir), 'mesh-peers');
        assert.equal(c.status, 'warn');
      }
    );
    // github-derived peer with login set is ok
    await withEnv(
      {
        remote: 'https://github.com/acme/widgets.git',
        bins: ['gh', 'bd'],
        config: {
          mesh: {
            peers: {
              goodlogin: {
                rig: 'mesh://acme/other',
                remote: 'https://github.com/acme/other.git',
                login: 'bot',
              },
            },
          },
        },
      },
      dir => {
        const c = byName(runDoctorChecks(dir), 'mesh-peers');
        assert.equal(c.status, 'ok');
        assert.match(c.detail ?? '', /1 peer\(s\)/);
      }
    );
    // whitespace-only login is treated as missing
    await withEnv(
      {
        remote: 'https://github.com/acme/widgets.git',
        bins: ['gh', 'bd'],
        config: {
          mesh: {
            peers: {
              ws: {
                rig: 'mesh://acme/other',
                remote: 'https://github.com/acme/other.git',
                login: '   ',
              },
            },
          },
        },
      },
      dir => {
        const c = byName(runDoctorChecks(dir), 'mesh-peers');
        assert.equal(c.status, 'warn');
        assert.match(c.detail ?? '', /github-derived without login/);
      }
    );
  });

  test('mesh-nats: optional offline is redacted and does not fail doctor', () =>
    withEnv(
      {
        bins: ['gh', 'bd'],
        config: {
          mesh: {
            rig: 'mesh://acme/local',
            nats: {
              url: 'nats://user:fake-secret@127.0.0.1:1/private',
              credentialsEnv: 'BRO_TEST_NATS_TOKEN',
              enabled: true,
              allowSpawn: true,
              required: false,
            },
          },
        },
        env: { BRO_TEST_NATS_TOKEN: 'fake-secret' },
      },
      dir => {
        const c = byName(runDoctorChecks(dir, { network: true }), 'mesh-nats');
        assert.equal(c.status, 'warn', JSON.stringify(c));
        assert.match(c.detail, /url=nats:\/\/127\.0\.0\.1:1/);
        assert.match(c.detail, /credentials=BRO_TEST_NATS_TOKEN/);
        assert.doesNotMatch(c.detail, /user|fake-secret|private/);
        assert.match(c.detail, /owner=offline/);
      }
    ));

  test('mesh-nats: disabled is explicitly unconfigured and required offline fails', async () => {
    await withEnv(
      {
        bins: ['gh', 'bd'],
        config: { mesh: { rig: 'mesh://acme/local', nats: { enabled: false } } },
      },
      dir => {
        const c = byName(runDoctorChecks(dir, { network: true }), 'mesh-nats');
        assert.equal(c.status, 'warn');
        assert.match(c.detail, /owner=unconfigured/);
      }
    );
    await withEnv(
      {
        bins: ['gh', 'bd'],
        config: {
          mesh: {
            rig: 'mesh://acme/local',
            nats: {
              url: 'nats://127.0.0.1:1',
              enabled: true,
              allowSpawn: false,
              required: true,
            },
          },
        },
      },
      dir => {
        const c = byName(runDoctorChecks(dir, { network: true }), 'mesh-nats');
        assert.equal(c.status, 'fail', JSON.stringify(c));
        assert.match(c.detail, /probe=offline/);
      }
    );
  });

  test('mesh-nats: malformed URL fails without leaking the raw value', () =>
    withEnv(
      {
        bins: ['gh', 'bd'],
        config: {
          mesh: {
            rig: 'mesh://acme/local',
            nats: {
              url: 'http://user:fake-secret@example.invalid/private',
              enabled: true,
              allowSpawn: false,
              required: false,
            },
          },
        },
      },
      dir => {
        const c = byName(runDoctorChecks(dir), 'mesh-nats');
        assert.equal(c.status, 'fail');
        assert.match(c.detail, /url=malformed/);
        assert.doesNotMatch(c.detail, /fake-secret|example\.invalid|private/);
      }
    ));

  test('mesh peer warning names the alias and both repair paths', () =>
    withEnv(
      {
        remote: 'https://github.com/acme/widgets.git',
        bins: ['gh', 'bd'],
        config: {
          mesh: {
            peers: {
              badlogin: { rig: 'mesh://acme/other', remote: 'https://github.com/acme/other.git' },
            },
          },
        },
      },
      dir => {
        const c = byName(runDoctorChecks(dir), 'mesh-peers');
        assert.match(
          `${c.detail} ${c.hint}`,
          /github-derived without login: badlogin.*set "login".*transport.*beads-remote/
        );
      }
    ));

  test('debt-sonarcloud: absent when the source is unconfigured', () =>
    withEnv({ config: { debt: { sources: ['review-threads'] } }, bins: ['gh'] }, dir => {
      assert.equal(
        runDoctorChecks(dir).find(c => c.name === 'debt-sonarcloud'),
        undefined
      );
    }));

  test('debt-sonarcloud: configured but SONAR_TOKEN unset warns with the remediation', () =>
    withEnv(
      {
        config: {
          stores: ['jsonl'],
          debt: {
            sources: ['review-threads', 'sonarcloud'],
            sourceConfig: { sonarcloud: { project_key: 'pk' } },
          },
        },
        bins: ['gh'],
      },
      dir => {
        const c = byName(runDoctorChecks(dir), 'debt-sonarcloud');
        assert.equal(c.status, 'warn');
        assert.match(c.detail, /SONAR_TOKEN/);
        assert.match(c.hint ?? '', /Generate Tokens/);
        assert.equal(doctorExitCode(runDoctorChecks(dir)), 0);
      }
    ));

  test('debt-sonarcloud: token set but no project key warns', () =>
    withEnv(
      {
        config: { debt: { sources: ['sonarcloud'] } },
        bins: ['gh', 'curl'],
        env: { SONAR_TOKEN: 'squ' },
      },
      dir => {
        const c = byName(runDoctorChecks(dir), 'debt-sonarcloud');
        assert.equal(c.status, 'warn');
        assert.match(c.detail, /project key/);
      }
    ));

  test('debt-sonarcloud: token + config key + curl → ok naming the project', () =>
    withEnv(
      {
        config: {
          debt: {
            sources: ['sonarcloud'],
            sourceConfig: { sonarcloud: { project_key: 'acme_widgets' } },
          },
        },
        bins: ['gh', 'curl'],
        env: { SONAR_TOKEN: 'squ' },
      },
      dir => {
        const c = byName(runDoctorChecks(dir), 'debt-sonarcloud');
        assert.equal(c.status, 'ok', JSON.stringify(c));
        assert.match(c.detail, /acme_widgets/);
      }
    ));

  test('debt-sonarcloud: run from a nested dir still reads the root properties file', () =>
    withEnv(
      {
        config: { debt: { sources: ['sonarcloud'] } },
        bins: ['gh', 'curl'],
        env: { SONAR_TOKEN: 'squ' },
      },
      dir => {
        writeFileSync(join(dir, 'sonar-project.properties'), 'sonar.projectKey=rootkey\n');
        const sub = join(dir, 'packages', 'deep');
        mkdirSync(sub, { recursive: true });
        const c = byName(runDoctorChecks(sub), 'debt-sonarcloud');
        assert.equal(c.status, 'ok', JSON.stringify(c));
        assert.match(c.detail, /rootkey/);
      }
    ));

  test('debt-codacy: absent when unconfigured; no token warns with remediation', () =>
    withEnv({ config: { debt: { sources: ['review-threads'] } }, bins: ['gh'] }, dir => {
      assert.equal(
        runDoctorChecks(dir).find(c => c.name === 'debt-codacy'),
        undefined
      );
    }).then(() =>
      withEnv({ config: { debt: { sources: ['codacy'] } }, bins: ['gh'] }, dir => {
        const c = byName(runDoctorChecks(dir), 'debt-codacy');
        assert.equal(c.status, 'warn');
        assert.match(c.detail, /CODACY_API_TOKEN/);
      })
    ));

  test('debt-codacy: token + curl → ok; a cleartext host warns', () =>
    withEnv(
      {
        config: { debt: { sources: ['codacy'] } },
        bins: ['gh', 'curl'],
        env: { CODACY_API_TOKEN: 'ct' },
      },
      dir => {
        const c = byName(runDoctorChecks(dir), 'debt-codacy');
        assert.equal(c.status, 'ok', JSON.stringify(c));
        assert.match(c.detail, /CODACY_API_TOKEN set/);
      }
    ).then(() =>
      withEnv(
        {
          config: {
            debt: {
              sources: ['codacy'],
              sourceConfig: { codacy: { host: 'http://codacy.internal' } },
            },
          },
          bins: ['gh', 'curl'],
          env: { CODACY_PROJECT_TOKEN: 'cpt' },
        },
        dir => {
          const c = byName(runDoctorChecks(dir), 'debt-codacy');
          assert.equal(c.status, 'warn');
          assert.match(c.detail, /cleartext/);
        }
      )
    ));

  test('debt-codescene: token without a project id warns; config id → ok', () =>
    withEnv(
      {
        config: { debt: { sources: ['codescene'] } },
        bins: ['gh', 'curl'],
        env: { CODESCENE_TOKEN: 'cs' },
      },
      dir => {
        const c = byName(runDoctorChecks(dir), 'debt-codescene');
        assert.equal(c.status, 'warn');
        assert.match(c.detail, /project id/);
      }
    ).then(() =>
      withEnv(
        {
          config: {
            debt: { sources: ['codescene'], sourceConfig: { codescene: { project_id: 42 } } },
          },
          bins: ['gh', 'curl'],
          env: { CODESCENE_TOKEN: 'cs' },
        },
        dir => {
          const c = byName(runDoctorChecks(dir), 'debt-codescene');
          assert.equal(c.status, 'ok', JSON.stringify(c));
          assert.match(c.detail, /project 42/);
        }
      )
    ));

  test('conductor: a classifier pin naming an acp-served wire warns (bro-9ww2q)', () =>
    withEnv(CONDUCTOR_ACP, dir => {
      mkdirSync(join(dir, '.claude'), { recursive: true });
      writeFileSync(
        join(dir, '.claude', 'settings.local.json'),
        JSON.stringify({
          env: {
            ANTHROPIC_DEFAULT_HAIKU_MODEL: 'devin/swe-2-max',
          },
        })
      );
      const c = byName(runDoctorChecks(dir), 'conductor');
      assert.equal(c.status, 'warn', JSON.stringify(c));
      assert.match(c.detail, /ANTHROPIC_DEFAULT_HAIKU_MODEL=devin\/swe-2-max/);
      assert.match(c.detail, /providers\.devin-acp/);
    }));

  test('conductor: a live acp-backed endpoint + client base url warns with no pin at all', () =>
    withEnv({ ...CONDUCTOR_ACP, env: { BRO_PROVIDER_BACKEND: 'devin-acp' } }, dir => {
      liveServeClient(dir, 'http://127.0.0.1:44927');
      const c = byName(runDoctorChecks(dir), 'conductor');
      assert.equal(c.status, 'warn', JSON.stringify(c));
      assert.match(c.detail, /acp conductor \(providers\.devin-acp\)/);
      assert.match(c.detail, /classifier rides it too/);
    }));

  test('conductor: a live serve with no acp backend stays ok — the byte proxy forwards classifiers fine', () =>
    withEnv(CONDUCTOR_ACP, dir => {
      const url = 'http://127.0.0.1:44927';
      liveServeClient(dir, url, url, { ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-4-5' });
      const c = byName(runDoctorChecks(dir), 'conductor');
      assert.equal(c.status, 'ok', JSON.stringify(c));
    }));

  test('conductor: a clean dedicated classifier lane wins — the main-model pin is not evaluated', () =>
    withEnv(CONDUCTOR_ACP, dir => {
      mkdirSync(join(dir, '.claude'), { recursive: true });
      writeFileSync(
        join(dir, '.claude', 'settings.local.json'),
        JSON.stringify({
          env: {
            ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-4-5',
            ANTHROPIC_DEFAULT_SONNET_MODEL: 'devin/swe-2-max',
          },
        })
      );
      const c = byName(runDoctorChecks(dir), 'conductor');
      assert.equal(c.status, 'ok', JSON.stringify(c));
    }));

  test('conductor: process-env pins count — <acp-name>/<id> is conductor vocabulary', () =>
    withEnv(
      {
        config: {
          providers: { 'devin-acp': { type: 'acp', command: 'devin acp' } },
        },
        bins: ['gh'],
        env: { ANTHROPIC_SMALL_FAST_MODEL: 'devin-acp/swe-2-max' },
      },
      dir => {
        const c = byName(runDoctorChecks(dir), 'conductor');
        assert.equal(c.status, 'warn', JSON.stringify(c));
        assert.match(c.detail, /ANTHROPIC_SMALL_FAST_MODEL=devin-acp\/swe-2-max/);
        assert.match(c.detail, /providers\.devin-acp/);
      }
    ));

  test('conductor: a localhost-spelled client url still matches the 127.0.0.1 serve', () =>
    withEnv({ ...CONDUCTOR_ACP, env: { BRO_PROVIDER_BACKEND: 'devin-acp' } }, dir => {
      liveServeClient(dir, 'http://127.0.0.1:44927', 'http://localhost:44927/');
      const c = byName(runDoctorChecks(dir), 'conductor');
      assert.equal(c.status, 'warn', JSON.stringify(c));
      assert.match(c.detail, /acp conductor \(providers\.devin-acp\)/);
    }));

  test('conductor: a serve.json pointing off-loopback is not live-endpoint evidence', () =>
    withEnv({ ...CONDUCTOR_ACP, env: { BRO_PROVIDER_BACKEND: 'devin-acp' } }, dir => {
      liveServeClient(dir, 'http://203.0.113.9:44927');
      const c = byName(runDoctorChecks(dir), 'conductor');
      assert.equal(c.status, 'ok', JSON.stringify(c));
    }));

  test('conductor: two acp entries claiming one bare id are both named in the warn', () =>
    withEnv(
      {
        config: {
          providers: {
            'acp-a': { type: 'acp', command: 'devin acp --model swe-2-max' },
            'acp-b': { type: 'acp', command: 'other acp --model=swe-2-max' },
          },
        },
        bins: ['gh'],
        env: { ANTHROPIC_SMALL_FAST_MODEL: 'swe-2-max' },
      },
      dir => {
        const c = byName(runDoctorChecks(dir), 'conductor');
        assert.equal(c.status, 'warn', JSON.stringify(c));
        assert.match(c.detail, /providers\.acp-a/);
        assert.match(c.detail, /providers\.acp-b/);
      }
    ));

  test('conductor: a pin prefixed by a configured non-acp provider is the client’s own route', () =>
    withEnv(
      {
        config: {
          providers: {
            'devin-acp': { type: 'acp', command: 'devin acp --model swe-2-max' },
            openrouter: {
              type: 'api',
              baseUrl: 'https://x',
              models: { 'swe-2-max': 'openai-compat' },
            },
          },
        },
        bins: ['gh'],
        env: { ANTHROPIC_SMALL_FAST_MODEL: 'openrouter/swe-2-max' },
      },
      dir => {
        const c = byName(runDoctorChecks(dir), 'conductor');
        assert.equal(c.status, 'ok', JSON.stringify(c));
      }
    ));

  test('conductor: an armed fast lane downgrades the endpoint warn to ok (bro-6asnu)', () =>
    withEnv(
      {
        config: {
          providers: { 'devin-acp': { type: 'acp', command: 'devin acp --model swe-2-max' } },
        },
        bins: ['gh'],
        env: { BRO_PROVIDER_BACKEND: 'devin-acp', BRO_PROVIDER_API_KEY: 'k' },
      },
      dir => {
        liveServeClient(dir, 'http://127.0.0.1:44927');
        const c = byName(runDoctorChecks(dir), 'conductor');
        assert.equal(c.status, 'ok', JSON.stringify(c));
        assert.match(c.detail, /fast lane armed/);
      }
    ));

  test('conductor: FAST_LANE=off keeps the warn even with a key present', () =>
    withEnv(
      {
        config: {
          providers: { 'devin-acp': { type: 'acp', command: 'devin acp --model swe-2-max' } },
        },
        bins: ['gh'],
        env: {
          BRO_PROVIDER_BACKEND: 'devin-acp',
          BRO_PROVIDER_API_KEY: 'k',
          BRO_PROVIDER_FAST_LANE: 'off',
        },
      },
      dir => {
        liveServeClient(dir, 'http://127.0.0.1:44927');
        const c = byName(runDoctorChecks(dir), 'conductor');
        assert.equal(c.status, 'warn', JSON.stringify(c));
        assert.match(c.detail, /acp conductor \(providers\.devin-acp\)/);
      }
    ));

  test('conductor: serve.fastLane:false keeps the warn even with a key (bro-6asnu)', () =>
    withEnv(
      {
        config: {
          serve: { fastLane: false },
          providers: { 'devin-acp': { type: 'acp', command: 'devin acp --model swe-2-max' } },
        },
        bins: ['gh'],
        env: { BRO_PROVIDER_BACKEND: 'devin-acp', BRO_PROVIDER_API_KEY: 'k' },
      },
      dir => {
        liveServeClient(dir, 'http://127.0.0.1:44927');
        const c = byName(runDoctorChecks(dir), 'conductor');
        assert.equal(c.status, 'warn', JSON.stringify(c));
        assert.match(c.detail, /acp conductor \(providers\.devin-acp\)/);
      }
    ));

  test('conductor: a classifier pin on the acp wire reads ok once the lane is armed', () =>
    withEnv(
      {
        config: {
          providers: { 'devin-acp': { type: 'acp', command: 'devin acp --model swe-2-max' } },
        },
        bins: ['gh'],
        env: {
          BRO_PROVIDER_BACKEND: 'devin-acp',
          ANTHROPIC_SMALL_FAST_MODEL: 'devin-acp/swe-2-max',
          ANTHROPIC_AUTH_TOKEN: 'tok',
          // the pin names conductor vocabulary — the rewrite must exist
          // for the upstream to answer it
          BRO_PROVIDER_FAST_MODEL: 'claude-haiku-4-5',
        },
      },
      dir => {
        const c = byName(runDoctorChecks(dir), 'conductor');
        assert.equal(c.status, 'ok', JSON.stringify(c));
        assert.match(c.detail, /fast lane routes/);
      }
    ));

  test('conductor: a conductor-only pin on an un-pinned lane still warns', () =>
    withEnv(
      {
        config: {
          providers: { 'devin-acp': { type: 'acp', command: 'devin acp --model swe-2-max' } },
        },
        bins: ['gh'],
        env: {
          BRO_PROVIDER_BACKEND: 'devin-acp',
          ANTHROPIC_SMALL_FAST_MODEL: 'devin-acp/swe-2-max',
          ANTHROPIC_AUTH_TOKEN: 'tok',
        },
      },
      dir => {
        // armed but no fastModel — devin-acp/swe-2-max forwards verbatim
        // and no upstream serves that id
        const c = byName(runDoctorChecks(dir), 'conductor');
        assert.equal(c.status, 'warn', JSON.stringify(c));
        assert.match(c.hint ?? '', /BRO_PROVIDER_FAST_MODEL/);
      }
    ));

  test('conductor: no acp providers and no client pins → quiet ok', () =>
    withEnv(
      { config: { providers: { local: { type: 'cli', command: 'x -p' } } }, bins: ['gh'] },
      dir => {
        const c = byName(runDoctorChecks(dir), 'conductor');
        assert.equal(c.status, 'ok', JSON.stringify(c));
        assert.match(c.detail, /no acp-backed serve endpoint/);
      }
    ));

  test('config-schema: a clean config reports one ok row', () =>
    withEnv({ config: { sdd: { mode: 'gate' } }, bins: ['gh'] }, dir => {
      const rows = runDoctorChecks(dir).filter(c => c.name === 'config-schema');
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.status, 'ok');
    }));

  test('config-schema: malformed values warn by default, fail under --strict', () =>
    withEnv(
      { config: { sdd: { mode: 'gtae' }, fleet: { maxConcurrent: '1' } }, bins: ['gh'] },
      dir => {
        const rows = runDoctorChecks(dir).filter(c => c.name === 'config-schema');
        assert.ok(rows.length > 0);
        assert.ok(
          rows.every(r => r.status === 'warn'),
          JSON.stringify(rows)
        );
        // the file+layer is named, the exact path pinpoints the bad value
        const detail = rows.map(r => r.detail).join('\n');
        assert.match(detail, /bro\.config\.json/);
        assert.match(detail, /sdd\.mode/);
        assert.match(detail, /fleet\.maxConcurrent/);
        const strict = runDoctorChecks(dir, { strict: true }).filter(
          c => c.name === 'config-schema'
        );
        assert.ok(
          strict.every(r => r.status === 'fail'),
          JSON.stringify(strict)
        );
      }
    ));

  test('config-schema: $schema is a known key, not an unknown-key warn', () =>
    withEnv(
      {
        config: {
          $schema: 'https://unpkg.com/@broject/bro/schemas/bro.config.schema.json',
          sdd: { mode: 'gate' },
        },
        bins: ['gh'],
      },
      dir => {
        const warns = runDoctorChecks(dir).filter(c => c.name === 'config' && c.status === 'warn');
        assert.ok(!warns.some(c => c.detail.includes('$schema')), JSON.stringify(warns));
      }
    ));

  // --- session-ledger rows (bro-izpyk.1.3) ----------------------------------

  test('ledger-silent: a wired host with an empty ledger warns', async () =>
    withEnv({}, async dir => {
      claudeWiring(dir);
      const env = ledgerEnv(dir);
      const checks = await sessionLedgerChecks(dir, { env, ledger: fixtureLedger(env) });
      const c = byName(checks, 'ledger-silent');
      assert.equal(c.status, 'warn', JSON.stringify(c));
      assert.match(c.detail, /claude \(plugin bro@bro\)/);
      assert.match(c.detail, /no ledger rows in 7d/);
    }));

  test('ledger-silent: recent ledger activity clears the warn', async () =>
    withEnv({}, async dir => {
      claudeWiring(dir);
      const env = ledgerEnv(dir);
      const ledger = fixtureLedger(env);
      await ledger.append([{ kind: 'install', host: 'claude', seenAt: Date.now() }]);
      const checks = await sessionLedgerChecks(dir, { env, ledger });
      const c = byName(checks, 'ledger-silent');
      assert.equal(c.status, 'ok', JSON.stringify(c));
      assert.match(c.detail, /1 wired host\(s\) fired within 7d/);
    }));

  test('ledger-silent: rows older than the window still warn', async () =>
    withEnv({}, async dir => {
      claudeWiring(dir);
      const env = ledgerEnv(dir);
      const ledger = fixtureLedger(env);
      await ledger.append([
        { kind: 'install', host: 'claude', seenAt: Date.now() - 10 * 86_400_000 },
      ]);
      const checks = await sessionLedgerChecks(dir, { env, ledger });
      const c = byName(checks, 'ledger-silent');
      assert.equal(c.status, 'warn', JSON.stringify(c));
      assert.match(c.detail, /claude/);
    }));

  test('ledger-silent: no wiring anywhere reports ok, not a warn', async () =>
    withEnv({}, async dir => {
      const env = ledgerEnv(dir);
      const checks = await sessionLedgerChecks(dir, { env, ledger: fixtureLedger(env) });
      const c = byName(checks, 'ledger-silent');
      assert.equal(c.status, 'ok', JSON.stringify(c));
      assert.match(c.detail, /no bro host wiring detected/);
    }));

  test('ledger-silent: a throwing ledger degrades to skip, never an error', async () =>
    withEnv({}, async dir => {
      const checks = await sessionLedgerChecks(dir, {
        env: ledgerEnv(dir),
        ledger: brokenLedger(),
      });
      const c = byName(checks, 'ledger-silent');
      assert.equal(c.status, 'skip', JSON.stringify(c));
      assert.match(c.detail, /ledger unavailable/);
    }));

  test('ledger-silent: user-level settings.local.json wiring counts', async () =>
    withEnv({}, async dir => {
      // CLAUDE_CONFIG_DIR/settings.local.json — the file the probe
      // missed before; the launcher signature alone is the evidence
      mkdirSync(join(dir, 'claude'), { recursive: true });
      writeFileSync(
        join(dir, 'claude', 'settings.local.json'),
        JSON.stringify({
          hooks: { PreToolUse: [{ hooks: [{ command: 'bash /p/hooks/run.sh' }] }] },
        })
      );
      const env = ledgerEnv(dir);
      const checks = await sessionLedgerChecks(dir, { env, ledger: fixtureLedger(env) });
      const c = byName(checks, 'ledger-silent');
      assert.equal(c.status, 'warn', JSON.stringify(c));
      assert.match(c.detail, /claude \(settings hooks\)/);
    }));

  test('ledger-silent: an unparseable claude registry skips — wiring unknown, not absent', async () =>
    withEnv({}, async dir => {
      mkdirSync(join(dir, 'claude', 'plugins'), { recursive: true });
      writeFileSync(join(dir, 'claude', 'plugins', 'installed_plugins.json'), '{not json');
      const env = ledgerEnv(dir);
      const checks = await sessionLedgerChecks(dir, { env, ledger: fixtureLedger(env) });
      const c = byName(checks, 'ledger-silent');
      assert.equal(c.status, 'skip', JSON.stringify(c));
      assert.match(c.detail, /claude plugin registry unreadable/);
    }));

  test('ledger-silent: an unparseable devin lockfile skips the same way', async () =>
    withEnv({}, async dir => {
      const lockDir = join(dir, 'data', 'devin', 'cli', 'plugins');
      mkdirSync(lockDir, { recursive: true });
      writeFileSync(join(lockDir, 'lock.json'), 'not-json{');
      const env = ledgerEnv(dir);
      const checks = await sessionLedgerChecks(dir, { env, ledger: fixtureLedger(env) });
      const c = byName(checks, 'ledger-silent');
      assert.equal(c.status, 'skip', JSON.stringify(c));
      assert.match(c.detail, /devin plugin lockfile unreadable/);
    }));

  test('ledger-killed: three unpaired starts past the watchdog warn with the count', async () =>
    withEnv({}, async dir => {
      const now = Date.now();
      const ts = Math.floor(now / 1000) - 60;
      writeSpool(dir, [1, 2, 3].map(i => spoolStart(ts, `k${i}`, 'devin', 'PreToolUse')).join(''));
      const checks = await sessionLedgerChecks(dir, {
        env: ledgerEnv(dir),
        now,
        ledger: brokenLedger(),
      });
      const c = byName(checks, 'ledger-killed');
      assert.equal(c.status, 'warn', JSON.stringify(c));
      assert.match(c.detail, /3 hook starts killed by hosts in 24h/);
      assert.match(c.detail, /devin PreToolUse/);
    }));

  test('ledger-killed: a paired start+end and a lone kill stay under the warn floor', async () =>
    withEnv({}, async dir => {
      const now = Date.now();
      const ts = Math.floor(now / 1000) - 60;
      writeSpool(
        dir,
        spoolStart(ts, 'p1', 'devin', 'PreToolUse') +
          spoolEnd(ts + 1, 'p1', 'devin', 'PreToolUse') +
          spoolStart(ts, 'k1', 'devin', 'PostToolUse')
      );
      const checks = await sessionLedgerChecks(dir, {
        env: ledgerEnv(dir),
        now,
        ledger: brokenLedger(),
      });
      const c = byName(checks, 'ledger-killed');
      assert.equal(c.status, 'ok', JSON.stringify(c));
      assert.match(c.detail, /1 killed start\(s\) in 24h — below the warn threshold/);
    }));

  test('ledger-killed: spooling disabled or no spool file skips honestly', async () =>
    withEnv({}, async dir => {
      const now = Date.now();
      const off = await sessionLedgerChecks(dir, {
        env: ledgerEnv(dir, { BRO_HOOK_SPOOL: '0' }),
        now,
        ledger: brokenLedger(),
      });
      assert.match(byName(off, 'ledger-killed').detail, /spooling disabled/);
      assert.equal(byName(off, 'ledger-killed').status, 'skip');
      const missing = await sessionLedgerChecks(dir, {
        env: ledgerEnv(dir),
        now,
        ledger: brokenLedger(),
      });
      const c = byName(missing, 'ledger-killed');
      assert.equal(c.status, 'skip');
      assert.match(c.detail, /no spool file/);
    }));

  test('ledger-drain: a large spool with a stale ledger warns', async () =>
    withEnv({}, async dir => {
      const now = Date.now();
      // unparseable bytes still count as pending — the cursor is a byte
      // offset, not a row count; 300KiB clears the 256KiB warn floor
      writeSpool(dir, `${'x'.repeat(300 * 1024)}\n`);
      const env = ledgerEnv(dir);
      const dbPath = ledgerDbPath(env);
      const opened = await openLedgerStore(dbPath);
      assert.ok(opened.ok);
      opened.close();
      // fold+drop the WAL sidecars so only the main file's mtime speaks,
      // then age it past the 24h staleness bound
      rmSync(`${dbPath}-wal`, { force: true });
      rmSync(`${dbPath}-shm`, { force: true });
      const stale = new Date(now - 2 * 86_400_000);
      utimesSync(dbPath, stale, stale);
      const checks = await sessionLedgerChecks(dir, { env, now, ledger: brokenLedger() });
      const c = byName(checks, 'ledger-drain');
      assert.equal(c.status, 'warn', JSON.stringify(c));
      assert.match(c.detail, /hooks\.spool .* pending/);
      assert.match(c.detail, /ledger last written 2d ago/);
    }));

  test('ledger-drain: a large spool with no ledger at all warns as never-written', async () =>
    withEnv({}, async dir => {
      const now = Date.now();
      writeSpool(dir, `${'x'.repeat(300 * 1024)}\n`);
      const checks = await sessionLedgerChecks(dir, {
        env: ledgerEnv(dir),
        now,
        ledger: brokenLedger(),
      });
      const c = byName(checks, 'ledger-drain');
      assert.equal(c.status, 'warn', JSON.stringify(c));
      assert.match(c.detail, /ledger last written never/);
    }));

  test('ledger-drain: a small backlog under the byte floor stays ok', async () =>
    withEnv({}, async dir => {
      const now = Date.now();
      writeSpool(dir, `${'x'.repeat(500)}\n`);
      const checks = await sessionLedgerChecks(dir, {
        env: ledgerEnv(dir),
        now,
        ledger: brokenLedger(),
      });
      const c = byName(checks, 'ledger-drain');
      assert.equal(c.status, 'ok', JSON.stringify(c));
      assert.match(c.detail, /ledger keeping up — 501B spool bytes pending/);
    }));

  test('ledger-drain: spooling disabled or no spool file skips honestly', async () =>
    withEnv({}, async dir => {
      const now = Date.now();
      const off = await sessionLedgerChecks(dir, {
        env: ledgerEnv(dir, { BRO_HOOK_SPOOL: '0' }),
        now,
        ledger: brokenLedger(),
      });
      const c = byName(off, 'ledger-drain');
      assert.equal(c.status, 'skip');
      assert.match(c.detail, /spooling disabled/);
      const missing = await sessionLedgerChecks(dir, {
        env: ledgerEnv(dir),
        now,
        ledger: brokenLedger(),
      });
      assert.match(byName(missing, 'ledger-drain').detail, /no spool file/);
    }));

  test('ledger-adapters: a pre-emit adapter artifact warns with the reinstall hint', async () =>
    withEnv({}, async dir => {
      // pi's local-scope target — a non-absent row whose bytes predate
      // the BRO_HOOK_HOST emit marker (specs/bro-izpyk.9.md)
      mkdirSync(join(dir, '.pi', 'extensions'), { recursive: true });
      writeFileSync(join(dir, '.pi', 'extensions', 'bro.ts'), '// fixture\n');
      const env = ledgerEnv(dir);
      const checks = await sessionLedgerChecks(dir, { env, ledger: fixtureLedger(env) });
      const c = byName(checks, 'ledger-adapters');
      assert.equal(c.status, 'warn', JSON.stringify(c));
      assert.match(c.detail, /pi adapter\(s\) predate the emit path/);
      assert.match(c.hint ?? '', /bro plugins install/);
    }));

  test('ledger-adapters: an adapter carrying the emit marker reports ok', async () =>
    withEnv({}, async dir => {
      mkdirSync(join(dir, '.pi', 'extensions'), { recursive: true });
      writeFileSync(join(dir, '.pi', 'extensions', 'bro.ts'), "// fixture\nBRO_HOOK_HOST: 'pi'\n");
      const env = ledgerEnv(dir);
      const checks = await sessionLedgerChecks(dir, { env, ledger: fixtureLedger(env) });
      const c = byName(checks, 'ledger-adapters');
      assert.equal(c.status, 'ok', JSON.stringify(c));
      assert.match(c.detail, /pi adapter\(s\) journal sessions/);
    }));

  test('ledger-adapters: mixed coverage warns on the stale one only', async () =>
    withEnv({}, async dir => {
      // kilo covered (marker in the installed file), pi stale
      mkdirSync(join(dir, 'config', 'kilo', 'bro'), { recursive: true });
      writeFileSync(join(dir, 'config', 'kilo', 'bro', 'bro.ts'), "BRO_HOOK_HOST: 'kilo'\n");
      mkdirSync(join(dir, '.pi', 'extensions'), { recursive: true });
      writeFileSync(join(dir, '.pi', 'extensions', 'bro.ts'), '// old\n');
      const env = ledgerEnv(dir);
      const checks = await sessionLedgerChecks(dir, { env, ledger: fixtureLedger(env) });
      const c = byName(checks, 'ledger-adapters');
      assert.equal(c.status, 'warn', JSON.stringify(c));
      assert.match(c.detail, /pi adapter/);
      assert.doesNotMatch(c.detail, /kilo adapter/);
    }));

  test('ledger-adapters: opencode coverage probes the bundle index.ts', async () =>
    withEnv({}, async dir => {
      // the bundle surface is a directory — the marker lives in the
      // generated entrypoint, not at the dir level
      const bundle = join(dir, 'config', 'opencode', 'plugins', 'bro');
      mkdirSync(bundle, { recursive: true });
      writeFileSync(join(bundle, 'index.ts'), "BRO_HOOK_HOST: 'opencode'\n");
      const env = ledgerEnv(dir);
      const checks = await sessionLedgerChecks(dir, { env, ledger: fixtureLedger(env) });
      const c = byName(checks, 'ledger-adapters');
      assert.equal(c.status, 'ok', JSON.stringify(c));
      assert.match(c.detail, /opencode adapter\(s\) journal sessions/);
    }));

  test('ledger-adapters: no adapters installed skips quietly', async () =>
    withEnv({}, async dir => {
      const env = ledgerEnv(dir);
      const checks = await sessionLedgerChecks(dir, { env, ledger: fixtureLedger(env) });
      const c = byName(checks, 'ledger-adapters');
      assert.equal(c.status, 'skip');
      assert.match(c.detail, /no in-process adapters installed/);
    }));
});
