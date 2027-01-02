/**
 * coordinate-runtime — the typed runtime narrow waist for BRO-71 coordinate
 * consumers. Commands invoke this facade contract; bd CLI/storage knowledge
 * stays behind the locked implementation plugin.
 *
 * Locking model: when a valid bro.lock names a coordinate.command binding,
 * that binding is authoritative. The v1 plugin runtime can instantiate only
 * the core reference implementation (`@broject/bd-backend`) because dynamic
 * artifact loading is not part of this migration slice. A missing/unfilled
 * lock uses that same reference implementation as the transitional
 * compatibility binding for pre-facade repositories; setup-time activation
 * is the migration follow-up, not a runtime rediscovery mechanism.
 */
import {
  BD_BACKEND_ID,
  BD_BACKEND_PLUGIN_REF,
  createBdBackend,
  type BdBackendImplementations,
} from './bd-backend.ts';
import type {
  CoordinateCommandImplementation,
  CoordinateCommandInput,
  CoordinateCommandImplResult,
  CoordinateCommandOp,
  CoordinateCommandOutput,
} from './coordinate-facade.ts';
import { readBroLockDetailed } from './bro-lock.ts';
import { defaultBroLockPath } from './resolution.ts';
import type { CommandResult, Failure, Provenance } from './work-envelope.ts';

export interface CoordinateFacade {
  readonly implementation: string;
  readonly backend: string;
  command<Op extends CoordinateCommandOp>(
    input: Extract<CoordinateCommandInput, { op: Op }>
  ): Promise<CommandResult<CoordinateCommandOutput<Op>>>;
  /** Synchronous invocation for the current hook/CLI call sites. A future
   *  async-only implementation must migrate those call sites rather than
   *  hiding the asynchrony here. */
  commandSync<Op extends CoordinateCommandOp>(
    input: Extract<CoordinateCommandInput, { op: Op }>
  ): CommandResult<CoordinateCommandOutput<Op>>;
}

export interface CoordinateFacadeOptions {
  cwd?: string;
  beadsDir?: string;
  now?: () => Date;
}

type UntypedCoordinateImplementation = (
  input: CoordinateCommandInput
) => CoordinateCommandImplResult | Promise<CoordinateCommandImplResult>;

function coordinateFailure(message: string, retryable = true): Failure {
  return { code: 'unavailable', message, retryable };
}

function envelope<T>(
  result: { status: 'ok'; value: T } | { status: 'error'; error: Failure },
  provenance: Provenance
): CommandResult<T> {
  return result.status === 'ok'
    ? { status: 'ok', value: result.value, provenance }
    : { status: 'error', error: result.error, provenance };
}

function exceptionEnvelope<T>(error: unknown, provenance: Provenance): CommandResult<T> {
  return {
    status: 'error',
    error: coordinateFailure(error instanceof Error ? error.message : String(error)),
    provenance,
  };
}

type WorkSlot = 'coordinate.command' | 'task.command';

function objectRecord(value: unknown): value is Record<string, unknown> {
  if (value === null) return false;
  if (Array.isArray(value)) return false;
  return typeof value === 'object';
}

function stringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  return value.every(plugin => typeof plugin === 'string');
}

function validLockedSlot(value: unknown): value is { active: string[] } {
  if (!objectRecord(value)) return false;
  return stringArray(Object.getOwnPropertyDescriptor(value, 'active')?.value);
}

function lockForSlot(cwd: string, slot: WorkSlot) {
  const result = readBroLockDetailed({ path: defaultBroLockPath(cwd) });
  if (result.status === 'invalid') {
    throw new Error(`invalid bro.lock while resolving ${slot}: ${result.reason}`);
  }
  return result.status === 'missing' ? undefined : result.lock;
}

function lockSlots(lock: unknown, slot: WorkSlot): Record<WorkSlot, unknown> {
  const slotsValue: unknown = (lock as { slots?: unknown }).slots;
  if (!objectRecord(slotsValue)) {
    throw new Error(`invalid bro.lock while resolving ${slot}: slots must be an object`);
  }
  return slotsValue as Record<WorkSlot, unknown>;
}

