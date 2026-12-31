/** Stage 1 observe scan: group privacy-safe command spellings by session and
 *  write deterministic candidate facts without inventing instructions. */
import { join } from 'node:path';
import { ioWritePrivateTextAtomic } from './io.ts';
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

function occurrenceKey(sequence: string[]): string {
  return sequence.join('\u0000');
}

function addSequenceOccurrences(
  groups: Map<string, SequenceGroup>,
  rows: Observation[],
  session: string
): void {
  for (let length = 2; length <= rows.length; length += 1) {
    for (let start = 0; start + length <= rows.length; start += 1) {
      const occurrence = rows.slice(start, start + length);
      const sequence = occurrence.map(row => row.command);
      const key = occurrenceKey(sequence);
      const group = groups.get(key) ?? { sequence, sessions: new Map<string, Observation[][]>() };
      const occurrences = group.sessions.get(session) ?? [];
      occurrences.push(occurrence);
      group.sessions.set(session, occurrences);
      groups.set(key, group);
    }
  }
}

function collectSequenceGroups(sessions: Map<string, Observation[]>): SequenceGroup[] {
  const groups = new Map<string, SequenceGroup>();
  for (const [session, rows] of [...sessions.entries()].sort(([left], [right]) =>
    comparePathBytes(left, right)
  )) {
    addSequenceOccurrences(groups, rows, session);
  }
  return [...groups.values()].filter(group => group.sessions.size >= DISTILL_MIN_SESSIONS);
}

function contiguousSubsequence(shorter: string[], longer: string[]): boolean {
  if (shorter.length > longer.length) return false;
  for (let start = 0; start + shorter.length <= longer.length; start += 1) {
    if (shorter.every((command, index) => longer[start + index] === command)) return true;
  }
  return false;
}

function sessionSubset(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return [...left].every(session => right.has(session));
}

function redundantGroup(group: SequenceGroup, selected: SequenceGroup[]): boolean {
  const sessions = new Set(group.sessions.keys());
  return selected.some(longer => {
    if (longer.sequence.length <= group.sequence.length) return false;
    if (!contiguousSubsequence(group.sequence, longer.sequence)) return false;
    return sessionSubset(sessions, new Set(longer.sessions.keys()));
  });
}

function sortSequenceGroups(groups: SequenceGroup[]): SequenceGroup[] {
  return [...groups].sort((left, right) => {
    const length = right.sequence.length - left.sequence.length;
    if (length !== 0) return length;
    return comparePathBytes(occurrenceKey(left.sequence), occurrenceKey(right.sequence));
  });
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
  const selected: SequenceGroup[] = [];
  for (const group of sortSequenceGroups(collectSequenceGroups(sessions))) {
    if (!redundantGroup(group, selected)) selected.push(group);
  }
  return selected.map(group => candidateOf(group, window));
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
