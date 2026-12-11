import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { eventsDir } from '@broject/acp-session';
import type {
  AhpChatDocument,
  SessionJournalInput,
  SessionStore,
  SessionStoreEntry,
  SessionStoreWriteResult,
  StoredSession,
} from '@broject/session-store';
import { serializeJournal } from './document.ts';
import { SessionStoreDocumentError } from './errors.ts';
import { compactRecord } from './sparse.ts';
import { parseAhpDocument } from './validate.ts';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Object.prototype.toString.call(value) === '[object Object]';

const failDoc = (message: string): never => {
  throw new SessionStoreDocumentError(message);
};

const sessionIdFromResource = (resource: string): string => {
  if (!resource.startsWith('ahp-chat:/'))
    failDoc(`chat resource ${resource} is not an ahp-chat URI`);
  try {
    return decodeURIComponent(resource.slice('ahp-chat:/'.length));
  } catch (error) {
    throw new SessionStoreDocumentError('chat resource id is not valid URI encoding', {
      cause: error,
    });
  }
};

/** Project the typed AHP document into the facade's backend-neutral read
 *  shape. No semantic rewriting happens here — the AHP types already are
 *  the canonical turn/part contract. */
export function sessionFromAhpDocument(doc: AhpChatDocument): StoredSession {
  const chat = doc.chatState;
  const extensions: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(chat._meta ?? {})) {
    if (!key.startsWith('x-bro-')) continue;
    // defineProperty keeps even a hostile extension key away from __proto__'s
    // setter semantics; the x-bro prefix check above is the namespace invariant.
    Object.defineProperty(extensions, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return {
    sessionId: sessionIdFromResource(chat.resource),
    resource: chat.resource,
    title: chat.title,
    modifiedAt: chat.modifiedAt,
    status: chat.status,
    ...compactRecord({
      origin: chat.origin,
      workingDirectories:
        chat.workingDirectories === undefined ? undefined : [...chat.workingDirectories],
      activeTurn: chat.activeTurn,
    }),
    turns: chat.turns,
    extensions,
  };
}

export interface AhpSessionStoreOptions {
  /** Directory holding `<encoded-session-id>.ahp.json` documents. The CLI
   *  composition root resolves the config/default archive layout. */
  dir: string;
}

/** The config-default AHP store location — the archive directory owned by
 *  `@broject/acp-session`'s path contract, not a second spelling of it. */
export const defaultAhpSessionStoreDir = (common: string): string => eventsDir(common);

export interface AhpSessionFileInput {
  dir: string;
  sessionId: string;
}

export const ahpSessionFile = (input: AhpSessionFileInput): string =>
  join(input.dir, `${encodeURIComponent(input.sessionId)}.ahp.json`);

interface AtomicWriteInput {
  path: string;
  text: string;
}

async function atomicWrite(input: AtomicWriteInput): Promise<void> {
  const { path, text } = input;
  const temporary = join(dirname(path), `.${basename(path)}.tmp-${process.pid}-${randomUUID()}`);
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- temporary is a fresh pid/uuid sibling inside the configured session-store directory
    await writeFile(temporary, text, 'utf8');
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- both sides are the same store document path family; same-directory rename is the atomic-write boundary
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

function storedSessionFromText(input: AtomicWriteInput): StoredSession {
  try {
    return sessionFromAhpDocument(parseAhpDocument(JSON.parse(input.text)));
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new SessionStoreDocumentError(`${input.path} is not valid JSON`, { cause: error });
    }
    throw error;
  }
}

/** Filesystem-backed AHP SessionStore. Writes are atomic same-directory
 *  replace operations; malformed files fail reads loudly. */
export function createAhpSessionStore(options: AhpSessionStoreOptions): SessionStore {
  if (typeof options.dir !== 'string' || options.dir.trim() === '') {
    throw new SessionStoreDocumentError('AHP session store dir must be a non-empty string');
  }
  const dir = options.dir;
  return {
    async write(journal: SessionJournalInput): Promise<SessionStoreWriteResult> {
      const doc = serializeJournal(journal);
      const text = `${JSON.stringify(doc, null, 2)}\n`;
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- dir is the operator-configured or archive-owned session-store root validated as nonblank at construction
      await mkdir(dir, { recursive: true });
      const path = ahpSessionFile({ dir, sessionId: journal.sessionId });
      await atomicWrite({ path, text });
      return { sessionId: journal.sessionId, path, bytes: Buffer.byteLength(text) };
    },

    async read(sessionId: string): Promise<StoredSession | undefined> {
      const path = ahpSessionFile({ dir, sessionId });
      let text: string;
      try {
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- path is confined to the session-store root by ahpSessionFile's encoded single-leaf name
        text = await readFile(path, 'utf8');
      } catch (error) {
        if (isRecord(error) && error.code === 'ENOENT') return undefined;
        throw error;
      }
      return storedSessionFromText({ path, text });
    },

    async list(): Promise<SessionStoreEntry[]> {
      let names: string[];
      try {
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- dir is the operator-configured or archive-owned session-store root validated as nonblank at construction
        names = await readdir(dir);
      } catch (error) {
        if (isRecord(error) && error.code === 'ENOENT') return [];
        throw error;
      }
      const ahpNames = names
        .filter(name => name.endsWith('.ahp.json'))
        .sort((left, right) => left.localeCompare(right));
      return Promise.all(
        ahpNames.map(async name => {
          const path = join(dir, name);
          // eslint-disable-next-line security/detect-non-literal-fs-filename -- path joins the validated store root with one readdir entry filtered to the .ahp.json suffix
          const doc = parseAhpDocument(JSON.parse(await readFile(path, 'utf8')));
          return {
            sessionId: sessionIdFromResource(doc.chatState.resource),
            title: doc.chatState.title,
            modifiedAt: doc.chatState.modifiedAt,
            path,
          };
        })
      );
    },
  };
}
