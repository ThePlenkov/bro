/** Shared filesystem fixtures for the wakePipeline suites — one owner
 *  for the repo plane, journal-row writer, and stable identities. */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testRepoInit } from '@broject/core';
import { parse } from 'smol-toml';
import { parsePipelineFormula } from './formula.ts';
import { appendJournalRow, type JournalRow, pipelineDir } from './journal.ts';

export const SHA = 'cafebabe';
export const CUSTOMER = 'customer-1';
export const ITEM = 'bro-wake1';
export const TS = '2026-01-01T00:00:00.000Z';

/** A ship evidence tail — the formula shape evidence wake tests share. */
export const SHIP_TAIL = parsePipelineFormula(
  parse(`
version = 1
[[stages]]
name = "evidence"
engine = "evidence"
verdicts = ["proven", "red", "unverifiable", "fix-forward", "revert"]
[transitions]
evidence = { proven = "end", red = "park", unverifiable = "park", fix-forward = "end", revert = "end" }
`)
);

export const tmp = () => mkdtempSync(join(tmpdir(), 'pipeline-wake-'));

/** A repo with an empty pipeline plane. */
export const repo = () => {
  const dir = tmp();
  testRepoInit(dir);
  const d = pipelineDir({ dir });
  assert.ok(d !== null);
  return { dir, d };
};

const row = (over: Partial<JournalRow>): JournalRow => ({
  run_id: 'R1',
  item: ITEM,
  seq: 1,
  stage: 'classify',
  intent: 'judge',
  attempt: 1,
  formula_sha: SHA,
  ts: TS,
  customer: CUSTOMER,
  ...over,
});

/** A journal file's rows — seqs auto-assigned unless overridden. */
export const writeRun = (
  d: string,
  runId: string,
  item: string,
  stages: { stage: string; intent: string; verdict?: string; extra?: Partial<JournalRow> }[]
): void => {
  const file = join(d, `${runId}.journal.jsonl`);
  stages.forEach((s, i) => {
    appendJournalRow(
      file,
      row({
        run_id: runId,
        item,
        seq: i + 1,
        stage: s.stage,
        intent: s.intent,
        ...(s.verdict !== undefined ? { verdict: s.verdict } : {}),
        ...s.extra,
      })
    );
  });
};

/** A settled-tail run parked at accept's emit — the customer-wait
 *  anchor every verdict test shares. */
export const acceptPending = (d: string, runId = 'R1', item = ITEM): void => {
  writeRun(d, runId, item, [
    { stage: 'classify', intent: 'judge', verdict: 'solo' },
    { stage: 'route', intent: 'judge', verdict: 'spawn' },
    { stage: 'intake', intent: 'spec', verdict: 'accepted' },
    { stage: 'work', intent: 'spawn', verdict: 'done' },
    { stage: 'verify', intent: 'verify', verdict: 'verified' },
    { stage: 'review', intent: 'judge', verdict: 'push' },
    { stage: 'accept', intent: 'emit' }, // verdict-less — the pending anchor
  ]);
};
