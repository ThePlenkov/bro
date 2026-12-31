import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  canonicalTrustRepoRoot,
  CommandError,
  DECISION_POLICY_PROJECTION_KEY,
  hashPluginTree,
  STATIC_PRIORITY_PROJECTION_KEY,
  verifyStaticPriorityProjection,
} from '@broject/core';
import { REGISTRY_SOURCES_PROJECTION_KEY } from '@broject/core/registry-sources';
import { runSetupCommand } from './setup.ts';
import { git, initRepo, insideAsync, tmpDir } from './testrepo.ts';

async function insideFacadeRepo<T>(dir: string, root: string, fn: () => Promise<T>): Promise<T> {
  const previousHome = process.env.HOME;
  process.env.HOME = tmpDir('bro-facade-home-');
  try {
    return await insideAsync(dir, root, fn);
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
  }
}

function initRepoWithIgnoredBro(prefix: string): ReturnType<typeof initRepo> {
  return initRepo(prefix, checkout => {
    writeFileSync(join(checkout, '.gitignore'), '.bro/\n');
  });
}

function writeLocalFacadeConfig(main: string, content: string): void {
  mkdirSync(join(main, '.bro'), { recursive: true });
  writeFileSync(join(main, '.bro', 'bro.local.config.ts'), content);
}

async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  const original = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = original;
  }
}

async function captureError<T>(fn: () => Promise<T>): Promise<{ result: T; stderr: string[] }> {
  const original = console.error;
  const stderr: string[] = [];
  console.error = (line?: unknown) => stderr.push(String(line));
  try {
    return { result: await fn(), stderr };
  } finally {
    console.error = original;
  }
}

test('bro setup --facade-lock writes a valid zero-plugin lock without legacy gh/bd prerequisites', async () => {
  const { root, main } = initRepo('bro-facade-lock-zero-');
  await insideFacadeRepo(main, root, async () => {
    await quiet(() => runSetupCommand(['--facade-lock']));
    const path = join(main, '.bro', 'bro.lock');
    assert.equal(existsSync(path), true);
    const lock = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    assert.equal(lock.lockVersion, 1);
    assert.deepEqual(lock.plugins, {});
    assert.deepEqual(lock.slots, {});
    // the same invocation in check mode compares canonical content while
    // ignoring only generatedAt — and must not trip legacy skill-lock semantics
    await quiet(() => runSetupCommand(['--facade-lock', '--check']));
  });
});

function scratchMarketplaceText(): string {
  return `${JSON.stringify(
    {
      version: 1,
      namespace: 'scratch',
      plugins: [
        {
          name: 'tool',
          description: 'scratch plugin',
          versions: [
            {
              version: '1.0.0',
              artifact: {
                type: 'tarball',
                url: 'https://example.com/tool.tgz',
                sha256: 'a'.repeat(64),
              },
              implements: [{ slot: '@scratch/tool.provider', semver: '^1' }],
              minCore: '0.1.0',
            },
          ],
        },
      ],
    },
    null,
    2
  )}\n`;
}

function scratchSourceProjection(revision: string, path: string) {
  return {
    version: 1,
    sources: [
      {
        name: 'scratch',
        namespace: 'scratch',
        tier: 'local',
        revision,
        origin: { type: 'path', path },
      },
    ],
  };
}

test('bare --facade-lock wires configured sources into the bro-65 registries projection', async () => {
  const registry = initRepo('bro-facade-lock-registry-', checkout => {
    writeFileSync(join(checkout, 'marketplace.json'), scratchMarketplaceText());
  });
  const revision = git(['rev-parse', 'HEAD'], registry.main).trim();
  const { root, main } = initRepoWithIgnoredBro('bro-facade-lock-sources-');
  await insideFacadeRepo(main, root, async () => {
    writeLocalFacadeConfig(
      main,
      `export default ${JSON.stringify({
        sources: [{ name: 'scratch', path: registry.main, ref: revision }],
      })}\n`
    );
    await quiet(() => runSetupCommand(['--facade-lock']));
    const lock = JSON.parse(readFileSync(join(main, '.bro', 'bro.lock'), 'utf8')) as {
      projections: Record<string, { sources?: unknown[] }>;
    };
    assert.deepEqual(
      lock.projections[REGISTRY_SOURCES_PROJECTION_KEY],
      scratchSourceProjection(revision, registry.main)
    );
  });
});

test('bare --facade-lock writes setup-expanded aliases into the lockfile', async () => {
  const { root, main } = initRepoWithIgnoredBro('bro-facade-lock-aliases-');
  await insideFacadeRepo(main, root, async () => {
    writeLocalFacadeConfig(
      main,
      'export default { aliases: { "event.command.pre": "@broject/event.command.pre" } }\n'
    );
    await quiet(() => runSetupCommand(['--facade-lock']));
    const lock = JSON.parse(readFileSync(join(main, '.bro', 'bro.lock'), 'utf8')) as {
      aliases: Record<string, string>;
    };
    assert.deepEqual(lock.aliases, { 'event.command.pre': '@broject/event.command.pre' });
  });
});

