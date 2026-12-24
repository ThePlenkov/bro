import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { SessionConfigOption } from '@agentclientprotocol/sdk/unstable';
import { fakeAcpAgent } from '@broject/providers/testkit';
import { loadConfigLayers } from '@broject/core';
import { PROVIDER_PRESETS, runProvidersCommand } from './providers.ts';
import { capture } from './testrepo.ts';
import { writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpDir, initRepo, insideAsync } from './testrepo.ts';

const MODEL_OPTION: SessionConfigOption = {
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select',
  currentValue: 'qwen/qwen3-coder',
  options: [
    { value: 'qwen/qwen3-coder', name: 'qwen3-coder' },
    { value: 'google/gemini-2.5-pro', name: 'gemini-2.5-pro' },
  ],
};

describe('bro providers models', () => {
  test('lists models for a named acp provider', async () => {
    const out: string[] = [];
    await runProvidersCommand(['models', 'acp1'], {
      acp: { peer: fakeAcpAgent({ configOptions: [MODEL_OPTION] }).app },
      providers: { acp1: { type: 'acp', command: 'x' } },
      out: l => out.push(l),
    });
    assert.deepEqual(out, ['acp1/qwen/qwen3-coder', 'acp1/google/gemini-2.5-pro']);
  });

  test('includes the pinned model when not in the option list', async () => {
    const out: string[] = [];
    await runProvidersCommand(['models', 'acp1'], {
      acp: { peer: fakeAcpAgent({ configOptions: [] }).app },
      providers: { acp1: { type: 'acp', command: 'x', model: 'some/model' } },
      out: l => out.push(l),
    });
    assert.deepEqual(out, ['acp1/some/model']);
  });

  test('lists models for cli provider via template', async () => {
    const out: string[] = [];
    await runProvidersCommand(['models', 'cli1'], {
      exec: async () => '  a\nb\n\n',
      providers: { cli1: { type: 'cli', command: 'x', models: 'echo a; echo b' } },
      out: l => out.push(l),
    });
    assert.deepEqual(out, ['cli1/a', 'cli1/b']);
  });

  test('cli provider includes pinned model when not listed', async () => {
    const out: string[] = [];
    await runProvidersCommand(['models', 'cli1'], {
      exec: async () => 'a\n',
      providers: { cli1: { type: 'cli', command: 'x', models: 'echo a', model: 'pinned' } },
      out: l => out.push(l),
    });
    assert.deepEqual(out, ['cli1/a', 'cli1/pinned']);
  });

  test('cli provider with only pinned model and no template', async () => {
    const out: string[] = [];
    await runProvidersCommand(['models', 'cli1'], {
      providers: { cli1: { type: 'cli', command: 'x', model: 'pinned' } },
      out: l => out.push(l),
    });
    assert.deepEqual(out, ['cli1/pinned']);
  });

  test('api provider uses the models allowlist', async () => {
    const out: string[] = [];
    await runProvidersCommand(['models', 'api1'], {
      providers: {
        api1: {
          type: 'api',
          baseUrl: 'http://x',
          apiKeyEnv: 'K',
          models: { 'm/a': 'openai-compat', 'm/b': 'openai-compat' },
        },
      },
      out: l => out.push(l),
    });
    assert.deepEqual(out, ['api1/m/a', 'api1/m/b']);
  });

  test('lists all configured providers when no names given', async () => {
    const out: string[] = [];
    await runProvidersCommand(['models'], {
      providers: {
        a: { type: 'api', baseUrl: 'http://x', apiKeyEnv: 'K', models: { m: 'openai-compat' } },
        b: { type: 'cli', command: 'x', model: 'p' },
      },
      out: l => out.push(l),
    });
    assert.deepEqual(out, ['a/m', 'b/p']);
  });

  test('unknown provider name exits 1', async () => {
    const r = await capture(() => runProvidersCommand(['models', 'nope'], { providers: {} }));
    assert.equal(r.code, 1);
    assert.match(r.err.join('\n'), /providers\.nope/);
  });

  test('a failing provider warns and exits 1', async () => {
    const r = await capture(() =>
      runProvidersCommand(['models', 'bad'], {
        providers: { bad: { type: 'acp', command: 'x' } },
        out: l => {},
      })
    );
    assert.equal(r.code, 1);
    assert.match(r.err.join('\n'), /bad/);
  });

  test('-h prints usage and exits 0', async () => {
    const r = await capture(() => runProvidersCommand(['-h'], { providers: {} }));
    assert.equal(r.code, 0);
    assert.match(r.out.join('\n'), /bro providers/);
  });
});

