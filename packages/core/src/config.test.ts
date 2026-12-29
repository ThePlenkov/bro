import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpDir } from './testtmp.ts';
import {
  DEFAULT_CONFIG,
  askSection,
  defineConfig,
  globalConfigDir,
  loadConfig,
  loadConfigLayers,
  repoOptedIn,
  decodeConfigText,
} from './config.ts';
import { scrubEnv, testGit } from './testkit.ts';
import { validateSchemaValue } from './schema-validator.ts';

// ambient repo/agent/store pins must not reach fixture git children
// or the code-under-test spawns — scrub once, restore after the file
after(scrubEnv());
// the global layer reads $XDG_CONFIG_HOME/bro — pin it to an empty tmp
// for the whole file so a dev machine's real user config can't leak in
const XDG = tmpDir('bro-xdg-');
const prevXdg = process.env.XDG_CONFIG_HOME;
process.env.XDG_CONFIG_HOME = XDG;
process.on('exit', () => {
  if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = prevXdg;
});

/** Write a raw object as the global layer under a fresh XDG dir; returns
 *  a restore function. */
function withGlobalConfig(
  raw: unknown,
  name: 'config.json' | 'config.ts' = 'config.json'
): () => void {
  const dir = join(XDG, 'bro');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, typeof raw === 'string' ? raw : JSON.stringify(raw));
  return () => {
    try {
      rmSync(file);
    } catch {
      // already removed
    }
  };
}

function load(raw?: unknown): ReturnType<typeof loadConfig> {
  const dir = tmpDir('bro-config-');
  if (raw !== undefined) {
    writeFileSync(join(dir, 'bro.config.json'), JSON.stringify(raw));
  }
  return loadConfig(dir);
}

describe('loadConfig stores', () => {
  test('no config file → beads on by default', () => {
    assert.deepEqual(load().stores, ['jsonl', 'beads']);
  });

  test('config without a stores key → beads on by default', () => {
    assert.deepEqual(load({ personality: 'mentor' }).stores, ['jsonl', 'beads']);
  });

  test('explicit stores: ["jsonl"] is the opt-out', () => {
    assert.deepEqual(load({ stores: ['jsonl'] }).stores, ['jsonl']);
  });

  test('explicit stores keeps jsonl first, dedupes', () => {
    assert.deepEqual(load({ stores: ['beads', 'jsonl', 'beads'] }).stores, ['jsonl', 'beads']);
  });

  test('unknown backend names are dropped, not fatal', () => {
    assert.deepEqual(load({ stores: ['beed'] }).stores, ['jsonl']);
  });

  test('legacy store: "jsonl" stays jsonl-only', () => {
    assert.deepEqual(load({ store: 'jsonl' }).stores, ['jsonl']);
  });

  test('legacy store: "beads"/"both" → jsonl + beads', () => {
    assert.deepEqual(load({ store: 'beads' }).stores, ['jsonl', 'beads']);
    assert.deepEqual(load({ store: 'both' }).stores, ['jsonl', 'beads']);
  });

  test('mistyped legacy store value falls back to jsonl-only', () => {
    assert.deepEqual(load({ store: 'beed' }).stores, ['jsonl']);
  });

  test('non-array stores field falls back to jsonl-only', () => {
    assert.deepEqual(load({ stores: 'bead' }).stores, ['jsonl']);
  });

  test('malformed config file falls back to jsonl-only', () => {
    const dir = tmpDir('bro-config-');
    writeFileSync(join(dir, 'bro.config.json'), '{oops');
    assert.deepEqual(loadConfig(dir).stores, ['jsonl']);
  });

  test('stores array beats legacy store field', () => {
    assert.deepEqual(load({ store: 'beads', stores: ['jsonl'] }).stores, ['jsonl']);
  });

  test('DEFAULT_CONFIG itself is jsonl + beads', () => {
    assert.deepEqual(DEFAULT_CONFIG.stores, ['jsonl', 'beads']);
  });
});

describe('loadConfig serve.providers', () => {
  test('the array form keeps the entry names', () => {
    const cfg = load({ serve: { providers: ['a', 'b'] } });
    assert.deepEqual(cfg.serve.providers, ['a', 'b']);
  });
  test('the map form declares a route per entry', () => {
    const cfg = load({ serve: { providers: { 'opencode-acp': 'oc-iceman' } } });
    assert.deepEqual(cfg.serve.providers, { 'opencode-acp': 'oc-iceman' });
  });
  test('a non-string route value is dropped with a diagnostic', () => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (message: unknown) => errors.push(String(message));
    try {
      const cfg = load({ serve: { providers: { good: 'oc-iceman', bad: 7 } } });
      assert.deepEqual(cfg.serve.providers, { good: 'oc-iceman' });
      assert.equal(errors.length, 1);
      assert.match(errors[0]!, /serve\.providers route 'bad' must name a provider entry/);
    } finally {
      console.error = original;
    }
  });
  test('a numeric-index route is dropped — it would lose its declared order', () => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (message: unknown) => errors.push(String(message));
    try {
      const cfg = load({ serve: { providers: { good: 'oc-iceman', 1: 'other' } } });
      assert.deepEqual(cfg.serve.providers, { good: 'oc-iceman' });
      assert.equal(errors.length, 1);
      assert.match(errors[0]!, /route '1' is a numeric index/);
    } finally {
      console.error = original;
    }
  });
  test('a route that duplicates another after trimming is dropped', () => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (message: unknown) => errors.push(String(message));
    try {
      const cfg = load({ serve: { providers: { 'oc ': 'first', oc: 'second' } } });
      // the LATER declaration is the one dropped — the first one stands
      assert.deepEqual(cfg.serve.providers, { oc: 'first' });
      assert.equal(errors.length, 1);
      assert.match(errors[0]!, /duplicates an earlier route after trimming/);
    } finally {
      console.error = original;
    }
  });
  test('decodeConfigText: __proto__ inside a string value is not a key — the layer loads (coderabbit #1824)', () => {
    const parsed = decodeConfigText(
      [
        '{',
        '  // a comment makes this JSONC',
        '  "note": "avoid \'__proto__\': keys",',
        '  "stores": ["jsonl"]',
        '}',
      ].join('\n')
    ) as Record<string, unknown>;
    assert.deepEqual(parsed.stores, ['jsonl']);
  });

  test('decodeConfigText: an escaped __proto__ key in a JSONC file is still refused (coderabbit #1824)', () => {
    assert.throws(
      () =>
        decodeConfigText(['{', '  // jsonc', '  "\\u005f\\u005fproto__": "x",', '}'].join('\n')),
      /__proto__ is a reserved key/
    );
  });

  test('decodeConfigText: an unescaped __proto__ key in a JSONC file is refused', () => {
    assert.throws(
      () => decodeConfigText(['{', '  // jsonc', '  "__proto__": "x",', '}'].join('\n')),
      /__proto__ is a reserved key/
    );
  });

  test('the __proto__ route is refused — it is a reserved key', () => {
    // JSON.parse creates '__proto__' as an OWN property — an object
    // literal would set the prototype instead
    const providers = JSON.parse('{"__proto__":"oc-iceman"}') as Record<string, string>;
    const errors: string[] = [];
    const original = console.error;
    console.error = (message: unknown) => errors.push(String(message));
    try {
      const cfg = load({ serve: { providers } });
      // '__proto__' is a setter on Object.prototype, not a mergeable
      // key — the config layer refuses it everywhere else too
      assert.deepEqual(cfg.serve.providers, {});
      assert.equal(errors.length, 1);
      assert.match(errors[0]!, /route '__proto__' is a reserved key/);
    } finally {
      console.error = original;
    }
  });
  test('a provider named __proto__ is refused — it is a reserved key', () => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (message: unknown) => errors.push(String(message));
    try {
      const cfg = load({ providers: JSON.parse('{"__proto__":{"type":"acp","command":"x"}}') });
      assert.deepEqual(Object.keys(cfg.providers ?? {}), []);
      assert.equal(errors.length, 1);
      assert.match(errors[0]!, /providers\.__proto__ is a reserved key/);
    } finally {
      console.error = original;
    }
  });
  test('a providers value that is neither a list nor a map drops the section', () => {
    const cfg = load({ serve: { providers: 'oc-iceman' } });
    assert.equal(cfg.serve.providers, undefined);
  });
});

