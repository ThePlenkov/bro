import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { groups, scenes } from '../site/src/scenes/index.ts';
import {
  type AgentScene,
  blockOf,
  ELLIPSIS,
  provenance,
  type StepKind,
} from '../site/src/scenes/model.ts';
import {
  advance,
  compile,
  duration,
  END_HOLD,
  FIRST_FRAME_HOLD,
  finished,
  SCENE_BUDGET,
  START,
} from '../site/src/scenes/timeline.ts';

interface Block {
  cmd: string;
  lines: string[];
}

// The captures: transcripts of the real runs the scenes replay. Several
// one-feature scenes may replay one capture. A scene naming a capture not
// listed here fails the honesty test rather than skipping it.
const CAPTURES = [
  'flagship',
  'brouter',
  'hooks',
  'hooks-wiring',
  'hooks-armed',
  'wtf',
  'praise',
  'drill',
  'sdd',
  'events',
  'orchestration',
  'mesh',
  'learn',
  'guard',
  'mode',
];
const captureDir = join(import.meta.dirname, '../site/captures');
const fromFile = (id: string) => () => readFileSync(join(captureDir, `${id}.txt`), 'utf8');
const captures = new Map<string, () => string>(CAPTURES.map(id => [id, fromFile(id)]));

// A capture is a transcript of real runs: "$ <command>" then its output.
function readCapture(id: string): Block[] {
  const read = captures.get(id);
  if (!read) throw new Error(`no capture ${id} — add site/captures/${id}.txt and list it`);
  const text = read();
  const blocks: Block[] = [];
  for (const line of text.split('\n')) {
    if (line.startsWith('$ ')) blocks.push({ cmd: line.slice(2), lines: [] });
    else blocks.at(-1)?.lines.push(line);
  }
  return blocks;
}

// shown "…" elides; shown "x…" is a trimmed prefix of a real line; else exact
function shows(real: string, shown: string): boolean {
  if (!shown.endsWith(ELLIPSIS)) return real === shown;
  return real.startsWith(shown.slice(0, -ELLIPSIS.length));
}

// Walk the scene against its capture in order: each cmd must be a captured
// command (after the previous one), each out line a line of that command's
// captured output (after the previous match). Returns the first violation.
interface Walk {
  block: number;
  line: number;
  error?: string;
}

type Check = (capture: Block[], walk: Walk, text: string) => Walk;

const checkCmd: Check = (capture, walk, text) => {
  const block = capture.findIndex((b, i) => i > walk.block && b.cmd === text);
  return block < 0 ? { ...walk, error: `command not in capture: ${text}` } : { block, line: -1 };
};

const checkOut: Check = (capture, walk, text) => {
  if (text === ELLIPSIS) return walk;
  const lines = capture[walk.block]?.lines ?? [];
  const line = lines.findIndex((real, i) => i > walk.line && shows(real, text));
  return line < 0 ? { ...walk, error: `output not in capture: ${text}` } : { ...walk, line };
};

// Only the kinds the model classifies as `captured` claim to be real; the
// dramatized kinds (user, think, hook, agent) are framing by design. A
// captured kind with no check would pass anything, so the table is total
// over captured kinds — see 'every captured kind has a check' below.
const checks = new Map<StepKind, Check>([
  ['cmd', checkCmd],
  ['out', checkOut],
]);
const capturedKinds = (Object.keys(provenance) as StepKind[]).filter(
  kind => provenance[kind] === 'captured'
);

function firstFabrication(scene: AgentScene): string | undefined {
  const capture = readCapture(scene.capture);
  let walk: Walk = { block: -1, line: -1 };
  for (const step of scene.steps) {
    const check = checks.get(step.kind);
    if (check && 'text' in step) walk = check(capture, walk, step.text);
    if (walk.error) return walk.error;
  }
  return undefined;
}

