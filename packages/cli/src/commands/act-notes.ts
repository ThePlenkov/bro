/**
 * `bro act notes` — the top-level PR/MR comment channel advisory bots use.
 * The command is read-only evidence inspection: it never posts acknowledgments
 * and never collapses notes into review-thread semantics.
 */
import { applyBotPatterns, scopeReviewNotes } from '@broject/act';
import {
  CommandError,
  ensureAuth,
  EXIT,
  isDevinGhQuotaError,
  type PrMeta,
  type PrTarget,
  type ReviewFacade,
  type ReviewNote,
  reviewHost,
} from '@broject/core';
import { loadBroConfig } from '../plugins.ts';
import { flag, flagZone } from './args.ts';
import { resolvePr } from './act-args.ts';

interface NotesResult {
  notes: ReviewNote[];
  headSha?: string;
  headScoped?: boolean;
}

function prMeta(rev: ReviewFacade, target: PrTarget): Promise<PrMeta> {
  return rev.prMetaAsync === undefined
    ? Promise.resolve().then(() => rev.prMeta(target))
    : rev.prMetaAsync(target);
}

/** Best-effort head clock. Commit-time evidence can be absent on minimal
 *  connectors; ordinary failures degrade to fail-open scoping while the
 *  gh wrapper's deterministic quota backpressure stays terminal. */
async function headCommittedAt(
  rev: ReviewFacade,
  target: PrTarget,
  headSha: string
): Promise<string | undefined> {
  if (headSha === '') return undefined;
  try {
    if (rev.commitTimeAsync !== undefined) return await rev.commitTimeAsync(target.repo, headSha);
    return rev.commitTime?.(target.repo, headSha);
  } catch (err) {
    if (isDevinGhQuotaError(err)) throw err;
    return undefined;
  }
}

function collapseBody(body: string, maxChars = 160): string {
  const oneLine = body.replace(/\s+/g, ' ').trim();
  return oneLine.length <= maxChars ? oneLine : `${oneLine.slice(0, maxChars - 1)}…`;
}

function printNoteRows(notes: readonly ReviewNote[]): void {
  for (const note of notes) {
    const bot = note.bot ? 'bot' : 'human';
    console.log(
      `${note.id}\t${note.author}\t${note.createdAt}\t${bot}\t${collapseBody(note.body)}`
    );
  }
}

function authorFilter(argv: string[]): string | undefined {
  const author = flag(argv, '--author');
  if (author !== undefined && author.trim() === '') {
    throw new CommandError('error: --author must not be empty', EXIT.usage);
  }
  return author;
}

function filterAuthor(notes: readonly ReviewNote[], author: string | undefined): ReviewNote[] {
  if (author === undefined) return [...notes];
  const wanted = author.trim().toLowerCase();
  return notes.filter(note => note.author.toLowerCase() === wanted);
}

async function scopedNotes(
  rev: ReviewFacade,
  target: PrTarget,
  notes: ReviewNote[]
): Promise<NotesResult> {
  const meta = await prMeta(rev, target);
  const committedAt = await headCommittedAt(rev, target, meta.headSha);
  const scoped = scopeReviewNotes(notes, {
    headSha: meta.headSha,
    ...(committedAt === undefined ? {} : { headCommittedAt: committedAt }),
  });
  return { notes: scoped.notes, headSha: meta.headSha, headScoped: scoped.headScoped };
}

interface ReadNotesRequest {
  rev: ReviewFacade;
  target: PrTarget;
  sinceHead: boolean;
  botPatterns: readonly string[];
  reviewNotes: (t: PrTarget) => Promise<ReviewNote[]>;
}

async function readNotes(request: ReadNotesRequest): Promise<NotesResult> {
  const notes = applyBotPatterns(await request.reviewNotes(request.target), request.botPatterns);
  if (!request.sinceHead) return { notes };
  return scopedNotes(request.rev, request.target, notes);
}

function printJson(target: PrTarget, result: NotesResult): void {
  console.log(
    JSON.stringify(
      {
        repo: target.repo,
        pr: target.pr,
        count: result.notes.length,
        ...(result.headSha === undefined ? {} : { head_sha: result.headSha }),
        ...(result.headScoped === undefined ? {} : { head_scoped: result.headScoped }),
        notes: result.notes,
      },
      null,
      2
    )
  );
}

function warnIncompleteScope(result: NotesResult): void {
  if (result.headScoped !== false) return;
  if (result.notes.length === 0) return;
  console.error('act notes: head timing incomplete — some rows may predate the current head');
}

function printResult(target: PrTarget, result: NotesResult, json: boolean): void {
  if (json) {
    printJson(target, result);
    return;
  }
  printNoteRows(result.notes);
  warnIncompleteScope(result);
  console.error(`act notes: ${result.notes.length} top-level note(s)`);
}

/** The notes listing. `--since-head` uses the host committer clock when
 *  available and SHA mentions as explicit evidence; missing clock evidence
 *  fails open and is reported, never silently presented as exact. */
export async function cmdNotes(argv: string[]): Promise<void> {
  ensureAuth('reviews', { dir: process.cwd() }, { prefer: loadBroConfig().connectors });
  const config = loadBroConfig();
  const rev = reviewHost(undefined, config.connectors);
  const target = resolvePr(rev, argv);
  const reviewNotes = rev.reviewNotes;
  if (reviewNotes === undefined) {
    throw new CommandError('act notes: this review host does not expose top-level notes', {
      kind: 'runtime',
    });
  }
  const read = await readNotes({
    rev,
    target,
    sinceHead: flagZone(argv).includes('--since-head'),
    botPatterns: config.act.botPatterns,
    reviewNotes: t => reviewNotes.call(rev, t),
  });
  const result = { ...read, notes: filterAuthor(read.notes, authorFilter(argv)) };
  printResult(target, result, flagZone(argv).includes('--json'));
}
