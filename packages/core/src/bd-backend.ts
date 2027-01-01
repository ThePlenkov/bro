/**
 * bd-backend — BRO-71's reference backend implementation.
 *
 * The backend fills the bd-implementable work slots behind the facade
 * contracts. It is not a rewire of existing CLI commands: callers receive
 * typed implementation functions selected at setup time, while this module's
 * only backend-selection input is the already-resolved bd store location.
 * `coordinate.events` is deliberately absent from the implementation facts:
 * that slot is for event observers, not for the mutating backend itself.
 */
import { beadsDir as resolveBeadsDir } from './bd.ts';
import { createBdAuditQuery } from './bd-backend-audit.ts';
import { createBdCoordinateCommand } from './bd-backend-coordinate.ts';
import { createBdMemoryQuery, createBdMemoryWrite } from './bd-backend-memory.ts';
import { createBdBackendContext } from './bd-backend-store.ts';
import { createBdTaskCommand } from './bd-backend-task-command.ts';
import { createBdProjectQuery, createBdTaskQuery } from './bd-backend-task.ts';
import { createBdWorkflowCommand, type BdWorkflowTaskPort } from './bd-backend-workflow.ts';
import type { AuditQueryImplementation } from './audit-facade.ts';
import type { CoordinateCommandImplementation } from './coordinate-facade.ts';
import type { MemoryQueryImplementation, MemoryWriteImplementation } from './memory-facade.ts';
import type { ProjectQueryImplementation } from './project-facade.ts';
import type {
  PluginArtifactOrigin,
  PluginImplementationFact,
  ResolutionPlugin,
} from './resolution.ts';
import type {
  Task,
  TaskCommandImplementation,
  TaskCommandImplResult,
  TaskQueryImplementation,
  TaskQueryImplResult,
} from './task-facade.ts';
import type { WorkflowCommandImplementation } from './workflow-facade.ts';
import type { ImplResult } from './work-envelope.ts';

export const BD_BACKEND_PLUGIN_REF = '@broject/bd-backend';
export const BD_BACKEND_ID = 'bd';
export const BD_BACKEND_IMPLEMENTATION_SEMVER = '^1';

/** Setup facts are declarations only: slot id and compatible contract major.
 *  The backend does not legislate mode, ordering, exclusivity, or removal of
 *  another implementation. */
export const BD_BACKEND_IMPLEMENTATION_FACTS: readonly PluginImplementationFact[] = Object.freeze([
  { slot: 'task.command', semver: BD_BACKEND_IMPLEMENTATION_SEMVER },
  { slot: 'task.query', semver: BD_BACKEND_IMPLEMENTATION_SEMVER },
  { slot: 'project.query', semver: BD_BACKEND_IMPLEMENTATION_SEMVER },
  { slot: 'coordinate.command', semver: BD_BACKEND_IMPLEMENTATION_SEMVER },
  { slot: 'workflow.command', semver: BD_BACKEND_IMPLEMENTATION_SEMVER },
  { slot: 'memory.write', semver: BD_BACKEND_IMPLEMENTATION_SEMVER },
  { slot: 'memory.query', semver: BD_BACKEND_IMPLEMENTATION_SEMVER },
  { slot: 'audit.query', semver: BD_BACKEND_IMPLEMENTATION_SEMVER },
]);

export interface BdBackendImplementations {
  taskCommand: TaskCommandImplementation;
  taskQuery: TaskQueryImplementation;
  projectQuery: ProjectQueryImplementation;
  coordinateCommand: CoordinateCommandImplementation;
  workflowCommand: WorkflowCommandImplementation;
  memoryWrite: MemoryWriteImplementation;
  memoryQuery: MemoryQueryImplementation;
  auditQuery: AuditQueryImplementation;
}

export interface CreateBdBackendOptions {
  /** Explicit `.beads` store directory. This is the preferred form for setup:
   *  resolution records the store once instead of rediscovering it per call. */
  beadsDir?: string;
  /** Repository/worktree used only when beadsDir is absent. */
  cwd?: string;
  timeoutMs?: number;
  /** Test clock seam; production callers get the real clock. */
  now?: () => Date;
}

function resolvedStore(options: CreateBdBackendOptions): string {
  if (options.beadsDir !== undefined) return options.beadsDir;
  const resolved = resolveBeadsDir(options.cwd ?? process.cwd());
  if (resolved === null) {
    throw new Error('bd backend requires a resolved .beads store; pass beadsDir explicitly');
  }
  return resolved;
}

function taskPort(
  taskCommand: TaskCommandImplementation,
  taskQuery: TaskQueryImplementation
): BdWorkflowTaskPort {
  return {
    create: (task, actor, idempotencyKey) =>
      taskCommand({
        op: 'create',
        task,
        actor,
        idempotencyKey,
      }) as TaskCommandImplResult<'create'>,
    link: (link, actor) =>
      taskCommand({ op: 'link', link, actor }) as TaskCommandImplResult<'link'>,
    get: id => {
      const result = taskQuery({ op: 'get', id }) as TaskQueryImplResult<'get'>;
      if (result.status === 'error') {
        if (result.error.code === 'not_found') return { status: 'ok', value: undefined };
        return result as ImplResult<Task | undefined>;
      }
      return { status: 'ok', value: result.value.items[0] };
    },
  };
}

/** Create the typed slot implementations for one resolved bd store. No slot
 *  lookup happens here: setup chooses where each implementation is active,
 *  and the returned functions are just the implementation-boundary handlers. */
export function createBdBackend(options: CreateBdBackendOptions): BdBackendImplementations {
  const ctx = createBdBackendContext({
    beadsDir: resolvedStore(options),
    timeoutMs: options.timeoutMs,
    now: options.now,
  });
  const taskCommand = createBdTaskCommand(ctx);
  const taskQuery = createBdTaskQuery(ctx);
  return {
    taskCommand,
    taskQuery,
    projectQuery: createBdProjectQuery(ctx),
    coordinateCommand: createBdCoordinateCommand(ctx),
    workflowCommand: createBdWorkflowCommand(ctx, taskPort(taskCommand, taskQuery)),
    memoryWrite: createBdMemoryWrite(ctx),
    memoryQuery: createBdMemoryQuery(ctx),
    auditQuery: createBdAuditQuery(ctx),
  };
}

/** Resolution input helper for a plugin artifact that carries this reference
 *  implementation. Artifact verification and trust-tier assignment remain in
 *  BRO-66/BRO-63; this helper only assembles the non-legislative facts. */
export function bdBackendResolutionPlugin(input: {
  version: string;
  origin: PluginArtifactOrigin;
}): ResolutionPlugin {
  return {
    ref: BD_BACKEND_PLUGIN_REF,
    version: input.version,
    origin: input.origin,
    implements: BD_BACKEND_IMPLEMENTATION_FACTS.map(fact => ({ ...fact })),
  };
}
