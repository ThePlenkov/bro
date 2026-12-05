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

// Hooks: the session lifecycle, one event per scene. The agent host fires an
// event, pipes its JSON payload to `bro hooks`, and acts on the JSON that
// comes back — extra context, or a block. Captures:
//   hooks-wiring.txt — the plugin root: hooks.json and its launcher
//   hooks.txt        — bro hooks in a scratch repo (origin ThePlenkov/bro,
//                      so the prompt-submit gate line reads the live PR)
//   hooks-armed.txt  — one open drill frame seen from two sessions
//   mode.txt         — one session's behavior mode: observe, then code
//   guard.txt        — a declared guard, tested, then fired by the hook
const source =
  'Real commands, real output: bro hooks from ThePlenkov/bro main in a scratch repo; payloads are the JSON an agent host pipes on stdin, jq unwraps hookSpecificOutput. Your prompts, the agent’s thinking and replies, and the ⚙ hook trace lines are dramatized — the replayed hook commands are real; long lines are trimmed with …';
const links = [
  repoLink('hooks.json', 'hooks.json'),
  repoLink('packages/cli/src/commands/hooks.ts', 'hooks.ts'),
];

const wiring: AgentScene = {
  id: 'hook-wiring',
  capture: 'hooks-wiring',
  label: 'the wiring',
  blurb: 'every host event runs one bro command',
  title: 'hooks.json — host events, wired to bro',
  cwd: '~/bro',
  source:
    'Real commands, real output: jq and grep over hooks.json and hooks/run.sh at the ThePlenkov/bro plugin root. Your prompt and the agent’s reply are dramatized.',
  links: [repoLink('hooks.json', 'hooks.json'), repoLink('hooks/run.sh', 'run.sh')],
  steps: [
    user('which host events does bro hook into?'),
    cmd("jq -r 'keys_unsorted[]' hooks.json"),
    ...out('SessionStart\nPostCompaction\nUserPromptSubmit\nPostToolUse\nStop\nPermissionRequest'),
    think('six events — what does each one run?'),
    cmd("jq -r '.Stop[0].hooks[0].command' hooks.json"),
    // The captured line is shell text: the host expands the variable, not JS.
    // eslint-disable-next-line no-template-curly-in-string
    // biome-ignore lint/suspicious/noTemplateCurlyInString: verbatim captured output
    ...out('"${DEVIN_PLUGIN_ROOT}/hooks/run.sh" stop || true', 'ok'),
    agent('Every event runs one launcher — and a failing hook never breaks your session.'),
  ],
};

const sessionStart: AgentScene = {
  id: 'session-start',
  capture: 'hooks',
  label: 'session-start',
  blurb: 'state injected before the first prompt',
  title: 'bro hooks session-start — resume, not rediscover',
  cwd: '~/bro',
  source,
  links,
  steps: [
    user('pick up where we left off'),
    hook('SessionStart', 'fired before your prompt → bro hooks session-start'),
    hook('SessionStart', 'ready beads + worktree hint → additionalContext'),
    cmd('bro hooks session-start < start.json | jq -r .hookSpecificOutput.additionalContext'),
    ...out('bro state — resume from here:\nbeads ready:'),
    ...out('  bro-ehs add sweep open staleness leg', 'ok'),
    ...out(ELLIPSIS, 'dim'),
    agent('bro-ehs is ready — starting there, nothing rediscovered.'),
  ],
};

const promptSubmit: AgentScene = {
  id: 'prompt-submit',
  capture: 'hooks',
  label: 'prompt-submit',
  blurb: 'name a PR, get its live gate',
  title: 'bro hooks prompt-submit — the prompt, enriched',
  cwd: '~/bro',
  source,
  links,
  steps: [
    user('fix the review threads on https://github.com/ThePlenkov/bro/pull/1558'),
    hook('UserPromptSubmit', 'bro hooks prompt-submit → prompt names PR #1558'),
    hook('UserPromptSubmit', 'live gate check → BLOCKED → injected as additionalContext'),
    cmd('bro hooks prompt-submit < prompt.json | jq -r .hookSpecificOutput.additionalContext'),
    ...out(
      `pr [#1558](https://github.com/ThePlenkov/bro/pull/1558): gate BLOCKED (14 unresolved review thread(s); ${ELLIPSIS}`,
      'warn'
    ),
    agent('Before I touch a line: 14 threads, a red check, and conflicts.'),
  ],
};

