import { type AgentScene, agent, cmd, out, repoLink, think, user } from './model.ts';

// Mesh federation: one rig hands a task to another rig and gets it back —
// request, claim, done, accept on one thread. Every cmd/out line is from
// site/captures/mesh.txt — bro built from ThePlenkov/bro main, two scratch
// rigs on one machine (fresh git repos, no remote) bound to each other as
// `local` peers. The relay rig asks; the ledger rig works.
const source =
  'Real commands, real output: bro mesh from ThePlenkov/bro main across two scratch rigs on one machine — fresh git repos with no remote, bound to each other as local peers; every request, claim, result and accept is a real bead. No agent is spawned. Your prompts and the agent’s thinking and replies are dramatized.';
const base = {
  capture: 'mesh',
  source,
  links: [
    repoLink('skills/mesh/SKILL.md', 'skills/mesh'),
    repoLink('packages/cli/src/commands/mesh.ts', 'mesh.ts'),
    repoLink('specs/mesh/BRO-10-mesh.spec.md', 'mesh spec'),
  ],
};

const meshRequest: AgentScene = {
  ...base,
  id: 'mesh-request',
  cwd: '~/relay',
  label: 'request',
  blurb: 'ask another rig for work from your own backlog',
  title: 'bro mesh request — hand a task to another rig',
  steps: [
    user('ask the ledger rig for a CSV export — relay-013 needs it'),
    cmd(
      "bro mesh request mesh://acme/ledger 'add a CSV export endpoint to the ledger API' --priority 1 --for relay-013"
    ),
    ...out('request ledger-7lx → mesh://acme/ledger', 'ok'),
    cmd('bro mesh wait ledger-7lx'),
    ...out("ledger-7lx: posted — worker's move (1 envelope(s))"),
    agent('Posted to the ledger rig as thread ledger-7lx. The next move is theirs.'),
  ],
};

const meshWork: AgentScene = {
  ...base,
  id: 'mesh-work',
  cwd: '~/ledger',
  label: 'claim & done',
  blurb: 'the other rig picks it up and ships it',
  title: 'bro mesh inbox → claim → done — the worker rig’s side',
  steps: [
    user('any requests from other rigs?'),
    cmd('bro mesh inbox'),
    ...out('self\tledger-7lx\tadd a CSV export endpoint to the ledger API', 'warn'),
    cmd('bro mesh claim ledger-7lx'),
    ...out('claim ledger-h2g → mesh://acme/relay (thread ledger-7lx)'),
    think('claimed — build it, then hand back the evidence'),
    cmd('bro mesh done ledger-7lx --ev bead:ledger-239'),
    ...out('result ledger-uem → mesh://acme/relay (thread ledger-7lx)', 'ok'),
    agent('Submitted with ledger-239 as evidence. Relay decides whether it’s done.'),
  ],
};

const meshAccept: AgentScene = {
  ...base,
  id: 'mesh-accept',
  cwd: '~/relay',
  label: 'accept',
  blurb: 'you call it done — the worker never self-declares',
  title: 'bro mesh accept — the requester’s verdict closes the thread',
  steps: [
    user('ledger says the export shipped — accept it'),
    think('their result is in; the verdict is mine'),
    cmd("bro mesh accept ledger-7lx --body 'export works on the dashboard'"),
    ...out('accept ledger-xlm → mesh://acme/ledger (thread ledger-7lx)'),
    cmd('bro mesh wait ledger-7lx'),
    ...out('ledger-7lx: accepted — done (4 envelope(s))', 'ok'),
    agent(
      'Accepted: four envelopes on one thread. Ledger did the work, and relay decided it was done.'
    ),
  ],
};

export const mesh: AgentScene[] = [meshRequest, meshWork, meshAccept];
export { meshAccept, meshRequest, meshWork };
