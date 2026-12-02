import { flagship } from './flagship.ts';
import type { AgentScene } from './model.ts';

// Playback order on the home hero. Add a scene: write its data module,
// commit its capture under site/captures/<id>.txt, register that capture in
// scripts/site-agent-terminal.test.ts, and list the scene here.
export const scenes: AgentScene[] = [flagship];