test('bare --facade-lock resolves decide.priorityTable from local setup config into the lock projection', async () => {
  const { root, main } = initRepoWithIgnoredBro('bro-facade-lock-priority-');
  await insideFacadeRepo(main, root, async () => {
    writeLocalFacadeConfig(
      main,
      `export default ${JSON.stringify({
        decide: {
          metaBudgetRatio: 0.04,
          shadowLogMaxBytes: 1024 * 1024,
          priorityTable: [
            {
              eventType: '@broject/event.command.post',
              pluginId: '*',
              severity: '*',
              rank: 10,
              maxAdvisory: 2,
            },
          ],
        },
      })}\n`
    );
    await quiet(() => runSetupCommand(['--facade-lock']));
    const lock = JSON.parse(readFileSync(join(main, '.bro', 'bro.lock'), 'utf8')) as {
      projections: Record<string, unknown>;
    };
    const projection = lock.projections[STATIC_PRIORITY_PROJECTION_KEY];
    assert.deepEqual(verifyStaticPriorityProjection(projection), []);
    const rows = (projection as { rows: { eventType: string; maxAdvisory?: number }[] }).rows;
    assert.deepEqual(
      rows.map(row => [row.eventType, row.maxAdvisory]),
      [['@broject/event.command.post', 2]]
    );
    assert.deepEqual(lock.projections[DECISION_POLICY_PROJECTION_KEY], {
      schema: 'bro-68.decisionPolicy.v1',
      metaBudgetRatio: 0.04,
      shadowLogMaxBytes: 1024 * 1024,
    });
  });
});

test('bro setup --facade-lock input resolves a real pinned local plugin tree', async () => {
  const { root, main } = initRepo('bro-facade-lock-input-');
  await insideFacadeRepo(main, root, async () => {
    const artifact = join(main, 'artifact');
    mkdirSync(artifact, { recursive: true });
    writeFileSync(join(artifact, 'index.js'), 'export {}\n');
    const inputPath = join(main, 'resolution.json');
    writeFileSync(
      inputPath,
      JSON.stringify({
        contracts: [
          {
            shape: 'query',
            id: '@broject/search.provider',
            semver: '2.0.0',
            supportedModes: ['multi'],
            merge: 'tagged-union',
            timeoutMs: 1000,
            onError: 'fail-open-with-provenance',
          },
        ],
        plugins: [
          {
            ref: '@broject/search-local',
            version: '1.0.0',
            origin: { type: 'file', path: 'artifact', treeHash: hashPluginTree(artifact).treeHash },
            implements: [{ slot: '@broject/search.provider', semver: '^2' }],
          },
        ],
        slots: {
          '@broject/search.provider': { mode: 'multi', active: ['@broject/search-local'] },
        },
      })
    );
    await quiet(() => runSetupCommand(['--facade-lock', 'resolution.json']));
    const lock = JSON.parse(readFileSync(join(main, '.bro', 'bro.lock'), 'utf8')) as {
      plugins: Record<string, { trustTier: string }>;
      slots: Record<string, { active: string[] }>;
    };
    assert.equal(lock.plugins['@broject/search-local']?.trustTier, 'local');
    assert.deepEqual(lock.slots['@broject/search.provider']?.active, ['@broject/search-local']);
  });
});

test('bare --facade-lock consumes BRO-64 layer hashes without executing untrusted project config', async () => {
  const { root, main } = initRepo('bro-facade-lock-config-', checkout => {
    writeFileSync(join(checkout, '.gitignore'), '.bro/\n');
  });
  await insideFacadeRepo(main, root, async () => {
    writeFileSync(join(main, 'bro.config.ts'), 'throw new Error("untrusted project executed")\n');
    mkdirSync(join(main, '.bro'), { recursive: true });
    writeFileSync(join(main, '.bro', 'bro.local.config.ts'), 'export default {}\n');
    await quiet(() => runSetupCommand(['--facade-lock']));
    const lock = JSON.parse(readFileSync(join(main, '.bro', 'bro.lock'), 'utf8')) as {
      configHashes: Record<string, string>;
      projectConfigTrusted: boolean;
    };
    assert.match(lock.configHashes.project ?? '', /^[0-9a-f]{64}$/);
    assert.match(lock.configHashes.local ?? '', /^[0-9a-f]{64}$/);
    assert.equal(lock.projectConfigTrusted, false);
  });
});

test('non-interactive untrusted project config emits one exact warning and still writes global/local resolution', async () => {
  const { root, main } = initRepo('bro-facade-lock-untrusted-');
  await insideFacadeRepo(main, root, async () => {
    writeFileSync(join(main, 'bro.config.ts'), 'throw new Error("untrusted project executed")\n');
    const { stderr } = await captureError(() => runSetupCommand(['--facade-lock']));
    const warnings = stderr
      .map(line => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return {};
        }
      })
      .filter(row => row.code === 'config.project_untrusted');
    const canonicalRoot = canonicalTrustRepoRoot(main);
    assert.deepEqual(warnings, [
      {
        code: 'config.project_untrusted',
        path: join(canonicalRoot, 'bro.config.ts'),
        fix: `bro trust ${canonicalRoot}`,
      },
    ]);
    const lock = JSON.parse(readFileSync(join(main, '.bro', 'bro.lock'), 'utf8')) as {
      projectConfigTrusted: boolean;
    };
    assert.equal(lock.projectConfigTrusted, false);
  });
});

