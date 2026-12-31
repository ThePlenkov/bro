/**
 * bd-backend-audit — query implementation over the normalized append-only
 * audit files written by this backend. Events are read one at a time in
 * journal order and filtering stops as soon as the caller's limit is filled.
 */
import type { AuditEvent, AuditQueryImplementation, AuditQueryInput } from './audit-facade.ts';
import {
  auditHighWater,
  readAuditEvent,
  failureResult,
  ok,
  type BdBackendContext,
} from './bd-backend-store.ts';

function sinceIncluded(event: AuditEvent, since: string | undefined): boolean {
  return since === undefined || Date.parse(event.at) >= Date.parse(since);
}

function untilExcluded(event: AuditEvent, until: string | undefined): boolean {
  return until === undefined || Date.parse(event.at) < Date.parse(until);
}

function tailMatches(event: AuditEvent, input: Extract<AuditQueryInput, { op: 'tail' }>): boolean {
  return (
    sinceIncluded(event, input.since) &&
    untilExcluded(event, input.until) &&
    (input.actions === undefined || input.actions.includes(event.action)) &&
    (input.objectKind === undefined || event.object.kind === input.objectKind) &&
    (input.objectId === undefined || event.object.id === input.objectId)
  );
}

function historyMatches(
  event: AuditEvent,
  input: Extract<AuditQueryInput, { op: 'history' | 'provenance' }>
): boolean {
  return event.object.kind === input.objectKind && event.object.id === input.objectId;
}

function auditMatches(event: AuditEvent, input: AuditQueryInput): boolean {
  return input.op === 'tail' ? tailMatches(event, input) : historyMatches(event, input);
}

export function createBdAuditQuery(ctx: BdBackendContext): AuditQueryImplementation {
  const implementation = (input: AuditQueryInput) => {
    const highWater = auditHighWater(ctx);
    if (highWater.status === 'error')
      return failureResult({
        code: highWater.error.code,
        message: highWater.error.message,
        retryable: true,
      });
    const events: AuditEvent[] = [];
    for (
      let sequence = 1;
      sequence <= highWater.value && events.length < input.limit;
      sequence += 1
    ) {
      const row = readAuditEvent(ctx, sequence);
      if (row.status === 'error')
        return failureResult({ code: row.error.code, message: row.error.message, retryable: true });
      if (row.value !== undefined && auditMatches(row.value, input)) events.push(row.value);
    }
    return ok({ items: events });
  };
  return implementation as AuditQueryImplementation;
}
