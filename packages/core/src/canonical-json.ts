/** Canonical JSON for machine-local content addressing.
 *
 *  Object keys sort by the byte order of their UTF-8 encoding, never by the
 *  host runtime's UTF-16 collation. Array order is significant and preserved.
 *  This module deliberately supports only plain JSON values; telemetry and
 *  distillation records validate their input before canonicalizing it.
 */
import { comparePathBytes } from './tree-manifest.ts';

export type CanonicalJsonValue =
  null | boolean | number | string | CanonicalJsonValue[] | { [key: string]: CanonicalJsonValue };

function objectEntries(value: Record<string, CanonicalJsonValue>): [string, CanonicalJsonValue][] {
  // Optional-field inputs are stripped before serialization, mirroring
  // JSON.stringify's object behavior. The unknown view keeps that runtime
  // guard honest even though the public type admits only JSON values.
  return Object.entries(value as Record<string, unknown>)
    .filter((entry): entry is [string, CanonicalJsonValue] => {
      const [, item] = entry;
      return item !== undefined;
    })
    .sort(([left], [right]) => comparePathBytes(left, right));
}

function canonicalNumber(value: number): string {
  if (!Number.isFinite(value)) throw new TypeError('canonical JSON numbers must be finite');
  return JSON.stringify(value);
}

function canonicalObject(value: Record<string, CanonicalJsonValue>): string {
  const entries = objectEntries(value).map(
    ([key, item]) => `${JSON.stringify(key)}:${canonicalJsonBytes(item)}`
  );
  return `{${entries.join(',')}}`;
}

/** Serialize one plain JSON value with byte-ordered object keys and no
 *  insignificant whitespace. The same facts therefore have exactly one byte
 *  representation on every supported runtime. */
export function canonicalJsonBytes(value: CanonicalJsonValue): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return canonicalNumber(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(item => canonicalJsonBytes(item)).join(',')}]`;
  return canonicalObject(value);
}