for (const scene of scenes) {
  test(`${scene.id}: every command and output line comes from a real run`, () => {
    assert.equal(firstFabrication(scene), undefined);
  });

  test(`${scene.id}: first person — you type before the system reacts`, () => {
    const first = scene.steps.findIndex(s => blockOf[s.kind] !== null);
    assert.equal(
      scene.steps[first]?.kind,
      'user',
      `${scene.id} opens with ${scene.steps[first]?.kind}`
    );
  });

  test(`${scene.id}: every output line belongs to a tool call`, () => {
    let inTool = false;
    for (const step of scene.steps) {
      if (step.kind === 'out') assert.ok(inTool, `${scene.id}: orphan output ${step.text}`);
      inTool = step.kind === 'cmd' || (inTool && step.kind === 'out');
    }
  });

  test(`${scene.id}: frames carry their block kind`, () => {
    for (const f of compile(scene)) assert.equal(f.block, blockOf[f.step.kind]);
  });

  test(`${scene.id}: playback steps through every frame, then finishes`, () => {
    const frames = compile(scene);
    let cursor = START;
    let ticks = 0;
    for (let tick = advance(frames, cursor); tick.next !== null; tick = advance(frames, cursor)) {
      cursor = tick.next;
      ticks += 1;
    }
    assert.deepEqual(cursor, finished(frames));
    const chars = frames.reduce((n, f) => n + f.chars.length, 0);
    assert.equal(ticks, frames.length + chars);
  });
}

// One feature per case, understood at a glance: every case plays in under
// SCENE_BUDGET, then loops — a longer story is a group of cases.
for (const scene of scenes) {
  test(`${scene.id}: the case plays in 3–10 seconds`, () => {
    const ms = duration(compile(scene));
    assert.ok(ms >= 3_000 && ms <= SCENE_BUDGET, `${scene.id} runs ${ms}ms`);
  });

  test(`${scene.id}: one feature — at most three commands`, () => {
    const cmds = scene.steps.filter(s => s.kind === 'cmd').length;
    assert.ok(cmds >= 1 && cmds <= 3, `${scene.id} types ${cmds} commands`);
  });
}

// The server renders the first case finished; hydration holds that frame
// instead of wiping it — long enough to read, never longer than a case.
test('the prerendered first frame is held, not wiped, after hydration', () => {
  assert.ok(FIRST_FRAME_HOLD >= END_HOLD && FIRST_FRAME_HOLD <= SCENE_BUDGET);
});

test('every case has a unique id and a sidebar label', () => {
  assert.equal(new Set(scenes.map(s => s.id)).size, scenes.length);
  for (const s of scenes) assert.ok(s.label.trim() && s.blurb.trim(), s.id);
});

test('every group is labelled and described, with unique labels inside', () => {
  assert.equal(new Set(groups.map(g => g.id)).size, groups.length);
  for (const g of groups) {
    assert.ok(g.label.trim() && g.blurb.trim() && g.scenes.length > 0, g.id);
    assert.equal(new Set(g.scenes.map(s => s.label)).size, g.scenes.length, g.id);
  }
});

test('the gallery prioritizes capabilities, not mechanisms', () => {
  const ids = groups.map(g => g.id);
  assert.deepEqual(ids, [
    'feedback',
    'reflection',
    'orchestration',
    'mesh',
    'routing',
    'debugging',
    'planning',
    'comms',
    'hooks',
  ]);
  assert.deepEqual(
    groups[0]?.scenes.map(scene => scene.id),
    ['gate', 'threads', 'merge', 'debt', 'debt-next', 'next', 'prompt-submit', 'stop-gate']
  );
});

const groupScenes = (id: string): string[] =>
  groups.find(g => g.id === id)?.scenes.map(s => s.id) ?? [];

test('one scene per command: /wtf and /spec each tell their whole lifecycle', () => {
  assert.deepEqual(groupScenes('reflection'), ['wtf', 'learn', 'praise']);
  assert.deepEqual(groupScenes('planning'), ['spec']);
});

test('mesh federation tells the cross-rig lifecycle: request, claim & done, accept', () => {
  assert.deepEqual(groupScenes('mesh'), ['mesh-request', 'mesh-work', 'mesh-accept']);
  for (const id of groupScenes('mesh')) {
    assert.equal(scenes.find(s => s.id === id)?.capture, 'mesh', id);
  }
});

