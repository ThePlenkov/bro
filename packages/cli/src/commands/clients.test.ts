import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
import { describe, test } from 'node:test';
import { tmpDir } from './testrepo.ts';
import {
  installClient,
  pluginRows,
  runClientsCommand,
  scopesOf,
  uninstallClient,
  type MutateOpts,
} from './clients.ts';
import { clientNames, pluginRows as adapterPluginRows } from './plugins.ts';

/** tmp cwd (non-repo → local target lands under it) + tmp XDG home. */
function fixture(): { cwd: string; opts: MutateOpts; globalDir: string; localDir: string } {
  const cwd = tmpDir('bro-clients-cwd-');
  const xdg = tmpDir('bro-clients-xdg-');
  const opts: MutateOpts = {
    dryRun: false,
    force: false,
    cwd,
    env: {
      ...process.env,
      XDG_CONFIG_HOME: xdg,
      // keep the pi global target inside the fixture — the default
      // (~/.pi/agent) is the real home dir, and tests must never write it
      PI_CODING_AGENT_DIR: join(xdg, 'pi-agent'),
    },
  };
  return {
    cwd,
    opts,
    // the v2 catalog plugin — one directory of modules
    globalDir: join(xdg, 'opencode', 'plugins', 'bro'),
    localDir: join(cwd, '.opencode', 'plugins', 'bro'),
  };
}

describe('scopesOf', () => {
  test('no scope flag means both', () => {
    assert.deepEqual(scopesOf(['opencode']), ['global', 'local']);
    assert.deepEqual(scopesOf(['opencode', '--global', '--local']), ['global', 'local']);
  });

  test('a single flag narrows', () => {
    assert.deepEqual(scopesOf(['opencode', '--global']), ['global']);
    assert.deepEqual(scopesOf(['--local', 'opencode']), ['local']);
  });
});

describe('the client argument', () => {
  test('a mistyped flag is a usage error, not a silent drop', () => {
    // `--locla` used to vanish: every flag was dropped while the client
    // name was read, so the command ran with the wrong scope and said
    // nothing about the typo
    assert.throws(
      () => runClientsCommand(['install', 'opencode', '--locla']),
      (err: unknown) => {
        const e = err as { code?: number; message?: string };
        assert.equal(e.code, 2);
        assert.match(String(e.message), /unknown option --locla/);
        return true;
      }
    );
  });

  test('the known flags are accepted', () => {
    const f = fixture();
    const cwd = process.cwd();
    const xdg = process.env.XDG_CONFIG_HOME;
    process.chdir(f.cwd);
    process.env.XDG_CONFIG_HOME = join(f.cwd, 'xdg');
    try {
      // a dry run mutates nothing, so the command returns without writing
      runClientsCommand(['install', 'opencode', '--dry-run', '--global']);
    } finally {
      process.chdir(cwd);
      if (xdg === undefined) {
        delete process.env.XDG_CONFIG_HOME;
      } else {
        process.env.XDG_CONFIG_HOME = xdg;
      }
    }
    assert.equal(existsSync(join(f.cwd, 'xdg')), false);
  });
});

