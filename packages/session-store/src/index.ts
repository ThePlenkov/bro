import type { ActiveTurn, ChatOrigin, ChatState, Turn } from '@microsoft/agent-host-protocol';

export type {
  ActiveTurn,
  ChatOrigin,
  ChatState,
  ResponsePart,
  Turn,
  UsageInfo,
} from '@microsoft/agent-host-protocol';

/** The storage-format envelope version emitted by the AHP v1.1 mapper. */
export const AHP_DOCUMENT_VERSION = '1.1';

/** One versioned AHP chat document — the durable storage envelope. */
export interface AhpChatDocument {
  ahpVersion: typeof AHP_DOCUMENT_VERSION;
  chatState: ChatState;
}

/** ACP `session/update` payloads are producer-owned open objects with a
 *  required discriminant. The storage mapper refuses a variant it does not
 *  know rather than silently dropping it. */
export interface SessionUpdateLike {
  sessionUpdate: string;
  [key: string]: unknown;
}

export interface PermissionOptionLike {
  optionId: string;
  name: string;
  kind: string;
}

/** The canonical bro journal row shape shared by the archive writers. The
 *  optional fields mirror `<agent>.events.jsonl`; unknown row KINDS are
 *  rejected by the mapper even though the type stays forward-compatible. */
export interface SessionJournalRow {
  kind?: string;
  ts?: string;
  by?: string;
  /** Producer/agent key and bead provenance stamped onto real archive rows. */
  key?: string;
  bead?: string;
  /** Provider-side session identifier when the producer stamps one. */
  session?: string;
  phase?: string;
  update?: SessionUpdateLike;
  stopReason?: string;
  error?: string;
  title?: string;
  verdict?: string;
  text?: string;
  toolCallId?: string;
  options?: PermissionOptionLike[];
  optionId?: string;
  optionKind?: string;
  provider?: string;
  model?: string;
  tokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  usage?: unknown;
  [key: string]: unknown;
}

/** Bro-owned extension metadata. Every key is explicitly x-prefixed; the
 *  AHP `_meta` carrier is spec-legal, the keys themselves stay bro-scoped. */
export interface BroSessionExtensions {
  'x-bro-agent-id'?: string;
  'x-bro-worktree'?: string;
  'x-bro-beads'?: string[];
  [key: `x-bro-${string}`]: unknown;
}

/** One complete journal handed to a SessionStore writer. Rows remain the
 *  producer's evidence; the store implementation owns projection. */
export interface SessionJournalInput {
  sessionId: string;
  title?: string;
  rows: readonly SessionJournalRow[];
  /** Working-directory paths or file URIs the session was bound to. */
  workingDirectories?: readonly string[];
  /** AHP spawn provenance when the journal carries enough lineage to form it. */
  origin?: ChatOrigin;
  agentId?: string;
  worktree?: string;
  beads?: readonly string[];
  extensions?: BroSessionExtensions;
  /** Determinism hook for exporters; storage falls back to the newest row
   *  timestamp and only then to its own write clock. */
  modifiedAt?: string;
}

/** The canonical backend-neutral projection a store reads back. Turn and
 *  part shapes are the AHP types deliberately: the types are the contract. */
export interface StoredSession {
  sessionId: string;
  resource: string;
  title: string;
  modifiedAt: string;
  status: ChatState['status'];
  origin?: ChatOrigin;
  workingDirectories?: string[];
  turns: Turn[];
  activeTurn?: ActiveTurn;
  extensions: Record<string, unknown>;
}

export interface SessionStoreWriteResult {
  sessionId: string;
  path: string;
  bytes: number;
}

export interface SessionStoreEntry {
  sessionId: string;
  title: string;
  modifiedAt: string;
  path: string;
}

/** The facade every consumer codes against. Implementations may use JSONL,
 *  AHP documents, or a remote service; the contract does not expose which. */
export interface SessionStore {
  write(journal: SessionJournalInput): Promise<SessionStoreWriteResult>;
  read(sessionId: string): Promise<StoredSession | undefined>;
  list(): Promise<SessionStoreEntry[]>;
}

export const SESSION_STORE_BACKENDS = ['jsonl', 'ahp'] as const;
export type SessionStoreBackend = (typeof SESSION_STORE_BACKENDS)[number];

export interface SessionStoreConfig {
  backend: SessionStoreBackend;
  dir?: string;
}

export const DEFAULT_SESSION_STORE_CONFIG: SessionStoreConfig = { backend: 'jsonl' };

export class SessionStoreConfigError extends Error {
  override readonly name = 'SessionStoreConfigError';
}

const failConfig = (message: string): never => {
  throw new SessionStoreConfigError(`sessionStore ${message}`);
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const backendOrDefault = (value: unknown): SessionStoreBackend => {
  if (value === undefined) return DEFAULT_SESSION_STORE_CONFIG.backend;
  if (typeof value === 'string' && (SESSION_STORE_BACKENDS as readonly string[]).includes(value)) {
    return value as SessionStoreBackend;
  }
  const choices = SESSION_STORE_BACKENDS.map(backend => `"${backend}"`).join(', ');
  return failConfig(`backend must be one of ${choices}`);
};

const dirOrUndefined = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && value.trim() !== '') return value;
  return failConfig('dir must be a non-blank string when present');
};

/** Structural copy of core's plugin-owned config-section contract. The
 *  facade must not depend on core; assignability is structural at the CLI
 *  registration site. */
export interface ConfigJsonSchema {
  type?: string | readonly string[];
  enum?: readonly unknown[];
  properties?: Record<string, ConfigJsonSchema>;
  additionalProperties?: boolean | ConfigJsonSchema;
  minLength?: number;
  pattern?: string;
  [key: string]: unknown;
}

export interface ConfigSectionLike<T> {
  (raw: unknown): T;
  jsonSchema?: ConfigJsonSchema;
}

/** bro.config.json `sessionStore` section. `undefined` MUST return the
 *  default — that is the config loader's missing/broken-section fallback.
 *  Every present-but-invalid shape throws instead of being silently
 *  narrowed; the loader surfaces that diagnostic to the operator. */
export const sessionStoreSection: ConfigSectionLike<SessionStoreConfig> = (raw: unknown) => {
  if (raw === undefined) return { ...DEFAULT_SESSION_STORE_CONFIG };
  if (!isObject(raw)) return failConfig('must be an object');
  for (const key of Object.keys(raw)) {
    if (key !== 'backend' && key !== 'dir') return failConfig(`unknown key "${key}"`);
  }
  const backend = backendOrDefault(raw.backend);
  const dir = dirOrUndefined(raw.dir);
  return dir === undefined ? { backend } : { backend, dir };
};

sessionStoreSection.jsonSchema = {
  type: 'object',
  properties: {
    backend: { enum: SESSION_STORE_BACKENDS },
    dir: { type: 'string', minLength: 1, pattern: String.raw`\S` },
  },
  additionalProperties: false,
};

/** Validate caller-supplied bro extension bags before they reach an AHP
 *  document — a bare custom key is a schema-contract violation. */
export function assertBroExtensions(extensions: Record<string, unknown>): void {
  for (const key of Object.keys(extensions)) {
    if (!key.startsWith('x-bro-')) {
      throw new SessionStoreConfigError(`extension key "${key}" must use the x-bro- prefix`);
    }
  }
}