describe('loadConfig serve — the provider windows', () => {
  test('the idle window is read as-is', () => {
    assert.equal(load({ serve: { idleReleaseMs: 60_000 } }).serve.idleReleaseMs, 60_000);
  });

  test('an idle window of 0 disables the release — it is a value, not an absence', () => {
    assert.equal(load({ serve: { idleReleaseMs: 0 } }).serve.idleReleaseMs, 0);
  });

  test('a fractional or negative idle window is dropped — it is not a window', () => {
    assert.equal(load({ serve: { idleReleaseMs: 1.5 } }).serve.idleReleaseMs, undefined);
    assert.equal(load({ serve: { idleReleaseMs: -1 } }).serve.idleReleaseMs, undefined);
  });

  test('the churn budgets are counts — 0 and the fractions are dropped', () => {
    assert.equal(load({ serve: { acpMaxOpens: 4 } }).serve.acpMaxOpens, 4);
    assert.equal(load({ serve: { acpMaxOpens: 0 } }).serve.acpMaxOpens, undefined);
    assert.equal(load({ serve: { acpMaxOpens: 2.5 } }).serve.acpMaxOpens, undefined);
    assert.equal(load({ serve: { acpMaxAbandoned: 16 } }).serve.acpMaxAbandoned, 16);
    assert.equal(load({ serve: { acpMaxAbandoned: 0 } }).serve.acpMaxAbandoned, undefined);
  });

  test('the stall window reads as a window — 0 disables the watchdog', () => {
    assert.equal(load({ serve: { acpStallMs: 120_000 } }).serve.acpStallMs, 120_000);
    assert.equal(load({ serve: { acpStallMs: 0 } }).serve.acpStallMs, 0);
    assert.equal(load({ serve: { acpStallMs: -5 } }).serve.acpStallMs, undefined);
  });

  test('the session workspace pin is a path string — blank and non-strings drop', () => {
    assert.equal(
      load({ serve: { acpCwd: '/srv/acp-workspace' } }).serve.acpCwd,
      '/srv/acp-workspace'
    );
    assert.equal(load({ serve: { acpCwd: '  /srv/acp  ' } }).serve.acpCwd, '/srv/acp');
    assert.equal(load({ serve: { acpCwd: '   ' } }).serve.acpCwd, undefined);
    assert.equal(load({ serve: { acpCwd: 7 } }).serve.acpCwd, undefined);
  });
});

describe('loadConfig serve.upstream / serve.apiKeyEnv', () => {
  test('upstream trims and strips trailing slashes', () => {
    const cfg = load({ serve: { upstream: '  http://proxy.local///  ' } });
    assert.equal(cfg.serve.upstream, 'http://proxy.local');
  });

  test('a slash-only upstream reads as unset, never an empty base', () => {
    assert.equal(load({ serve: { upstream: '///' } }).serve.upstream, undefined);
    assert.equal(load({ serve: { upstream: '  ' } }).serve.upstream, undefined);
  });

  test('apiKeyEnv stores a valid env-var name', () => {
    const cfg = load({ serve: { apiKeyEnv: 'MY_PROXY_KEY' } });
    assert.equal(cfg.serve.apiKeyEnv, 'MY_PROXY_KEY');
  });

  test('an invalid apiKeyEnv name drops loud, like providers.* entries', () => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (message: unknown) => errors.push(String(message));
    try {
      const cfg = load({ serve: { apiKeyEnv: 'my-proxy-key' } });
      assert.equal(cfg.serve.apiKeyEnv, undefined);
      assert.equal(errors.length, 1);
      assert.match(errors[0]!, /serve\.apiKeyEnv must name an env var/);
    } finally {
      console.error = original;
    }
  });
});

describe('loadConfig pack', () => {
  test('absent pack → undefined, not a default leak', () => {
    assert.equal(load().pack, undefined);
  });

  test('a string pack name passes through', () => {
    assert.equal(load({ pack: '@scope/my-pack' }).pack, '@scope/my-pack');
  });

  test('non-string pack values are dropped with a warning', () => {
    for (const bad of [{ n: 1 }, ['a'], 42, '']) {
      assert.equal(load({ pack: bad }).pack, undefined, `pack ${JSON.stringify(bad)}`);
    }
  });
});

