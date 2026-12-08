/**
 * The spawn decision's journal row — ONE self-describing row per spawn
 * (design §6).
 *
 * The spawn verdict SUBSUMES routing for that spawn: the spawn path
 * never also runs `decideRoute`, so a spawn journals exactly one row and
 * that row says what it is. The row rides the existing decision journal
 * (`kind: 'spawn'`, stage answers under a `spawn` payload carrying the
 * questions, the probabilities and the filters) — and bench replay gains
 * a discriminator that SKIPS it in route scoring instead of reading an
 * empty candidate set as a failed route decision.
 *
 * Written in shadow and enforce alike: shadow's whole point is the
 * journal. A store that cannot take the row costs the row, never the
 * spawn (every ledger write is best-effort).
 */
import type { SpawnDecision } from './spawn-decide.ts';
import { textHash } from '@broject/router-store';
import { journalDecision } from './context.ts';

/** The payload the row carries under `stageAnswers.spawn` — the shape a
 *  card and a replay both read. */
export interface SpawnJournalPayload {
  kind: 'spawn';
  version: 2;
  taskHash: string;
  questions: string[];
  probabilities: Record<string, number>;
  topAnswers?: Record<string, string>;
  pending?: string[];
  filtersFired: string[];
  status: SpawnDecision['status'];
  capacity?: string;
  profile?: string;
  agentKind?: string;
  model?: string;
  lane?: string;
  modelId?: string;
  ms: number;
  reason?: string;
  /** the mode the decision ran under — shadow journals, enforce binds */
  mode: 'shadow' | 'enforce';
}

export interface JournalSpawnInput {
  dir: string;
  taskDigest: string;
  needs?: readonly string[];
  decision: SpawnDecision;
  mode: 'shadow' | 'enforce';
  /** the caller's links — the bead the spawn serves, when known */
  beadId?: string;
}

function spawnPayload(input: JournalSpawnInput, taskHash: string): SpawnJournalPayload {
  const { decision: d } = input;
  return {
    kind: 'spawn',
    version: 2,
    taskHash,
    questions: ['isolate_worthwhile', 'capacity', 'profile', 'agent_kind', 'lane'],
    probabilities: d.probabilities,
    ...(d.topAnswers === undefined ? {} : { topAnswers: d.topAnswers }),
    ...(d.pending === undefined ? {} : { pending: d.pending }),
    filtersFired: d.filtersFired,
    status: d.status,
    ms: Math.round(d.ms),
    mode: input.mode,
    ...(d.capacity === undefined ? {} : { capacity: d.capacity }),
    ...(d.profile === undefined ? {} : { profile: d.profile }),
    ...(d.kind === undefined ? {} : { agentKind: d.kind }),
    ...(d.model === undefined ? {} : { model: d.model }),
    ...(d.lane === undefined ? {} : { lane: d.lane }),
    ...(d.modelId === undefined ? {} : { modelId: d.modelId }),
    ...(d.reason === undefined ? {} : { reason: d.reason }),
  };
}

function linksOf({ decision, beadId }: JournalSpawnInput) {
  return {
    ...(decision.kind === undefined ? {} : { provider: decision.kind }),
    ...(decision.model === undefined ? {} : { model: decision.model }),
    ...(beadId === undefined ? {} : { beadId }),
  };
}

/** Write the raw task only through the retention-controlled text column. */
export async function journalSpawnDecision(
  input: JournalSpawnInput
): Promise<{ decisionId: string; recorded: boolean }> {
  const taskHash = textHash(input.taskDigest);
  return journalDecision({
    dir: input.dir,
    kind: 'spawn',
    taskText: input.taskDigest,
    task: { digest: taskHash, needs: input.needs ?? [] },
    // the spawn row is self-describing: no route candidates, no table
    stages: { spawn: spawnPayload(input, taskHash) },
    // `picked` names the surface — a spawn row can never be mistaken for
    // a model/formula pick in the journal listing
    picked: 'spawn',
    ...linksOf(input),
  });
}

function isMarker(json: string | null, matches: (value: unknown) => boolean): boolean {
  if (json === null) return false;
  try {
    return matches(JSON.parse(json));
  } catch {
    return false;
  }
}

/** Old route-shaped rows without a durable marker are indistinguishable
 * from ordinary route decisions; do not infer their surface. */
export function isSpawnRow(
  stages: string | null,
  picked: string | null,
  task: string | null = null
): boolean {
  return (
    picked === 'spawn' ||
    isMarker(
      task,
      value => (value as { decisionSurface?: string } | null)?.decisionSurface === 'spawn'
    ) ||
    isMarker(
      stages,
      value => (value as { spawn?: { kind?: string } } | null)?.spawn?.kind === 'spawn'
    )
  );
}
