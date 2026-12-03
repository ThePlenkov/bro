import { type AgentScene, agent, cmd, ELLIPSIS, out, repoLink, think, user } from './model.ts';

// SDD: spec before code — the lifecycle in one scene: opt the repo in, the
// claimed bead has no spec, the scaffolded spec fails lint until it says
// something. Every cmd/out line is from site/captures/sdd.txt — bro built
// from ThePlenkov/bro main in a scratch repo with a stealth bd store.
// Between check and lint the agent scaffolds the spec (`bro spec new`, in
// the capture); the capture goes on to the edited spec linting valid.
const spec: AgentScene = {
  id: 'spec',
  capture: 'sdd',
  label: '/spec',
  blurb: 'opt in, no code without a spec, lint it',
  title: 'bro spec — init, check, lint',
  cwd: '~/relay',
  source:
    'Real commands, real output: bro spec from ThePlenkov/bro main in a scratch repo; the spec scaffold between check and lint is bro spec new, also in the capture. Your prompts and the agent’s thinking and replies are dramatized; long lines are trimmed with …',
  links: [
    repoLink('skills/sdd/SKILL.md', 'skills/sdd'),
    repoLink('packages/cli/src/commands/spec.ts', 'spec.ts'),
  ],
  steps: [
    user('spec before code here — start on bro-2wl'),
    cmd('bro spec init'),
    ...out(`spec init: native — sdd.mode=remind written to ${ELLIPSIS}`, 'ok'),
    cmd('bro spec check'),
    ...out('bro-2wl\tMISSING\trate-limit the webhook relay', 'bad'),
    think('scaffold its spec first, then lint it'),
    cmd('bro spec lint'),
    ...out(
      `spec lint invalid-spec: specs/bro-2wl.spec.md: native spec: id must be a KEY-N ${ELLIPSIS}`,
      'bad'
    ),
    agent('Policy on, the bead is gated, and lint says what the spec still lacks.'),
  ],
};

export const sdd: AgentScene[] = [spec];
export { spec };
