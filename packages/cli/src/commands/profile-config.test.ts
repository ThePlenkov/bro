import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CORE_PROFILE, profileSection, type ProfileFragments } from './profile-config.ts';

const EMPTY: ProfileFragments = { personality: [], behavior: [] };

describe('profileSection', () => {
  it('undefined → empty fragments', () => {
    assert.deepEqual(profileSection(undefined), EMPTY);
  });

  it('a bare string becomes a single-element list', () => {
    assert.deepEqual(profileSection({ personality: 'terse' }), {
      personality: ['terse'],
      behavior: [],
    });
    assert.deepEqual(profileSection({ behavior: 'fail loudly' }), {
      personality: [],
      behavior: ['fail loudly'],
    });
  });

  it('string lists pass through trimmed', () => {
    assert.deepEqual(profileSection({ personality: ['a', ' b '] }).personality, ['a', 'b']);
  });

  it('empty and whitespace-only entries are dropped', () => {
    assert.deepEqual(profileSection({ personality: ['', '  ', 'x'] }), {
      personality: ['x'],
      behavior: [],
    });
    assert.deepEqual(profileSection({ behavior: [] }), EMPTY);
  });

  it('non-string values throw naming the field', () => {
    assert.throws(() => profileSection({ personality: 42 }), /personality/);
    assert.throws(() => profileSection({ personality: { a: 1 } }), /personality/);
    assert.throws(() => profileSection({ behavior: ['a', 5] }), /behavior/);
    assert.throws(() => profileSection('junk'), /profile/);
  });

  it('an array section is rejected — fragments live under personality/behavior', () => {
    assert.throws(() => profileSection(['x']), /profile/);
  });

  it('unknown keys are rejected — a typo must not silently vanish', () => {
    assert.throws(() => profileSection({ behaviour: 'x' }), /behaviour/);
  });

  it('jsonSchema accepts the documented shapes', () => {
    const schema = profileSection.jsonSchema;
    assert.ok(schema);
    assert.deepEqual((schema as Record<string, unknown>).properties, {
      personality: {
        oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
      },
      behavior: {
        oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
      },
    });
  });
});

describe('CORE_PROFILE', () => {
  it('carries both sections with real wording', () => {
    assert.ok(CORE_PROFILE.personality.length > 0);
    assert.ok(CORE_PROFILE.behavior.length > 0);
    for (const rule of CORE_PROFILE.personality) assert.equal(typeof rule, 'string');
    for (const rule of CORE_PROFILE.behavior) assert.equal(typeof rule, 'string');
  });
});
