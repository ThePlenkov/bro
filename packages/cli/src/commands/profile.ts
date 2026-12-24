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
  /** Malformed config files the composition skipped — surfaced, never
   *  silent: a user whose bro.config.local.json is broken must SEE that
   *  their rules did not apply (codeant on #1824). */
  broken: string[];
}

/** Merge base ⊕ layers in order: genuinely new fragments append; an
 *  identical restatement moves to the latest position (delete/reinsert)
 *  so the winning layer's precedence is visible in the rendered order.
 *  Exact-match is the only conflict signal in v1 — a rule reworded by a
 *  later layer appends; documented limitation (spec specs/bro-7yv.spec.md). */
export function mergeProfiles(
  base: ProfileFragments,
  layerFragments: ProfileFragments[]
): ProfileFragments {
  const mergeList = (baseList: string[], layers: string[][]): string[] => {
    const out = [...baseList];
    for (const layerList of layers) {
      for (const rule of layerList) {
        const at = out.indexOf(rule);
        if (at !== -1) {
          out.splice(at, 1);
        }
        out.push(rule);
      }
    }
    return out;
  };
  return {
    personality: mergeList(
      base.personality,
      layerFragments.map(l => l.personality)
    ),
    behavior: mergeList(
      base.behavior,
      layerFragments.map(l => l.behavior)
    ),
  };
}

/** Load every config layer's `profile` section — a malformed fragment
 *  fails loudly with the layer and file named, never a silent skip. */
export function composeProfile(dir: string): ComposedProfile {
  const { layers, broken } = loadConfigLayers(dir);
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
  return { ...mergeProfiles(CORE_PROFILE, fragments), sources, broken };
}

/** Render the profile as agent-readable markdown. */
export function renderProfileText(p: ComposedProfile): string {
  const warnings = p.broken.map(
    file => `> ⚠ skipped malformed config file: ${file} — its rules do NOT apply`
  );
  const section = (title: string, rules: string[]): string[] =>
    rules.length === 0 ? [] : [`## ${title}`, ...rules.map(rule => `- ${rule}`), ''];
  return [
    '# bro profile',
    '',
    ...warnings,
    ...(warnings.length > 0 ? [''] : []),
    ...section('Personality', p.personality),
    ...section('Behavior', p.behavior),
    ...p.sources.map(source => `<!-- source: ${source.layer} · ${source.file} -->`),
  ].join('\n');
}

export interface ProfileArgs {
  json: boolean;
}

/** `bro profile [--json]` — the stream+code contract (spec bro-1znlu):
 *  explicit help exits 0 so its text lands on stdout; an unknown flag is
 *  a usage error (exit 2, stderr) — a typo must not look like a flag. */
const PROFILE_USAGE = 'usage: bro profile [--json]';

export function profileArgs(argv: string[]): ProfileArgs {
  if (hasHelpFlag(argv)) {
    printUsage(PROFILE_USAGE, 0);
  }
  for (const arg of argv) {
    if (arg !== '--json') {
      printUsage(`${PROFILE_USAGE} — unknown flag ${arg}`, EXIT.usage);
    }
  }
  return { json: argv.includes('--json') };
}

export function runProfileCommand(
  argv: string[],
  write: (text: string) => void = console.log,
  cwd: string = process.cwd()
): void {
  const args = profileArgs(argv);
  const profile = composeProfile(cwd);
  write(args.json ? JSON.stringify(profile, null, 2) : renderProfileText(profile));
}
