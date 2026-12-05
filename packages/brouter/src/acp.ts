/**
 * `brouter acp` — the router as an ACP agent.
 *
 * acpx's shape: an endpoint in front, a target behind, the session kept
 * alive between the client's turns. Any ACP client (an IDE, another
 * agent, a TUI) drives the router's configured agent as if the router
 * were one agent.
 *
 * The protocol is the binding's: `acpOpen` opens the target peer (the
 * bridge to the real client lives inside it) and `acpSessionRetain`
 * keeps the target's session alive between the client's prompts. The
 * facade's own job is the wire: an ACP agent app over stdio, the
 * target's session/new answer, and the target's updates relayed to the
 * client as its own.
 */
import { randomUUID } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import type { AgentContext } from '@agentclientprotocol/sdk';
import { agent, ndJsonStream } from '@agentclientprotocol/sdk';
import type { ProviderEntry } from '@broject/core';
import { loadConfig } from '@broject/core';
import type {
  AcpClientBridge,
  AcpPeer,
  AcpRetainedSession,
  ProviderWireOpts,
} from '@broject/providers';
import { acpOpen, acpSessionRetain, promptText } from '@broject/providers';
import { renderSeed, transcodeJournalFile } from '@broject/acp-handoff';
import { createFacadeJournal } from './facade-journal.ts';
import { ledgerHealth, recordProviderLimit } from './ledger.ts';
import { turnWithMigration, type Lane, type MigrationSeams } from './migration.ts';
import { acpEntry, resolveProvider } from './ask.ts';

/** The acp entry — the provider kind the facade can drive. */
type AcpEntry = Extract<ProviderEntry, { type: 'acp' }>;

/** The facade request. */
export interface AcpFacadeRequest {
  /** the provider entry — absent resolves to the first acp entry */
  provider?: string;
  /** the model to pin */
  model?: string;
  /** the working directory of the session */
  cwd?: string;
  /** the round-trip budget per turn */
  timeoutMs?: number;
}

/** The facade's own session id — what the client sees. The target's
 *  session id stays behind the facade. */
export function localSessionId(): string {
  return randomUUID();
}

/** Build the target's client bridge around the downstream ACP connection.
 *
 * The target is opened before the downstream sends `initialize`, so this is
 * deliberately a late-bound reference. Target calls cannot occur before the
 * handshake completes, while calls during a prompt always have the real
 * client's context — no headless fallback is invented by the facade.
 */
function clientBridge(getClient: () => AgentContext | undefined): AcpClientBridge {
  const client = (): AgentContext => {
    const value = getClient();
    if (value === undefined) {
      throw new Error('brouter acp: target called the client before downstream initialize');
    }
    return value;
  };
  return {
    request: (method, params, signal) =>
      client().request<unknown, Record<string, unknown>>(method, params, {
        cancellationSignal: signal,
      }),
    notify: (method, params) => {
      void client()
        .notify(method, params)
        .catch(() => undefined);
    },
  };
}

/** The handshake — the peer and the session it retains, with the
 *  keep-alive that holds the event loop while it runs.
 *
 *  The target agent is spawned UNREF'd (the binding's discipline: a
 *  pooled peer must not hold the host open), so the facade keeps its
 *  own ref'd handle from the FIRST await — the handshake itself waits
 *  on that child's unref'd stdio, and without a ref the event loop
 *  empties mid-handshake and node exits under the client.
 *
 *  The keep-alive belongs to the handshake: a handshake that failed
 *  clears it, or the interval would keep the process alive and the
 *  failure would hang instead of reaching the caller. */
async function openSession(
  provider: string,
  entry: AcpEntry,
  wire: ProviderWireOpts,
  timeoutMs: number
): Promise<{ peer: AcpPeer; session: AcpRetainedSession; keepAlive: NodeJS.Timeout }> {
  const keepAlive = setInterval(() => undefined, 60_000);
  try {
    const peer = await acpOpen(provider, entry, wire, Date.now() + timeoutMs);
    const session = await acpSessionRetain(peer, entry, wire, Date.now() + timeoutMs);
    return { peer, session, keepAlive };
  } catch (err) {
    clearInterval(keepAlive);
    throw err;
  }
}

/** The retained session's prompt shaped as the Lane's — the migration
 *  brain drives lanes through this one seam. */
