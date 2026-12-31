/** Stage 1 observe scan: group privacy-safe command spellings by session and
 *  write deterministic candidate facts without inventing instructions. */
import { join } from 'node:path';
import { ioWritePrivateTextAtomic } from './io.ts';
import {
  maximalRepeatedSequences,
  type RepeatedSequence,
} from './skills-distill-maximal-repeat.ts';
import {
  candidateId,
  candidatePath,
  type SkillDistillCandidate,
  type SkillDistillWindow,
} from './skills-distill-candidate.ts';
import {
  byteSorted,
  canonicalRecord,
  DISTILL_CANDIDATE_SCHEMA,
  DISTILL_MIN_SEQUENCE_LENGTH,
  DISTILL_MIN_SESSIONS,
  DISTILL_WINDOW_DAYS,
  distillRoot,
  ensureDistillDirs,
  fail,
} from './skills-distill-shared.ts';
import {
  readSkillTelemetryEvents,
  type SkillTelemetryEvent,
  type SkillTelemetryOutcome,
  validRfc3339Timestamp,
} from './skills-telemetry.ts';
import { comparePathBytes } from './tree-manifest.ts';

interface Observation {
  command: string;
  outcome: SkillTelemetryOutcome;
  seq: number;
  ts: string;
  evidenceRef?: string;
}

interface SequenceGroup {
  sequence: string[];
  sessions: Map<string, Observation[][]>;
  positions: ReadonlyMap<string, readonly number[]>;
}

function observationOf(event: SkillTelemetryEvent): Observation | null {
  if (event.event !== 'command_observed') return null;
  if (event.sessionId === undefined || event.command === undefined) return null;
  return {
    command: event.command,
    outcome: event.outcome ?? 'unknown',
    seq: event.seq,
    ts: event.ts,
    ...(event.evidenceRef === undefined ? {} : { evidenceRef: event.evidenceRef }),
  };
}

function withinWindow(event: SkillTelemetryEvent, startMs: number, endMs: number): boolean {
  const at = Date.parse(event.ts);
  return Number.isFinite(at) && at >= startMs && at <= endMs;
}

function observationsBySession(
  events: SkillTelemetryEvent[],
  startMs: number,
  endMs: number
): Map<string, Observation[]> {
  const sessions = new Map<string, Observation[]>();
  for (const event of events) {
    if (!withinWindow(event, startMs, endMs)) continue;
    const observation = observationOf(event);
    if (observation === null || event.sessionId === undefined) continue;
    const rows = sessions.get(event.sessionId) ?? [];
    rows.push(observation);
    sessions.set(event.sessionId, rows);
  }
  for (const rows of sessions.values()) rows.sort((left, right) => left.seq - right.seq);
  return sessions;
}

function sortedSessionEntries<T>(sessions: ReadonlyMap<string, T>): [string, T][] {
  return [...sessions.entries()].sort(([left], [right]) => comparePathBytes(left, right));
}

function windowMatches(input: { rows: Observation[]; start: number; sequence: string[] }): boolean {
  return input.sequence.every(
    (command, offset) => input.rows[input.start + offset]?.command === command
  );
}

function occurrenceStarts(rows: Observation[], sequence: string[]): number[] {
  const starts: number[] = [];
  for (let start = 0; start + sequence.length <= rows.length; start += 1) {
    if (windowMatches({ rows, start, sequence })) starts.push(start);
  }
  return starts;
}

function materializeRepeated(
  candidate: RepeatedSequence,
  sessions: Map<string, Observation[]>
): SequenceGroup {
  const occurrences = new Map<string, Observation[][]>();
  const positions = new Map<string, readonly number[]>();
  for (const session of byteSorted([...candidate.positions.keys()])) {
    const rows = sessions.get(session) ?? [];
    const starts = occurrenceStarts(rows, candidate.sequence);
    positions.set(session, starts);
    occurrences.set(
      session,
      starts.map(start => rows.slice(start, start + candidate.sequence.length))
    );
  }
  return { sequence: candidate.sequence, sessions: occurrences, positions };
}

