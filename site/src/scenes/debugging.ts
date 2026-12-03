import {
  type AgentScene,
  agent,
  cmd,
  ELLIPSIS,
  hook,
  out,
  repoLink,
  think,
  user,
} from './model.ts';

// Debugging & research: /drill is scoped context isolation without a
// subagent. A frame is a bead; the hooks re-inject the open frame into the
// same session on every prompt and after a compaction, so the agent works
// inside the narrower problem while the parent's context stays parked.
// Every cmd/out line is from site/captures/drill.txt — bro built from
// ThePlenkov/bro main in a scratch repo with a stealth bd store.
const base = {
  capture: 'drill',
  cwd: '~/relay',
  source:
    'Real commands, real output: bro work drill and bro hooks prompt-submit from ThePlenkov/bro main in a scratch repo — frames are beads in a stealth bd store, the payload is the JSON an agent host pipes on stdin, and one session does all of it, no subagent. Your prompts, the agent’s thinking and replies, and the ⚙ hook trace lines are dramatized; long lines are trimmed with …',
  links: [
    repoLink('skills/drill/SKILL.md', 'skills/drill'),
    repoLink('packages/drill/src/connector.ts', 'connector.ts'),
  ],
};

const drillDown: AgentScene = {
  ...base,
  id: 'drill-down',
  label: '/drill',
  blurb: 'a narrower frame, no subagent',
  title: 'bro work drill down — the frame scopes every prompt',
  steps: [
    user('/drill the retry test hangs on the fake clock'),
    cmd("bro work drill down 'retry test hangs on the fake clock'"),
    ...out('drill ↓ bro-bkb.1 retry test hangs on the fake clock', 'ok'),
    user('what about the flaky notify test?'),
    hook('UserPromptSubmit', 'open frame → injected into this same session'),
    cmd('bro hooks prompt-submit < prompt.json | jq -r .hookSpecificOutput.additionalContext'),
    ...out(`drill frame open: bro-bkb.1 "retry test hangs on the fake clock" ${ELLIPSIS}`, 'warn'),
    agent('Parked — I stay in the clock frame. No subagent; the hook scopes me.'),
  ],
};

const drillUp: AgentScene = {
  ...base,
  id: 'drill-up',
  label: '/drill up',
  blurb: 'close the frame with a result memo',
  title: 'bro work drill up — ascend with a result',
  steps: [
    user('found it? come back up'),
    cmd('bro work drill up'),
    ...out('error: drill up requires --result — a frame must return a curated finding', 'bad'),
    think('no closing a frame without the finding'),
    cmd(
      "bro work drill up --result 'backoff uses a real timer; the fake clock never fires it' --prevent 'inject the clock into relay backoff'"
    ),
    ...out('drill ↑ bro-bkb.1 closed\n  prevention → bro-2ed', 'ok'),
    agent('The memo lands on the frame; the next prompt is scoped to the parent again.'),
  ],
};

export const debugging: AgentScene[] = [drillDown, drillUp];
export { drillDown, drillUp };
