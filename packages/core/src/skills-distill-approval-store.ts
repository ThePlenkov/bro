/** BRO-69 exact-hash distilled approval store reads and schema types. */
import { join } from 'node:path';
import { ioReadRegularFileBytes } from './io.ts';
import { broStateDir } from './modes.ts';
import { APPROVED_DISTILLED_SCHEMA, isObject, own, UTF8 } from './skills-distill-shared.ts';
import { validRfc3339Timestamp } from './skills-telemetry.ts';

export interface DistilledApprovalRecord {
  approvedAt: string;
  approvedBy: string;
  source: string;
}

export interface ApprovedDistilledStore {
  schema: typeof APPROVED_DISTILLED_SCHEMA;
  approvals: Record<string, DistilledApprovalRecord>;
  [key: string]: unknown;
}

function validApprovalRecord(value: unknown): value is DistilledApprovalRecord {
  if (!isObject(value)) return false;
  return (
    validRfc3339Timestamp(own(value, 'approvedAt')) &&
    typeof own(value, 'approvedBy') === 'string' &&
    own(value, 'approvedBy') !== '' &&
    typeof own(value, 'source') === 'string' &&
    own(value, 'source') !== ''
  );
}

export function defaultApprovedDistilledPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const state = broStateDir(env);
  return state === null ? null : join(state, 'approved-distilled.json');
}

export function approvalPathForState(
  root: string,
  stateDir: string | undefined,
  explicit: string | undefined
): string | null {
  if (explicit !== undefined) return explicit;
  if (stateDir !== undefined) return join(root, '..', '..', 'approved-distilled.json');
  return defaultApprovedDistilledPath();
}

/** Read the approval store when present and valid. Malformed input is loud to
 *  the approval writer; setup readers independently treat it as no approvals
 *  plus their existing warning. */
export function readApprovedDistilledStore(path: string): ApprovedDistilledStore | null {
  let bytes: Buffer;
  try {
    bytes = ioReadRegularFileBytes(path).bytes;
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(UTF8.decode(bytes));
    if (!isObject(parsed) || own(parsed, 'schema') !== APPROVED_DISTILLED_SCHEMA) return null;
    if (
      !isObject(own(parsed, 'approvals')) ||
      !Object.values(own(parsed, 'approvals') as Record<string, unknown>).every(validApprovalRecord)
    ) {
      return null;
    }
    return structuredClone(parsed) as ApprovedDistilledStore;
  } catch {
    return null;
  }
}
