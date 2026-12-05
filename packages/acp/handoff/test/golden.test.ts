import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { transcodeJournalFile } from '../src/index.ts';
import { renderSeed } from '../src/render.ts';

const fixture = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'walled-session.events.jsonl'
);

test('golden: the real walled journal transcodes to an interrupted package', () => {
  const pkg = transcodeJournalFile(fixture);
  // the fixture is a truncated real journal — a turn started and never ended
  assert.equal(pkg.halt.state, 'interrupted');
  // the task contract survived verbatim — it is the fleet worker's prompt
  assert.ok(pkg.task !== null && pkg.task.includes('autonomous implementation agent'));
  assert.ok(pkg.task.length > 500, 'task is never truncated');
  // provenance rides the journal rows
  assert.equal(pkg.provenance.bead, 'bro-aa4bf');
  assert.equal(pkg.provenance.sessionId, 'ses_dd280952bffeoF1KunnOoM1zXw');
  // the digest carries real work: shell commands ran
  assert.ok(pkg.digest.commands.length > 0, 'commands extracted from real tool calls');
  // the archive path is stamped for the render's grep pointer
  assert.equal(pkg.archivePath, fixture);
  // the tail carries the agent's verbatim reasoning — not empty, line-bounded
  assert.ok(pkg.tail.length > 1000, 'tail carries real reasoning');
  // the interruption left tool calls in flight — the half-state is visible
  assert.ok(pkg.halt.inFlight.length > 0, 'in-flight tool calls detected');
  // cwd rode the tool calls
  assert.equal(pkg.provenance.cwd, '/home/pepl/projects/bro--bro-aa4bf');
});

test('golden: the render carries the halt banner first and the grep pointer', () => {
  const pkg = transcodeJournalFile(fixture);
  const md = renderSeed(pkg);
  assert.ok(
    md.indexOf('## Halt state') < md.indexOf('## The task'),
    'halt banner precedes the task'
  );
  assert.ok(md.includes('interrupted mid-turn'));
  assert.ok(md.includes(fixture), 'the render points at the greppable journal');
  assert.ok(md.includes('## The task — verbatim'));
});

test('golden: determinism — same file, same bytes', () => {
  assert.equal(
    renderSeed(transcodeJournalFile(fixture)),
    renderSeed(transcodeJournalFile(fixture))
  );
});
