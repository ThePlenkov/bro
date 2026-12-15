import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { CORE_PROFILE, type ProfileFragments } from './profile-config.ts';
import { composeProfile, mergeProfiles, profileArgs, renderProfileText } from './profile.ts';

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
});

describe('composeProfile', () => {
  const dirs: string[] = [];
  const tmp = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-profile-'));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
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
    });
    assert.match(text, /# bro profile/);
    assert.match(text, /## Personality/);
    assert.match(text, /## Behavior/);
    assert.match(text, /- one/);
    assert.match(text, /- rule/);
    assert.match(text, /project.*bro\.config\.json/);
  });
});
