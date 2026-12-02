import { type AgentScene, cmd, out, repoLink, say, turn } from './model.ts';

// Events: a local bus between agents, and a mailbox the hooks deliver — one
// delivery path per scene. Every cmd/out line is from site/captures/events.txt
// — bro built from ThePlenkov/bro main in a scratch repo; `subscribe` streams
// forever, so the capture bounds it with `timeout 2` (exit 124).
const base = {
  capture: 'events',
  cwd: '~/bro',
  source:
    'Real commands, real output: bro bus + bro msg from ThePlenkov/bro main in a scratch repo; subscribers are bounded with timeout 2. Agent turns are dramatized.',
  links: [repoLink('packages/cli/src/commands/bus.ts', 'bus.ts')],
};

const topics: AgentScene = {
  ...base,
  id: 'bus-topics',
  label: 'topics',
  blurb: 'publish once, any agent replays',
  title: 'bro bus — publish and replay a topic',
  steps: [
    turn('worker', 'reporting on pr.1558'),
    cmd('bro bus publish --topic pr.1558 --kind gate.blocked --key 1558 --source worker-1'),
    ...out('published seq 1'),
    turn('orchestrator', 'catching up from seq 0'),
    cmd("timeout 2 bro bus subscribe --topic 'pr.*' --since 0"),
    ...out('[1] pr.1558/gate.blocked 1558', 'bad'),
    ...out('[3] pr.1558/gate.ok 1558', 'ok'),
    say('Numbered and kept: a subscriber that joins late replays the topic from seq 0.'),
  ],
};

const lane: AgentScene = {
  ...base,
  id: 'bus-lane',
  label: 'addressed',
  blurb: 'an event with --to waits in one lane',
  title: 'bro bus --to — addressed, not broadcast',
  steps: [
    turn('worker', 'this one is for the orchestrator only'),
    cmd(
      'bro bus publish --topic pr.1558 --kind thread.resolved --to orchestrator --ref PRRT_kwDOUamqtM69uBUx'
    ),
    ...out('published seq 2'),
    cmd('timeout 2 bro bus subscribe --to orchestrator --since 0'),
    ...out('[2] pr.1558/thread.resolved', 'warn'),
    say('Seq 2 never showed on the topic — it waits in its addressee’s lane.'),
  ],
};

const mailbox: AgentScene = {
  ...base,
  id: 'mailbox',
  label: 'mailbox',
  blurb: 'a message lands on the next tool call',
  title: 'bro msg — delivered inside the agent’s context',
  steps: [
    turn('orchestrator', 'a note for the worker, no interrupt'),
    cmd('bro msg --kind ask demo-1 "rebase on main before the gate"'),
    ...out('msg → unknown:demo-1 — mailbox …'),
    turn('host', 'PostToolUse → bro hooks post-tool'),
    cmd('bro hooks post-tool < tool.json | jq -r .hookSpecificOutput.additionalContext'),
    ...out('[ask unknown → demo-1] rebase on main before the gate', 'warn'),
    say('The post-tool hook delivers it on the worker’s next call.'),
  ],
};

export const events: AgentScene[] = [topics, lane, mailbox];