function slotBinding(slots: Record<WorkSlot, unknown>, slot: WorkSlot): unknown {
  return slot === 'coordinate.command' ? slots['coordinate.command'] : slots['task.command'];
}

function activePlugin(slots: Record<WorkSlot, unknown>, slot: WorkSlot): string | undefined {
  const locked = slotBinding(slots, slot);
  if (locked === undefined) return undefined;
  if (!validLockedSlot(locked)) {
    throw new Error(`invalid bro.lock while resolving ${slot}: slot binding is malformed`);
  }
  return locked.active[0];
}

function lockedWorkPlugin(cwd: string, slot: WorkSlot): string | undefined {
  const lock = lockForSlot(cwd, slot);
  return lock === undefined ? undefined : activePlugin(lockSlots(lock, slot), slot);
}

function validateReferenceBinding(cwd: string, slot: WorkSlot): void {
  const locked = lockedWorkPlugin(cwd, slot);
  if (locked !== undefined && locked !== BD_BACKEND_PLUGIN_REF) {
    throw new Error(
      `${slot} is locked to ${locked}, but this runtime cannot load external work-facade plugins yet`
    );
  }
}

/** Instantiate the reference work plugin after joining the lockfile binding.
 *  This narrow composition seam exists for sibling work-facade compositions
 *  (for example claims, which also need task.command). CLI command bodies do
 *  not receive this object. */
export function createReferenceWorkImplementations(
  options: CoordinateFacadeOptions = {}
): BdBackendImplementations {
  const cwd = options.cwd ?? process.cwd();
  validateReferenceBinding(cwd, 'coordinate.command');
  validateReferenceBinding(cwd, 'task.command');
  return createBdBackend({
    ...(options.beadsDir !== undefined ? { beadsDir: options.beadsDir } : { cwd }),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
}

/** Wrap one typed implementation in the BRO-71 command envelope. The facade
 *  owns provenance and latency; implementations return only ImplResult. */
export function createCoordinateFacadeFromImplementation(
  implementation: CoordinateCommandImplementation,
  identity: { implementation: string; backend: string }
): CoordinateFacade {
  const untyped = implementation as unknown as UntypedCoordinateImplementation;
  const measure = <T>(
    run: () => { status: 'ok'; value: T } | { status: 'error'; error: Failure }
  ) => {
    const started = Date.now();
    try {
      return envelope(run(), {
        implementation: identity.implementation,
        backend: identity.backend,
        latencyMs: Math.max(0, Date.now() - started),
      });
    } catch (error) {
      return exceptionEnvelope<T>(error, {
        implementation: identity.implementation,
        backend: identity.backend,
        latencyMs: Math.max(0, Date.now() - started),
      });
    }
  };
  return {
    implementation: identity.implementation,
    backend: identity.backend,
    async command(input) {
      const started = Date.now();
      const provenance = (): Provenance => ({
        implementation: identity.implementation,
        backend: identity.backend,
        latencyMs: Math.max(0, Date.now() - started),
      });
      try {
        return envelope(await untyped(input), provenance()) as CommandResult<
          CoordinateCommandOutput<typeof input.op>
        >;
      } catch (error) {
        return exceptionEnvelope(error, provenance());
      }
    },
    commandSync(input) {
      return measure(() => {
        const result = untyped(input);
        if (result instanceof Promise) {
          throw new Error('coordinate implementation is asynchronous at a synchronous call site');
        }
        return result;
      }) as CommandResult<CoordinateCommandOutput<typeof input.op>>;
    },
  };
}

/** Resolve the locked coordinate implementation and present its typed facade.
 *  The backend object returned by createBdBackend is deliberately not exposed:
 *  callers receive only coordinate.command, never storage or bd operations. */
export function createCoordinateFacade(options: CoordinateFacadeOptions = {}): CoordinateFacade {
  return createCoordinateFacadeFromImplementation(
    createReferenceWorkImplementations(options).coordinateCommand,
    {
      implementation: BD_BACKEND_PLUGIN_REF,
      backend: BD_BACKEND_ID,
    }
  );
}
