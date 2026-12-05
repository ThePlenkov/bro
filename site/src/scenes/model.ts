// Agent-terminal scenes: a scene is data — a script of what the user types,
// what the agent thinks and says, what the hooks did, and the tool calls it
// ran. The player (timeline.ts) owns pacing; a scene owns only what is said
// and shown.
//
// First person: the visitor is the user. A scene opens with the user typing
// into the prompt — visibly, character by character — and everything after
// is the system reacting: hooks firing, the agent thinking, tool calls and
// their output, the agent's reply.
//
// Granularity rule: one scene shows ONE feature in under 10 seconds, then
// loops. A mechanism with several features is a group of scenes, never one
// long play.
//
// Honesty rule: every `cmd` and `out` line must come from a real CLI run —
// the scene's capture file (site/captures/{capture}.txt) is the evidence, and
// scripts/site-agent-terminal.test.ts checks each line against it. An `out` line
// ending in "…" is a trimmed prefix of a real line; a bare "…" elides lines.
// `user`, `think`, `hook` and `agent` are the dramatization — framing, never
// tool output. A `hook` line is a trace annotation of what bro's hook code
// does; when the hook's own output matters, the scene replays the hook as a
// `cmd` from the capture.

export type Tone = 'plain' | 'ok' | 'bad' | 'warn' | 'dim';

export type Step =
  | { kind: 'user'; text: string }
  | { kind: 'think'; text: string }
  | { kind: 'hook'; event: string; text: string }
  | { kind: 'agent'; text: string }
  | { kind: 'cmd'; text: string }
  | { kind: 'out'; text: string; tone: Tone }
  | { kind: 'pause'; ms: number };

export type StepKind = Step['kind'];

/**
 * Which steps claim to be real. `captured` lines are checked against the
 * capture; `dramatized` lines are framing by design; `timing` shows nothing.
 * A Record, so a new step kind cannot ship without being classified.
 */
export type Provenance = 'captured' | 'dramatized' | 'timing';
export const provenance: Record<StepKind, Provenance> = {
  user: 'dramatized',
  think: 'dramatized',
  hook: 'dramatized',
  agent: 'dramatized',
  cmd: 'captured',
  out: 'captured',
  pause: 'timing',
};

/** The visual taxonomy: each block kind has its own colour, chip and tint. */
export type BlockKind = 'user' | 'thinking' | 'hook' | 'agent' | 'tool';

export const blockOf: Record<StepKind, BlockKind | null> = {
  user: 'user',
  think: 'thinking',
  hook: 'hook',
  agent: 'agent',
  cmd: 'tool',
  out: 'tool',
  pause: null,
};

export const blockLabels = new Map<BlockKind, { label: string; glyph: string }>([
  ['user', { label: 'you', glyph: '❯' }],
  ['thinking', { label: 'thinking', glyph: '∴' }],
  ['hook', { label: 'hook', glyph: '⚙' }],
  ['agent', { label: 'agent', glyph: '◆' }],
  ['tool', { label: 'tool', glyph: '$' }],
]);

/** The block kinds a scene actually shows, in first-appearance order. */
export const kindsOf = (scene: AgentScene): BlockKind[] => [
  ...new Set(scene.steps.flatMap(s => blockOf[s.kind] ?? [])),
];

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

/** A sidebar group: one product capability, with its features as scenes. */
export interface CaseGroup {
  id: string;
  label: string;
  blurb: string;
  scenes: AgentScene[];
}

/** What the user types into the prompt — the scene's trigger. */
export const user = (text: string): Step => ({ kind: 'user', text });
/** The agent's reasoning, shown before it acts. */
export const think = (text: string): Step => ({ kind: 'think', text });
/** A trace of hook logic: which host event fired and what bro decided. */
export const hook = (event: string, text: string): Step => ({ kind: 'hook', event, text });
/** The agent's reply to the user. */
export const agent = (text: string): Step => ({ kind: 'agent', text });
/** A tool call — a real command from the capture. */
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