describe('loadConfig root shape', () => {
  test('non-object JSON roots fall back to jsonl-only', () => {
    for (const root of ['str', [1, 2], 42, null, true]) {
      assert.deepEqual(load(root).stores, ['jsonl'], `root ${JSON.stringify(root)}`);
    }
  });

  test('empty object is a valid config', () => {
    assert.deepEqual(load({}), DEFAULT_CONFIG);
  });

  test('nested debt config merges over defaults', () => {
    assert.equal(load({ debt: { dir: 'debt-out' } }).debt.dir, 'debt-out');
    assert.equal(load({ debt: { dir: 'debt-out' } }).personality, 'terse');
  });

  test('non-string sync fields fall back to defaults', () => {
    const cfg = load({ sync: { remote: null, ref: 'refs/bro/custom' } });
    assert.equal(cfg.sync.remote, 'origin');
    assert.equal(cfg.sync.ref, 'refs/bro/custom');
  });

  test('non-object sync section falls back to defaults', () => {
    assert.deepEqual(load({ sync: 'x' }).sync, DEFAULT_CONFIG.sync);
  });

  test('sync.beads: only a boolean counts, default on', () => {
    assert.equal(load({}).sync.beads, true);
    assert.equal(load({ sync: { beads: false } }).sync.beads, false);
    assert.equal(load({ sync: { beads: 'no' } }).sync.beads, true);
  });

  test('act.ignoreChecks normalizes strings to rules with defaults', () => {
    const cfg = load({ act: { ignoreChecks: ['kilo', 42, 'flaky-bot', '', '  '] } });
    assert.deepEqual(cfg.act.ignoreChecks, [
      { name: 'kilo', consecutiveFailures: 3, threadWindowDays: 7 },
      { name: 'flaky-bot', consecutiveFailures: 3, threadWindowDays: 7 },
    ]);
  });

  test('act.ignoreChecks rule objects tune the condition', () => {
    const cfg = load({
      act: {
        ignoreChecks: [
          { name: 'kilo', consecutiveFailures: 5, threadWindowDays: 2 },
          { name: 'partial' }, // missing knobs take the defaults
          { name: '' }, // blank name is dropped
          { consecutiveFailures: 2 }, // nameless is dropped
          ['nope'], // nested junk is dropped
        ],
      },
    });
    assert.deepEqual(cfg.act.ignoreChecks, [
      { name: 'kilo', consecutiveFailures: 5, threadWindowDays: 2 },
      { name: 'partial', consecutiveFailures: 3, threadWindowDays: 7 },
    ]);
  });

  test('act.ignoreChecks invalid rule fields fall back to defaults', () => {
    const cfg = load({
      act: {
        ignoreChecks: [
          { name: 'kilo', consecutiveFailures: 0, threadWindowDays: -1 },
          { name: 'x', consecutiveFailures: 'many', threadWindowDays: null },
        ],
      },
    });
    assert.deepEqual(cfg.act.ignoreChecks, [
      { name: 'kilo', consecutiveFailures: 3, threadWindowDays: 7 },
      { name: 'x', consecutiveFailures: 3, threadWindowDays: 7 },
    ]);
  });

  test('act.noteReviewers and botPatterns parse watched note policy', () => {
    const cfg = load({
      act: {
        botPatterns: ['^svc[.-]', '', 42],
        noteReviewers: [
          {
            author: 'spec-reconciler-bot',
            mode: 'gate',
            blockPattern: String.raw`\b[1-9][0-9]*\s+Not met\b`,
          },
          { author: 'advisory-bot' },
          { author: 'empty-pattern-bot', blockPattern: '' },
          { author: 'space-pattern-bot', blockPattern: '   ' },
          { author: 'nonstring-pattern-bot', blockPattern: 42 },
          { mode: 'gate' },
          'bad',
        ],
      },
    });
    assert.deepEqual(cfg.act.botPatterns, ['^svc[.-]']);
    assert.deepEqual(cfg.act.noteReviewers, [
      {
        author: 'spec-reconciler-bot',
        mode: 'gate',
        blockPattern: String.raw`\b[1-9][0-9]*\s+Not met\b`,
      },
      { author: 'advisory-bot', mode: 'advisory' },
      { author: 'empty-pattern-bot', mode: 'advisory', blockPattern: '' },
      { author: 'space-pattern-bot', mode: 'advisory', blockPattern: '' },
      { author: 'nonstring-pattern-bot', mode: 'advisory', blockPattern: '' },
    ]);
    assert.deepEqual(load().act.noteReviewers, []);
    assert.deepEqual(load().act.botPatterns, []);
  });

  test('non-object act section falls back to defaults', () => {
    assert.deepEqual(load({ act: 'x' }).act, DEFAULT_CONFIG.act);
  });

  test('act.maxRounds keeps only non-negative integers', () => {
    assert.equal(load({ act: { maxRounds: 5 } }).act.maxRounds, 5);
    assert.equal(load({ act: { maxRounds: 0 } }).act.maxRounds, 0);
    for (const bad of [-1, 1.5, '3', true, null]) {
      assert.equal(load({ act: { maxRounds: bad } }).act.maxRounds, DEFAULT_CONFIG.act.maxRounds);
    }
  });

  test('act.docsPaths keeps only non-blank strings', () => {
    const cfg = load({ act: { docsPaths: ['*.md', 42, '', '  ', 'specs/'] } });
    assert.deepEqual(cfg.act.docsPaths, ['*.md', 'specs/']);
    assert.deepEqual(load({ act: { docsPaths: 'x' } }).act.docsPaths, DEFAULT_CONFIG.act.docsPaths);
  });

  test('act.docsMaxRounds keeps only non-negative integers', () => {
    assert.equal(load({ act: { docsMaxRounds: 1 } }).act.docsMaxRounds, 1);
    assert.equal(load({ act: { docsMaxRounds: 0 } }).act.docsMaxRounds, 0);
    for (const bad of [-1, 1.5, '2', true, null]) {
      assert.equal(
        load({ act: { docsMaxRounds: bad } }).act.docsMaxRounds,
        DEFAULT_CONFIG.act.docsMaxRounds
      );
    }
  });

  test('act.requireApproval stays opt-in — only literal true counts', () => {
    assert.equal(load().act.requireApproval, false);
    assert.equal(load({ act: { requireApproval: true } }).act.requireApproval, true);
    for (const bad of [1, 'yes', {}, []]) {
      assert.equal(load({ act: { requireApproval: bad } }).act.requireApproval, false);
    }
  });

  test('act.approvers keeps only non-blank strings', () => {
    assert.deepEqual(load().act.approvers, []);
    const cfg = load({ act: { approvers: ['alice', 42, '', '  ', 'bob'] } });
    assert.deepEqual(cfg.act.approvers, ['alice', 'bob']);
    assert.deepEqual(load({ act: { approvers: 'alice' } }).act.approvers, []);
  });
});

describe('loadConfig mirror', () => {
  test('no mirror section → the default projection policy', () => {
    assert.deepEqual(load().mirror, {
      labels: [],
      excludeLabels: [],
      types: ['feature', 'bug'],
      specLinked: true,
    });
  });

  test('a non-object mirror section falls back to defaults', () => {
    assert.deepEqual(load({ mirror: 'x' }).mirror, DEFAULT_CONFIG.mirror);
  });

  test('label lists keep only non-blank strings', () => {
    const cfg = load({
      mirror: { labels: ['board', 42, '', '  ', ' rig '], excludeLabels: ['internal', null] },
    });
    assert.deepEqual(cfg.mirror.labels, ['board', 'rig']);
    assert.deepEqual(cfg.mirror.excludeLabels, ['internal']);
  });

  test('types defaults to feature+bug; an explicit list replaces it', () => {
    assert.deepEqual(load({ mirror: { types: ['feature'] } }).mirror.types, ['feature']);
    assert.deepEqual(load({ mirror: { types: 'feature' } }).mirror.types, ['feature', 'bug']);
    assert.deepEqual(load({ mirror: { types: [] } }).mirror.types, []);
  });

  test('specLinked is boolean-gated — only false narrows', () => {
    assert.equal(load({ mirror: { specLinked: false } }).mirror.specLinked, false);
    assert.equal(load({ mirror: { specLinked: 'no' } }).mirror.specLinked, true);
  });
});