describe('clients list — one row implementation (bro-kur)', () => {
  test('the adapter rows ARE the plugins.ts rows — doctor cannot disagree', () => {
    // bro-kur: clients.ts carried a second, drifted copy of the row
    // machinery (a different artifact-resolution order) and doctor —
    // which reads THIS module's pluginRows — reported a freshly
    // installed catalog bundle as stale while `bro plugins list` read
    // it installed. The adapter rows are now plugins.ts's rows verbatim.
    const f = fixture();
    // the universe comes from plugins.ts itself — a future adapter client
    // joins the agreement assertion automatically instead of being
    // silently excluded by a hard-coded list
    const adapterClients = new Set(clientNames());
    assert.deepEqual(
      pluginRows(f.cwd, f.opts.env).filter(r => adapterClients.has(r.client)),
      adapterPluginRows(f.cwd, f.opts.env)
    );
  });

  test('a freshly installed catalog bundle reads installed, not stale', () => {
    // the bro-kur repro: the installed bundle is byte-identical to the
    // generated catalog copy plugins/opencode/bro/ — the row verdict
    // must compare against THAT artifact (what install writes), never
    // the raw adapter sources a host runtime cannot even load.
    const f = fixture();
    const out = installClient('opencode', ['global'], f.opts);
    assert.equal(out[0]!.action, 'installed');
    const shipped = readFileSync(join(repoRoot, 'plugins/opencode/bro/index.ts'), 'utf8');
    const src = readFileSync(
      join(repoRoot, 'packages/agent-plugins/opencode/src/opencode.ts'),
      'utf8'
    );
    assert.equal(readFileSync(join(f.globalDir, 'index.ts'), 'utf8'), shipped);
    assert.notEqual(shipped, src, 'the catalog bundle is generated — it differs from the source');
    const row = pluginRows(f.cwd, f.opts.env).find(
      r => r.client === 'opencode' && r.scope === 'global'
    );
    assert.equal(row!.state, 'installed');
  });

  test('kilo installs into the plugin dir kilo scans — no manifest entry', () => {
    // #1382 verified against kilo 7.8.x: kilo scans <config>/plugin/*.ts
    // and a kilo.json `plugin` array entry is NOT honored for file
    // paths — the pre-bro-kur clients.ts surface wrote ~/.kilo/bro/ and
    // registered a kilo.json entry kilo ignores.
    const f = fixture();
    const out = installClient('kilo', ['global'], f.opts);
    const globalPath = join(f.opts.env.XDG_CONFIG_HOME!, 'kilo', 'plugin', 'bro.ts');
    assert.deepEqual(
      out.map(o => `${o.action}:${o.path}`),
      [`installed:${globalPath}`]
    );
    assert.equal(
      readFileSync(globalPath, 'utf8'),
      readFileSync(join(repoRoot, 'plugins/kilo/bro/bro.ts'), 'utf8')
    );
    assert.ok(!existsSync(join(f.opts.env.XDG_CONFIG_HOME!, 'kilo', 'kilo.json')));
    const row = pluginRows(f.cwd, f.opts.env).find(
      r => r.client === 'kilo' && r.scope === 'global'
    );
    assert.equal(row!.state, 'installed');
    assert.equal(row!.path, globalPath);

    const gone = uninstallClient('kilo', ['global'], f.opts);
    assert.deepEqual(
      gone.map(o => o.action),
      ['removed']
    );
    assert.ok(!existsSync(globalPath));
  });

  test('manifest clients appear in the matrix beside the adapter rows', () => {
    const home = tmpDir('bro-clients-manifest-');
    const env = { ...process.env, CURSOR_CONFIG_DIR: home };
    const rows = pluginRows('.', env);
    assert.deepEqual(
      rows.filter(r => r.client === 'cursor').map(r => `${r.scope}:${r.state}`),
      ['global:absent']
    );
    // the adapter rows come first — the established matrix order
    assert.equal(rows[0]!.client, 'opencode');
  });
});

/** Manifest clients — claude/codex/cursor read a repo-root plugin through
 *  their own marketplace machinery. The registry carries a read-only
 *  probe; the tests drive it through each client's config-dir env. */
