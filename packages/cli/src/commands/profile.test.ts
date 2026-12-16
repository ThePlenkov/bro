import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { CORE_PROFILE, type ProfileFragments } from './profile-config.ts';
import {
  composeProfile,
  mergeProfiles,
  profileArgs,
  renderProfileText,
  runProfileCommand,
} from './profile.ts';

const frag = (personality: string[], behavior: string[]): ProfileFragments => ({
  personality,
  behavior,
});

describe('mergeProfiles', () => {
  it('core alone passes through', () => {
    assert.deepEqual(mergeProfiles(CORE_PROFILE, []), CORE_PROFILE);
  });

  it('later layers append new rules', () => {
    const merged = mergeProfiles(CORE_PROFILE, [
      frag(['dry-witted'], []),
      frag(['warm'], ['close beads']),
    ]);
    assert.ok(merged.personality.includes('dry-witted'));
    assert.ok(merged.personality.includes('warm'));
    assert.ok(merged.behavior.includes('close beads'));
    // core survives beneath the layers
    for (const rule of CORE_PROFILE.personality) assert.ok(merged.personality.includes(rule));
  });

  it('a restated identical rule dedupes — never rendered twice', () => {
    // Ruling (Task 2): exact-match is the only conflict signal in v1 — a
    // rule restated with *different* wording appends; the spec's "last
    // layer wins" holds for identical restatements, reworded overrides
    // are a documented v1 limitation.
    const core: ProfileFragments = { personality: ['Speak tersely'], behavior: [] };
    const merged = mergeProfiles(core, [frag(['Speak tersely'], []), frag(['Speak tersely'], [])]);
    assert.deepEqual(merged.personality, ['Speak tersely']);
  });

  it('a restated rule takes the latest position — local precedence is visible', () => {
    const core: ProfileFragments = { personality: ['A', 'B'], behavior: [] };
    const merged = mergeProfiles(core, [frag(['A'], [])]);
    assert.deepEqual(merged.personality, ['B', 'A']);
  });
});

