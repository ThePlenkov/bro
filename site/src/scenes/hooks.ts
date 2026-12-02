import { type AgentScene, cmd, pause, say, turn, type Tone, type Step } from './model.ts';

// Hooks at work: the agent host fires bro's lifecycle hooks and pipes each
// one its JSON payload. Every cmd/out line is from site/captures/hooks.txt —
// bro built from ThePlenkov/bro main in a scratch repo (origin
// ThePlenkov/bro, so the prompt-submit gate line reads the live PR).
const gh = (path: string, label: string) => ({
  label,
  href: `https://github.com/ThePlenkov/bro/blob/main/${path}`,
});

// Hook output is deliberately kept as text-only scene data. It is rendered by
// React as text, never interpreted as markup.
const textOutput = (block: string, tone: Tone = 'plain'): Step[] =>
  block.split('\n').map(text => ({ kind: 'out', text, tone }));

export const hooks: AgentScene = {
  id: 'hooks',
  label: 'hooks',
  blurb: 'context in on start, a gate on stop',
  title: 'bro hooks — the session lifecycle, wired',
  cwd: '~/bro',
  source:
    'Real commands, real output: bro hooks from ThePlenkov/bro main in a scratch repo; payloads are the JSON an agent host pipes on stdin, jq unwraps hookSpecificOutput. The host and agent turns are dramatized.',
  links: [gh('packages/cli/src/commands/hooks.ts', 'hooks.ts')],
  steps: [
    turn('host', 'SessionStart → bro hooks session-start'),
    cmd('bro hooks session-start < start.json | jq -r .hookSpecificOutput.additionalContext'),
    ...textOutput('bro state — resume from here:\nbeads ready:'),
    ...textOutput('  bro-ehs add sweep open staleness leg', 'ok'),
    ...textOutput(
      'parallel-friendly: run work in a linked worktree — `bro work enter <slug>`; finish with `bro work leave`; `bro work list` shows siblings',
      'dim'
    ),
    turn('host', 'UserPromptSubmit → bro hooks prompt-submit'),
    cmd('cat prompt.json'),
    ...textOutput(
      '{"session_id":"demo-1","prompt":"fix the review threads on https://github.com/ThePlenkov/bro/pull/1558"}',
      'dim'
    ),
    cmd('bro hooks prompt-submit < prompt.json | jq -r .hookSpecificOutput.additionalContext'),
    ...textOutput(
      'pr [#1558](https://github.com/ThePlenkov/bro/pull/1558): gate BLOCKED (14 unresolved review thread(s); 1 failing check(s); merge conflicts) — `bro act status`',
      'warn'
    ),
    say('The prompt named a PR — the hook added its live gate before the agent read a word.'),
    turn('worker', 'claiming the ready bead'),
    cmd('bd update bro-ehs --claim'),
    ...textOutput('✓ Updated issue: bro-ehs — add sweep open staleness leg', 'ok'),
    pause(400),
    say('…and trying to call it a day with the claim still open.'),
    turn('host', 'Stop → bro hooks stop'),
    cmd('bro hooks stop < stop.json'),
    ...textOutput(
      '{"decision":"block","reason":"bro: claimed beads open: bro-ehs add sweep open staleness leg — close (`bd close <id>`) or release the claim before stopping"}',
      'bad'
    ),
    turn('worker', 'blocked — close the claim first'),
    cmd('bd close bro-ehs --reason shipped'),
    ...textOutput('✓ Closed bro-ehs — add sweep open staleness leg: shipped', 'ok'),
    turn('host', 'Stop → bro hooks stop'),
    cmd('bro hooks stop < stop.json | wc -c'),
    ...textOutput('0', 'ok'),
    say('Zero bytes: nothing open, nothing to say. The session ends clean.'),
  ],
};