describe('provider preset registry', () => {
  test('contains only verified presets and preserves their spawn commands', () => {
    const acpPresets = Object.entries(PROVIDER_PRESETS).filter(
      ([, preset]) => preset.type === 'acp'
    );
    assert.deepEqual(
      acpPresets.map(([name]) => name),
      ['kilo', 'claude-code', 'claude-acp', 'codex', 'gemini-cli', 'goose', 'opencode', 'devin']
    );
    for (const [, preset] of acpPresets) {
      assert.notEqual(preset.verified, '');
      assert.equal(preset.command, preset.verified);
    }
  });
});

describe('bro providers route', () => {
  const providers = {
    dv: { type: 'cli', command: 'dv run', model: 'swe-2-max', models: 'ignored — seam supplies' },
    zen: { type: 'cli', command: 'zen run --model {model}' },
    orca: {
      type: 'api',
      baseUrl: 'http://x',
      apiKeyEnv: 'K',
      models: { 'typesafe/jev-1.13': 'systemone' },
    },
  } as const;

  test('a declared shorthand route resolves to <provider>/<model>', async () => {
    const out: string[] = [];
    await runProvidersCommand(['route', 'swe-2-max'], {
      providers,
      brouter: { models: { 'swe-2-max': [{ provider: 'dv' }] } },
      exec: () => 'swe-2-max\nswe-2-medium\n',
      out: l => out.push(l),
    });
    assert.deepEqual(out, ['dv/swe-2-max']);
  });

  const routeLines = async (
    args: string[],
    o: Parameters<typeof runProvidersCommand>[1]
  ): Promise<string[]> => {
    const out: string[] = [];
    await runProvidersCommand(args, {
      providers,
      brouter: { models: {} },
      ...o,
      out: l => out.push(l),
    });
    return out;
  };

  test('a static hit never pays the live probe', async () => {
    let probes = 0;
    const out = await routeLines(['route', 'swe-2-max'], {
      brouter: { models: { 'swe-2-max': [{ provider: 'dv' }] } },
      exec: () => {
        probes += 1;
        return 'swe-2-max\n';
      },
    });
    assert.deepEqual(out, ['dv/swe-2-max']);
    assert.equal(probes, 0);
  });

  test('a failed probe still routes the pinned model', async () => {
    const out = await routeLines(['route', 'swe-2-max'], {
      providers: { dv: { type: 'cli', command: 'dv run', model: 'swe-2-max', models: 'boom' } },
      exec: () => {
        throw new Error('kaboom');
      },
    });
    assert.deepEqual(out, ['dv/swe-2-max']);
  });

  test('an empty qualified suffix is not a route', async () => {
    const r = await capture(() =>
      runProvidersCommand(['route', 'zen/'], {
        providers,
        brouter: { models: {} },
        exec: () => '',
      })
    );
    assert.equal(r.code, 1);
    assert.match(r.err.join('\n'), /no route for 'zen\/'/);
  });

  test('an alias resolves to the upstream model id, not the alias', async () => {
    const out: string[] = [];
    await runProvidersCommand(['route', 'jev'], {
      providers,
      brouter: { models: { jev: [{ provider: 'dv', model: 'dv/jev-1.13' }] } },
      exec: () => '',
      out: l => out.push(l),
    });
    assert.deepEqual(out, ['dv/dv/jev-1.13']);
  });

  test('a qualified id resolves verbatim — no declaration needed', async () => {
    const out: string[] = [];
    await runProvidersCommand(['route', 'orca/acme/chat'], {
      providers,
      brouter: { models: {} },
      exec: () => '',
      out: l => out.push(l),
    });
    assert.deepEqual(out, ['orca/acme/chat']);
  });

  test('the live catalog serves undeclared bare ids', async () => {
    const out: string[] = [];
    await runProvidersCommand(['route', 'swe-2-medium'], {
      providers,
      brouter: { models: {} },
      exec: () => 'swe-2-max\nswe-2-medium\n',
      out: l => out.push(l),
    });
    assert.deepEqual(out, ['dv/swe-2-medium']);
  });

  test('--all lists every candidate in route order', async () => {
    const out: string[] = [];
    await runProvidersCommand(['route', '--all', 'cheap'], {
      providers,
      brouter: { models: { cheap: [{ provider: 'dv' }, { provider: 'zen' }] } },
      exec: () => '',
      out: l => out.push(l),
    });
    assert.deepEqual(out, ['dv/cheap', 'zen/cheap']);
  });

  test('unresolved exits 1 naming the model', async () => {
    const r = await capture(() =>
      runProvidersCommand(['route', 'ghost'], {
        providers,
        brouter: { models: {} },
        exec: () => '',
      })
    );
    assert.equal(r.code, 1);
    assert.match(r.err.join('\n'), /no route for 'ghost'/);
  });

  test('a declared route to an unknown provider exits 1 naming the key', async () => {
    const r = await capture(() =>
      runProvidersCommand(['route', 'x'], {
        providers,
        brouter: { models: { x: [{ provider: 'nope' }] } },
        exec: () => '',
      })
    );
    assert.equal(r.code, 1);
    assert.match(r.err.join('\n'), /brouter\.models\.x.*providers\.nope/);
  });
});

