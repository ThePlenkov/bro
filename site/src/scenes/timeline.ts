import { type AgentScene, type BlockKind, blockOf, type Step, type StepKind } from './model.ts';

// Pacing table — the only place timing lives. The user's prompt is typed
// at a human pace, so the visitor watches it being entered; the agent's
// reply streams fast; the hold after a line lands is reading time.
type Pacing = { type: number; base: number; perCharacter: number; cap: number };
const pacing: Record<StepKind, Pacing> = {
  user: { type: 30, base: 380, perCharacter: 0, cap: 380 },
  think: { type: 0, base: 420, perCharacter: 12, cap: 1_300 },
  hook: { type: 0, base: 380, perCharacter: 9, cap: 1_200 },
  agent: { type: 5, base: 650, perCharacter: 12, cap: 2_000 },
  cmd: { type: 12, base: 160, perCharacter: 0, cap: 160 },
  out: { type: 0, base: 330, perCharacter: 8, cap: 1_400 },
  pause: { type: 0, base: 0, perCharacter: 0, cap: 0 },
};

/** Hold on the finished transcript before the next scene (or the loop). */
export const END_HOLD = 3500;

/**
 * Hold on the prerendered first frame after hydration. The server renders the
 * first case finished, so the page opens on a full transcript; the player
 * keeps it on screen this long (reading time for a visitor who just landed)
 * instead of wiping it to retype — then rotation moves on as if it had played.
 */
export const FIRST_FRAME_HOLD = 6_000;

/** A case is one feature, understood at a glance: its whole play fits here. */
export const SCENE_BUDGET = 10_000;

export interface Frame {
  step: Step;
  /** the visual block this frame renders in; null for a pause */
  block: BlockKind | null;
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
const holdOf = (step: Step): number => {
  if (step.kind === 'pause') return step.ms;
  const { base, cap, perCharacter } = pacing[step.kind];
  return Math.min(cap, base + Array.from(textOf(step)).length * perCharacter);
};

/** Flatten a scene into frames, each tagged with its block kind. */
export function compile(scene: AgentScene): Frame[] {
  return scene.steps.map(step => {
    const type = pacing[step.kind].type;
    return {
      step,
      block: blockOf[step.kind],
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