test('the hooks system shows what is armed: wiring, mode, events, guards', () => {
  assert.deepEqual(groupScenes('hooks'), [
    'hook-wiring',
    'mode',
    'session-start',
    'armed',
    'guard',
  ]);
});

test('drill is debugging & research — context isolation, not self-reflection', () => {
  assert.deepEqual(groupScenes('debugging'), ['drill-down', 'drill-up']);
  assert.ok(!groupScenes('reflection').some(id => id.startsWith('drill')));
});

test('the reflection group ships /wtf, typed by you', () => {
  const reflection = groups.find(g => g.id === 'reflection');
  const wtf = reflection?.scenes.find(s => s.label === '/wtf');
  assert.ok(wtf);
  const typed = wtf.steps.find(s => s.kind === 'user');
  assert.ok(typed && 'text' in typed && typed.text.startsWith('/wtf '));
  assert.ok(compile(wtf).some(f => f.step.kind === 'user' && f.chars.length > 0));
});

// /praise is planned, not shipped. Its scene is a placeholder: the only
// `bro praise` it runs is the real refusal, and it says so out loud. When
// praise ships, re-capture its real output and drop this pin.
test('/praise is a placeholder — the CLI refuses it and the scene says so', () => {
  const praise = scenes.find(s => s.id === 'praise');
  assert.ok(praise);
  const shown = praise.steps.map(s => ('text' in s ? s.text : ''));
  const ran = shown.findIndex(t => t.startsWith('bro praise '));
  assert.ok(ran >= 0, 'praise runs the command it claims is missing');
  assert.equal(shown[ran + 1], 'unknown command: praise');
  const said = praise.steps.filter(s => s.kind === 'agent').map(s => s.text);
  assert.ok(
    said.some(t => t.includes('not shipped')),
    'the agent names it unshipped'
  );
  assert.match(praise.source, /not shipped/);
});

test('every committed capture is listed, and every listed capture is replayed', () => {
  const files = readdirSync(captureDir)
    .filter(f => f.endsWith('.txt'))
    .map(f => f.slice(0, -'.txt'.length))
    .sort();
  assert.deepEqual(files, [...CAPTURES].sort());
  const used = new Set(scenes.map(s => s.capture));
  for (const id of CAPTURES) assert.ok(used.has(id), `capture ${id} is replayed by no scene`);
});

test('every captured kind has a check, and only captured kinds are checked', () => {
  assert.deepEqual([...checks.keys()].sort(), [...capturedKinds].sort());
});

test('dramatized kinds pass unchecked — the narration is framing by design', () => {
  const first = scenes[0];
  assert.ok(first);
  const framed: AgentScene = {
    ...first,
    steps: [
      { kind: 'user', text: 'a prompt no capture holds' },
      { kind: 'think', text: 'reasoning no capture holds' },
      { kind: 'hook', event: 'Stop', text: 'a trace no capture holds' },
      ...first.steps,
      { kind: 'agent', text: 'a reply no capture holds' },
    ],
  };
  assert.equal(firstFabrication(framed), undefined);
});

test('a fabricated command is caught', () => {
  const first = scenes[0];
  assert.ok(first);
  const forged: AgentScene = {
    ...first,
    steps: [...first.steps, { kind: 'cmd', text: 'bro act merge --force' }],
  };
  assert.ok(firstFabrication(forged)?.startsWith('command not in capture'));
});

test('a fabricated output line is caught behind dramatized bits', () => {
  const first = scenes[0];
  assert.ok(first);
  const forged: AgentScene = {
    ...first,
    steps: [
      ...first.steps,
      { kind: 'hook', event: 'Stop', text: 'gate check' },
      { kind: 'agent', text: 'all green' },
      { kind: 'out', text: 'exit_gate=OK — merged', tone: 'ok' },
    ],
  };
  assert.ok(firstFabrication(forged)?.startsWith('output not in capture'));
});

test('a fabricated output line is caught', () => {
  const first = scenes[0];
  assert.ok(first);
  const forged: AgentScene = {
    ...first,
    steps: [...first.steps, { kind: 'out', text: 'exit_gate=OK — merged', tone: 'ok' }],
  };
  assert.ok(firstFabrication(forged)?.startsWith('output not in capture'));
});
