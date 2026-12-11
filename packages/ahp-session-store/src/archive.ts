import { readFile } from 'node:fs/promises';
import { promptFile } from '@broject/acp-session';
import type { SessionJournalInput, SessionJournalRow } from '@broject/session-store';
import { SessionStoreDocumentError } from './errors.ts';
import { compactRecord } from './sparse.ts';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Object.prototype.toString.call(value) === '[object Object]';

export interface ArchiveJournalOptions {
  /** The `<agent>.events.jsonl` path owned by the acp-session archive contract. */
  eventsPath: string;
  /** Caller-owned bro session identity embedded in the AHP chat resource. */
  sessionId: string;
  title?: string;
  agentId?: string;
  worktree?: string;
  beads?: readonly string[];
  workingDirectories?: readonly string[];
  modifiedAt?: string;
}

async function readPromptSeed(eventsPath: string): Promise<string | undefined> {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- eventsPath is the caller-designated archive journal; promptFile only derives its fixed sibling seed
    const text = await readFile(promptFile(eventsPath), 'utf8');
    return text.trim() === '' ? undefined : text;
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function parseJournalLines(text: string, eventsPath: string): SessionJournalRow[] {
  const rows: SessionJournalRow[] = [];
  text.split('\n').forEach((line, index) => {
    if (line.trim() === '') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new SessionStoreDocumentError(`${eventsPath}:${index + 1} is not valid journal JSON`, {
        cause: error,
      });
    }
    if (!isRecord(parsed)) {
      throw new SessionStoreDocumentError(`${eventsPath}:${index + 1} is not a journal row object`);
    }
    rows.push(parsed as SessionJournalRow);
  });
  return rows;
}

function requireArchiveOptions(options: ArchiveJournalOptions): void {
  if (typeof options.sessionId !== 'string') {
    throw new SessionStoreDocumentError('archive journal sessionId must be a non-empty string');
  }
  if (options.sessionId.trim() === '') {
    throw new SessionStoreDocumentError('archive journal sessionId must be a non-empty string');
  }
  if (!options.eventsPath.endsWith('.events.jsonl')) {
    throw new SessionStoreDocumentError(
      `archive journal path must end in .events.jsonl: ${options.eventsPath}`
    );
  }
}

async function archiveRows(eventsPath: string): Promise<SessionJournalRow[]> {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- the archive journal path is explicit operator/caller input and is validated to the .events.jsonl contract above
  return parseJournalLines(await readFile(eventsPath, 'utf8'), eventsPath);
}

function seededRows(rows: SessionJournalRow[], seed: string | undefined): SessionJournalRow[] {
  if (seed === undefined) return rows;
  return [{ kind: 'prompt', text: seed }, ...rows];
}

function archiveOptionsMetadata(options: ArchiveJournalOptions): Record<string, unknown> {
  return compactRecord({
    title: options.title,
    agentId: options.agentId,
    worktree: options.worktree,
    beads: options.beads,
    workingDirectories: options.workingDirectories,
    modifiedAt: options.modifiedAt,
  });
}

/** Load the canonical archive pair — `<agent>.events.jsonl` plus its sibling
 *  `<agent>.prompt.md` seed. Older archives carry no prompt row; the seed is
 *  injected as the first prompt only when the journal itself does not carry
 *  one, so replay never duplicates the user's message. */
export async function readArchiveJournal(
  options: ArchiveJournalOptions
): Promise<SessionJournalInput> {
  requireArchiveOptions(options);
  const rows = await archiveRows(options.eventsPath);
  const hasPrompt = rows.some(row => row.kind === 'prompt');
  const seed = hasPrompt ? undefined : await readPromptSeed(options.eventsPath);
  return {
    sessionId: options.sessionId,
    rows: seededRows(rows, seed),
    ...(archiveOptionsMetadata(options) as Partial<SessionJournalInput>),
  };
}
