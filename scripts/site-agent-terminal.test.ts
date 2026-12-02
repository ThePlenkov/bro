import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { scenes } from '../site/src/scenes/index.ts';
import { type AgentScene, ELLIPSIS, type Step } from '../site/src/scenes/model.ts';
import { advance, compile, duration, finished, START } from '../site/src/scenes/timeline.ts';

interface Block {
  cmd: string;
  lines: string[];
}

// Each scene's capture: the transcript of the real runs it replays. A scene
// with no entry here fails the honesty test rather than skipping it.
const fromFile = (id: string) => () =>
  readFileSync(join(import.meta.dirname, `../site/captures/${id}.txt`), 'utf8');
const captures = new Map<string, () => string>(
  ['flagship', 'brouter', 'hooks', 'sdd', 'events'].map(id => [id, fromFile(id)])
);

// A capture is a transcript of real runs: "$ <command>" then its output.
function readCapture(id: string): Block[] {
  const read = captures.get(id);
  if (!read) throw new Error(`no capture for scene ${id} — add site/captures/${id}.txt`);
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

// turn/say/pause are framing — only cmd and out lines claim to be real
const checks: Partial<Record<Step['kind'], Check>> = { cmd: checkCmd, out: checkOut };

function firstFabrication(scene: AgentScene): string | undefined {
  const capture = readCapture(scene.id);
  let walk: Walk = { block: -1, line: -1 };
  for (const step of scene.steps) {
    const check = checks[step.kind];
    if (check && 'text' in step) walk = check(capture, walk, step.text);
    if (walk.error) return walk.error;
  }
  return undefined;
}

for (const scene of scenes) {
  test(`${scene.id}: every command and output line comes from a real run`, () => {
    assert.equal(firstFabrication(scene), undefined);
  });

  test(`${scene.id}: frames carry the active persona forward`, () => {
    const frames = compile(scene);
    for (const [i, f] of frames.entries()) {
      if (f.step.kind === 'turn') assert.equal(f.persona, f.step.persona);
      else if (i > 0) assert.equal(f.persona, frames[i - 1]?.persona);
    }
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

// Gallery cases (all but the flagship) are short features: 20–45 s each.
for (const scene of scenes.slice(1)) {
  test(`${scene.id}: the case plays in 20–45 seconds`, () => {
    const ms = duration(compile(scene));
    assert.ok(ms >= 20_000 && ms <= 45_000, `${scene.id} runs ${ms}ms`);
  });
}

test('every case has a unique id and a sidebar label', () => {
  assert.equal(new Set(scenes.map(s => s.id)).size, scenes.length);
  for (const s of scenes) assert.ok(s.label.trim() && s.blurb.trim(), s.id);
});

test('the gallery opens on the flagship and ships brouter', () => {
  assert.equal(scenes[0]?.id, 'flagship');
  assert.ok(scenes.some(s => s.id === 'brouter'));
});

test('flagship plays in 30–45 seconds', () => {
  const flagship = scenes[0];
  assert.ok(flagship);
  const ms = duration(compile(flagship));
  assert.ok(ms >= 30_000 && ms <= 45_000, `flagship runs ${ms}ms`);
});

test('the flagship frames at least two agent personas', () => {
  const flagship = scenes[0];
  assert.ok(flagship);
  const personas = new Set(flagship.steps.flatMap(s => (s.kind === 'turn' ? [s.persona] : [])));
  assert.ok(personas.size >= 2);
});

test('a fabricated output line is caught', () => {
  const flagship = scenes[0];
  assert.ok(flagship);
  const forged: AgentScene = {
    ...flagship,
    steps: [...flagship.steps, { kind: 'out', text: 'exit_gate=OK — merged', tone: 'ok' }],
  };
  assert.ok(firstFabrication(forged)?.startsWith('output not in capture'));
});
