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

// Slash commands: a slash command is a skill (policy) over the bro CLI
// (mechanics). One mechanic per scene; each opens with you typing. Captures,
// bro built from ThePlenkov/bro main, each in its own scratch repo with a
// stealth bd store:
//   wtf.txt   — /wtf: capture the complaint, drill into the cause, record
//               the retro plan, prevention beads land on the backlog
//   drill.txt — /drill: descend into a narrower frame, ascend with a finding
const WTF = '/wtf why did you do this';
const wtfBase = {
  capture: 'wtf',
  cwd: '~/relay',
  source:
    'Real commands, real output: bro wtf, bro work drill and bro self retrospect from ThePlenkov/bro main in a scratch repo; the hook replay pipes the JSON payload a host sends. retro.toml is the plan the agent wrote from bro self retrospect schema. Your prompts, the agent’s thinking and replies, and the ⚙ hook trace lines are dramatized.',
  links: [
    repoLink('skills/wtf/SKILL.md', 'skills/wtf'),
    repoLink('packages/cli/src/commands/retrospect.ts', 'retrospect.ts'),
  ],
};

const wtf: AgentScene = {
  ...wtfBase,
  id: 'wtf',
  label: '/wtf',
  blurb: 'your complaint, captured verbatim',
  title: '/wtf — capture before apologizing',
  steps: [
    user(WTF),
    hook('UserPromptSubmit', 'bro hooks prompt-submit → no PR, no gate named → nothing injected'),
    think('capture the words verbatim — no apology, no paraphrase'),
    cmd("bro wtf 'why did you do this'"),
    ...out(`wtf bro-bsh captured — now analyze, plan, and ${ELLIPSIS}`, 'warn'),
    hook('PostToolUse', 'bro hooks post-tool → mailbox → additionalContext'),
    cmd('bro hooks post-tool < tool.json | jq -r .hookSpecificOutput.additionalContext'),
    ...out('[retrospect] wtf bro-bsh captured — wtf: why did you do this', 'dim'),
    agent('Your words are a bead now. I owe a retro before anything else.'),
  ],
};

const reflect: AgentScene = {
  ...wtfBase,
  id: 'wtf-reflect',
  label: '/wtf reflect',
  blurb: 'self-reflection as a drill frame',
  title: 'bro work drill — root cause, not the symptom',
  steps: [
    user(WTF),
    cmd('bro self retrospect status'),
    ...out('1 unanswered wtf — record a retro plan to clear', 'bad'),
    think('what did I skip? drill into my own last turn'),
    cmd("bro work drill down 'why did I claim green without a test run?'"),
    ...out('drill ↓ bro-sjp why did I claim green without a test run?'),
    cmd(
      "bro work drill up --result 'I reported a run from before this diff — no test ran this session'"
    ),
    ...out('drill ↑ bro-sjp closed', 'ok'),
    agent('I claimed green from an old run. That finding is the memo.'),
  ],
};

const retro: AgentScene = {
  ...wtfBase,
  id: 'wtf-retro',
  label: '/wtf retro',
  blurb: 'a TOML plan becomes prevention beads',
  title: 'bro self retrospect record — the plan is the deliverable',
  steps: [
    user('how do we stop this happening again?'),
    cmd('cat retro.toml'),
    ...out('why = "reported from memory of an earlier run, not this diff"', 'dim'),
    ...out('sink = "workaround"\n…\nsink = "agentic-documents"\n…\nsink = "backlog"', 'dim'),
    cmd('bro self retrospect record retro.toml'),
    ...out('retro bro-755 recorded', 'ok'),
    ...out('  prevention → bro-95s\n  prevention → bro-u02\n  prevention → bro-uu6'),
    ...out('  wtf bro-bsh answered', 'ok'),
    agent('Three fixes, each a bead with a sink — not an apology.'),
  ],
};

const backlog: AgentScene = {
  ...wtfBase,
  id: 'wtf-backlog',
  label: '/wtf backlog',
  blurb: 'prevention lands on the todo list',
  title: 'bd list --label prevention — the follow-up, planned',
  steps: [
    user('what is on the list now?'),
    cmd('bd list --label prevention'),
    ...out('○ bro-95s P2 stop gate: no green claim without a test run this session'),
    ...out('○ bro-u02 P2 AGENTS.md: never claim green unrun'),
    ...out(`○ bro-uu6 P2 hook: flag a 'tests pass' reply with no test run ${ELLIPSIS}`),
    cmd('bro self retrospect status'),
    ...out('no unanswered wtf · 3 open prevention', 'ok'),
    agent('The wtf is answered; three prevention beads wait in the queue.'),
  ],
};

const drillBase = {
  capture: 'drill',
  cwd: '~/relay',
  source:
    'Real commands, real output: bro work drill from ThePlenkov/bro main in a scratch repo — frames are beads in a stealth bd store. Your prompts and the agent’s thinking and replies are dramatized.',
  links: [
    repoLink('skills/drill/SKILL.md', 'skills/drill'),
    repoLink('packages/cli/src/commands/drill.ts', 'drill.ts'),
  ],
};

const drillDown: AgentScene = {
  ...drillBase,
  id: 'drill-down',
  label: '/drill down',
  blurb: 'scoped descent into a narrower problem',
  title: 'bro work drill down — one narrower frame at a time',
  steps: [
    user('/drill CI is red — the webhook relay test times out'),
    cmd("bro work drill down 'CI: webhook relay test times out'"),
    ...out('drill ↓ bro-8pi CI: webhook relay test times out'),
    think('narrower: the retry test hangs on the fake clock'),
    cmd("bro work drill down 'retry test hangs on the fake clock'"),
    ...out('drill ↓ bro-8pi.1 retry test hangs on the fake clock', 'ok'),
    agent('Two frames deep. Each is a child bead — the trail outlives my context.'),
  ],
};

const drillUp: AgentScene = {
  ...drillBase,
  id: 'drill-up',
  label: '/drill up',
  blurb: 'no way back up without a finding',
  title: 'bro work drill up — ascend with a result',
  steps: [
    user('found it? come back up'),
    cmd('bro work drill up'),
    ...out('error: drill up requires --result — a frame must return a curated finding', 'bad'),
    think('no closing a frame without the finding'),
    cmd(
      "bro work drill up --result 'backoff uses a real timer; the fake clock never fires it' --prevent 'inject the clock into relay backoff'"
    ),
    ...out('drill ↑ bro-8pi.1 closed\n  prevention → bro-9o4', 'ok'),
    agent('The finding lands on the frame; the lesson becomes a bead.'),
  ],
};

export const slash: AgentScene[] = [wtf, reflect, retro, backlog, drillDown, drillUp];
