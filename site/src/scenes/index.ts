import { debt, debtNext, gate, merge, next, threads } from './behavior.ts';
import { drillDown, drillUp } from './debugging.ts';
import { lane, mailbox, topics } from './events.ts';
import { armed, guard, mode, promptSubmit, sessionStart, stop, wiring } from './hooks.ts';
import { meshAccept, meshRequest, meshWork } from './mesh.ts';
import type { AgentScene, CaseGroup } from './model.ts';
import { convoy, delegate, drive, loop, watch } from './orchestration.ts';
import { learn, praise, wtf } from './reflection.ts';
import { explain, filter, lanes, route } from './routing.ts';
import { spec } from './sdd.ts';

// The case gallery, in sidebar order: product capabilities, not mechanisms.
// The first scene is server-rendered and plays first. Add a case: write its
// scene into the module that owns the capability, commit any new capture
// under site/captures/{capture}.txt, and list the scene in its group.
export const groups: CaseGroup[] = [
  {
    id: 'feedback',
    label: 'the review loop',
    blurb: 'keep work honest from first gate to merged follow-up',
    scenes: [gate, threads, merge, debt, debtNext, next, promptSubmit, stop],
  },
  {
    id: 'reflection',
    label: 'self-reflection',
    blurb: 'turn your feedback into retros, prevention, and memos',
    scenes: [wtf, learn, praise],
  },
  {
    id: 'orchestration',
    label: 'orchestration',
    blurb: 'hand work to other agents and supervise it unattended',
    scenes: [delegate, watch, drive, loop, convoy],
  },
  {
    id: 'mesh',
    label: 'mesh federation',
    blurb: 'delegate work to other rigs and get it back — no copy-paste',
    scenes: [meshRequest, meshWork, meshAccept],
  },
  {
    id: 'routing',
    label: 'routing',
    blurb: 'send each task to the right lane with reasons',
    scenes: [lanes, route, explain, filter],
  },
  {
    id: 'debugging',
    label: 'debugging & research',
    blurb: 'dig into a narrower problem without losing the bigger one',
    scenes: [drillDown, drillUp],
  },
  {
    id: 'planning',
    label: 'planning',
    blurb: 'no code until the work has a spec',
    scenes: [spec],
  },
  {
    id: 'comms',
    label: 'comms & events',
    blurb: 'reach other sessions without interrupting them',
    scenes: [topics, lane, mailbox],
  },
  {
    id: 'hooks',
    label: 'hooks system',
    blurb: 'the right context arrives on its own, every session',
    scenes: [wiring, mode, sessionStart, armed, guard],
  },
];

/** Every scene, flat, in sidebar order — the player's index space. */
export const scenes: AgentScene[] = groups.flatMap(group => group.scenes);
