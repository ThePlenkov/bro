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
import { journalDecision } from './context.ts';

/** The payload the row carries under `stageAnswers.spawn` — the shape a
 *  card and a replay both read. */
export interface SpawnJournalPayload {
  kind: 'spawn';
  taskDigest: string;
  questions: string[];
  probabilities: Record<string, number>;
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
  decision: SpawnDecision;
  mode: 'shadow' | 'enforce';
  /** the caller's links — the bead the spawn serves, when known */
  beadId?: string;
}

/** One row, self-describing, `kind: 'spawn'`. Fail-open: returns whether
 *  the row landed. */
export async function journalSpawnDecision(
  input: JournalSpawnInput
): Promise<{ decisionId: string; recorded: boolean }> {
  const d = input.decision;
  const payload: SpawnJournalPayload = {
    kind: 'spawn',
    taskDigest: input.taskDigest,
    questions: ['isolate_worthwhile', 'capacity', 'profile', 'agent_kind', 'lane'],
    probabilities: d.probabilities,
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
  const row = await journalDecision({
    dir: input.dir,
    kind: 'spawn',
    taskText: input.taskDigest,
    task: { digest: input.taskDigest, needs: d.pending ?? [] },
    // the spawn row is self-describing: no route candidates, no table
    stages: { spawn: payload },
    // `picked` names the surface — a spawn row can never be mistaken for
    // a model/formula pick in the journal listing
    picked: 'spawn',
    ...(d.kind === undefined ? {} : { provider: d.kind }),
    ...(d.model === undefined ? {} : { model: d.model }),
    ...(input.beadId === undefined ? {} : { beadId: input.beadId }),
  });
  return row;
}

/** Whether a journaled row is a spawn decision — the replay
 *  discriminator's only question. Reads the stage-answers payload (and,
 *  defensively, the picked marker a row written by an older build may
 *  carry) without trusting either alone. */
export function isSpawnRow(stages: string | null, picked: string | null): boolean {
  if (picked === 'spawn') {
    return true;
  }
  if (stages === null || stages.trim() === '') {
    return false;
  }
  try {
    const parsed = JSON.parse(stages) as { spawn?: { kind?: string } };
    return parsed.spawn?.kind === 'spawn';
  } catch {
    return false;
  }
}