describe('loadConfig fleet', () => {
  test('no fleet section → the default cap of 3', () => {
    assert.equal(load().fleet.maxConcurrent, 3);
  });

  test('fleet.maxConcurrent keeps only non-negative integers — 0 disables', () => {
    assert.equal(load({ fleet: { maxConcurrent: 7 } }).fleet.maxConcurrent, 7);
    assert.equal(load({ fleet: { maxConcurrent: 0 } }).fleet.maxConcurrent, 0);
    for (const bad of [-1, 1.5, '4', true, null]) {
      assert.equal(
        load({ fleet: { maxConcurrent: bad } }).fleet.maxConcurrent,
        DEFAULT_CONFIG.fleet.maxConcurrent
      );
    }
  });

  test('fleet wall TTLs default and drop invalid values independently', () => {
    assert.deepEqual(load().fleet.walls, { rateTtlMinutes: 15, quotaTtlMinutes: 360 });
    assert.deepEqual(
      load({ fleet: { walls: { rateTtlMinutes: 5, quotaTtlMinutes: 'bad' } } }).fleet.walls,
      { rateTtlMinutes: 5, quotaTtlMinutes: 360 }
    );
  });

  test('fleet lease TTLs default and drop invalid values independently', () => {
    assert.deepEqual(load().fleet.leases, { roleTtlSeconds: 60, workTtlMinutes: 360 });
    assert.deepEqual(
      load({ fleet: { leases: { roleTtlSeconds: 15, workTtlMinutes: 'bad' } } }).fleet.leases,
      { roleTtlSeconds: 15, workTtlMinutes: 360 }
    );
  });

  test('non-object fleet section falls back to defaults', () => {
    assert.equal(load({ fleet: 'wide' }).fleet.maxConcurrent, 3);
  });

  test('fleet.profiles parses named presets; absent section → {}', () => {
    assert.deepEqual(load().fleet.profiles, {});
    const cfg = load({
      fleet: {
        profiles: {
          cheap: { provider: 'kilo', model: 'qwen3-coder', backend: 'tmux' },
          strong: { provider: 'kilo', autoApprove: true },
        },
      },
    });
    assert.deepEqual(cfg.fleet.profiles.cheap, {
      provider: 'kilo',
      model: 'qwen3-coder',
      backend: 'tmux',
    });
    assert.deepEqual(cfg.fleet.profiles.strong, { provider: 'kilo', autoApprove: true });
  });

  test('a profile with no provider drops; bad optional fields drop alone', () => {
    const cfg = load({
      fleet: {
        profiles: {
          noprov: { model: 'x' },
          badmodel: { provider: 'kilo', model: 42, autoApprove: 'yes' },
          junk: 'nope',
          ok: { provider: 'kilo' },
        },
      },
    });
    assert.equal(cfg.fleet.profiles.noprov, undefined);
    assert.equal(cfg.fleet.profiles.junk, undefined);
    assert.deepEqual(cfg.fleet.profiles.badmodel, { provider: 'kilo' });
    assert.deepEqual(cfg.fleet.profiles.ok, { provider: 'kilo' });
  });

  test('a non-object profiles map drops the whole section', () => {
    assert.deepEqual(load({ fleet: { profiles: 'x' } }).fleet.profiles, {});
    assert.deepEqual(load({ fleet: { profiles: [1] } }).fleet.profiles, {});
  });

  test('fleet.matrix absent → undefined; a full section parses with defaults', () => {
    assert.equal(load().fleet.matrix, undefined);
    const cfg = load({
      fleet: {
        matrix: {
          provider: 'orca',
          models: {
            cheap: { modes: ['coding'], complexity: ['low'], provider: 'dirac' },
            max: { profile: 'sweeps' },
          },
        },
      },
    });
    assert.equal(cfg.fleet.matrix?.provider, 'orca');
    assert.equal(cfg.fleet.matrix?.mode, 'shadow');
    assert.deepEqual(cfg.fleet.matrix?.complexity, ['low', 'medium', 'high']);
    assert.deepEqual(cfg.fleet.matrix?.modes, ['planning', 'coding', 'review', 'fix']);
    assert.deepEqual(cfg.fleet.matrix?.models['cheap'], {
      modes: ['coding'],
      complexity: ['low'],
      provider: 'dirac',
    });
    assert.deepEqual(cfg.fleet.matrix?.models['max'], { profile: 'sweeps' });
  });

  test('fleet.matrix rows fail closed on undeclared capability vocab', () => {
    const cfg = load({
      fleet: {
        matrix: {
          complexity: ['low', 'high'],
          models: {
            ok: { complexity: ['low'] },
            bad: { complexity: ['medium'] }, // 'medium' not in the declared scale
            badmode: { modes: ['underwater'] },
          },
        },
      },
    });
    assert.deepEqual(Object.keys(cfg.fleet.matrix?.models ?? {}), ['ok']);
  });

  test('a non-object matrix section drops; bad mode falls back to shadow', () => {
    assert.equal(load({ fleet: { matrix: 'x' } }).fleet.matrix, undefined);
    const cfg = load({ fleet: { matrix: { mode: 'bogus', models: {} } } });
    assert.equal(cfg.fleet.matrix?.mode, 'shadow');
  });
});

function loadTs(
  source: string,
  json?: unknown,
  pkg: unknown = { type: 'module' }
): ReturnType<typeof loadConfig> {
  const dir = tmpDir('bro-config-');
  writeFileSync(join(dir, 'bro.config.ts'), source);
  if (json !== undefined) {
    writeFileSync(join(dir, 'bro.config.json'), JSON.stringify(json));
  }
  // a dir with no package.json resolves .ts as CommonJS on Node ≤24 —
  // `export default` then fails to transform. Tests model real repos,
  // so the module type is always explicit (default ESM, the canonical form)
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg));
  return loadConfig(dir);
}

describe('loadConfig bro.config.ts', () => {
  test('export default object loads', () => {
    const cfg = loadTs('export default { personality: "mentor" }');
    assert.equal(cfg.personality, 'mentor');
    assert.deepEqual(cfg.stores, ['jsonl', 'beads']);
  });

  test('module.exports object loads in a CJS repo', () => {
    const cfg = loadTs('module.exports = { debt: { dir: "d" } }', undefined, { type: 'commonjs' });
    assert.equal(cfg.debt.dir, 'd');
  });

  test('module.exports in an ESM repo applies or falls back cleanly', () => {
    // plain Node throws "module is not defined" → jsonl-only; tsx's CJS
    // interop applies it — either way the result must be a whole config,
    // never a half-loaded one
    const cfg = loadTs('module.exports = { personality: "sarcastic" }', undefined, {
      type: 'module',
    });
    assert.ok(['sarcastic', 'terse'].includes(cfg.personality));
  });

  test('.ts with import statements loads', () => {
    // require() can't take ESM syntax on every runtime — the subprocess
    // import() fallback must carry configs with real imports
    const cfg = loadTs(
      'import { join } from "node:path"\nexport default { personality: join("men", "tor") }'
    );
    assert.equal(cfg.personality, join('men', 'tor'));
  });

  test('.ts wins over .json when both exist', () => {
    const cfg = loadTs('export default { personality: "sarcastic" }', {
      personality: 'mentor',
    });
    assert.equal(cfg.personality, 'sarcastic');
  });

  test('non-Error throw falls back cleanly', () => {
    const cfg = loadTs('throw null');
    assert.deepEqual(cfg.stores, ['jsonl']);
  });

  test('broken .ts falls back to jsonl-only, never to .json', () => {
    const cfg = loadTs('export default {{{', { stores: ['jsonl', 'beads'] });
    assert.deepEqual(cfg.stores, ['jsonl']);
  });

  test('non-object .ts export falls back to jsonl-only', () => {
    const cfg = loadTs('export default 42');
    assert.deepEqual(cfg.stores, ['jsonl']);
  });

  test('export default null does not leak the module namespace', () => {
    const cfg = loadTs('export default null');
    assert.deepEqual(cfg.stores, ['jsonl']);
  });

  test('relative cwd resolves bro.config.ts too', () => {
    const dir = tmpDir('bro-config-rel-');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(join(dir, 'bro.config.ts'), 'export default { personality: "sarcastic" }');
    const rel = relative(process.cwd(), dir);
    assert.equal(loadConfig(rel).personality, 'sarcastic');
  });

  test('defineConfig is a pass-through', () => {
    assert.deepEqual(defineConfig({ personality: 'mentor', extra: 1 }), {
      personality: 'mentor',
      extra: 1,
    });
  });
});

