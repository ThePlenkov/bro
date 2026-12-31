import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { SetupResolutionError } from './resolution.ts';
import { type BroSetupConfig, composeConfig, layerSetupConfigs } from './setup-config.ts';
import {
  evaluateSetupConfigFile,
  hashSetupConfigFile,
  type VerifiedPresetResolver,
} from './setup-config-eval.ts';
import { discoverSetupConfigFiles, loadSetupConfig } from './setup-config-load.ts';
import { tmpDir } from './testtmp.ts';

function write(root: string, rel: string, text: string): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function errorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof SetupResolutionError) return err.diagnostics[0].code;
    throw err;
  }
  return '';
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function initRepo(): string {
  const repo = tmpDir('bro64-repo-');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  return repo;
}

function localTrust(repo: string): string | undefined {
  const hits = discoverSetupConfigFiles({ repoRoot: repo, homeDir: tmpDir('bro64-empty-home-') });
  return hits.find(layer => layer.layer === 'local')?.trustClass;
}

function ignoredRepo(): string {
  const repo = initRepo();
  write(repo, '.gitignore', '.bro/\n');
  return repo;
}

function simpleSlot(active: string | string[]): {
  mode: 'multi';
  active: string | string[];
} {
  return { mode: 'multi', active };
}

describe('BRO-64 composition and layering', () => {
  test('composeConfig replaces per slot key with no field bleed', () => {
    const first: BroSetupConfig = {
      slots: {
        'search.provider': {
          mode: 'single',
          active: ['glean'],
          exclusiveWith: { glean: ['brave'] },
        },
        'task.store': simpleSlot('beads'),
      },
      aliases: { search: '@broject/search', task: '@broject/tasks' },
    };
    const second: BroSetupConfig = {
      slots: { 'search.provider': { mode: 'multi', active: ['brave'] } },
      aliases: { search: '@corp/search' },
    };
    assert.deepEqual(composeConfig(first, second), {
      slots: {
        'search.provider': { mode: 'multi', active: ['brave'] },
        'task.store': simpleSlot('beads'),
      },
      aliases: { search: '@corp/search', task: '@broject/tasks' },
    });
  });

  test('sources replace as one whole ordered array with no cross-layer concatenation', () => {
    const first: BroSetupConfig = {
      sources: [
        { name: 'official', url: 'https://github.com/broject/bro-registry', ref: 'v1' },
        { name: 'global-corp', url: 'https://git.example.com/global/registry.git' },
      ],
    };
    const second: BroSetupConfig = {
      sources: [{ name: 'project-corp', url: 'https://git.example.com/project/registry.git' }],
    };
    assert.deepEqual(composeConfig(first, second), second);
    assert.deepEqual(composeConfig(first, { aliases: { one: '@ns/one' } }), {
      aliases: { one: '@ns/one' },
      sources: first.sources,
    });
  });

  test('sources shape validation rejects tier negotiation and invalid locations', () => {
    const malformed = [
      { sources: {} },
      { sources: [{ name: 'one' }] },
      { sources: [{ name: 'one', url: 'https://example.com/r.git', path: '/tmp/r' }] },
      { sources: [{ name: 'one', url: 'https://example.com/r.git', tier: 'verified' }] },
      { sources: [{ name: 'one', url: 'https://example.com/r.git', unexpected: true }] },
      { sources: [{ name: 'one', url: 42 }] },
      { sources: [{ name: '', url: 'https://example.com/r.git' }] },
      { sources: [{ name: '   ', url: 'https://example.com/r.git' }] },
      { sources: [{ name: 'one', url: 'https://example.com/r.git', ref: '' }] },
      { sources: [{ name: 'one', url: 'https://example.com/r.git', ref: '  ' }] },
      { sources: [{ name: 'one', url: './registry' }] },
      { sources: [{ name: 'one', url: 'registry' }] },
      { sources: [{ name: 'one', url: '/tmp/registry' }] },
      { sources: [{ name: 'one', url: 'file:///tmp/registry' }] },
      { sources: [{ name: 'one', url: 'ssh://user:password@example.com/org/registry.git' }] },
      {
        sources: [
          { name: 'one', url: 'https://example.com/one.git' },
          { name: 'one', url: 'https://example.com/two.git' },
        ],
      },
    ] as unknown[];
    for (const preset of malformed) {
      assert.equal(
        errorCode(() => composeConfig(preset as BroSetupConfig)),
        'config.invalid_shape'
      );
    }
  });

  test('skills.required is operator config and replaces as one array key', () => {
    const first: BroSetupConfig = { skills: { required: ['@broject/one'] } };
    const second: BroSetupConfig = { skills: { required: ['@broject/two'] } };
    assert.deepEqual(composeConfig(first, second), { skills: { required: ['@broject/two'] } });
    assert.deepEqual(composeConfig(first, { skills: {} }), first);
    assert.deepEqual(composeConfig(first, { skills: { required: [] } }), {
      skills: { required: [] },
    });
    assert.equal(
      errorCode(() =>
        composeConfig({ skills: { required: '@broject/two' } } as unknown as BroSetupConfig)
      ),
      'config.invalid_shape'
    );
  });

  test('decide.priorityTable is replaced as one whole table across layers', () => {
    const first: BroSetupConfig = {
      decide: {
        priorityTable: [{ eventType: '*', pluginId: '*', severity: '*', rank: 100 }],
      },
    };
    const second: BroSetupConfig = {
      decide: {
        priorityTable: [
          { eventType: '@broject/event.command.post', pluginId: '*', severity: '*', rank: 10 },
        ],
      },
    };
    assert.deepEqual(composeConfig(first, second), second);
    assert.deepEqual(composeConfig(first, { decide: {} }), first);
    assert.deepEqual(composeConfig(first, { aliases: { one: '@ns/one' } }), {
      aliases: { one: '@ns/one' },
      decide: first.decide,
    });
  });

  test('decide shape validation rejects unknown keys and malformed scalar policy', () => {
    for (const decide of [
      { unexpected: true },
      { priorityTable: {} },
      { metaBudgetRatio: 0 },
      { metaBudgetRatio: 1.1 },
      { shadowLogMaxBytes: 0 },
      { shadowLogMaxBytes: 1.5 },
      { shadowLogMaxBytes: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      assert.equal(
        errorCode(() => composeConfig({ decide } as BroSetupConfig)),
        'config.invalid_shape'
      );
    }
    assert.deepEqual(
      composeConfig({ decide: { metaBudgetRatio: 0.04, shadowLogMaxBytes: 1024 } }),
      {
        decide: { metaBudgetRatio: 0.04, shadowLogMaxBytes: 1024 },
      }
    );
  });

  test('preset inputs cannot raise the meta-budget cap but operator layers can', () => {
    assert.equal(
      errorCode(() =>
        composeConfig({ decide: { metaBudgetRatio: 0.06 } }, { decide: { metaBudgetRatio: 0.04 } })
      ),
      'config.invalid_shape'
    );
    assert.deepEqual(composeConfig({ decide: { metaBudgetRatio: 0.03 } }, {}).decide, {
      metaBudgetRatio: 0.03,
    });
    assert.deepEqual(composeConfig({ decide: { metaBudgetRatio: 0.1 } }).decide, {
      metaBudgetRatio: 0.1,
    });
    assert.deepEqual(layerSetupConfigs([{ decide: { metaBudgetRatio: 0.1 } }, {}]).decide, {
      metaBudgetRatio: 0.1,
    });
  });

  test('malformed preset data fails instead of disappearing during composition', () => {
    const malformed = [
      { slots: 42 },
      { aliases: '@ns/plugin' },
      { slots: {}, unexpected: true },
    ] as unknown[];
    for (const preset of malformed) {
      assert.equal(
        errorCode(() => composeConfig(preset as BroSetupConfig)),
        'config.invalid_shape'
      );
    }
  });

  test('zero-argument preset functions evaluate once and layer order is low-to-high', () => {
    let calls = 0;
    const preset = (): BroSetupConfig => {
      calls += 1;
      return { aliases: { one: '@ns/one' } };
    };
    const layered = layerSetupConfigs([composeConfig(preset), { aliases: { two: '@ns/two' } }]);
    assert.equal(calls, 1);
    assert.deepEqual(layered.aliases, { one: '@ns/one', two: '@ns/two' });
  });
});

describe('BRO-64 evaluation', () => {
  test('executes relative imports and host config helpers exactly once per evaluation', () => {
    const repo = tmpDir('bro64-eval-');
    write(repo, 'dep.ts', 'export const plugin = "@broject/search"\n');
    write(
      repo,
      'bro.config.ts',
      [
        'import { defineConfig } from "@broject/core"',
        'import { plugin } from "./dep"',
        'const next = Number(process.env.BRO64_EVAL_COUNT ?? "0") + 1',
        'process.env.BRO64_EVAL_COUNT = String(next)',
        'export default defineConfig({ aliases: { search: plugin, run: String(next) } })',
        '',
      ].join('\n')
    );
    const path = join(repo, 'bro.config.ts');
    const first = evaluateSetupConfigFile(path, { root: repo, restricted: true });
    const second = evaluateSetupConfigFile(path, { root: repo, restricted: true });
    delete process.env.BRO64_EVAL_COUNT;
    assert.equal(first.config.aliases?.run, '1');
    assert.equal(second.config.aliases?.run, '2');
    assert.deepEqual(first.closure, ['bro.config.ts', 'dep.ts']);
  });

  test('composeConfig can compose an ordinary preset object inside one evaluated file', () => {
    const repo = tmpDir('bro64-compose-eval-');
    write(repo, 'preset.ts', 'export default { aliases: { one: "@ns/one" } }\n');
    write(
      repo,
      'bro.config.ts',
      [
        'import { composeConfig, defineConfig } from "@broject/core"',
        'import preset from "./preset"',
        'export default defineConfig(composeConfig(preset, { aliases: { two: "@ns/two" } }))',
        '',
      ].join('\n')
    );
    const evaluated = evaluateSetupConfigFile(join(repo, 'bro.config.ts'), {
      root: repo,
      restricted: true,
    });
    assert.deepEqual(evaluated.config.aliases, { one: '@ns/one', two: '@ns/two' });
  });

  test('host config helpers resolve in unrestricted trusted layers too', () => {
    const repo = tmpDir('bro64-unrestricted-core-');
    write(
      repo,
      'bro.config.ts',
      'import { defineConfig } from "@broject/core"\nexport default defineConfig({ aliases: { local: "@ns/local" } })\n'
    );
    const evaluated = evaluateSetupConfigFile(join(repo, 'bro.config.ts'), {
      root: repo,
      restricted: false,
    });
    assert.equal(evaluated.config.aliases?.local, '@ns/local');
  });

  test('literal relative require is a closure member in unrestricted trusted layers', () => {
    const repo = tmpDir('bro64-require-closure-');
    write(repo, 'preset.json', '{"aliases":{"local":"@ns/local"}}\n');
    write(
      repo,
      'bro.config.ts',
      'const preset = require("./preset.json")\nexport default preset\n'
    );
    const evaluated = evaluateSetupConfigFile(join(repo, 'bro.config.ts'), {
      root: repo,
      restricted: false,
    });
    assert.deepEqual(evaluated.closure, ['bro.config.ts', 'preset.json']);
    assert.equal(evaluated.config.aliases?.local, '@ns/local');
  });

  const moduleResolutionCases = [
    {
      name: 'dot-prefixed repository directory names are containment, not escapes',
      modulePath: '..presets/value.ts',
      specifier: './..presets/value',
    },
    {
      name: 'dotted module basenames resolve supported source suffixes',
      modulePath: 'shared.config.ts',
      specifier: './shared.config',
    },
    {
      name: 'admitted ESM extension dependencies transpile to the CommonJS evaluator module format',
      modulePath: 'dep.mts',
      specifier: './dep.mjs',
    },
  ] as const;

  for (const resolutionCase of moduleResolutionCases) {
    test(resolutionCase.name, () => {
      const repo = tmpDir('bro64-module-resolution-');
      write(repo, resolutionCase.modulePath, 'export const value = "@ns/local"\n');
      write(
        repo,
        'bro.config.ts',
        `import { value } from "${resolutionCase.specifier}"\nexport default { aliases: { local: value } }\n`
      );
      const evaluated = evaluateSetupConfigFile(join(repo, 'bro.config.ts'), { root: repo });
      assert.equal(evaluated.config.aliases?.local, '@ns/local');
    });
  }

  test('type-only relative imports are conservative closure members', () => {
    const repo = tmpDir('bro64-type-import-');
    write(repo, 'types.ts', 'export type Plugin = string\n');
    write(
      repo,
      'bro.config.ts',
      'import type { Plugin } from "./types"\nconst plugin: Plugin = "@broject/search"\nexport default { aliases: { search: plugin } }\n'
    );
    const hashed = hashSetupConfigFile(join(repo, 'bro.config.ts'), { root: repo });
    assert.deepEqual(hashed.closure, ['bro.config.ts', 'types.ts']);
  });
});

describe('BRO-64 config hashing', () => {
  test('hash is stable, exact, and transitive-import sensitive', () => {
    const repo = tmpDir('bro64-hash-');
    write(repo, 'dep.ts', 'export const value = 1\n');
    write(repo, 'bro.config.ts', 'import "./dep"\nexport default {}\n');
    const path = join(repo, 'bro.config.ts');
    const before = hashSetupConfigFile(path, { root: repo });
    assert.equal(before.hash, hashSetupConfigFile(path, { root: repo }).hash);
    const canonical = [
      `bro.config.ts\0${sha256('import "./dep"\nexport default {}\n')}\0`,
      `dep.ts\0${sha256('export const value = 1\n')}\0`,
    ].join('');
    assert.equal(before.hash, sha256(canonical));
    write(repo, 'dep.ts', 'export const value = 2\n');
    assert.notEqual(hashSetupConfigFile(path, { root: repo }).hash, before.hash);
  });
});

describe('BRO-64 import restriction', () => {
  const forbiddenCases: [string, string][] = [
    ['node builtin', 'import fs from "node:fs"\nexport default {}\n'],
    ['bare package', 'import x from "left-pad"\nexport default {}\n'],
    ['absolute path', 'import x from "/tmp/x"\nexport default {}\n'],
    ['repository escape', 'import x from "../outside"\nexport default {}\n'],
  ];
  for (const [name, source] of forbiddenCases) {
    test(`rejects ${name} with config.forbidden_import`, () => {
      const parent = tmpDir('bro64-forbidden-');
      const repo = join(parent, 'repo');
      mkdirSync(repo, { recursive: true });
      write(parent, 'outside.ts', 'export {}\n');
      write(repo, 'bro.config.ts', source);
      assert.equal(
        errorCode(() => evaluateSetupConfigFile(join(repo, 'bro.config.ts'), { root: repo })),
        'config.forbidden_import'
      );
    });
  }

  const dynamicCases: [string, string][] = [
    ['non-literal dynamic import', 'const x = "./dep"\nvoid import(x)\nexport default {}\n'],
    ['require', 'const x = require("./dep")\nexport default {}\n'],
    ['eval', 'eval("1")\nexport default {}\n'],
    ['globalThis eval', 'globalThis.eval("1")\nexport default {}\n'],
  ];
  for (const [name, source] of dynamicCases) {
    test(`rejects ${name} with config.dynamic_import`, () => {
      const repo = tmpDir('bro64-dynamic-');
      write(repo, 'dep.ts', 'export {}\n');
      write(repo, 'bro.config.ts', source);
      assert.equal(
        errorCode(() => evaluateSetupConfigFile(join(repo, 'bro.config.ts'), { root: repo })),
        'config.dynamic_import'
      );
    });
  }

  test('property names matching require or eval remain data, not forbidden evaluator references', () => {
    const repo = tmpDir('bro64-property-names-');
    write(
      repo,
      'bro.config.ts',
      'const data = { eval: () => "value", require: () => "other" }\ndata.eval()\ndata.require()\nexport default {}\n'
    );
    const evaluated = evaluateSetupConfigFile(join(repo, 'bro.config.ts'), { root: repo });
    assert.deepEqual(evaluated.config, {});
  });

  test('top-level for-await fails as a structured transpile error', () => {
    const repo = tmpDir('bro64-for-await-');
    write(repo, 'bro.config.ts', 'for await (const item of []) { void item }\nexport default {}\n');
    assert.equal(
      errorCode(() => evaluateSetupConfigFile(join(repo, 'bro.config.ts'), { root: repo })),
      'config.transpile_failed'
    );
  });

  test('rejects a symlink escaping the repository closure', () => {
    const outside = tmpDir('bro64-outside-');
    const repo = tmpDir('bro64-symlink-');
    write(outside, 'dep.ts', 'export {}\n');
    symlinkSync(join(outside, 'dep.ts'), join(repo, 'dep.ts'));
    write(repo, 'bro.config.ts', 'import "./dep"\nexport default {}\n');
    assert.equal(
      errorCode(() => evaluateSetupConfigFile(join(repo, 'bro.config.ts'), { root: repo })),
      'config.forbidden_import'
    );
  });

  test('admits a package only through the injected artifact-verified preset seam', () => {
    const repo = tmpDir('bro64-preset-');
    write(repo, 'bro.config.ts', 'import preset from "@acme/preset"\nexport default preset\n');
    const resolver: VerifiedPresetResolver = {
      isVerified: specifier => specifier === '@acme/preset',
      load: () => ({ __esModule: true, default: { aliases: { acme: '@acme/plugin' } } }),
    };
    const evaluated = evaluateSetupConfigFile(join(repo, 'bro.config.ts'), {
      root: repo,
      verifiedPresets: resolver,
    });
    assert.deepEqual(evaluated.config.aliases, { acme: '@acme/plugin' });
  });

  test('malformed hook order hints fail shape validation before resolution', () => {
    const repo = tmpDir('bro64-order-shape-');
    write(
      repo,
      'bro.config.ts',
      'export default { slots: { a: { mode: "multi", active: [], order: { transform: { before: { "@ns/a": 5 } } } } } }\n'
    );
    assert.equal(
      errorCode(() => evaluateSetupConfigFile(join(repo, 'bro.config.ts'), { root: repo })),
      'config.invalid_shape'
    );
    write(
      repo,
      'bro.config.ts',
      'export default { slots: { a: { mode: "multi", active: [], order: { transform: { before: { "@ns/a": ["@ns/b"] } } } } } }\n'
    );
    assert.deepEqual(
      evaluateSetupConfigFile(join(repo, 'bro.config.ts'), { root: repo }).config.slots?.a.order,
      { transform: { before: { '@ns/a': ['@ns/b'] } } }
    );
  });

  test('literal dynamic imports are hashed but fail loudly before asynchronous execution', () => {
    const repo = tmpDir('bro64-literal-dynamic-');
    write(repo, 'dep.ts', 'throw new Error("late dependency")\n');
    write(repo, 'bro.config.ts', 'void import("./dep")\nexport default {}\n');
    assert.deepEqual(hashSetupConfigFile(join(repo, 'bro.config.ts'), { root: repo }).closure, [
      'bro.config.ts',
      'dep.ts',
    ]);
    assert.equal(
      errorCode(() => evaluateSetupConfigFile(join(repo, 'bro.config.ts'), { root: repo })),
      'config.dynamic_import'
    );
    assert.equal(
      errorCode(() =>
        evaluateSetupConfigFile(join(repo, 'bro.config.ts'), { root: repo, restricted: false })
      ),
      'config.dynamic_import'
    );
  });
});

describe('BRO-64 layer discovery and loading', () => {
  function layeredFixture(): { repo: string; home: string } {
    const repo = initRepo();
    const home = tmpDir('bro64-home-');
    write(repo, '.gitignore', '.bro/\n');
    write(
      repo,
      'bro.config.ts',
      'export default { slots: { a: { mode: "multi", active: ["project"] } }, aliases: { x: "@ns/project" } }\n'
    );
    write(
      repo,
      '.bro/bro.local.config.ts',
      'export default { slots: { a: { mode: "single", active: ["local"] } } }\n'
    );
    write(
      home,
      '.config/bro/bro.config.ts',
      'export default { slots: { a: { mode: "multi", active: ["global"] }, keep: { mode: "multi", active: ["global"] } }, aliases: { x: "@ns/global", g: "@ns/g" } }\n'
    );
    return { repo, home };
  }

  test('global, project, and local replace per slot and alias key', () => {
    const { repo, home } = layeredFixture();
    const loaded = loadSetupConfig({ repoRoot: repo, homeDir: home, projectTrusted: true });
    assert.deepEqual(loaded.config.slots, {
      a: { mode: 'single', active: ['local'] },
      keep: { mode: 'multi', active: ['global'] },
    });
    assert.deepEqual(loaded.config.aliases, { x: '@ns/project', g: '@ns/g' });
    assert.deepEqual(
      loaded.layers.map(layer => [layer.layer, layer.evaluated]),
      [
        ['global', true],
        ['project', true],
        ['local', true],
      ]
    );
    assert.equal(typeof loaded.configHashes.global, 'string');
    assert.equal(typeof loaded.configHashes.project, 'string');
    assert.equal(typeof loaded.configHashes.local, 'string');
    assert.equal(loaded.projectConfigTrusted, true);
  });

  test('a higher layer replaces the whole sources array rather than merging it', () => {
    const repo = initRepo();
    const home = tmpDir('bro64-home-sources-');
    write(
      home,
      '.config/bro/bro.config.ts',
      'export default { sources: [{ name: "global", url: "https://git.example.com/global.git" }] }\n'
    );
    write(
      repo,
      'bro.config.ts',
      'export default { sources: [{ name: "project", url: "https://git.example.com/project.git" }] }\n'
    );
    const loaded = loadSetupConfig({ repoRoot: repo, homeDir: home, projectTrusted: true });
    assert.deepEqual(loaded.config.sources, [
      { name: 'project', url: 'https://git.example.com/project.git' },
    ]);
  });

  test('project config is discovered and hashed but never executed without the trust bit', () => {
    const { repo, home } = layeredFixture();
    write(
      repo,
      'bro.config.ts',
      'process.env.BRO64_PROJECT_EXECUTED = "yes"\nexport default { aliases: { x: "@ns/project" } }\n'
    );
    const loaded = loadSetupConfig({ repoRoot: repo, homeDir: home });
    const project = loaded.layers.find(layer => layer.layer === 'project');
    assert.equal(project?.evaluated, false);
    assert.equal(project?.trusted, false);
    assert.equal(process.env.BRO64_PROJECT_EXECUTED, undefined);
    assert.equal(loaded.config.aliases?.x, '@ns/global');
    assert.equal(loaded.projectConfigTrusted, false);
  });

  test('local config is project-trust-class when .bro is not gitignored', () => {
    const repo = initRepo();
    write(repo, '.bro/bro.local.config.ts', 'export default {}\n');
    assert.equal(localTrust(repo), 'project');
  });

  test('project trust reporting covers a project-trust-class local layer', () => {
    const repo = initRepo();
    const home = tmpDir('bro64-empty-home-');
    write(repo, '.bro/bro.local.config.ts', 'export default {}\n');
    const loaded = loadSetupConfig({ repoRoot: repo, homeDir: home, projectTrusted: true });
    const local = loaded.layers.find(layer => layer.layer === 'local');
    assert.equal(local?.trustClass, 'project');
    assert.equal(local?.evaluated, true);
    assert.equal(loaded.projectConfigTrusted, true);
  });

  test('a tracked sibling inside .bro does not weaken directory ignore coverage', () => {
    const repo = ignoredRepo();
    write(repo, '.bro/README.md', 'tracked operator notes\n');
    write(repo, '.bro/bro.local.config.ts', 'export default {}\n');
    execFileSync('git', ['add', '.gitignore'], { cwd: repo });
    execFileSync('git', ['add', '-f', '.bro/README.md'], { cwd: repo });
    assert.equal(localTrust(repo), 'implicit');
  });

  test('tracked or redirected local config never becomes implicit', () => {
    const symlinkRepo = ignoredRepo();
    write(symlinkRepo, 'target/bro.local.config.ts', 'export default {}\n');
    symlinkSync('target', join(symlinkRepo, '.bro'));
    execFileSync('git', ['add', '.gitignore', '.bro', 'target/bro.local.config.ts'], {
      cwd: symlinkRepo,
    });
    assert.equal(localTrust(symlinkRepo), 'project');

    const trackedRepo = ignoredRepo();
    write(trackedRepo, '.bro/bro.local.config.ts', 'export default {}\n');
    execFileSync('git', ['add', '-f', '.bro/bro.local.config.ts'], { cwd: trackedRepo });
    assert.equal(localTrust(trackedRepo), 'project');
  });
});
