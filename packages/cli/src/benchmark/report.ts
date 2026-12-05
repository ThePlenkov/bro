import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { PairedResultRow } from './collector.ts';

const rowSchema = z.object({
  taskId: z.string().min(1),
  revision: z.string().min(1),
  runId: z.string().min(1),
  variant: z.enum(['bare', 'bro', 'native']),
  model: z.string().min(1),
  startedAt: z.string(),
  finishedAt: z.string(),
  timeToGreenMs: z.number().int().nonnegative(),
  humanInterventions: z.number().int().nonnegative(),
  controlPlaneCalls: z.number().int().nonnegative(),
  tokens: z.object({
    input: z.number().int().nonnegative(),
    output: z.number().int().nonnegative(),
    cacheRead: z.number().int().nonnegative(),
    cacheWrite: z.number().int().nonnegative(),
  }),
  duplicateWorkCount: z.number().int().nonnegative(),
  abandonedWorkCount: z.number().int().nonnegative(),
  mergedFindingsWithoutFollowup: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative().nullable(),
  contextPeakTokens: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  actRounds: z.number().int().nonnegative(),
  wallMs: z.number().int().nonnegative(),
  repeat: z.number().int().positive(),
  outcome: z.enum(['pass', 'fail', 'partial']),
  notes: z.string().optional(),
});

export interface BenchmarkReport {
  raw: PairedResultRow[];
  aggregate: {
    weighting: 'equal task-model-arm';
    repeats: number;
    pilot: boolean;
    groups: Array<{
      taskId: string;
      model: string;
      arm: string;
      points: number[];
      median: number | null;
      iqr: number | null;
      outcomes: Record<string, number>;
    }>;
    deltas: Array<{ taskId: string; model: string; repeat: number; arm: string; wallMs: number }>;
  };
  unknowns: string[];
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 !== 0) return sorted.at(middle) ?? null;
  const pair = sorted.slice(middle - 1, middle + 1);
  return pair.reduce((total, value) => total + value, 0) / pair.length;
}

function iqr(values: number[]): number | null {
  if (values.length < 2) return values.length === 1 ? 0 : null;
  const sorted = [...values].sort((a, b) => a - b);
  const q = (p: number): number => sorted[Math.floor((sorted.length - 1) * p)];
  return q(0.75) - q(0.25);
}

function groupRows(rows: PairedResultRow[]): BenchmarkReport['aggregate']['groups'] {
  const groups = new Map<string, PairedResultRow[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.taskId, row.model, row.variant]);
    const existing = groups.get(key) ?? [];
    existing.push(row);
    groups.set(key, existing);
  }
  return [...groups].map(([, values]) => ({
    taskId: values[0].taskId,
    model: values[0].model,
    arm: values[0].variant,
    points: values.map(row => row.wallMs),
    median: median(values.map(row => row.wallMs)),
    iqr: iqr(values.map(row => row.wallMs)),
    outcomes: values.reduce<Record<string, number>>((counts, row) => {
      counts[row.outcome] = (counts[row.outcome] ?? 0) + 1;
      return counts;
    }, {}),
  }));
}

function pairedDeltas(rows: PairedResultRow[]): BenchmarkReport['aggregate']['deltas'] {
  const byBlock = new Map<string, PairedResultRow[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.taskId, row.model, row.repeat]);
    byBlock.set(key, [...(byBlock.get(key) ?? []), row]);
  }
  return [...byBlock.values()].flatMap(block => {
    const bareRows = block.filter(row => row.variant === 'bare');
    if (bareRows.length === 0) return [];
    const bareWallMs = bareRows.reduce((total, row) => total + row.wallMs, 0) / bareRows.length;
    return block
      .filter(row => row.variant !== 'bare')
      .map(row => ({
        taskId: row.taskId,
        model: row.model,
        repeat: row.repeat,
        arm: row.variant,
        wallMs: row.wallMs - bareWallMs,
      }));
  });
}

export function buildBenchmarkReport(rows: readonly PairedResultRow[]): BenchmarkReport {
  const raw = rows.map(row => rowSchema.parse(row));
  const unknowns = raw.filter(row => row.costUsd === null).map(row => `${row.runId}: costUsd`);
  const groups = groupRows(raw);
  const repeats = raw.length === 0 ? 0 : Math.max(...raw.map(row => row.repeat));
  return {
    raw,
    aggregate: {
      weighting: 'equal task-model-arm',
      repeats,
      pilot: repeats < 3,
      groups,
      deltas: pairedDeltas(raw),
    },
    unknowns,
  };
}

export function readBenchmarkRows(path: string): PairedResultRow[] {
  const rows: PairedResultRow[] = [];
  for (const [index, line] of readFileSync(path, 'utf8').split('\n').entries()) {
    if (line.trim() === '') continue;
    const lineNumber = index + 1;
    try {
      rows.push(rowSchema.parse(JSON.parse(line) as unknown));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Invalid benchmark row at line ${lineNumber}: ${message}`, {
        cause: error,
      });
    }
  }
  return rows;
}