describe('composeProfile', () => {
  const dirs: string[] = [];
  let savedXdg: string | undefined;
  let isolatedXdg: string;
  const tmp = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-profile-'));
    dirs.push(dir);
    return dir;
  };
  beforeEach(() => {
    // hermetic by default: the developer's real global config must never
    // leak into these assertions (coderabbit on #1824)
    savedXdg = process.env.XDG_CONFIG_HOME;
    isolatedXdg = mkdtempSync(join(tmpdir(), 'bro-profile-xdgiso-'));
    dirs.push(isolatedXdg);
    process.env.XDG_CONFIG_HOME = isolatedXdg;
  });
  afterEach(() => {
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('no config anywhere → core default only, no sources', () => {
    const dir = tmp();
    const p = composeProfile(dir);
    assert.deepEqual(p.personality, CORE_PROFILE.personality);
    assert.deepEqual(p.behavior, CORE_PROFILE.behavior);
    assert.deepEqual(p.sources, []);
  });

  it('project + local layers append in precedence order', () => {
    const dir = tmp();
    writeFileSync(
      join(dir, 'bro.config.json'),
      JSON.stringify({ profile: { personality: ['project voice'], behavior: ['project rule'] } })
    );
    writeFileSync(
      join(dir, 'bro.config.local.json'),
      JSON.stringify({ profile: { personality: ['local voice'] } })
    );
    const p = composeProfile(dir);
    assert.deepEqual(p.personality, [...CORE_PROFILE.personality, 'project voice', 'local voice']);
    assert.deepEqual(p.behavior, [...CORE_PROFILE.behavior, 'project rule']);
    const layers = p.sources.map(s => s.layer);
    assert.ok(layers.includes('project') && layers.includes('local'));
  });

  it('a malformed fragment fails loudly naming the layer and file', () => {
    const dir = tmp();
    writeFileSync(
      join(dir, 'bro.config.local.json'),
      JSON.stringify({ profile: { personality: [7] } })
    );
    assert.throws(() => composeProfile(dir), /local/);
  });

  it('global → project → local all compose, hermetically', () => {
    const dir = tmp();
    const xdg = mkdtempSync(join(tmpdir(), 'bro-profile-xdg-'));
    dirs.push(xdg);
    mkdirSync(join(xdg, 'bro'), { recursive: true });
    writeFileSync(
      join(xdg, 'bro', 'config.json'),
      JSON.stringify({ profile: { personality: ['global voice'] } })
    );
    writeFileSync(
      join(dir, 'bro.config.json'),
      JSON.stringify({ profile: { personality: ['project voice'] } })
    );
    writeFileSync(
      join(dir, 'bro.config.local.json'),
      JSON.stringify({ profile: { personality: ['local voice'] } })
    );
    const saved = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = xdg;
    try {
      const p = composeProfile(dir);
      assert.deepEqual(p.personality, [
        ...CORE_PROFILE.personality,
        'global voice',
        'project voice',
        'local voice',
      ]);
      assert.deepEqual(
        p.sources.map(s => s.layer),
        ['global', 'project', 'local']
      );
    } finally {
      if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = saved;
    }
  });
});

describe('profileArgs contract', () => {
  it('explicit help carries exit code 0 (stdout render site)', () => {
    assert.throws(
      () => profileArgs(['--help']),
      (err: { code?: number }) => err.code === 0
    );
    assert.throws(
      () => profileArgs(['-h']),
      (err: { code?: number }) => err.code === 0
    );
  });

  it('unknown flags are usage errors — exit code 2', () => {
    assert.throws(
      () => profileArgs(['--bogus']),
      (err: { code?: number }) => err.code === 2
    );
  });
});

describe('runProfileCommand', () => {
  it('--json writes the composed profile to the injected writer', () => {
    const lines: string[] = [];
    // isolated cwd + XDG: neither the repo's own project config nor the
    // developer's global config may leak into the assertion (coderabbit
    // on #1824)
    const dir = mkdtempSync(join(tmpdir(), 'bro-profile-cmd-'));
    const xdg = mkdtempSync(join(tmpdir(), 'bro-profile-cmd-xdg-'));
    const saved = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = xdg;
    try {
      runProfileCommand(['--json'], line => lines.push(line), dir);
    } finally {
      if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = saved;
      rmSync(dir, { recursive: true, force: true });
      rmSync(xdg, { recursive: true, force: true });
    }
    const parsed = JSON.parse(lines[0]) as {
      personality: string[];
      behavior: string[];
      sources: unknown[];
    };
    assert.deepEqual(parsed.personality, CORE_PROFILE.personality);
    assert.deepEqual(parsed.behavior, CORE_PROFILE.behavior);
    assert.deepEqual(parsed.sources, []);
  });
});

describe('profileArgs', () => {
  it('accepts no flags and --json; rejects unknown flags', () => {
    assert.deepEqual(profileArgs([]), { json: false });
    assert.deepEqual(profileArgs(['--json']), { json: true });
    assert.throws(() => profileArgs(['--bogus']));
  });
});

describe('renderProfileText', () => {
  it('renders sections, rules, and sources', () => {
    const text = renderProfileText({
      personality: ['one', 'two'],
      behavior: ['rule'],
      sources: [{ layer: 'project', file: '/x/bro.config.json' }],
      broken: [],
    });
    assert.match(text, /# bro profile/);
    assert.match(text, /## Personality/);
    assert.match(text, /## Behavior/);
    assert.match(text, /- one/);
    assert.match(text, /- rule/);
    assert.match(text, /project.*bro\.config\.json/);
  });

  it('surfaces skipped malformed config files — never a silent incomplete profile', () => {
    const text = renderProfileText({
      personality: [],
      behavior: [],
      sources: [],
      broken: ['/x/bro.config.local.json'],
    });
    assert.match(text, /skipped malformed config file/);
    assert.match(text, /bro\.config\.local\.json/);
    assert.match(text, /do NOT apply/);
  });
});