describe('manifest client probes', () => {
  const cliVersion = (
    JSON.parse(readFileSync(join(repoRoot, 'packages/cli/package.json'), 'utf8')) as {
      version: string;
    }
  ).version;

  function writeCursorManifest(dir: string, body: unknown): void {
    mkdirSync(join(dir, '.cursor-plugin'), { recursive: true });
    writeFileSync(join(dir, '.cursor-plugin', 'plugin.json'), JSON.stringify(body));
  }

  test('cursor: absent, then the symlink install reads installed', () => {
    const home = tmpDir('bro-clients-cursor-');
    const env = { ...process.env, CURSOR_CONFIG_DIR: home };
    assert.deepEqual(
      pluginRows('.', env)
        .filter(r => r.client === 'cursor')
        .map(r => r.state),
      ['absent']
    );
    // the documented local install — integrations/cursor → plugins/local/bro
    const target = tmpDir('bro-clients-cursor-src-');
    writeCursorManifest(target, { name: 'bro', version: cliVersion });
    mkdirSync(join(home, 'plugins', 'local'), { recursive: true });
    symlinkSync(target, join(home, 'plugins', 'local', 'bro'));
    const rows = pluginRows('.', env).filter(r => r.client === 'cursor');
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.scope, 'global');
    assert.equal(rows[0]!.state, 'installed');
    // an older manifest at the slot — an update this bro ships is pending
    const older = tmpDir('bro-clients-cursor-old-');
    writeCursorManifest(older, { name: 'bro', version: '0.0.9' });
    rmSync(join(home, 'plugins', 'local', 'bro'));
    symlinkSync(older, join(home, 'plugins', 'local', 'bro'));
    assert.equal(pluginRows('.', env).find(r => r.client === 'cursor')!.state, 'stale');
  });

  test('cursor: a foreign dir at the slot is present, a dangling symlink is stale', () => {
    const home = tmpDir('bro-clients-cursor-');
    const env = { ...process.env, CURSOR_CONFIG_DIR: home };
    const slot = join(home, 'plugins', 'local', 'bro');
    mkdirSync(slot, { recursive: true });
    writeFileSync(join(slot, 'unrelated.ts'), 'export default 1;\n');
    assert.equal(pluginRows('.', env).find(r => r.client === 'cursor')!.state, 'present');
    rmSync(slot, { recursive: true });
    symlinkSync(join(home, 'gone'), slot);
    assert.equal(pluginRows('.', env).find(r => r.client === 'cursor')!.state, 'stale');
  });

  test('cursor: a marketplace clone counts as installed', () => {
    const home = tmpDir('bro-clients-cursor-');
    const env = { ...process.env, CURSOR_CONFIG_DIR: home };
    const clone = join(home, 'plugins', 'marketplaces', 'github.com', 'ThePlenkov', 'bro');
    mkdirSync(join(clone, '.cursor-plugin'), { recursive: true });
    writeFileSync(
      join(clone, '.cursor-plugin', 'marketplace.json'),
      JSON.stringify({ name: 'bro' })
    );
    const row = pluginRows('.', env).find(r => r.client === 'cursor')!;
    assert.equal(row.state, 'installed');
    assert.equal(row.path, clone);
  });

  test('claude: unregistered is absent; registered + current cache is installed; an older cache is stale', () => {
    const home = tmpDir('bro-clients-claude-');
    const env = { ...process.env, CLAUDE_CONFIG_DIR: home };
    assert.equal(pluginRows('.', env).find(r => r.client === 'claude')!.state, 'absent');
    mkdirSync(join(home, 'plugins'), { recursive: true });
    writeFileSync(
      join(home, 'plugins', 'known_marketplaces.json'),
      JSON.stringify({ bro: { source: { source: 'git', repo: 'ThePlenkov/bro' } } })
    );
    assert.equal(pluginRows('.', env).find(r => r.client === 'claude')!.state, 'present');
    const cache = join(home, 'plugins', 'cache', 'bro', 'bro', cliVersion);
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, 'plugin.json'), JSON.stringify({ name: 'bro' }));
    assert.equal(pluginRows('.', env).find(r => r.client === 'claude')!.state, 'installed');
    // a cache older than this bro — an update is pending
    const staleHome = tmpDir('bro-clients-claude-');
    const staleEnv = { ...process.env, CLAUDE_CONFIG_DIR: staleHome };
    mkdirSync(join(staleHome, 'plugins'), { recursive: true });
    writeFileSync(
      join(staleHome, 'plugins', 'known_marketplaces.json'),
      JSON.stringify({ bro: { source: { source: 'git', repo: 'ThePlenkov/bro' } } })
    );
    const old = join(staleHome, 'plugins', 'cache', 'bro', 'bro', '0.0.9');
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, 'plugin.json'), JSON.stringify({ name: 'bro' }));
    assert.equal(pluginRows('.', staleEnv).find(r => r.client === 'claude')!.state, 'stale');
    // a cache without the registration — a half install is present,
    // never stale (stale means an update is pending, not "not wired")
    const halfHome = tmpDir('bro-clients-claude-');
    const halfEnv = { ...process.env, CLAUDE_CONFIG_DIR: halfHome };
    const half = join(halfHome, 'plugins', 'cache', 'bro', 'bro', cliVersion);
    mkdirSync(half, { recursive: true });
    writeFileSync(join(half, 'plugin.json'), JSON.stringify({ name: 'bro' }));
    assert.equal(pluginRows('.', halfEnv).find(r => r.client === 'claude')!.state, 'present');
  });

  test('codex: the config.toml registration + cache drive the verdict', () => {
    const home = tmpDir('bro-clients-codex-');
    const env = { ...process.env, CODEX_HOME: home };
    assert.equal(pluginRows('.', env).find(r => r.client === 'codex')!.state, 'absent');
    writeFileSync(
      join(home, 'config.toml'),
      `[marketplaces.bro]\nsource_type = "git"\nsource = "https://github.com/ThePlenkov/bro.git"\n`
    );
    const cache = join(home, 'plugins', 'cache', 'bro', 'bro', cliVersion);
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, 'plugin.json'), JSON.stringify({ name: 'bro' }));
    assert.equal(pluginRows('.', env).find(r => r.client === 'codex')!.state, 'installed');
  });

  test('install/uninstall refuse manifest clients with the marketplace hint', () => {
    assert.throws(
      () =>
        installClient('cursor', ['global'], {
          dryRun: false,
          force: false,
          cwd: '.',
          env: process.env,
        }),
      (err: unknown) => {
        const e = err as { code?: number; message?: string };
        assert.equal(e.code, 2);
        assert.match(String(e.message), /installs through its own marketplace/);
        assert.match(String(e.message), /add-plugin/);
        return true;
      }
    );
    assert.throws(
      () =>
        uninstallClient('claude', ['global'], {
          dryRun: false,
          force: false,
          cwd: '.',
          env: process.env,
        }),
      (err: unknown) => /marketplace/.test(String((err as Error).message))
    );
  });

  test('prototype keys are not manifest clients (kilo-code-bot on bro-kur)', () => {
    // `MANIFEST_CLIENTS[name]` on a plain record returns inherited
    // members — `constructor` would pass the lookup and print
    // "undefined" as its install hint instead of the unknown-client
    // error. The lookup is an own-property check.
    assert.throws(
      () =>
        installClient('constructor', ['global'], {
          dryRun: false,
          force: false,
          cwd: '.',
          env: process.env,
        }),
      (err: unknown) => /unknown client "constructor"/.test(String((err as Error).message))
    );
  });
});
