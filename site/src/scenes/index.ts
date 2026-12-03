import { debt, debtNext, gate, merge, next, threads } from './behavior.ts';
import { lane, mailbox, topics } from './events.ts';
import { armed, promptSubmit, sessionStart, stop, wiring } from './hooks.ts';
import type { AgentScene, CaseGroup } from './model.ts';
import { explain, filter, lanes, route } from './routing.ts';
import { check, init, lint } from './sdd.ts';
import { slash } from './slash.ts';

// The case gallery, in sidebar order: product capabilities, not mechanisms.
// The first scene is server-rendered and plays first. Add a case: write its
// scene into the module that owns the capability, commit any new capture
// under site/captures/{capture}.txt, and list the scene in its group.
export const groups: CaseGroup[] = [
  {
    id: 'feedback',
    label: 'the review loop',
    blurb: 'keep work honest from first gate to merged follow-up',
    scenes: [gate, threads, merge, debt, debtNext, promptSubmit, stop],
  },
  {
    id: 'reflection',
    label: 'self-reflection',
    blurb: 'turn mistakes into findings, plans, and prevention',
    scenes: slash,
  },
  {
    id: 'routing',
    label: 'routing',
    blurb: 'send each task to the right lane with reasons',
    scenes: [lanes, route, explain, filter],
  },
  {
    id: 'planning',
    label: 'planning',
    blurb: 'make work spec-driven, scoped, and claimable',
    scenes: [init, check, lint, next],
  },
  {
    id: 'orchestration',
    label: 'orchestration',
    blurb: 'connect sessions, events, and lifecycle context',
    scenes: [topics, lane, mailbox, wiring, sessionStart, armed],
  },
];

/** Every scene, flat, in sidebar order — the player's index space. */
export const scenes: AgentScene[] = groups.flatMap(group => group.scenes);
