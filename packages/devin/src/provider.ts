/** The Devin connector adapter.
 *
 * This module is the provider boundary for local Devin sessions.  The CLI
 * only supplies the generic connector context and configuration bag; lock
 * discovery, process metadata, projection and stop semantics stay here.
 */
import {
  AgentNotFound,
  type AgentConnector,
  type AgentInfo,
  type AgentProviderModule,
  type ProviderSession,
  type ProviderSessionListInput,
  type ProviderSessionStatusInput,
  type ProviderSessionStopInput,
  ProviderSessionError,
  type ConnectorCtx,
  registerAgentProviderModule,
  registerSessionEnv,
  readAgentRegistry,
  SpawnError,
  type ListResult,
} from '@broject/core';
import {
  devinLogsDir,
  devinPidBead,
  devinPidCwd,
  devinPidLog,
  devinProcDir,
  devinSessionPlane,
} from './plane.ts';

export interface DevinConnectorEnv {
  agents: Record<string, Record<string, unknown>>;
  connectors?: Record<string, string>;
}

// Native environment markers belong to this provider, not shared resolution.
registerSessionEnv('DEVIN_SESSION_ID');

export function devinSessionInfo(
  s: { pid: number; name?: string; agentId?: string },
  logsDir: string,
  procDir: string
): AgentInfo {
  return {
    id: s.agentId ?? `devin:${s.name || s.pid}`,
    molStep: devinPidBead(s.pid, procDir) ?? s.agentId ?? (s.name || 'external'),
    backend: 'devin',
    state: 'running',
    pid: s.pid,
    worktree: devinPidCwd(s.pid, procDir),
    log: devinPidLog(s.pid, logsDir),
  };
}

export function makeDevinConnector(ctx: ConnectorCtx, env: DevinConnectorEnv): AgentConnector {
  const bag = env.agents.devin ?? {};
  const logsDir = devinLogsDir(bag);
  const procDir = devinProcDir(bag);
  const rows = (): AgentInfo[] => {
    const claimed = new Set(
      Object.values(readAgentRegistry(ctx.dir))
        .filter(e => e.stopped !== true && e.exitStatus === undefined)
        .map(e => e.agentId)
        .filter((id): id is string => typeof id === 'string' && id !== '')
    );
    const listLive = devinSessionPlane.listLive;
    if (listLive === undefined) {
      throw new SpawnError('devin session plane lacks listLive', 'unavailable');
    }
    return listLive(bag)
      .filter(s => s.agentId === undefined || !claimed.has(s.agentId))
      .map(s => devinSessionInfo(s, logsDir, procDir));
  };
  const find = (ref: string): AgentInfo | undefined => {
    try {
      return rows().find(a => a.id === ref || a.molStep === ref || `devin:${ref}` === a.id);
    } catch {
      return undefined;
    }
  };

  return {
    name: 'devin',
    spawn(): Promise<AgentInfo> {
      return Promise.reject(
        new SpawnError(
          'the devin connector lists host sessions — it does not spawn; ' +
            '`bro agents up` runs devin workers through the native backend so the registry pins step/log/exit',
          'config'
        )
      );
    },
    list(): Promise<ListResult> {
      try {
        return Promise.resolve({ agents: rows() });
      } catch (err) {
        return Promise.resolve({
          agents: [],
          degraded: err instanceof Error ? err.message : String(err),
        });
      }
    },
    status(id: string): Promise<AgentInfo> {
      const hit = find(id);
      if (hit === undefined) {
        return Promise.reject(new AgentNotFound(`no devin session ${id}`));
      }
      return Promise.resolve(hit);
    },
    stop(id: string): Promise<void> {
      const hit = find(id);
      if (hit === undefined) {
        return Promise.resolve();
      }
      try {
        if (hit.pid !== undefined) {
          process.kill(hit.pid, 'SIGTERM');
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') {
          return Promise.reject(err as Error);
        }
      }
      return Promise.resolve();
    },
    capabilities: () => ({ workers: false, supervisor: 'none' }),
  };
}

/** Normalized provider registration for consumers that use the core seam. */
export const devinProvider: AgentProviderModule = {
  id: 'devin',
  sessions: {
    create: () =>
      Promise.reject(new SpawnError('Devin session transport is unavailable', 'unavailable')),
    list: (input?: ProviderSessionListInput): readonly ProviderSession[] => {
      const rows = devinSessionPlane.listLive?.({}) ?? [];
      return rows
        .filter(row => input?.cwd === undefined || row.cwd === input.cwd)
        .map(row => ({
          id: row.name ?? String(row.pid),
          nativeId: row.name,
          provider: 'devin',
          status: 'running' as const,
          cwd: row.cwd,
          pid: row.pid,
        }));
    },
    status: (input: ProviderSessionStatusInput): ProviderSession => {
      const hit = localProviderSessions().find(session => session.id === input.id);
      if (hit === undefined) {
        throw new ProviderSessionError(`session ${input.id} was not found`, 'not_found', 'devin');
      }
      return hit;
    },
    stop: (input: ProviderSessionStopInput): void => {
      const hit = localProviderSessions().find(session => session.id === input.id);
      if (hit?.pid === undefined) {
        return;
      }
      try {
        process.kill(hit.pid, 'SIGTERM');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') {
          throw new ProviderSessionError('unable to stop session', 'unavailable', 'devin');
        }
      }
    },
  },
};

function localProviderSessions(): readonly ProviderSession[] {
  return (devinSessionPlane.listLive?.({}) ?? []).map(row => ({
    id: row.name ?? String(row.pid),
    nativeId: row.name,
    provider: 'devin',
    status: 'running' as const,
    cwd: row.cwd,
    pid: row.pid,
  }));
}

export function registerDevinProvider(): (() => void) | undefined {
  return registerAgentProviderModule(devinProvider);
}
