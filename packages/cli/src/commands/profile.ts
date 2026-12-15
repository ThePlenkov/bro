/**
 * `bro profile` — the composable bro profile (spec: specs/bro-7yv.spec.md).
 *
 *   bro profile            print the composed profile (agent-readable text)
 *   bro profile --json     { personality, behavior, sources }
 *
 * Composition is core default ⊕ config layers in ascending precedence
 * (global → project → local): each layer appends personality/behavior
 * fragments; identical restatements dedupe (exact-match is the only
 * conflict signal in v1). `/bro`
 * tells the agent to run this and operate under what it prints; the
 * skill carries only an abridged fallback for when the CLI is down.
 */
import { EXIT, hasHelpFlag, loadConfigLayers, printUsage } from '@broject/core';
import { CORE_PROFILE, profileSection, type ProfileFragments } from './profile-config.ts';

interface ProfileSource {
  layer: string;
  file: string;
}

export interface ComposedProfile extends ProfileFragments {
  sources: ProfileSource[];
}

/** Merge base ⊕ layers in order: genuinely new fragments append; an
 *  identical restatement dedupes (exact-match is the only conflict
 *  signal in v1 — a rule reworded by a later layer appends; documented
 *  limitation, spec specs/bro-7yv.spec.md). */
export function mergeProfiles(
  base: ProfileFragments,
  layerFragments: ProfileFragments[]
): ProfileFragments {
  const mergeField = (field: 'personality' | 'behavior'): string[] => {
    const out = [...base[field]];
    for (const layer of layerFragments) {
      for (const rule of layer[field]) {
        if (!out.includes(rule)) {
          out.push(rule);
        }
      }
    }
    return out;
  };
  return { personality: mergeField('personality'), behavior: mergeField('behavior') };
}

/** Load every config layer's `profile` section — a malformed fragment
 *  fails loudly with the layer and file named, never a silent skip. */
export function composeProfile(dir: string): ComposedProfile {
  const { layers } = loadConfigLayers(dir);
  const fragments: ProfileFragments[] = [];
  const sources: ProfileSource[] = [];
  for (const hit of layers) {
    const raw = (hit.raw as Record<string, unknown>).profile;
    if (raw === undefined) continue;
    try {
      fragments.push(profileSection(raw));
    } catch (err) {
      throw new Error(`${(err as Error).message} (layer: ${hit.layer}, file: ${hit.file})`, {
        cause: err,
      });
    }
    sources.push({ layer: hit.layer, file: hit.file });
  }
  return { ...mergeProfiles(CORE_PROFILE, fragments), sources };
}

/** Render the profile as agent-readable markdown. */
export function renderProfileText(p: ComposedProfile): string {
  const section = (title: string, rules: string[]): string[] =>
    rules.length === 0 ? [] : [`## ${title}`, ...rules.map(rule => `- ${rule}`), ''];
  return [
    '# bro profile',
    '',
    ...section('Personality', p.personality),
    ...section('Behavior', p.behavior),
    ...p.sources.map(source => `<!-- source: ${source.layer} · ${source.file} -->`),
  ].join('\n');
}

export interface ProfileArgs {
  json: boolean;
}

/** `bro profile [--json]` — strict: an unknown flag is a typo, not an
 *  option. */
export function profileArgs(argv: string[]): ProfileArgs {
  if (hasHelpFlag(argv)) {
    printUsage('bro profile [--json]', EXIT.usage);
  }
  for (const arg of argv) {
    if (arg !== '--json') {
      throw new Error(`bro profile: unknown flag ${arg} — expected --json`);
    }
  }
  return { json: argv.includes('--json') };
}

export function runProfileCommand(argv: string[]): void {
  const args = profileArgs(argv);
  const profile = composeProfile(process.cwd());
  if (args.json) {
    console.log(JSON.stringify(profile, null, 2));
  } else {
    console.log(renderProfileText(profile));
  }
}