const stop: AgentScene = {
  id: 'stop-gate',
  capture: 'hooks',
  label: 'stop gate',
  blurb: 'no “done” with a claim still open',
  title: 'bro hooks stop — the session can’t quit on open work',
  cwd: '~/bro',
  source,
  links,
  steps: [
    user('take bro-ehs'),
    cmd('bd update bro-ehs --claim'),
    ...out('✓ Updated issue: bro-ehs — add sweep open staleness leg', 'ok'),
    think('claimed — that is enough for today'),
    hook('Stop', 'bro hooks stop → claimed bead bro-ehs still open → block'),
    cmd('bro hooks stop < stop.json'),
    ...out(`{"decision":"block","reason":"bro: claimed beads open: bro-ehs ${ELLIPSIS}`, 'bad'),
    agent('I can’t stop on an open claim — back to bro-ehs.'),
  ],
};

const armed: AgentScene = {
  id: 'armed',
  capture: 'hooks-armed',
  label: 'armed, not ambient',
  blurb: 'the gate blocks only what this session started',
  title: 'bro hooks post-tool + stop — armed by the session’s own work',
  cwd: '~/relay',
  source,
  links,
  steps: [
    user('/drill the CI webhook relay timeout'),
    cmd("bro work drill down 'CI: webhook relay test times out'"),
    ...out('drill ↓ bro-32q CI: webhook relay test times out', 'ok'),
    hook('PostToolUse', 'post-tool sees drill down → arms demo-2’s stop gate, says nothing'),
    hook('Stop', 'sibling session other-1 stops → frame is not its own → context only'),
    cmd('bro hooks stop < other-stop.json | jq -r .hookSpecificOutput.additionalContext'),
    ...out('bro: drill frame open: bro-32q…', 'dim'),
    hook('Stop', 'demo-2 opened the frame → block'),
    cmd('bro hooks stop < stop.json'),
    ...out(`{"decision":"block","reason":"bro: drill frame open: bro-32q ${ELLIPSIS}`, 'bad'),
  ],
};

const mode: AgentScene = {
  id: 'mode',
  capture: 'mode',
  label: '/mode',
  blurb: 'one switch decides what the hooks arm',
  title: 'bro mode — observe stays silent, code arms the hooks',
  cwd: '~/relay',
  source:
    'Real commands, real output: bro mode and bro hooks session-start from ThePlenkov/bro main in a scratch repo with no remote and no modes.default; the payload is the JSON an agent host pipes on stdin. Your prompt, the agent’s thinking and reply, and the ⚙ hook trace lines are dramatized; long lines are trimmed with …',
  links: [
    repoLink('skills/mode/SKILL.md', 'skills/mode'),
    repoLink('packages/cli/src/commands/mode.ts', 'mode.ts'),
  ],
  steps: [
    user('/mode code'),
    cmd('bro mode --session demo-10 --host devin'),
    ...out('session devin-demo-10 mode: observe (default — no mode file)', 'dim'),
    think('observe is passive — no rehydration, no gates'),
    cmd('bro mode code --session demo-10 --host devin'),
    ...out(`session devin-demo-10 mode: code (mode file ${ELLIPSIS}`, 'ok'),
    hook('SessionStart', 'resolves code → rehydration + parallel-work nudge armed'),
    cmd('bro hooks session-start < start.json | jq -r .hookSpecificOutput.additionalContext'),
    ...out('bro state — resume from here:'),
    ...out(ELLIPSIS, 'dim'),
    ...out('  claimed beads: relay-n4r inject the clock in the relay test', 'warn'),
  ],
};

const guard: AgentScene = {
  id: 'guard',
  capture: 'guard',
  label: '/guard',
  blurb: 'your own rule, injected when its trigger fires',
  title: 'bro guard — declared in config, fired by the hook',
  cwd: '~/relay',
  source:
    'Real commands, real output: bro guard and bro hooks prompt-submit from ThePlenkov/bro main in a scratch repo with no remote; bro.config.json declares the guard, the prompt is the JSON an agent host pipes on stdin. Your prompts, the agent’s thinking and reply, and the ⚙ hook trace lines are dramatized.',
  links: [
    repoLink('skills/guard/SKILL.md', 'skills/guard'),
    repoLink('packages/guard', 'packages/guard', 'tree'),
  ],
  steps: [
    user('/guard test no-force-push'),
    cmd("bro guard test no-force-push --event prompt-submit --prompt 'force push the fix to main'"),
    ...out('  match.terms\tok'),
    ...out('FIRE', 'ok'),
    user('force push the fix to main'),
    hook('UserPromptSubmit', 'guard no-force-push matches “force push” → injected'),
    cmd('bro hooks prompt-submit < prompt.json | jq -r .hookSpecificOutput.additionalContext'),
    ...out(
      'bro guard no-force-push: never force-push a shared branch — push a follow-up commit',
      'warn'
    ),
    agent('Not force-pushing a shared branch — a follow-up commit instead.'),
  ],
};

export const hooks: AgentScene[] = [wiring, mode, sessionStart, promptSubmit, stop, armed, guard];
export { armed, guard, mode, promptSubmit, sessionStart, stop, wiring };
