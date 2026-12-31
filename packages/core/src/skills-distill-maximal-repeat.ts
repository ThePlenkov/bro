/** Exact maximal repeated contiguous token sequences across independent
 *  sessions. A suffix automaton keeps observation proportional to input size;
 *  unique sentinels make cross-session sequences impossible to repeat. */
import { comparePathBytes } from './tree-manifest.ts';

export interface RepeatSessionInput {
  session: string;
  commands: string[];
}

export interface RepeatedSequence {
  sequence: string[];
  positions: Map<string, number>;
}

interface StreamToken {
  id: number;
  session: number;
  local: number;
}

interface SamState {
  next: Map<number, number>;
  link: number;
  len: number;
  firstEnd: number;
  mask: bigint;
  ends: Map<number, number>;
}

interface RepeatStream {
  ids: number[];
  tokens: StreamToken[];
  commands: string[];
}

function newState(input: { len: number; link: number; firstEnd: number }): SamState {
  return {
    next: new Map<number, number>(),
    link: input.link,
    len: input.len,
    firstEnd: input.firstEnd,
    mask: 0n,
    ends: new Map<number, number>(),
  };
}

function cloneState(source: SamState, len: number): SamState {
  return {
    next: new Map(source.next),
    link: source.link,
    len,
    firstEnd: source.firstEnd,
    mask: 0n,
    ends: new Map<number, number>(),
  };
}

function commandId(input: {
  ids: Map<string, number>;
  commands: string[];
  command: string;
}): number {
  const existing = input.ids.get(input.command);
  if (existing !== undefined) return existing;
  const id = input.commands.length;
  input.ids.set(input.command, id);
  input.commands.push(input.command);
  return id;
}

function appendSession(input: {
  stream: RepeatStream;
  session: number;
  commands: string[];
  ids: Map<string, number>;
}): void {
  for (const [local, command] of input.commands.entries()) {
    const id = commandId({ ids: input.ids, commands: input.stream.commands, command });
    input.stream.ids.push(id);
    input.stream.tokens.push({ id, session: input.session, local });
  }
  const sentinel = -1 - input.session;
  input.stream.ids.push(sentinel);
  input.stream.tokens.push({ id: sentinel, session: -1, local: -1 });
}

function repeatStream(sessions: RepeatSessionInput[]): RepeatStream {
  const stream: RepeatStream = { ids: [], tokens: [], commands: [] };
  const ids = new Map<string, number>();
  for (const [session, row] of sessions.entries()) {
    appendSession({ stream, session, commands: row.commands, ids });
  }
  return stream;
}

function markOccurrence(state: SamState, token: StreamToken, end: number): void {
  if (token.session < 0) return;
  state.mask |= 1n << BigInt(token.session);
  state.ends.set(token.session, end);
}

function cloneForSplit(input: { states: SamState[]; target: number; length: number }): number {
  const clone = cloneState(input.states[input.target], input.length);
  input.states.push(clone);
  return input.states.length - 1;
}

function stateAt(states: readonly SamState[], index: number): SamState {
  const state = states.at(index);
  if (state === undefined) throw new Error('suffix automaton state missing');
  return state;
}

function redirectTransitions(input: {
  states: SamState[];
  from: number;
  id: number;
  target: number;
  replacement: number;
}): void {
  let state = input.from;
  while (state !== -1 && stateAt(input.states, state).next.get(input.id) === input.target) {
    stateAt(input.states, state).next.set(input.id, input.replacement);
    state = stateAt(input.states, state).link;
  }
}

function extendAutomaton(input: {
  states: SamState[];
  last: number;
  token: StreamToken;
  end: number;
}): number {
  const current = newState({
    len: stateAt(input.states, input.last).len + 1,
    link: 0,
    firstEnd: input.end,
  });
  input.states.push(current);
  const cur = input.states.length - 1;
  markOccurrence(current, input.token, input.end);
  let parent = input.last;
  while (parent !== -1 && !stateAt(input.states, parent).next.has(input.token.id)) {
    stateAt(input.states, parent).next.set(input.token.id, cur);
    parent = stateAt(input.states, parent).link;
  }
  if (parent === -1) return cur;
  const target = stateAt(input.states, parent).next.get(input.token.id) ?? 0;
  if (stateAt(input.states, parent).len + 1 === stateAt(input.states, target).len) {
    current.link = target;
    return cur;
  }
  const clone = cloneForSplit({
    states: input.states,
    target,
    length: stateAt(input.states, parent).len + 1,
  });
  redirectTransitions({
    states: input.states,
    from: parent,
    id: input.token.id,
    target,
    replacement: clone,
  });
  stateAt(input.states, target).link = clone;
  current.link = clone;
  return cur;
}

function buildAutomaton(stream: RepeatStream): SamState[] {
  const states = [newState({ len: 0, link: -1, firstEnd: -1 })];
  let last = 0;
  for (const [end, token] of stream.tokens.entries()) {
    last = extendAutomaton({ states, last, token, end });
  }
  return states;
}

function mergeOccurrenceEnds(parent: SamState, state: SamState): void {
  for (const [session, end] of state.ends) {
    if (!parent.ends.has(session)) parent.ends.set(session, end);
  }
}

function propagateOccurrence(state: SamState, states: SamState[]): void {
  const parent = stateAt(states, state.link);
  parent.mask |= state.mask;
  mergeOccurrenceEnds(parent, state);
}