describe('loadConfig plugin sections', () => {
  function loadWith(
    raw: unknown,
    sections: Parameters<typeof loadConfig>[1]
  ): ReturnType<typeof loadConfig> {
    const dir = tmpDir('bro-config-');
    writeFileSync(join(dir, 'bro.config.json'), JSON.stringify(raw));
    return loadConfig(dir, sections);
  }

  test('registered schema normalizes its section', () => {
    const cfg = loadWith(
      { myplug: { opt: 'x', junk: true } },
      { myplug: r => ({ opt: (r as { opt?: string }).opt ?? 'default' }) }
    );
    assert.equal((cfg.myplug as { opt: string }).opt, 'x');
  });

  test('missing section still gets schema defaults', () => {
    const cfg = loadWith({}, { myplug: () => ({ opt: 'default' }) });
    assert.equal((cfg.myplug as { opt: string }).opt, 'default');
  });

  test('throwing schema warns and falls back to schema(undefined)', () => {
    const cfg = loadWith(
      { myplug: { bad: true } },
      {
        myplug: r => {
          if (r !== undefined) throw new Error('bad section');
          return { opt: 'default' };
        },
      }
    );
    assert.equal((cfg.myplug as { opt: string }).opt, 'default');
  });

  test('no config file still resolves registered sections to defaults', () => {
    const dir = tmpDir('bro-config-');
    const cfg = loadConfig(dir, { myplug: () => ({ opt: 'default' }) });
    assert.equal((cfg.myplug as { opt: string }).opt, 'default');
  });

  test('broken config file still resolves registered sections', () => {
    const dir = tmpDir('bro-config-');
    writeFileSync(join(dir, 'bro.config.json'), '{not json');
    const cfg = loadConfig(dir, { myplug: () => ({ opt: 'default' }) });
    assert.deepEqual(cfg.stores, ['jsonl']);
    assert.equal((cfg.myplug as { opt: string }).opt, 'default');
  });

  test('a plugin section cannot shadow a core section', () => {
    const cfg = loadWith({ fleet: { maxConcurrent: 7 } }, { fleet: () => ({ maxConcurrent: 99 }) });
    assert.equal(cfg.fleet.maxConcurrent, 7);
  });

  test('non-string debt.dir falls back to the default', () => {
    assert.equal(load({ debt: { dir: 42 } }).debt.dir, DEFAULT_CONFIG.debt.dir);
    assert.equal(load({ debt: { dir: '' } }).debt.dir, DEFAULT_CONFIG.debt.dir);
    assert.equal(load({ debt: { dir: 'custom/dir' } }).debt.dir, 'custom/dir');
  });

  test('debt.sourceConfig keeps only plain-object source bags, verbatim', () => {
    assert.deepEqual(load({}).debt.sourceConfig, {});
    assert.deepEqual(load({ debt: { sourceConfig: 'junk' } }).debt.sourceConfig, {});
    // non-object bags drop; field validation is the collector's job, so
    // a bag's contents — including non-string fields — pass through
    assert.deepEqual(
      load({ debt: { sourceConfig: { sonarcloud: 'junk', other: { any: 1 } } } }).debt.sourceConfig,
      { other: { any: 1 } }
    );
    assert.deepEqual(
      load({
        debt: { sourceConfig: { sonarcloud: { project_key: 'pk', host: 'https://sq', extra: 1 } } },
      }).debt.sourceConfig,
      { sonarcloud: { project_key: 'pk', host: 'https://sq', extra: 1 } }
    );
  });

  test('sweep section normalizes fields, falls back on bad values', () => {
    assert.deepEqual(load({}).sweep, DEFAULT_CONFIG.sweep);
    assert.deepEqual(load({ sweep: 'junk' }).sweep, DEFAULT_CONFIG.sweep);
    const cfg = load({ sweep: { olderThanDays: 7, dir: '.agents/vault', flatten: false } });
    assert.equal(cfg.sweep.olderThanDays, 7);
    assert.equal(cfg.sweep.dir, '.agents/vault');
    assert.equal(cfg.sweep.flatten, false);
    // zero/negative/NaN days can never be a safe threshold
    for (const bad of [0, -3, Number.NaN, '30']) {
      assert.equal(
        load({ sweep: { olderThanDays: bad } }).sweep.olderThanDays,
        DEFAULT_CONFIG.sweep.olderThanDays
      );
    }
    assert.equal(load({ sweep: { dir: '  ' } }).sweep.dir, DEFAULT_CONFIG.sweep.dir);
    assert.equal(load({ sweep: { flatten: 'yes' } }).sweep.flatten, DEFAULT_CONFIG.sweep.flatten);
  });
});

describe('loadConfig groom', () => {
  test('groom section normalizes fields, falls back on bad values', () => {
    assert.deepEqual(load({}).groom, DEFAULT_CONFIG.groom);
    assert.deepEqual(load({ groom: 'junk' }).groom, DEFAULT_CONFIG.groom);
    const cfg = load({ groom: { checkout: 'dev', clean: 'all', sweep: true } });
    assert.equal(cfg.groom.checkout, 'dev');
    assert.equal(cfg.groom.clean, 'all');
    assert.equal(cfg.groom.sweep, true);
    // explicit off stays off
    assert.equal(load({ groom: { checkout: false } }).groom.checkout, false);
    assert.equal(load({ groom: { clean: false } }).groom.clean, false);
    // only 'local' | 'all' | false count; anything else falls back
    for (const bad of ['deep', 42, true, null]) {
      assert.equal(load({ groom: { clean: bad } }).groom.clean, DEFAULT_CONFIG.groom.clean);
    }
    // checkout keeps false or a non-blank string; blank/non-string → default
    for (const bad of ['', '  ', 42, true]) {
      assert.equal(
        load({ groom: { checkout: bad } }).groom.checkout,
        DEFAULT_CONFIG.groom.checkout
      );
    }
    // sweep: only a boolean counts
    assert.equal(load({ groom: { sweep: 'yes' } }).groom.sweep, DEFAULT_CONFIG.groom.sweep);
  });
});

