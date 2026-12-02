// Agent-terminal scenes: a scene is data — a script of typed commands,
// streamed output, agent turns, and pauses. The player (timeline.ts) owns
// pacing; a scene owns only what is said and shown.
//
// Granularity rule: one scene shows ONE feature in under 10 seconds, then
// loops. A mechanism with several features is a group of scenes, never one
// long play — the `say` lines (the › voice) explain what the mechanism did.
//
// Honesty rule: every `cmd` and `out` line must come from a real CLI run —
// the scene's capture file (site/captures/{capture}.txt) is the evidence, and
// scripts/site-agent-terminal.test.ts checks each line against it. An `out` line
// ending in "…" is a trimmed prefix of a real line; a bare "…" elides lines.
// `turn` and `say` are the dramatization — framing, never tool output.

export type Persona = 'orchestrator' | 'worker' | 'host';
export type Tone = 'plain' | 'ok' | 'bad' | 'warn' | 'dim';

export type Step =
  | { kind: 'turn'; persona: Persona; text: string }
  | { kind: 'say'; text: string }
  | { kind: 'cmd'; text: string }
  | { kind: 'out'; text: string; tone: Tone }
  | { kind: 'pause'; ms: number };

export type StepKind = Step['kind'];

export interface SourceLink {
  label: string;
  href: string;
}

export interface AgentScene {
  /** unique across the gallery — the deep link is #case-{id} */
  id: string;
  /** the capture file under site/captures/ this scene replays */
  capture: string;
  /** the case's name in the gallery sidebar */
  label: string;
  /** one line under the label — what the case shows */
  blurb: string;
  title: string;
  cwd: string;
  /** one-line provenance shown under the terminal */
  source: string;
  links: SourceLink[];
  steps: Step[];
}

/** A sidebar group: one mechanism, its features as separate scenes. */
export interface CaseGroup {
  id: string;
  label: string;
  scenes: AgentScene[];
}

export const personas = new Map<Persona, { label: string; glyph: string }>([
  ['orchestrator', { label: 'orchestrator', glyph: '◆' }],
  ['worker', { label: 'worker', glyph: '▲' }],
  ['host', { label: 'agent host', glyph: '◇' }],
]);

/** The personas a scene actually casts, in first-appearance order. */
export const castOf = (scene: AgentScene): Persona[] => [
  ...new Set(scene.steps.flatMap(s => (s.kind === 'turn' ? [s.persona] : []))),
];

export const turn = (persona: Persona, text: string): Step => ({ kind: 'turn', persona, text });
export const say = (text: string): Step => ({ kind: 'say', text });
export const cmd = (text: string): Step => ({ kind: 'cmd', text });
export const pause = (ms: number): Step => ({ kind: 'pause', ms });

/** One `out` step per line of a (possibly multi-line) block. */
export const out = (block: string, tone: Tone = 'plain'): Step[] =>
  block.split('\n').map(text => ({ kind: 'out', text, tone }));

export const ELLIPSIS = '…';

/** A source link into ThePlenkov/bro main (a file, or a tree). */
export const repoLink = (
  path: string,
  label: string,
  kind: 'blob' | 'tree' = 'blob'
): SourceLink => ({
  label,
  href: `https://github.com/ThePlenkov/bro/${kind}/main/${path}`,
});

/** A link to a ThePlenkov/bro pull request, labelled as a link. */
export const prLink = (n: number): SourceLink => ({
  label: `#${n}`,
  href: `https://github.com/ThePlenkov/bro/pull/${n}`,
});