describe('bro providers add', () => {
  test('add writes a preset entry to project config by default', async () => {
    const { root: dir, main } = initRepo('bro-prov-add-');
    await insideAsync(main, dir, async () => {
      await runProvidersCommand(['add', 'kilo']);
      const cfg = JSON.parse(readFileSync(join(process.cwd(), 'bro.config.json'), 'utf8'));
      assert.deepEqual(cfg.providers.kilo, { type: 'acp', command: 'kilo --acp' });
    });
  });

  test('add with --name overrides provider name', async () => {
    const { root: dir, main } = initRepo('bro-prov-add-');
    await insideAsync(main, dir, async () => {
      await runProvidersCommand(['add', 'kilo', '--name', 'kilo-cli']);
      const cfg = JSON.parse(readFileSync(join(process.cwd(), 'bro.config.json'), 'utf8'));
      assert.deepEqual(cfg.providers['kilo-cli'], { type: 'acp', command: 'kilo --acp' });
      assert.equal(cfg.providers.kilo, undefined);
    });
  });

  test('add never invokes a prototype-chain key as a handler', async () => {
    const { root: dir, main } = initRepo('bro-prov-add-');
    await insideAsync(main, dir, async () => {
      // 'constructor' (no dashes) IS an inherited Object property: without
      // the Object.hasOwn guard the dispatch lookup would find it and call
      // it as a handler. With the guard it is an ordinary unknown token —
      // the preset slot is taken, so it dies 'unexpected argument'.
      const r = await capture(() => runProvidersCommand(['add', 'kilo', 'constructor']));
      assert.equal(r.code, 1);
      assert.match(r.err.join('\n'), /unexpected argument/);
    });
  });

  test('add refuses to clobber without --force', async () => {
    const { root: dir, main } = initRepo('bro-prov-add-');
    await insideAsync(main, dir, async () => {
      await runProvidersCommand(['add', 'kilo']);
      const r = await capture(() => runProvidersCommand(['add', 'kilo']));
      assert.equal(r.code, 1);
      assert.match(r.err.join('\n'), /already exists/);
    });
  });

  test('add --force overwrites existing entry', async () => {
    const { root: dir, main } = initRepo('bro-prov-add-');
    await insideAsync(main, dir, async () => {
      writeFileSync(
        join(process.cwd(), 'bro.config.json'),
        JSON.stringify(
          { providers: { kilo: { type: 'acp', command: 'kilo-old --acp' } } },
          null,
          2
        ) + '\n'
      );
      await runProvidersCommand(['add', 'kilo', '--force']);
      const cfg = JSON.parse(readFileSync(join(process.cwd(), 'bro.config.json'), 'utf8'));
      assert.deepEqual(cfg.providers.kilo, { type: 'acp', command: 'kilo --acp' });
    });
  });

  test('add writes a complete config and leaves no atomic-write temp file', async () => {
    const { root: dir, main } = initRepo('bro-prov-add-');
    await insideAsync(main, dir, async () => {
      const path = join(process.cwd(), 'bro.config.json');
      writeFileSync(
        path,
        JSON.stringify({ providers: { existing: { type: 'acp', command: 'old' } } }) + '\n'
      );
      const before = readFileSync(path, 'utf8');
      await runProvidersCommand(['add', 'kilo']);
      const written = JSON.parse(readFileSync(path, 'utf8'));
      assert.equal(written.providers.existing.command, 'old');
      assert.deepEqual(written.providers.kilo, { type: 'acp', command: 'kilo --acp' });
      assert.notEqual(readFileSync(path, 'utf8'), before);
      assert.deepEqual(
        readdirSync(process.cwd()).filter(name => name.includes('.bro.config.json.tmp.')),
        []
      );
    });
  });

  test('add to global config with --global', async () => {
    const { root: dir, main } = initRepo('bro-prov-add-');
    await insideAsync(main, dir, async () => {
      const home = join(dir, 'home');
      const origHome = process.env.HOME;
      const origXdg = process.env.XDG_CONFIG_HOME;
      process.env.HOME = home;
      // globalConfigDir prefers XDG_CONFIG_HOME over HOME — an ambient
      // XDG set by the runner would route the write elsewhere (CI fix)
      process.env.XDG_CONFIG_HOME = join(home, '.config');
      try {
        await runProvidersCommand(['add', 'kilo', '--global']);
        const cfg = JSON.parse(readFileSync(join(home, '.config', 'bro', 'config.json'), 'utf8'));
        assert.deepEqual(cfg.providers.kilo, { type: 'acp', command: 'kilo --acp' });
      } finally {
        process.env.HOME = origHome;
        if (origXdg === undefined) {
          delete process.env.XDG_CONFIG_HOME;
        } else {
          process.env.XDG_CONFIG_HOME = origXdg;
        }
      }
    });
  });

  test('global add warns for the highest-precedence shadowing provider layer', async () => {
    const { root: dir, main } = initRepo('bro-prov-add-');
    await insideAsync(main, dir, async () => {
      const home = join(dir, 'home');
      const origHome = process.env.HOME;
      const origXdg = process.env.XDG_CONFIG_HOME;
      process.env.HOME = home;
      process.env.XDG_CONFIG_HOME = join(home, '.config');
      const origCache = process.env.BRO_HOOK_CACHE;
      process.env.BRO_HOOK_CACHE = '0';
      try {
        const shadow = JSON.stringify({
          providers: { kilo: { type: 'acp', command: 'shadowed' } },
        });
        writeFileSync(
          join(process.cwd(), 'bro.config.json'),
          JSON.stringify({ providers: {} }) + '\n'
        );
        writeFileSync(join(process.cwd(), 'bro.config.local.json'), shadow + '\n');
        assert.deepEqual(
          loadConfigLayers(process.cwd()).layers.map(layer => layer.layer),
          ['project', 'local']
        );
        const r = await capture(() => runProvidersCommand(['add', 'kilo', '--global']));
        assert.equal(r.code, 0);
        assert.match(r.err.join('\n'), /bro\.config\.local\.json.*defines providers\.kilo/);
      } finally {
        process.env.HOME = origHome;
        if (origXdg === undefined) {
          delete process.env.XDG_CONFIG_HOME;
        } else {
          process.env.XDG_CONFIG_HOME = origXdg;
        }
        if (origCache === undefined) {
          delete process.env.BRO_HOOK_CACHE;
        } else {
          process.env.BRO_HOOK_CACHE = origCache;
        }
      }
    });
  });

  test("add 'claude' writes the cli preset — the verified claude -p line", async () => {
    const { root: dir, main } = initRepo('bro-prov-add-');
    await insideAsync(main, dir, async () => {
      await runProvidersCommand(['add', 'claude']);
      const cfg = JSON.parse(readFileSync(join(process.cwd(), 'bro.config.json'), 'utf8'));
      assert.deepEqual(cfg.providers.claude, {
        type: 'cli',
        command:
          'claude -p --dangerously-skip-permissions --output-format stream-json --verbose < {promptFile}',
      });
    });
  });

  test("add 'claude-acp' writes the adapter-backed acp preset", async () => {
    const { root: dir, main } = initRepo('bro-prov-add-');
    await insideAsync(main, dir, async () => {
      await runProvidersCommand(['add', 'claude-acp']);
      const cfg = JSON.parse(readFileSync(join(process.cwd(), 'bro.config.json'), 'utf8'));
      assert.deepEqual(cfg.providers['claude-acp'], {
        type: 'acp',
        command: 'claude-code-acp',
      });
    });
  });

  test('add refuses if bro.config.ts shadows', async () => {
    const { root: dir, main } = initRepo('bro-prov-add-');
    await insideAsync(main, dir, async () => {
      writeFileSync(join(process.cwd(), 'bro.config.ts'), 'export default {}\n');
      const r = await capture(() => runProvidersCommand(['add', 'kilo']));
      assert.equal(r.code, 1);
      assert.match(r.err.join('\n'), /bro\.config\.ts|shadows/);
    });
  });
});

describe('bro providers test', () => {
  test('test smokes acp connection via acpModels', async () => {
    const fake = fakeAcpAgent({ configOptions: [MODEL_OPTION] });
    const r = await capture(() =>
      runProvidersCommand(['test', 'dv-acp'], {
        providers: { 'dv-acp': { type: 'acp', command: 'dv acp' } },
        acp: { peer: fake.app },
      })
    );
    assert.equal(r.code, 0);
    assert.match(r.out.join('\n'), /ok: providers\.dv-acp/);
    assert.ok(fake.sessions.length > 0);
  });

  test('test errors on non-acp provider', async () => {
    const r = await capture(() =>
      runProvidersCommand(['test', 'api1'], {
        providers: {
          api1: {
            type: 'api',
            baseUrl: 'http://x',
            apiKeyEnv: 'K',
            models: { m: 'openai-compat' },
          },
        },
      })
    );
    assert.equal(r.code, 1);
    assert.match(r.err.join('\n'), /must be type 'acp'/);
  });

  test('test errors if provider not configured', async () => {
    const r = await capture(() => runProvidersCommand(['test', 'nope'], { providers: {} }));
    assert.equal(r.code, 1);
    assert.match(r.err.join('\n'), /providers\.nope/);
  });
});