function lanePrompt(
  session: AcpRetainedSession,
  text: string,
  deadline: number,
  provider: string,
  onUpdate: (update: unknown) => void
) {
  return session.prompt(text, deadline, { by: provider, onUpdate });
}

/** Serve the ACP endpoint over stdio until the client disconnects. */
export async function runAcpFacade(request: AcpFacadeRequest, dir: string): Promise<void> {
  const config = loadConfig(dir);
  const providers = config.providers ?? {};
  const provider = resolveProvider(providers, request.provider);
  const entry = acpEntry(providers, provider);
  const timeoutMs = request.timeoutMs ?? 120_000;
  const app = agent({ name: 'brouter' });
  let downstream: AgentContext | undefined;
  const wire = {
    ...(request.model === undefined ? {} : { model: request.model }),
    acp: {
      ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      bridge: clientBridge(() => downstream),
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: true,
        elicitation: { form: {}, url: {} },
      },
    },
  };

  const { peer, session, keepAlive } = await openSession(provider, entry, wire, timeoutMs);

  /** The lane adaptation — the facade's mutable current lane. Migration
   *  swaps it; teardown closes whichever lane is current. */
  const laneOf = (
    p: string,
    opened: { peer: AcpPeer; session: AcpRetainedSession; keepAlive: NodeJS.Timeout }
  ): Lane => ({
    provider: p,
    prompt: (text, deadline, opts) => lanePrompt(opened.session, text, deadline, p, opts.onUpdate),
    close: () => {
      clearInterval(opened.keepAlive);
      try {
        opened.session.dispose();
      } catch {
        // a walled lane may not close cleanly — best-effort, never blocking
      }
      try {
        opened.peer.close();
      } catch {
        // same — teardown never throws into the act
      }
    },
  });
  const sessionId = localSessionId();
  const journal = createFacadeJournal(sessionId);
  const migrationPolicy = config.brouter?.migration;
  const seams: MigrationSeams = {
    openLane: async p => {
      const e = acpEntry(providers, p);
      const opened = await openSession(p, e, wire, timeoutMs);
      return laneOf(p, opened);
    },
    loadHealth: async () => (await ledgerHealth()).snapshot,
    recordWall: async ({ provider: p, reason, retryAfterMs }) => {
      const now = Date.now();
      await recordProviderLimit({
        provider: p,
        model: '',
        resetAt: now + (retryAfterMs ?? 3_600_000),
        reason,
        source: 'brouter-acp-facade',
        seenAt: now,
      });
    },
    renderSeed: async path => renderSeed(transcodeJournalFile(path, { archivePath: path })),
  };
  let currentLane = laneOf(provider, { peer, session, keepAlive });

  app.onRequest('initialize', async ctx => {
    downstream = ctx.client;
    return peer.init;
  });

  app.onRequest('session/new', async () => ({
    sessionId,
    modes: session.newSessionResponse.modes,
    configOptions: session.newSessionResponse.configOptions ?? [],
    mcpServers: [],
  }));

  app.onRequest('session/prompt', async ctx => {
    const text = promptText(ctx.params.prompt);
    const ts = () => new Date().toISOString();
    journal.write({ kind: 'prompt', ts: ts(), text });
    journal.write({ kind: 'turn', ts: ts(), phase: 'start' });
    const relay = (update: unknown): void => {
      journal.write({ kind: 'update', ts: ts(), update });
      void ctx.client.notify('session/update', { sessionId, update });
    };
    try {
      const outcome = await turnWithMigration({
        text,
        deadline: Date.now() + timeoutMs,
        lane: currentLane,
        policy: migrationPolicy,
        journal,
        onUpdate: relay,
        seams,
        onLaneChange: lane => {
          currentLane = lane;
        },
      });
      currentLane = outcome.lane; // a migration's swap propagates to later turns
      journal.write({ kind: 'turn', ts: ts(), phase: 'end' });
      return { stopReason: outcome.stopReason };
    } catch (err) {
      journal.write({
        kind: 'turn',
        ts: ts(),
        phase: 'end',
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  });

  const stream = ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>
  );
  // the connection's own close is the facade's lifetime: the client
  // disconnects (or stdin ends) and the facade exits with it — a
  // never-settling await would leave the process with nothing to do
  const connection = app.connect(stream);
  try {
    await connection.closed;
  } finally {
    currentLane.close();
  }
}