function propagateOccurrences(states: SamState[]): void {
  const order = states
    .map((state, index) => ({ len: state.len, index }))
    .sort((left, right) => right.len - left.len || left.index - right.index);
  for (const row of order) {
    const state = stateAt(states, row.index);
    if (state.link > 0) propagateOccurrence(state, states);
  }
}

function bitCount(mask: bigint): number {
  let remaining = mask;
  let count = 0;
  while (remaining !== 0n) {
    count += Number(remaining & 1n);
    remaining >>= 1n;
  }
  return count;
}

function sequenceFor(input: {
  stream: RepeatStream;
  end: number;
  length: number;
}): string[] | null {
  const start = input.end - input.length + 1;
  if (start < 0) return null;
  const ids = input.stream.ids.slice(start, input.end + 1);
  const tokens = input.stream.tokens.slice(start, input.end + 1);
  if (tokens.some(token => token.session < 0)) return null;
  return ids
    .map(id => input.stream.commands.at(id))
    .filter((command): command is string => command !== undefined);
}

function occurrencePositions(input: {
  state: SamState;
  stream: RepeatStream;
  sessions: RepeatSessionInput[];
  length: number;
}): Map<string, number> | null {
  const positions = new Map<string, number>();
  for (const [session, end] of [...input.state.ends.entries()].sort((a, b) => a[0] - b[0])) {
    const token = input.stream.tokens.at(end);
    const row = input.sessions.at(session);
    if (token === undefined || row === undefined) return null;
    const start = token.local - input.length + 1;
    if (start < 0) return null;
    positions.set(row.session, start);
  }
  return positions;
}

function candidatesFromAutomaton(input: {
  states: SamState[];
  stream: RepeatStream;
  sessions: RepeatSessionInput[];
  minSessions: number;
}): RepeatedSequence[] {
  const candidates: RepeatedSequence[] = [];
  for (const state of input.states.slice(1)) {
    if (bitCount(state.mask) < input.minSessions) continue;
    const sequence = sequenceFor({ stream: input.stream, end: state.firstEnd, length: state.len });
    if (sequence === null || sequence.length !== state.len) continue;
    const positions = occurrencePositions({
      state,
      stream: input.stream,
      sessions: input.sessions,
      length: state.len,
    });
    if (positions !== null && positions.size >= input.minSessions) {
      candidates.push({ sequence, positions });
    }
  }
  return candidates;
}

function occurrenceKey(sequence: string[]): string {
  return sequence.join('\u0000');
}

function sortCandidates(candidates: RepeatedSequence[]): RepeatedSequence[] {
  return [...candidates].sort((left, right) => {
    const length = right.sequence.length - left.sequence.length;
    if (length !== 0) return length;
    return comparePathBytes(occurrenceKey(left.sequence), occurrenceKey(right.sequence));
  });
}

function sessionSubset(left: readonly string[], right: ReadonlyMap<string, number>): boolean {
  return left.every(session => right.has(session));
}

function positionCovered(input: {
  start: number;
  length: number;
  longerStart: number;
  longerLength: number;
}): boolean {
  return (
    input.start >= input.longerStart &&
    input.start + input.length <= input.longerStart + input.longerLength
  );
}

function positionsAccounted(short: RepeatedSequence, longer: RepeatedSequence): boolean {
  for (const [session, start] of short.positions) {
    const longerStart = longer.positions.get(session);
    if (longerStart === undefined) return false;
    if (
      !positionCovered({
        start,
        length: short.sequence.length,
        longerStart,
        longerLength: longer.sequence.length,
      })
    ) {
      return false;
    }
  }
  return true;
}

function contiguousSubsequence(shorter: string[], longer: string[]): boolean {
  if (shorter.length > longer.length) return false;
  for (let start = 0; start + shorter.length <= longer.length; start += 1) {
    if (shorter.every((command, index) => longer[start + index] === command)) return true;
  }
  return false;
}

function redundant(candidate: RepeatedSequence, selected: RepeatedSequence[]): boolean {
  return selected.some(longer => {
    if (longer.sequence.length <= candidate.sequence.length) return false;
    const sessions = [...candidate.positions.keys()];
    if (!sessionSubset(sessions, longer.positions)) return false;
    if (positionsAccounted(candidate, longer)) return true;
    return contiguousSubsequence(candidate.sequence, longer.sequence);
  });
}

/** Return exact maximal repeated sequences in deterministic order. The result
 *  is output-sensitive after automaton construction: shorter subsequences
 *  already accounted for by a selected longer sequence are suppressed. */
export function maximalRepeatedSequences(
  sessions: RepeatSessionInput[],
  minSessions: number
): RepeatedSequence[] {
  if (sessions.length < minSessions || minSessions < 2) return [];
  const ordered = [...sessions].sort((left, right) =>
    comparePathBytes(left.session, right.session)
  );
  const stream = repeatStream(ordered);
  const states = buildAutomaton(stream);
  propagateOccurrences(states);
  const selected: RepeatedSequence[] = [];
  for (const candidate of sortCandidates(
    candidatesFromAutomaton({ states, stream, sessions: ordered, minSessions })
  )) {
    if (!redundant(candidate, selected)) selected.push(candidate);
  }
  return selected;
}
