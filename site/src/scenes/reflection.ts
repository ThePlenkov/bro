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

// Self-reflection: the agent's own mistakes and wins become durable memos.
// Each scene opens with you typing a slash command. Captures, bro built from
// ThePlenkov/bro main, each in its own scratch repo with a stealth bd store:
//   wtf.txt    — /wtf: capture the complaint, record the retro plan,
//                prevention beads land on the backlog
//   learn.txt  — bro learn: a stored lesson surfaces on the next session's
//                prompt, and the store is probed before re-investigating
//   praise.txt — /praise is planned, not shipped: `bro praise` is an unknown
//                command; the memo store it will reuse (bro learn) is real
const wtf: AgentScene = {
  id: 'wtf',
  capture: 'wtf',
  label: '/wtf',
  blurb: 'a complaint becomes a retro and prevention beads',
  title: '/wtf — capture, root-cause, prevent',
  cwd: '~/relay',
  source:
    'Real commands, real output: bro wtf, bro self retrospect and bd from ThePlenkov/bro main in a scratch repo. retro.toml is the plan the agent wrote from bro self retrospect schema. Your prompt and the agent’s thinking and reply are dramatized; long lines are trimmed with …',
  links: [
    repoLink('skills/wtf/SKILL.md', 'skills/wtf'),
    repoLink('packages/cli/src/commands/retrospect.ts', 'retrospect.ts'),
  ],
  steps: [
    user('/wtf why did you do this'),
    cmd("bro wtf 'why did you do this'"),
    ...out(`wtf bro-bsh captured — now analyze, plan, and ${ELLIPSIS}`, 'warn'),
    think('root cause: I claimed green from a run before this diff'),
    cmd('bro self retrospect record retro.toml'),
    ...out('retro bro-755 recorded', 'ok'),
    ...out(ELLIPSIS, 'dim'),
    ...out('  wtf bro-bsh answered', 'ok'),
    cmd('bd list --label prevention'),
    ...out(`○ bro-95s P2 stop gate: no green claim ${ELLIPSIS}`),
    ...out('○ bro-u02 P2 AGENTS.md: never claim green unrun'),
    agent('Your words, one root cause, prevention beads on the backlog.'),
  ],
};

const learn: AgentScene = {
  id: 'learn',
  capture: 'learn',
  label: 'bro learn',
  blurb: 'a lesson resurfaces before you re-investigate',
  title: 'bro learn — the lesson arrives with the prompt',
  cwd: '~/relay',
  source:
    'Real commands, real output: bro learn and bro hooks prompt-submit from ThePlenkov/bro main in a scratch repo with no remote. A previous session stored the lesson with bro learn add; the prompt is the JSON an agent host pipes on stdin. Your prompt, the agent’s thinking and reply, and the ⚙ hook trace lines are dramatized; long lines are trimmed with …',
  links: [
    repoLink('skills/learn/SKILL.md', 'skills/learn'),
    repoLink('packages/learn', 'packages/learn', 'tree'),
  ],
  steps: [
    user('the relay test timed out again'),
    hook('UserPromptSubmit', 'prompt says “relay” → a stored lesson matches → injected'),
    cmd('bro hooks prompt-submit < prompt.json | jq -r .hookSpecificOutput.additionalContext'),
    ...out(
      `bro learn learn-relay-test-timeouts-inject-the-clock-nev: relay test ${ELLIPSIS}`,
      'ok'
    ),
    think('probe the store before digging in again'),
    cmd("bro learn probe 'relay test timeout'"),
    ...out(`learn-relay-test-timeouts-inject-the-clock-nev\ttentative\tmanual\t${ELLIPSIS}`),
    agent('Known fix: inject the clock — never raise the timeout.'),
  ],
};

const praise: AgentScene = {
  id: 'praise',
  capture: 'praise',
  label: '/praise',
  blurb: 'planned: a win becomes a memo too',
  title: '/praise — planned, not shipped yet',
  cwd: '~/relay',
  source:
    'Planned, not shipped: bro has no praise command yet — the first real run proves it. The lesson is stored by hand with bro learn and replayed through bro hooks session-start, from ThePlenkov/bro main in a scratch repo: the memo pattern /praise will reuse. Your prompt and the agent’s thinking and reply are dramatized.',
  links: [repoLink('packages/learn', 'packages/learn', 'tree')],
  steps: [
    user('/praise that retro was exactly right'),
    cmd("bro praise 'that retro was exactly right'"),
    ...out('unknown command: praise', 'warn'),
    think('not shipped yet — the memo store it will reuse is'),
    cmd(
      "bro learn add --lesson 'retro first, then the fix' --on session-start --evidence text:praise"
    ),
    ...out('learn-retro-first-then-the-fix', 'ok'),
    hook('SessionStart', 'next session → lesson injected'),
    agent('/praise is planned, not shipped — until then, a win is filed as a memo by hand.'),
  ],
};

export const reflection: AgentScene[] = [wtf, learn, praise];
export { learn, praise, wtf };
