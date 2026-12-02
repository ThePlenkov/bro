import { behavior } from './behavior.ts';
import { events } from './events.ts';
import { hooks } from './hooks.ts';
import type { AgentScene, CaseGroup } from './model.ts';
import { routing } from './routing.ts';
import { sdd } from './sdd.ts';
import { slash } from './slash.ts';

// The case gallery, in sidebar order: groups of one-feature scenes. The first
// scene is server-rendered and plays first. Add a case: write its scene into
// its group's module (one feature, under 10 s), commit any new capture under
// site/captures/{capture}.txt, and list the scene in its group.
export const groups: CaseGroup[] = [
  { id: 'behavior', label: 'behavior', scenes: behavior },
  { id: 'routing', label: 'routing', scenes: routing },
  { id: 'hooks', label: 'hooks', scenes: hooks },
  { id: 'slash', label: 'slash commands', scenes: slash },
  { id: 'sdd', label: 'spec-driven', scenes: sdd },
  { id: 'events', label: 'events', scenes: events },
];

/** Every scene, flat, in sidebar order — the player's index space. */
export const scenes: AgentScene[] = groups.flatMap(group => group.scenes);