function collectSequenceGroups(sessions: Map<string, Observation[]>): SequenceGroup[] {
  const input = sortedSessionEntries(sessions).map(([session, rows]) => ({
    session,
    commands: rows.map(row => row.command),
  }));
  return maximalRepeatedSequences(input, DISTILL_MIN_SESSIONS)
    .filter(candidate => candidate.sequence.length >= DISTILL_MIN_SEQUENCE_LENGTH)
    .map(candidate => materializeRepeated(candidate, sessions));
}

function emptyOutcomeCounts(): Record<SkillTelemetryOutcome, number> {
  return { success: 0, failure: 0, abandoned: 0, unknown: 0 };
}

function occurrenceEvidence(row: Observation): string[] {
  const own = row.evidenceRef === undefined ? [] : [row.evidenceRef];
  return [`telemetry.jsonl#seq=${row.seq}`, ...own];
}

function addOccurrenceFacts(
  occurrence: Observation[],
  facts: {
    evidence: Set<string>;
    outcomeCounts: Record<SkillTelemetryOutcome, number>;
  }
): void {
  for (const row of occurrence) {
    for (const ref of occurrenceEvidence(row)) facts.evidence.add(ref);
    facts.outcomeCounts[row.outcome] += 1;
  }
}

function groupFacts(group: SequenceGroup): {
  evidenceRefs: string[];
  outcomeCounts: Record<SkillTelemetryOutcome, number>;
} {
  const facts = { evidence: new Set<string>(), outcomeCounts: emptyOutcomeCounts() };
  for (const occurrences of group.sessions.values()) {
    for (const occurrence of occurrences) addOccurrenceFacts(occurrence, facts);
  }
  return { evidenceRefs: byteSorted([...facts.evidence]), outcomeCounts: facts.outcomeCounts };
}

function candidateWindow(now: string): SkillDistillWindow {
  const endMs = Date.parse(now);
  return {
    start: new Date(endMs - DISTILL_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString(),
    end: now,
    days: DISTILL_WINDOW_DAYS,
  };
}

function candidateOf(group: SequenceGroup, window: SkillDistillWindow): SkillDistillCandidate {
  const facts = {
    sequence: group.sequence,
    sessions: byteSorted([...group.sessions.keys()]),
    window,
    ...groupFacts(group),
  };
  return { schema: DISTILL_CANDIDATE_SCHEMA, id: candidateId(facts), ...facts };
}

/** Pure observe scan over already-loaded telemetry. It selects the longest
 *  repeated contiguous spellings first and suppresses shorter subsequences
 *  accounted for by the same sessions, keeping v1 output inspectable rather
 *  than combinatorial. */
export function observeSkillCandidates(
  events: SkillTelemetryEvent[],
  options: { now: string }
): SkillDistillCandidate[] {
  if (!validRfc3339Timestamp(options.now))
    fail('skills.distill_invalid_clock', 'now must be RFC 3339');
  const endMs = Date.parse(options.now);
  const startMs = endMs - DISTILL_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  const sessions = observationsBySession(events, startMs, endMs);
  const window = candidateWindow(options.now);
  return collectSequenceGroups(sessions).map(group => candidateOf(group, window));
}

export interface DistillObserveOptions {
  telemetryPath?: string;
  stateDir?: string;
  now?: string;
  events?: SkillTelemetryEvent[];
}

function defaultTelemetryForState(root: string): string {
  return join(root, '..', 'telemetry.jsonl');
}

/** Stage 1: scan local telemetry and write candidate records. The command
 *  never writes instructions and never requires connectivity. */
export function runDistillObserve(options: DistillObserveOptions = {}): {
  candidates: SkillDistillCandidate[];
  files: string[];
} {
  const root = distillRoot(options.stateDir);
  const telemetryPath = options.telemetryPath ?? defaultTelemetryForState(root);
  const events = options.events ?? readSkillTelemetryEvents(telemetryPath);
  const candidates = observeSkillCandidates(events, {
    now: options.now ?? new Date().toISOString(),
  });
  ensureDistillDirs(root, ['candidates']);
  const files: string[] = [];
  for (const candidate of candidates) {
    const path = candidatePath(root, candidate.id);
    ioWritePrivateTextAtomic({ path, content: canonicalRecord(candidate) });
    files.push(path);
  }
  return { candidates, files };
}
