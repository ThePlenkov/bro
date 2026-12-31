/**
 * mirror-sink — the observe-only BRO-72 hook boundary. The handler's whole
 * effect is one durable queue mutation; it cannot veto or transform because it
 * returns no result, and it performs no model or network I/O. Emission is
 * structurally unused, preserving mirror.sink's zero-reentrancy contract.
 */
import type { HookContext, ObserveResult } from './hook-event.ts';
import { MIRROR_SINK_SLOT_CONTRACT, requireMirrorEventV1 } from './mirror-event.ts';

export interface MirrorSinkQueue {
  enqueue(event: unknown): unknown;
}

export class MirrorSinkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MirrorSinkError';
  }
}

function requireSinkInvocation(context: HookContext): void {
  if (context.slotId !== MIRROR_SINK_SLOT_CONTRACT.id) {
    throw new MirrorSinkError('mirror sink invoked for a non-mirror slot');
  }
  if (context.phase !== 'observe') {
    throw new MirrorSinkError('mirror sink is observe-only');
  }
  if (context.depth !== 0) {
    throw new MirrorSinkError('mirror sink does not accept reentrant emissions');
  }
}

/** Adapt one durable queue to `mirror.sink@1`. The returned function is a
 *  plain BRO-67 observe handler: malformed payloads and persistence failures
 *  throw loudly before a cursor can advance, while a successful call has no
 *  observe result beyond the durable enqueue itself. */
export function createMirrorSinkHandler(
  queue: MirrorSinkQueue
): (context: HookContext) => ObserveResult {
  return context => {
    requireSinkInvocation(context);
    const event = requireMirrorEventV1(context.payload);
    queue.enqueue(event);
    return undefined;
  };
}
