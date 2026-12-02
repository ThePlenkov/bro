// Agent-terminal scenes: a scene is data — a script of typed commands,
// streamed output, agent turns, and pauses. The player (timeline.ts) owns
// pacing; a scene owns only what is said and shown.
//
// Honesty rule: every `cmd` and `out` line must come from a real CLI run —
// the scene's capture file (site/captures/<id>.txt) is the evidence, and
// scripts/site-agent-terminal.test.ts checks each line against it. An `out` line
// ending in "…" is a trimmed prefix of a real line; a bare "…" elides lines.
// `turn` and `say` are the dramatization — framing, never tool output.

export type Persona = 'orchestrator' | 'worker';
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
  id: string;
  title: string;
  cwd: string;
  /** one-line provenance shown under the terminal */
  source: string;
  links: SourceLink[];
  steps: Step[];
}

export const personas: Record<Persona, { label: string; glyph: string }> = {
  orchestrator: { label: 'orchestrator', glyph: '◆' },
  worker: { label: 'worker', glyph: '▲' },
};

export const turn = (persona: Persona, text: string): Step => ({ kind: 'turn', persona, text });
export const say = (text: string): Step => ({ kind: 'say', text });
export const cmd = (text: string): Step => ({ kind: 'cmd', text });
export const pause = (ms: number): Step => ({ kind: 'pause', ms });

/** One `out` step per line of a (possibly multi-line) block. */
export const out = (block: string, tone: Tone = 'plain'): Step[] =>
  block.split('\n').map(text => ({ kind: 'out', text, tone }));

export const ELLIPSIS = '…';