describe('loadConfig linked worktree', () => {
  /** Real git repo + linked worktree — git can't be faked for
   *  --git-common-dir, so the fixture uses the real thing. */
  function repoWithWorktree(): { main: string; wt: string } {
    // realpath — git reports the real path for --git-common-dir; on
    // symlinked tmpdirs (macOS /var→/private/var) assertions must match
    const main = realpathSync(tmpDir('bro-main-'));
    testGit(['init', '-q', main]);
    testGit([
      '-C',
      main,
      '-c',
      'user.email=t@t',
      '-c',
      'user.name=t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    ]);
    const wt = tmpDir('bro-wt-');
    testGit(['-C', main, 'worktree', 'add', '-qf', '--detach', wt]);
    return { main, wt };
  }

  test('linked worktree inherits the main checkout config', () => {
    const { main, wt } = repoWithWorktree();
    writeFileSync(
      join(main, 'bro.config.json'),
      JSON.stringify({ act: { ignoreChecks: ['kilo'] }, personality: 'mentor' })
    );
    const cfg = loadConfig(wt);
    assert.equal(cfg.personality, 'mentor');
    assert.deepEqual(cfg.act.ignoreChecks, [
      { name: 'kilo', consecutiveFailures: 3, threadWindowDays: 7 },
    ]);
  });

  test('worktree-local config wins over the main checkout', () => {
    const { main, wt } = repoWithWorktree();
    writeFileSync(join(main, 'bro.config.json'), JSON.stringify({ personality: 'mentor' }));
    writeFileSync(join(wt, 'bro.config.json'), JSON.stringify({ personality: 'terse' }));
    assert.equal(loadConfig(wt).personality, 'terse');
  });

  test('broken worktree config falls back to the main checkout', () => {
    const { main, wt } = repoWithWorktree();
    writeFileSync(join(main, 'bro.config.json'), JSON.stringify({ personality: 'mentor' }));
    writeFileSync(join(wt, 'bro.config.json'), '{oops');
    assert.equal(loadConfig(wt).personality, 'mentor');
  });

  test('broken config everywhere still lands on jsonl-only', () => {
    const { main, wt } = repoWithWorktree();
    writeFileSync(join(wt, 'bro.config.json'), '{oops');
    writeFileSync(join(main, 'bro.config.json'), '{oops too');
    assert.deepEqual(loadConfig(wt).stores, ['jsonl']);
  });

  test('relative plugin spec anchors at the config dir', () => {
    const { main, wt } = repoWithWorktree();
    writeFileSync(join(main, 'bro.config.json'), JSON.stringify({ plugins: ['./my-plugin.ts'] }));
    assert.deepEqual(loadConfig(wt).plugins, [join(main, 'my-plugin.ts')]);
  });

  test('a relative plugin spec escaping its config dir is dropped', () => {
    const { main, wt } = repoWithWorktree();
    writeFileSync(
      join(main, 'bro.config.json'),
      JSON.stringify({ plugins: ['../escape.ts', './ok.ts'] })
    );
    assert.deepEqual(loadConfig(wt).plugins, [join(main, 'ok.ts')]);
  });

  test('worktree of a --separate-git-dir repo inherits the main config', () => {
    // the git dir lives outside the checkout — --git-common-dir can't
    // find the main worktree, worktree list can
    const holder = realpathSync(tmpDir('bro-sep-'));
    const gitdir = join(holder, 'gitdir');
    const main = join(holder, 'checkout');
    testGit(['init', '-q', '--separate-git-dir', gitdir, main]);
    testGit([
      '-C',
      main,
      '-c',
      'user.email=t@t',
      '-c',
      'user.name=t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    ]);
    writeFileSync(join(main, 'bro.config.json'), JSON.stringify({ personality: 'mentor' }));
    const wt = realpathSync(tmpDir('bro-wt-'));
    testGit(['-C', main, 'worktree', 'add', '-qf', '--detach', wt]);
    assert.equal(loadConfig(wt).personality, 'mentor');
  });

  test('worktree of a bare repo inherits nothing', () => {
    const main = tmpDir('bro-main-');
    testGit(['init', '-q', main]);
    testGit([
      '-C',
      main,
      '-c',
      'user.email=t@t',
      '-c',
      'user.name=t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    ]);
    const holder = tmpDir('bro-bare-');
    const bare = join(holder, 'repo.git');
    testGit(['clone', '-q', '--bare', main, bare]);
    // a config sitting next to the bare repo (the wrong fallback target)
    // must NOT leak into a worktree of it
    writeFileSync(join(holder, 'bro.config.json'), JSON.stringify({ personality: 'sarcastic' }));
    const wt = tmpDir('bro-wt-');
    testGit(['-C', bare, 'worktree', 'add', '-qf', '--detach', wt]);
    assert.equal(loadConfig(wt).personality, DEFAULT_CONFIG.personality);
  });
});

describe('config layers (spec bro-9vmx)', () => {
  const project = (dir: string, raw: unknown): void => {
    writeFileSync(join(dir, 'bro.config.json'), JSON.stringify(raw));
  };
  const local = (dir: string, raw: unknown): void => {
    writeFileSync(join(dir, 'bro.config.local.json'), JSON.stringify(raw));
  };

  test('local beats project beats global, per key', () => {
    const undo = withGlobalConfig({ personality: 'sarcastic', act: { maxRounds: 9 } });
    try {
      const dir = tmpDir('bro-config-');
      project(dir, { personality: 'mentor' });
      local(dir, { act: { maxRounds: 1 } });
      const cfg = loadConfig(dir);
      assert.equal(cfg.personality, 'mentor'); // project wins over global
      assert.equal(cfg.act.maxRounds, 1); // local wins over global
    } finally {
      undo();
    }
  });

  test('objects deep-merge — a layer fills only the keys it sets', () => {
    const undo = withGlobalConfig({ act: { ignoreChecks: ['kilo'], docsMaxRounds: 5 } });
    try {
      const dir = tmpDir('bro-config-');
      project(dir, { act: { docsPaths: ['*.mdx'] } });
      const cfg = loadConfig(dir);
      assert.equal(cfg.act.ignoreChecks[0]!.name, 'kilo');
      assert.equal(cfg.act.docsMaxRounds, 5);
      assert.deepEqual(cfg.act.docsPaths, ['*.mdx']);
    } finally {
      undo();
    }
  });

  test('arrays replace, never concat', () => {
    const undo = withGlobalConfig({ debt: { sources: ['review-threads', 'stale-prs'] } });
    try {
      const dir = tmpDir('bro-config-');
      local(dir, { debt: { sources: ['review-threads'] } });
      assert.deepEqual(loadConfig(dir).debt.sources, ['review-threads']);
    } finally {
      undo();
    }
  });

  test('global layer alone loads — no project file needed', () => {
    const undo = withGlobalConfig({ personality: 'sarcastic', stores: ['jsonl'] });
    try {
      const dir = tmpDir('bro-config-');
      const cfg = loadConfig(dir);
      assert.equal(cfg.personality, 'sarcastic');
      assert.deepEqual(cfg.stores, ['jsonl']);
    } finally {
      undo();
    }
  });

  test('fleet.providerCaps is global-only — repo layers cannot raise the machine-wide cap', () => {
    const undo = withGlobalConfig({ fleet: { providerCaps: { devin: 3 } } });
    try {
      const dir = tmpDir('bro-config-');
      project(dir, { fleet: { providerCaps: { devin: 99 } } });
      local(dir, { fleet: { providerCaps: { claude: 9 } } });
      const errs: string[] = [];
      const orig = console.error;
      console.error = (m: unknown) => errs.push(String(m));
      try {
        const cfg = loadConfig(dir);
        assert.equal(cfg.fleet.providerCaps.devin, 3); // global wins, not the merged 99
        assert.equal(cfg.fleet.providerCaps.claude, undefined); // local-only key dropped
      } finally {
        console.error = orig;
      }
      assert.match(errs.join('\n'), /providerCaps is global-only/);
    } finally {
      undo();
    }
  });

  test('fleet.providerCaps with no global entry reads empty even when a repo layer sets it', () => {
    const dir = tmpDir('bro-config-');
    project(dir, { fleet: { providerCaps: { devin: 5 } } });
    const orig = console.error;
    const errs: string[] = [];
    console.error = (m: unknown) => errs.push(String(m));
    try {
      assert.deepEqual(loadConfig(dir).fleet.providerCaps, {});
    } finally {
      console.error = orig;
    }
    assert.match(errs.join('\n'), /providerCaps is global-only/);
  });

  test('config.ts works as the global file too', () => {
    const undo = withGlobalConfig('export default { personality: "mentor" }', 'config.ts');
    try {
      assert.equal(loadConfig(tmpDir('bro-config-')).personality, 'mentor');
    } finally {
      undo();
    }
  });

  test('loadConfigLayers reports hits ascending precedence', () => {
    const undo = withGlobalConfig({ personality: 'sarcastic' });
    try {
      const dir = tmpDir('bro-config-');
      project(dir, { sdd: { mode: 'gate' } });
      local(dir, { fleet: { maxConcurrent: 1 } });
      const { layers, broken } = loadConfigLayers(dir);
      assert.deepEqual(
        layers.map(l => l.layer),
        ['global', 'project', 'local']
      );
      assert.equal(broken.length, 0);
      assert.ok(layers[1]!.file.endsWith('bro.config.json'));
      assert.ok(layers[2]!.file.endsWith('bro.config.local.json'));
    } finally {
      undo();
    }
  });

  test('a JSONC bro.config.json parses — comments and trailing commas allowed', () => {
    const undo = withGlobalConfig({ personality: 'sarcastic' });
    try {
      const dir = tmpDir('bro-config-');
      writeFileSync(
        join(dir, 'bro.config.json'),
        [
          '{',
          '  // chosen by the team',
          '  "sdd": { "mode": "gate" }, // trailing comma',
          '}',
        ].join('\n')
      );
      const { layers, broken } = loadConfigLayers(dir);
      assert.equal(broken.length, 0);
      const projectLayer = layers.find(l => l.layer === 'project');
      assert.ok(projectLayer);
      assert.equal((projectLayer.raw as Record<string, Record<string, unknown>>).sdd.mode, 'gate');
    } finally {
      undo();
    }
  });

  test('a JSONC comment merely mentioning "__proto__" does not skip the layer', () => {
    const undo = withGlobalConfig({});
    try {
      const dir = tmpDir('bro-config-');
      writeFileSync(
        join(dir, 'bro.config.json'),
        [
          '{',
          '  // do not use "__proto__": as a key here',
          '  "sdd": { "mode": "gate" },',
          '}',
        ].join('\n')
      );
      const { layers, broken } = loadConfigLayers(dir);
      assert.equal(broken.length, 0, 'comment-only proto mention must not break the layer');
      const projectLayer = layers.find(l => l.layer === 'project');
      assert.ok(projectLayer, 'the layer loads');
    } finally {
      undo();
    }
  });

  test('a broken layer contributes nothing but a valid layer still loads', () => {
    const undo = withGlobalConfig({ personality: 'sarcastic' });
    try {
      const dir = tmpDir('bro-config-');
      writeFileSync(join(dir, 'bro.config.local.json'), '{oops');
      const { layers, broken } = loadConfigLayers(dir);
      assert.equal(layers.length, 1);
      assert.equal(broken.length, 1);
      assert.equal(loadConfig(dir).personality, 'sarcastic');
    } finally {
      undo();
    }
  });

  test('every layer broken/absent + a broken file → jsonl-only stores', () => {
    const dir = tmpDir('bro-config-');
    writeFileSync(join(dir, 'bro.config.local.json'), '{oops');
    assert.deepEqual(loadConfig(dir).stores, ['jsonl']);
  });

  test('project-layer plugin spec anchors at the project dir; local at the local dir', () => {
    const dir = tmpDir('bro-config-');
    project(dir, { plugins: ['./project-plug.ts'] });
    local(dir, { plugins: ['./local-plug.ts'] });
    // arrays replace — local wins entirely, anchored at ITS layer dir
    assert.deepEqual(loadConfig(dir).plugins, [join(dir, 'local-plug.ts')]);
  });

  test('linked worktree inherits main-root local layer', () => {
    const main = realpathSync(tmpDir('bro-main-'));
    testGit(['init', '-q', main]);
    testGit([
      '-C',
      main,
      '-c',
      'user.email=t@t',
      '-c',
      'user.name=t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    ]);
    writeFileSync(join(main, 'bro.config.json'), JSON.stringify({ personality: 'terse' }));
    writeFileSync(
      join(main, 'bro.config.local.json'),
      JSON.stringify({ personality: 'sarcastic' })
    );
    const wt = tmpDir('bro-wt-');
    testGit(['-C', main, 'worktree', 'add', '-qf', '--detach', wt]);
    assert.equal(loadConfig(wt).personality, 'sarcastic');
  });

  test('globalConfigDir follows XDG_CONFIG_HOME', () => {
    assert.equal(globalConfigDir(), join(XDG, 'bro'));
  });
});

describe('loadConfig claims (spec bro-izpyk.8)', () => {
  test('absent section → conflicts defaults to warn', () => {
    assert.deepEqual(load().claims, { conflicts: 'warn' });
    assert.deepEqual(load({ personality: 'mentor' }).claims, { conflicts: 'warn' });
  });

  test('block and off parse through', () => {
    assert.equal(load({ claims: { conflicts: 'block' } }).claims.conflicts, 'block');
    assert.equal(load({ claims: { conflicts: 'off' } }).claims.conflicts, 'off');
  });

  test('a bad value downgrades to warn, never upgrades', () => {
    assert.equal(load({ claims: { conflicts: 'veto' } }).claims.conflicts, 'warn');
    assert.equal(load({ claims: { conflicts: 7 } }).claims.conflicts, 'warn');
    assert.equal(load({ claims: 'nope' }).claims.conflicts, 'warn');
  });
});

describe('repoOptedIn', () => {
  test('any bro.config.* or .beads marks the repo, walking up', () => {
    const dir = realpathSync(tmpDir('bro-optin-'));
    const sub = join(dir, 'a', 'b');
    mkdirSync(sub, { recursive: true });
    assert.equal(repoOptedIn(sub), false);
    for (const name of [
      'bro.config.json',
      'bro.config.ts',
      'bro.config.local.json',
      'bro.config.local.ts',
      '.beads',
    ]) {
      const marker = join(dir, name);
      if (name === '.beads') mkdirSync(marker);
      else writeFileSync(marker, '{}');
      assert.equal(repoOptedIn(sub), true, name);
      rmSync(marker, { recursive: true, force: true });
    }
  });

  test('a global-layer file alone does not opt the repo in', () => {
    const dir = realpathSync(tmpDir('bro-optin-'));
    writeFileSync(join(dir, 'config.json'), '{}'); // global-layer name in a project dir
    assert.equal(repoOptedIn(dir), false);
  });
});

describe('fleet.routing model pin (bro-1lvvx)', () => {
  const PROVIDER = { type: 'acp', command: 'x', model: 'pinned-model' };
  const UNPINNED_PROVIDER = { type: 'acp', command: 'x' };

  test('a chain entry with provider but no model and no provider model is dropped', () => {
    const cfg = load({
      providers: { x: UNPINNED_PROVIDER },
      fleet: { routing: { minimax: { chain: [{ provider: 'x' }] } } },
    });
    assert.equal(cfg.fleet.routing.minimax, undefined);
  });

  test('an inline model pin keeps the entry', () => {
    const cfg = load({
      providers: { x: UNPINNED_PROVIDER },
      fleet: { routing: { minimax: { chain: [{ provider: 'x', model: 'm1' }] } } },
    });
    assert.equal(cfg.fleet.routing.minimax?.chain.length, 1);
  });

  test('the provider entry model satisfies the pin', () => {
    const cfg = load({
      providers: { x: PROVIDER },
      fleet: { routing: { minimax: { chain: [{ provider: 'x' }] } } },
    });
    assert.equal(cfg.fleet.routing.minimax?.chain.length, 1);
  });

  test('a mixed chain drops only the unpinned entries', () => {
    const cfg = load({
      providers: { x: PROVIDER, y: UNPINNED_PROVIDER },
      fleet: {
        routing: {
          minimax: { chain: [{ provider: 'y' }, { provider: 'x' }, { provider: 'y', model: 'm' }] },
        },
      },
    });
    assert.equal(cfg.fleet.routing.minimax?.chain.length, 2);
    assert.deepEqual(
      cfg.fleet.routing.minimax?.chain.map(e => e.provider),
      ['x', 'y']
    );
  });
});

describe('ask section', () => {
  const cli = { role: 'search', transport: 'cli', command: ['cat'] };

  for (const [problem, binding, pattern] of [
    ['non-array command', { command: 'echo' }, /ask\.askers\.guide\.command/],
    ['empty command', { command: [] }, /ask\.askers\.guide\.command/],
    ['non-string argument', { command: ['echo', 17, 'data'] }, /ask\.askers\.guide\.command/],
    ['empty argument', { command: ['cat', ''] }, /ask\.askers\.guide\.command/],
    ['blank executable', { command: ['  ', 'argument'] }, /ask\.askers\.guide\.command/],
    ['unknown prompt channel', { promptIn: 'args' }, /ask\.askers\.guide\.promptIn/],
    ['null prompt channel', { promptIn: null }, /ask\.askers\.guide\.promptIn/],
    ['missing argv token', { promptIn: 'argv' }, /ask\.askers\.guide\.command.*\{prompt\}/],
    [
      'embedded token',
      { promptIn: 'argv', command: ['echo', 'p={prompt}'] },
      /command.*\{prompt\}/,
    ],
    ['executable token', { promptIn: 'argv', command: ['{prompt}'] }, /command.*\{prompt\}/],
    ['invalid role', { role: '' }, /ask\.askers\.guide\.role/],
    ['invalid timeout', { timeoutSec: 0 }, /ask\.askers\.guide\.timeoutSec/],
  ] as const) {
    test(`rejects ${problem} with the offending asker and field`, () => {
      assert.throws(() => askSection({ askers: { guide: { ...cli, ...binding } } }), pattern);
    });
  }

  test('rejects an array registry instead of giving its entries numeric identities', () => {
    assert.throws(() => askSection({ askers: [cli] }), /ask\.askers.*object/);
  });

  test('real config loading diagnoses a bad binding and cannot run a filtered argv', () => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (message: unknown) => errors.push(String(message));
    try {
      const config = load({ ask: { askers: { guide: { ...cli, command: ['echo', null, 'p'] } } } });
      assert.match(errors.join('\n'), /ask\.askers\.guide\.command/);
      assert.deepEqual(Object.keys(config.ask.askers), []);
    } finally {
      console.error = original;
    }
  });

  test('the schema validates argv and promptIn and permits HTTP bindings without a command', () => {
    const schema = askSection.jsonSchema;
    assert.ok(schema);
    const check = (binding: unknown) =>
      validateSchemaValue({ askers: { guide: binding } }, schema, 'ask');
    const argv = { ...cli, command: ['echo', ' a b ', '{prompt}'], promptIn: 'argv' };
    assert.deepEqual(
      load({ ask: { askers: { guide: argv } } }).ask.askers.guide.command,
      argv.command
    );
    assert.deepEqual(check(argv), []);
    assert.deepEqual(
      check({ role: 'r', transport: 'mcp', url: 'https://example.org', tool: 'ask' }),
      []
    );
    assert.match(
      JSON.stringify(check({ ...cli, command: ['cat', '  '] })),
      /ask\.askers\.guide\.command/
    );
    assert.match(
      JSON.stringify(check({ ...cli, promptIn: 'invalid' })),
      /ask\.askers\.guide\.promptIn/
    );
  });

  test('defaults apply when the section is absent', () => {
    const cfg = askSection(undefined);
    assert.deepEqual(cfg, {
      concurrency: 4,
      events: { fullAnswers: false },
      askers: Object.create(null),
    });
  });
  test('asker entry parses with defaults; unknown keys dropped', () => {
    const cfg = askSection({
      askers: { g: { role: 'search', transport: 'cli', command: ['glean'], junk: 1 } },
    });
    assert.deepEqual(cfg.askers.g, {
      role: 'search',
      transport: 'cli',
      command: ['glean'],
      promptIn: 'stdin',
      timeoutSec: 60,
      maxAnswerChars: 65536,
    });
  });
  test('role must be a non-empty token; transport survives verbatim', () => {
    assert.throws(() => askSection({ askers: { g: { role: '', transport: 'cli' } } }), /role/);
    assert.equal(
      askSection({ askers: { g: { role: 'r', transport: 'carrier-pigeon' } } }).askers.g.transport,
      'carrier-pigeon'
    );
  });
  test('timeoutSec and maxAnswerChars must be positive integers when present', () => {
    assert.throws(
      () => askSection({ askers: { g: { role: 'r', transport: 'cli', timeoutSec: 0 } } }),
      /timeoutSec/
    );
    assert.throws(
      () => askSection({ askers: { g: { role: 'r', transport: 'cli', maxAnswerChars: -1 } } }),
      /maxAnswerChars/
    );
  });
  test('events.fullAnswers coerces to boolean default false', () => {
    assert.equal(askSection({ events: { fullAnswers: true } }).events.fullAnswers, true);
    assert.equal(askSection({ events: {} }).events.fullAnswers, false);
  });
  test('askers map is null-prototype so __proto__ key remains an own key', () => {
    const raw = JSON.parse(
      '{"askers": {"__proto__": {"role": "special", "transport": "cli", "command": ["true"]}}}'
    );
    const cfg = askSection(raw);
    assert.equal(Object.getPrototypeOf(cfg.askers), null);
    assert.equal(Object.hasOwn(cfg.askers, '__proto__'), true);
    assert.equal(cfg.askers.__proto__.role, 'special');
  });
  test('decoded prototype-like names are enumerable bindings, never inherited defaults', () => {
    const { askers } = askSection(
      decodeConfigText(`{
        "askers": {
          "__proto__": { "role": "one", "transport": "cli" },
          "constructor": { "role": "two", "transport": "cli" },
          "prototype": { "role": "three", "transport": "cli" }
        }
      }`)
    );
    assert.equal(Object.getPrototypeOf(askers), null);
    assert.deepEqual(
      Object.entries(askers).map(([name, entry]) => [name, entry.role]),
      [
        ['__proto__', 'one'],
        ['constructor', 'two'],
        ['prototype', 'three'],
      ]
    );
    assert.equal('role' in askers, false);
    assert.equal('toString' in askers, false);
  });
});
