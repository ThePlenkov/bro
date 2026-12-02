import type { AgentScene, Persona, Step, StepKind } from './model.ts';

// Pacing table — the only place timing lives. Typed kinds reveal one code
// point per `type` ms; every step then holds for `hold` ms before the next.
const pacing: Record<StepKind, { type: number; hold: number }> = {
  turn: { type: 0, hold: 650 },
  say: { type: 16, hold: 750 },
  cmd: { type: 34, hold: 420 },
  out: { type: 0, hold: 60 },
  pause: { type: 0, hold: 0 },
};

/** Hold on the finished transcript before the next scene (or the loop). */
export const END_HOLD = 2800;

/** A case is one feature, understood at a glance: its whole play fits here. */
export const SCENE_BUDGET = 10_000;

export interface Frame {
  step: Step;
  persona: Persona;
  chars: string[];
  type: number;
  hold: number;
}

export interface Cursor {
  at: number;
  typed: number;
}

export interface Tick {
  /** null: the scene is finished — the player picks the next scene */
  next: Cursor | null;
  wait: number;
}

const textOf = (step: Step): string => ('text' in step ? step.text : '');
const holdOf = (step: Step): number => (step.kind === 'pause' ? step.ms : pacing[step.kind].hold);

/** Flatten a scene into frames, carrying the active persona forward. */
export function compile(scene: AgentScene): Frame[] {
  let persona: Persona = 'orchestrator';
  return scene.steps.map(step => {
    persona = step.kind === 'turn' ? step.persona : persona;
    const type = pacing[step.kind].type;
    return {
      step,
      persona,
      chars: type > 0 ? Array.from(textOf(step)) : [],
      type,
      hold: holdOf(step),
    };
  });
}

export const START: Cursor = { at: 0, typed: 0 };
export const finished = (frames: Frame[]): Cursor => ({ at: frames.length, typed: 0 });

/** One player step: type the next character, or move to the next frame. */
export function advance(frames: Frame[], cursor: Cursor): Tick {
  const frame = frames.at(cursor.at);
  if (frame === undefined) return { next: null, wait: END_HOLD };
  if (cursor.typed < frame.chars.length) {
    return { next: { at: cursor.at, typed: cursor.typed + 1 }, wait: frame.type };
  }
  return { next: { at: cursor.at + 1, typed: 0 }, wait: frame.hold };
}

/** Wall-clock length of one playback, excluding the end hold. */
export const duration = (frames: Frame[]): number =>
  frames.reduce((ms, f) => ms + f.chars.length * f.type + f.hold, 0);
