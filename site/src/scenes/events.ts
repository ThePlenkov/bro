import { type AgentScene, cmd, out, pause, say, turn } from './model.ts';

// Events: a local bus between agents, and a mailbox the hooks deliver.
// Every cmd/out line is from site/captures/events.txt — bro built from
// ThePlenkov/bro main in a scratch repo; `subscribe` streams forever, so the
// capture bounds it with `timeout 2` (exit 124).
const gh = (path: string, label: string) => ({
  label,
  href: `https://github.com/ThePlenkov/bro/blob/main/${path}`,
});

export const events: AgentScene = {
  id: 'events',
  label: 'events',
  blurb: 'a bus between agents, a mailbox in the hooks',
  title: 'bro bus — events flowing between agents',
  cwd: '~/bro',
  source:
    'Real commands, real output: bro bus + bro msg from ThePlenkov/bro main in a scratch repo; subscribers are bounded with timeout 2. Agent turns are dramatized.',
  links: [gh('packages/cli/src/commands/bus.ts', 'bus.ts')],
  steps: [
    turn('orchestrator', 'one broker for the fleet'),
    cmd('bro bus serve &'),
    ...out('bus listening /tmp/bro-bus/b3ccb81b0df8d439.sock', 'ok'),
    ...out("  subscribe: bro bus subscribe --topic 'agent:*'", 'dim'),
    turn('worker', 'working pr.1558 — reporting as I go'),
    cmd('bro bus publish --topic pr.1558 --kind gate.blocked --key 1558 --source worker-1'),
    ...out('published seq 1'),
    cmd(
      'bro bus publish --topic pr.1558 --kind thread.resolved --to orchestrator --ref PRRT_kwDOUamqtM69uBUx'
    ),
    ...out('published seq 2'),
    cmd('bro bus publish --topic pr.1558 --kind gate.ok --key 1558 --source worker-1'),
    ...out('published seq 3', 'ok'),
    turn('orchestrator', 'replaying the topic'),
    cmd("timeout 2 bro bus subscribe --topic 'pr.*' --since 0"),
    ...out('[1] pr.1558/gate.blocked 1558', 'bad'),
    ...out('[3] pr.1558/gate.ok 1558', 'ok'),
    say('Broadcasts only. The thread event was addressed — it waits in my own lane.'),
    cmd('timeout 2 bro bus subscribe --to orchestrator --since 0'),
    ...out('[1] pr.1558/gate.blocked 1558', 'bad'),
    ...out('[2] pr.1558/thread.resolved', 'warn'),
    ...out('[3] pr.1558/gate.ok 1558', 'ok'),
    cmd('bro bus status'),
    ...out('up /tmp/bro-bus/b3ccb81b0df8d439.sock\n  seq        3', 'dim'),
    pause(300),
    say('One more thing for the worker — no need to interrupt it.'),
    cmd('bro msg --kind ask demo-1 "rebase on main before the gate"'),
    ...out('msg → unknown:demo-1 — mailbox …'),
    turn('host', 'PostToolUse → bro hooks post-tool'),
    cmd('bro hooks post-tool < tool.json | jq -r .hookSpecificOutput.additionalContext'),
    ...out('bro notify — 1 mailbox message(s):', 'warn'),
    ...out('[ask unknown → demo-1] rebase on main before the gate'),
    say('Delivered on the worker’s next tool call — inside its own context.'),
  ],
};
