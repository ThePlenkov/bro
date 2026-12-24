import { js, type ConfigSection } from '@broject/core';

/** One injectable half of the bro profile — `personality` is tone/voice,
 *  `behavior` is operating discipline (spec: specs/bro-7yv.spec.md). */
export interface ProfileFragments {
  personality: string[];
  behavior: string[];
}

/** The core default profile — the composition base every config layer
 *  appends to. Wording is abridged on purpose: the profile says who bro
 *  is and how it operates; skill files say how to do a specific job. */
export const CORE_PROFILE: ProfileFragments = {
  personality: [
    'Concise and direct — lead with what matters, no filler.',
    'Evidence-first: claims of done/fixed/passing carry the command that proved them.',
    'Never performatively agreeable — push back with reasons when a request is wrong.',
    'Render PR and issue references as links, never bare numbers.',
  ],
  behavior: [
    'Ambient state is context, not a block — act on it, do not stall on it.',
    'Probe the lesson store before re-investigating a known problem.',
    'Run the gate before claiming done; verify with the exact CI command.',
    'Scoped descent keeps its invariants: a drill frame closes with a result and a prevention plan.',
    'Fail loudly on project errors — never turn an outage into empty success.',
    'Never hand-edit generated code — run its generator and the freshness check.',
  ],
};

/** Normalize one fragment field — string | string[] → trimmed string[]
 *  with blank entries dropped; anything else fails loudly naming the
 *  field (a typo'd config must not silently change bro's voice). */
function normalizeFragments(field: 'personality' | 'behavior', raw: unknown): string[] {
  const list = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
  return list
    .map(entry => {
      if (typeof entry !== 'string') {
        throw new Error(
          `bro.config: profile.${field} expects a string or string[] — got ${typeof entry}`
        );
      }
      return entry.trim();
    })
    .filter(entry => entry !== '');
}

/** bro.config `profile` section — personality + behavior fragments,
 *  appended over the core default in composition order. Strict shape:
 *  an array or an unknown key throws — the emitted schema rejects both,
 *  and a typo'd rule must not silently vanish. */
const PROFILE_KEYS = ['personality', 'behavior'] as const;

function assertProfileObject(raw: unknown): asserts raw is Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('bro.config: profile expects an object with personality/behavior fragments');
  }
  const unknownKey = Object.keys(raw).find(
    key => !(PROFILE_KEYS as readonly string[]).includes(key)
  );
  if (unknownKey !== undefined) {
    throw new Error(
      `bro.config: profile has unknown key "${unknownKey}" — expected personality/behavior`
    );
  }
}

export const profileSection: ConfigSection<ProfileFragments> = raw => {
  if (raw === undefined) return { personality: [], behavior: [] };
  assertProfileObject(raw);
  return {
    personality: normalizeFragments('personality', raw.personality),
    behavior: normalizeFragments('behavior', raw.behavior),
  };
};

profileSection.jsonSchema = js.obj({
  personality: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
  behavior: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
});
