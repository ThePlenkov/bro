import { type AgentScene, cmd, out, repoLink, say, turn } from './model.ts';

// Slash commands: a slash command is a skill (policy) over the bro CLI
// (mechanics). One mechanic per scene. Captures, bro built from
// ThePlenkov/bro main, each in its own scratch repo with a stealth bd store:
//   wtf.txt   — /wtf: capture the complaint, record the retro plan
//   drill.txt — /drill: descend into a narrower frame, ascend with a finding
const wtfBase = {
  capture: 'wtf',
  cwd: '~/relay',
  source:
    'Real commands, real output: bro wtf + bro self retrospect from ThePlenkov/bro main in a scratch repo; retro.toml is the plan the agent wrote from bro self retrospect schema. The host and agent turns are dramatized.',
  links: [
    repoLink('skills/wtf/SKILL.md', 'skills/wtf'),
    repoLink('packages/cli/src/commands/retrospect.ts', 'retrospect.ts'),
  ],
};

const wtf: AgentScene = {
  ...wtfBase,
  id: 'wtf',
  label: '/wtf',
  blurb: 'the complaint, captured verbatim',
  title: '/wtf — capture before apologizing',
  steps: [
    turn('host', 'user typed /wtf — the wtf skill takes over'),
    cmd("bro wtf 'you said the tests pass — you never ran them'"),
    ...out('wtf bro-1e4 captured — now analyze, plan, and `bro retrospect record`', 'warn'),
    cmd('bro self retrospect status'),
    ...out('1 unanswered wtf — record a retro plan to clear', 'bad'),
    say('The user’s words become a bead, verbatim. The gate stays shut until a retro answers it.'),
  ],
};

const retro: AgentScene = {
  ...wtfBase,
  id: 'wtf-retro',
  label: '/wtf retro',
  blurb: 'a TOML plan becomes prevention beads',
  title: 'bro self retrospect record — the plan is the deliverable',
  steps: [
    turn('worker', 'root cause first, then the plan'),
    cmd('cat retro.toml'),
    ...out('why = "reported from memory of an earlier run, not this diff"', 'dim'),
    ...out('title = "stop gate: no green claim without a test run this session"', 'dim'),
    cmd('bro self retrospect record retro.toml'),
    ...out('retro bro-mot recorded\n  prevention → bro-st5\n  prevention → bro-676', 'ok'),
    ...out('  wtf bro-1e4 answered', 'ok'),
    say('Each action is a prevention bead — a guardrail to build, not an apology.'),
  ],
};

const drillBase = {
  capture: 'drill',
  cwd: '~/relay',
  source:
    'Real commands, real output: bro work drill from ThePlenkov/bro main in a scratch repo — frames are beads in a stealth bd store. Agent turns are dramatized.',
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
    turn('worker', 'CI is red — narrowing it down'),
    cmd("bro work drill down 'CI: webhook relay test times out'"),
    ...out('drill ↓ bro-8pi CI: webhook relay test times out'),
    cmd("bro work drill down 'retry test hangs on the fake clock'"),
    ...out('drill ↓ bro-8pi.1 retry test hangs on the fake clock', 'ok'),
    say('Each frame is a child bead: the trail survives the context window.'),
  ],
};

const drillUp: AgentScene = {
  ...drillBase,
  id: 'drill-up',
  label: '/drill up',
  blurb: 'no way back up without a finding',
  title: 'bro work drill up — ascend with a result',
  steps: [
    turn('worker', 'found it — heading back up'),
    cmd('bro work drill up'),
    ...out('error: drill up requires --result — a frame must return a curated finding', 'bad'),
    cmd(
      "bro work drill up --result 'backoff uses a real timer; the fake clock never fires it' --prevent 'inject the clock into relay backoff'"
    ),
    ...out('drill ↑ bro-8pi.1 closed\n  prevention → bro-9o4', 'ok'),
    say('The finding lands on the frame; the lesson becomes a bead.'),
  ],
};

export const slash: AgentScene[] = [wtf, retro, drillDown, drillUp];
