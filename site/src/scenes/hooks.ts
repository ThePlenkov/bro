import { type AgentScene, cmd, ELLIPSIS, out, repoLink, say, turn } from './model.ts';

// Hooks: the session lifecycle, one event per scene. The agent host fires an
// event, pipes its JSON payload to `bro hooks`, and acts on the JSON that
// comes back — extra context, or a block. Captures:
//   hooks-wiring.txt — the plugin root: hooks.json and its launcher
//   hooks.txt        — bro hooks in a scratch repo (origin ThePlenkov/bro,
//                      so the prompt-submit gate line reads the live PR)
//   hooks-armed.txt  — one open drill frame seen from two sessions
const source =
  'Real commands, real output: bro hooks from ThePlenkov/bro main in a scratch repo; payloads are the JSON an agent host pipes on stdin, jq unwraps hookSpecificOutput. Host and agent turns are dramatized; long lines are trimmed with …';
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
    'Real commands, real output: jq and grep over hooks.json and hooks/run.sh at the ThePlenkov/bro plugin root. The narration is dramatized.',
  links: [repoLink('hooks.json', 'hooks.json'), repoLink('hooks/run.sh', 'run.sh')],
  steps: [
    cmd("jq -r 'keys_unsorted[]' hooks.json"),
    ...out('SessionStart\nPostCompaction\nUserPromptSubmit\nPostToolUse\nStop\nPermissionRequest'),
    say('The host fires these. Each one runs the same launcher:'),
    cmd("jq -r '.Stop[0].hooks[0].command' hooks.json"),
    // The captured line is shell text: the host expands the variable, not JS.
    // eslint-disable-next-line no-template-curly-in-string
    // biome-ignore lint/suspicious/noTemplateCurlyInString: verbatim captured output
    ...out('"${DEVIN_PLUGIN_ROOT}/hooks/run.sh" stop || true', 'ok'),
    say('…which hands the event to bro hooks. The || true: a hook never breaks the session.'),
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
    turn('host', 'SessionStart → bro hooks session-start'),
    cmd('bro hooks session-start < start.json | jq -r .hookSpecificOutput.additionalContext'),
    ...out('bro state — resume from here:\nbeads ready:'),
    ...out('  bro-ehs add sweep open staleness leg', 'ok'),
    ...out(ELLIPSIS, 'dim'),
    say('Ready beads, open frames, PR gates — in context before the agent reads a word.'),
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
    turn('host', 'UserPromptSubmit → bro hooks prompt-submit'),
    cmd('cat prompt.json'),
    ...out(
      '{"session_id":"demo-1","prompt":"fix the review threads on https://github.com/ThePlenkov/bro/pull/1558"}',
      'dim'
    ),
    cmd('bro hooks prompt-submit < prompt.json | jq -r .hookSpecificOutput.additionalContext'),
    ...out(
      `pr [#1558](https://github.com/ThePlenkov/bro/pull/1558): gate BLOCKED (14 unresolved review thread(s); ${ELLIPSIS}`,
      'warn'
    ),
    say('The prompt named a PR, so the hook attached its live gate.'),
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
    turn('worker', 'claims a bead… then tries to stop'),
    cmd('bd update bro-ehs --claim'),
    ...out('✓ Updated issue: bro-ehs — add sweep open staleness leg', 'ok'),
    turn('host', 'Stop → bro hooks stop'),
    cmd('bro hooks stop < stop.json'),
    ...out(`{"decision":"block","reason":"bro: claimed beads open: bro-ehs ${ELLIPSIS}`, 'bad'),
    say('Stop answers block: the agent keeps working until the claim is closed.'),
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
    turn('host', 'PostToolUse → bro hooks post-tool'),
    cmd('bro hooks post-tool < tool.json | wc -c'),
    ...out('0', 'dim'),
    say('Silent — yet the drill armed this stop gate.'),
    cmd('bro hooks stop < other-stop.json | jq -r .hookSpecificOutput.additionalContext'),
    ...out(
      'bro: drill frame open: bro-32q "CI: webhook relay test times out" [depth=0] — close with `bro drill up --result "…"` (opened outside this session — informational)',
      'dim'
    ),
    cmd('bro hooks stop < stop.json'),
    ...out(`{"decision":"block","reason":"bro: drill frame open: bro-32q ${ELLIPSIS}`, 'bad'),
    say('A sibling gets context; the opener gets a block.'),
  ],
};

export const hooks: AgentScene[] = [wiring, sessionStart, promptSubmit, stop, armed];
