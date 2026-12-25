/**
 * Top-level PR/MR note evidence — head scoping, custom bot matching, and
 * watched-reviewer summaries. Pure domain logic: every host read stays in
 * the ReviewFacade connectors and every CLI rendering decision stays in
 * the command layer.
 */
import type { NoteReviewerConfig, ReviewNote } from '@broject/core';
import { RE2JS } from 're2js';

/** Configured patterns are operator-supplied regex source by design. The
 *  compiler is isolated here — the dedicated matcher seam — and input is
 *  length-bounded so a pasted document cannot become regex source. RE2JS
 *  keeps matching linear-time: a malformed or catastrophic-backtracking
 *  expression is invalid configuration, never a gate hang. */
const CONFIGURED_PATTERN_MAX_CHARS = 512;

export function compileConfiguredPattern(pattern: string): RE2JS | null {
  if (pattern.length === 0 || pattern.length > CONFIGURED_PATTERN_MAX_CHARS) {
    return null;
  }
  try {
    return RE2JS.compile(pattern);
  } catch {
    return null;
  }
}

export interface ReviewNoteScope {
  headSha: string;
  headCommittedAt?: string;
}

export interface ScopedReviewNotes {
  notes: ReviewNote[];
  /** False when missing timestamp evidence made the filter fail open. */
  headScoped: boolean;
}

export interface NoteReviewerState extends NoteReviewerConfig {
  /** Head-scoped notes by this reviewer. */
  count: number;
  /** The newest head-scoped note — the only verdict a gate may read. */
  latest?: ReviewNote;
  /** latest.body matched blockPattern. */
  matched: boolean;
  /** Why blockPattern could not compile — a configuration defect. */
  invalidPattern?: string;
}

export interface WatchedNotesSummary {
  /** Head-scoped notes authored by any configured watched reviewer. */
  notesOnHead: number;
  headScoped: boolean;
  reviewers: NoteReviewerState[];
}

function timestampMs(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function isHexDigit(char: string | undefined): boolean {
  if (char === undefined) return false;
  return (char >= '0' && char <= '9') || (char >= 'a' && char <= 'f');
}

function containsHexToken(body: string, token: string): boolean {
  let at = body.indexOf(token);
  while (at !== -1) {
    const before = at === 0 ? undefined : body.charAt(at - 1);
    const after = body.charAt(at + token.length) || undefined;
    if (!isHexDigit(before) && !isHexDigit(after)) return true;
    at = body.indexOf(token, at + 1);
  }
  return false;
}

/** SHA mentions are explicit head evidence. Accept the full sha and the
 *  conventional short prefix as hex tokens; an occurrence embedded in a
 *  longer hex string is not evidence for this head. */
export function noteReferencesHead(note: ReviewNote, headSha: string): boolean {
  const full = headSha.trim().toLowerCase();
  if (full.length < 7) return false;
  const body = note.body.toLowerCase();
  if (containsHexToken(body, full)) return true;
  return containsHexToken(body, full.slice(0, 7));
}

/** Filter notes to evidence plausibly belonging to the current head.
 *  SHA mentions always count. Otherwise latest activity time must be
 *  at/after the head committer timestamp — advisory bots often update
 *  one standing comment instead of posting a new one. Missing clock
 *  evidence fails open — hiding an advisory verdict is worse than asking
 *  the agent to read an older note — and reports headScoped=false so
 *  callers can say so. */
export function scopeReviewNotes(
  notes: readonly ReviewNote[],
  scope: ReviewNoteScope
): ScopedReviewNotes {
  const headMs = timestampMs(scope.headCommittedAt);
  if (headMs === undefined) {
    return { notes: [...notes], headScoped: false };
  }
  let certain = true;
  const scoped: ReviewNote[] = [];
  for (const note of notes) {
    if (noteReferencesHead(note, scope.headSha)) {
      scoped.push(note);
      continue;
    }
    const noteMs = noteActivityMs(note);
    if (noteMs === undefined) {
      certain = false;
      scoped.push(note);
      continue;
    }
    if (noteMs >= headMs) {
      scoped.push(note);
    }
  }
  return { notes: scoped, headScoped: certain };
}

/** Apply act.botPatterns as an extension of connector bot detection.
 *  Invalid patterns are inert here; bot classification is advisory and
 *  must never hide or gate evidence by itself. */
export function applyBotPatterns(
  notes: readonly ReviewNote[],
  patterns: readonly string[]
): ReviewNote[] {
  const compiled = patterns.map(compileConfiguredPattern).filter((re): re is RE2JS => re !== null);
  if (compiled.length === 0) return [...notes];
  return notes.map(note =>
    note.bot || !compiled.some(re => re.test(note.author)) ? note : { ...note, bot: true }
  );
}

function noteActivityMs(note: ReviewNote): number | undefined {
  return timestampMs(note.updatedAt) ?? timestampMs(note.createdAt);
}

function isLaterActivity(ms: number | undefined, newestMs: number | undefined): boolean {
  if (ms === undefined) return newestMs === undefined;
  if (newestMs === undefined) return true;
  return ms >= newestMs;
}

function newestNote(notes: readonly ReviewNote[]): ReviewNote | undefined {
  let newest: ReviewNote | undefined;
  let newestMs: number | undefined;
  for (const note of notes) {
    const ms = noteActivityMs(note);
    if (newest === undefined || isLaterActivity(ms, newestMs)) {
      newest = note;
      newestMs = ms;
    }
  }
  return newest;
}

function sameAuthor(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function reviewerState(
  reviewer: NoteReviewerConfig,
  notes: readonly ReviewNote[]
): NoteReviewerState {
  const mine = notes.filter(note => sameAuthor(note.author, reviewer.author));
  const latest = newestNote(mine);
  const state: NoteReviewerState = {
    ...reviewer,
    count: mine.length,
    ...(latest === undefined ? {} : { latest }),
    matched: false,
  };
  if (reviewer.blockPattern === undefined) {
    if (reviewer.mode === 'gate') {
      state.invalidPattern = 'mode "gate" requires a blockPattern';
    }
    return state;
  }
  const pattern = compileConfiguredPattern(reviewer.blockPattern);
  if (pattern === null) {
    state.invalidPattern = 'blockPattern is invalid or too long';
    return state;
  }
  state.matched = latest !== undefined && pattern.test(latest.body);
  return state;
}

/** Summarize the watched top-level-note channel for one PR head. Only
 *  configured authors count — an unconfigured noisy commenter must not
 *  change the act signal. */
export function summarizeWatchedNotes(
  notes: readonly ReviewNote[],
  reviewers: readonly NoteReviewerConfig[],
  scope: ReviewNoteScope
): WatchedNotesSummary {
  const scoped = scopeReviewNotes(notes, scope);
  const states = reviewers.map(reviewer => reviewerState(reviewer, scoped.notes));
  const watched = new Set(reviewers.map(reviewer => reviewer.author.toLowerCase()));
  return {
    notesOnHead: scoped.notes.filter(note => watched.has(note.author.toLowerCase())).length,
    headScoped: scoped.headScoped,
    reviewers: states,
  };
}
