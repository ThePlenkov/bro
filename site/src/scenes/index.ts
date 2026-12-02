import { brouter } from './brouter.ts';
import { events } from './events.ts';
import { flagship } from './flagship.ts';
import { hooks } from './hooks.ts';
import type { AgentScene } from './model.ts';
import { sdd } from './sdd.ts';

// The case gallery, in sidebar order; the first case is server-rendered and
// plays first. Add a case: write its data module, commit its capture under
// site/captures/<id>.txt, register that capture in
// scripts/site-agent-terminal.test.ts, and list the scene here.
export const scenes: AgentScene[] = [flagship, brouter, hooks, sdd, events];