test('CI=true disables the approval prompt even when stdin is marked interactive', async () => {
  const { root, main } = initRepo('bro-facade-lock-ci-tty-');
  await insideFacadeRepo(main, root, async () => {
    writeFileSync(join(main, 'bro.config.ts'), 'throw new Error("untrusted project executed")\n');
    const previousCi = process.env.CI;
    const previousTty = process.stdin.isTTY;
    process.env.CI = 'true';
    process.stdin.isTTY = true;
    try {
      const { stderr } = await captureError(() => runSetupCommand(['--facade-lock']));
      assert.equal(stderr.filter(line => line.includes('config.project_untrusted')).length, 1);
      assert.equal(existsSync(join(main, '.bro', 'bro.lock')), true);
    } finally {
      if (previousCi === undefined) {
        delete process.env.CI;
      } else {
        process.env.CI = previousCi;
      }
      process.stdin.isTTY = previousTty;
    }
  });
});

test('CI opt-in evaluates project config for one invocation, logs the opt-in, and writes no trust store', async () => {
  const { root, main } = initRepo('bro-facade-lock-ci-');
  await insideFacadeRepo(main, root, async () => {
    writeFileSync(
      join(main, 'bro.config.ts'),
      'process.env.BRO64_CI_CONFIG_EXECUTED = "yes"\nexport default {}\n'
    );
    process.env.BRO_TRUST_PROJECT_CONFIG = '1';
    let stderr: string[] = [];
    try {
      ({ stderr } = await captureError(() => runSetupCommand(['--facade-lock'])));
    } finally {
      delete process.env.BRO_TRUST_PROJECT_CONFIG;
    }
    assert.equal(process.env.BRO64_CI_CONFIG_EXECUTED, 'yes');
    delete process.env.BRO64_CI_CONFIG_EXECUTED;
    const lock = JSON.parse(readFileSync(join(main, '.bro', 'bro.lock'), 'utf8')) as {
      projectConfigTrusted: boolean;
    };
    assert.equal(lock.projectConfigTrusted, true);
    const events = stderr
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(row => row.event === 'bro.setup.resolution');
    assert.deepEqual(events[0]?.projectConfigTrust, {
      status: 'ci-opt-in',
      env: 'BRO_TRUST_PROJECT_CONFIG=1',
    });
    const store = join(process.env.HOME ?? '', '.local', 'state', 'bro', 'trusted-configs.json');
    assert.equal(existsSync(store), false);
  });
});

async function assertLayeredConfigFailure(input: {
  prefix: string;
  config: string;
  diagnostic: RegExp;
}): Promise<void> {
  const { root, main } = initRepoWithIgnoredBro(input.prefix);
  await insideFacadeRepo(main, root, async () => {
    writeLocalFacadeConfig(main, input.config);
    const { stderr } = await captureError(async () => {
      await assert.rejects(() => runSetupCommand(['--facade-lock']), CommandError);
    });
    assert.match(stderr.join('\n'), input.diagnostic);
  });
}

test('bare --facade-lock rejects layered slots against the zero-plugin input with a named diagnostic', async () => {
  await assertLayeredConfigFailure({
    prefix: 'bro-facade-lock-unknown-slot-',
    config:
      'export default { slots: { "@broject/search.provider": { mode: "multi", active: [] } } }\n',
    diagnostic: /config\.unknown_slot/,
  });
});

test('bare --facade-lock passes layered skills.required into resolution policy', async () => {
  await assertLayeredConfigFailure({
    prefix: 'bro-facade-lock-required-skill-',
    config: 'export default { skills: { required: ["@broject/absent"] } }\n',
    diagnostic: /skills\.required_unsatisfied/,
  });
});

test('--dry-run reports the resolution plan without touching the lock path', async () => {
  const { root, main } = initRepo('bro-facade-lock-dry-');
  await insideFacadeRepo(main, root, async () => {
    await quiet(() => runSetupCommand(['--facade-lock', '--dry-run']));
    assert.equal(existsSync(join(main, '.bro', 'bro.lock')), false);
  });
});

test('the real CLI reaches facade setup without executing untrusted project config during startup', () => {
  const { main } = initRepo('bro-facade-entrypoint-', checkout => {
    writeFileSync(join(checkout, 'bro.config.ts'), 'process.exit(42)\nexport default {}\n');
  });
  const cli = fileURLToPath(new URL('../index.ts', import.meta.url));
  const tsx = createRequire(import.meta.url).resolve('tsx');
  const result = spawnSync(process.execPath, ['--import', tsx, cli, 'setup', '--facade-lock'], {
    cwd: main,
    env: { ...process.env, HOME: tmpDir('bro-facade-entrypoint-home-'), BRO_TELEMETRY: '0' },
    encoding: 'utf8',
    input: '',
    timeout: 20_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /config\.project_untrusted/);
  assert.equal(existsSync(join(main, '.bro', 'bro.lock')), true);
});
