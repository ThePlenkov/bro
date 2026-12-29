/** `live-workers` probe implementation — a leaf beside the guard
 *  registry so the registry file stays the closed name table and tests
 *  pin this predicate without the probe graph (the herdr-open.ts
 *  pattern). */
import { agentRegistryPathAsync, readAgentRegistryFileAsync } from '@broject/core';
import type { NamedProbe } from '@broject/guard';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** `live-workers` — the dormancy guard's predicate: fires while the
 *  repo's bro agent registry holds workers that were never stopped and
 *  are younger than `args.maxAgeHours` (default 24 — older rows are
 *  phantoms the fleet plane should prune, not turn-end blockers; the
 *  known false positive is a row whose `down` failed, and the detail
 *  names it so the orchestrator prunes instead of fighting the gate).
 *  `args.maxAgeHours` accepts hours as a number or an "12h"/"45m"/"2d"
 *  spelling. Fail modes are `{ ok: false }` — a predicate that can't
 *  verify does not block a turn end. */

/** The file is external data, so the probe verifies the loose shape it
 *  reads instead of trusting the registry type's required fields at the
 *  boundary. */
type LiveRegistryRow = {
  stopped?: unknown;
  exitStatus?: unknown;
  spawnedAt?: unknown;
  agentId?: unknown;
};

type LiveWorker = { step: string; row: LiveRegistryRow; born: number };
type RegistryRead = { rows: Record<string, LiveRegistryRow> } | { detail: string };

async function readWorkerRegistry(input: { dir: string }): Promise<RegistryRead> {
  try {
    const path = await agentRegistryPathAsync(input.dir);
    if (path === null) return { detail: 'no agent registry' };
    return { rows: await readAgentRegistryFileAsync(path) };
  } catch (err) {
    return { detail: `unreadable registry: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function collectLiveWorkers(input: {
  rows: Record<string, LiveRegistryRow>;
  now: number;
  maxAgeMs: number;
}): LiveWorker[] {
  return Object.entries(input.rows).flatMap(([step, row]) => {
    const born = typeof row.spawnedAt === 'string' ? Date.parse(row.spawnedAt) : Number.NaN;
    const terminal = row.stopped === true || row.exitStatus !== undefined;
    // a future stamp is clock skew or a torn row, not proof of death —
    // for a stop guard it reads as age-zero live rather than vanishing
    const live = !terminal && Number.isFinite(born) && input.now - born < input.maxAgeMs;
    return live ? [{ step, row, born }] : [];
  });
}

function workerAge(ms: number): string {
  if (ms < HOUR_MS) return `${Math.max(1, Math.round(ms / 60_000))}m`;
  if (ms < DAY_MS) return `${Math.round(ms / HOUR_MS)}h`;
  return `${Math.round(ms / DAY_MS)}d`;
}

function liveWorkersDetail(input: { live: LiveWorker[]; now: number }): string {
  const detail = input.live
    .map(({ step, row, born }) => {
      const agentId = typeof row.agentId === 'string' && row.agentId !== '' ? row.agentId : 'no-id';
      return `${step} (${agentId}, ${workerAge(input.now - born)})`;
    })
    .join('; ');
  return `${input.live.length} live worker(s): ${detail}`;
}

export const liveWorkersProbe: NamedProbe = async (args, dir) => {
  const registry = await readWorkerRegistry({ dir });
  if ('detail' in registry) return { ok: false, detail: registry.detail };
  const maxAge = parseAgeMs(args?.maxAgeHours ?? 24);
  if ('error' in maxAge) return { ok: false, detail: maxAge.error };
  const now = Date.now();
  const live = collectLiveWorkers({ rows: registry.rows, now, maxAgeMs: maxAge.ms });
  if (live.length === 0) return { ok: false, detail: 'no live workers' };
  return { ok: true, detail: liveWorkersDetail({ live, now }) };
};

const AGE_UNIT_MS = new Map([
  ['h', HOUR_MS],
  ['m', 60_000],
  ['d', DAY_MS],
]);

/** Parse the age ceiling. `Number` is the numeric grammar — scientific
 *  notation is harmless here — while the one-letter unit suffix stays
 *  explicit. Malformed, negative, and non-finite input is an error the
 *  probe reports, never a silent zero or infinite floor. */
function parseAgeMs(raw: unknown): { ms: number } | { error: string } {
  const text = String(raw ?? '').trim();
  if (text === '') return { error: 'bad maxAgeHours: empty' };
  const factor = AGE_UNIT_MS.get(text.at(-1) ?? '');
  const numberText = (factor === undefined ? text : text.slice(0, -1)).trimEnd();
  const bad = { error: `bad maxAgeHours: ${String(raw)}` };
  if (numberText === '') return bad;
  const value = Number(numberText);
  if (!Number.isFinite(value)) return bad;
  if (value < 0) return bad;
  return { ms: value * (factor ?? HOUR_MS) };
}
