import { z } from 'zod';

import type { NativeSpec, NativeSpecConfig } from './native-schema.ts';

export const KEY_ID = /^[A-Z][A-Z0-9]*-[1-9]\d*$/;
export const LEGACY_ID = /^[A-Za-z][A-Za-z0-9-]*(?:\.[0-9]+)?$/;

function isLegacyId(value: string): boolean {
  if (value.length === 0 || value.length > 4096) return false;

  const first = value.charCodeAt(0);
  if (!((first >= 0x41 && first <= 0x5a) || (first >= 0x61 && first <= 0x7a))) {
    return false;
  }

  for (let index = 1; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const isLetterOrDigit =
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      (code >= 0x30 && code <= 0x39);
    if (isLetterOrDigit || code === 0x2d) continue;
    if (code !== 0x2e) return false;

    const suffixLength = value.length - index - 1;
    if (suffixLength < 1 || suffixLength > 20) return false;
    for (let suffixIndex = index + 1; suffixIndex < value.length; suffixIndex += 1) {
      const suffixCode = value.charCodeAt(suffixIndex);
      if (suffixCode < 0x30 || suffixCode > 0x39) return false;
    }
    return true;
  }
  return true;
}

export const base = {
  id: z.string().regex(KEY_ID, 'must be a KEY-N product id'),
  title: z.string().min(1),
  status: z.enum(['draft', 'active', 'deprecated', 'removed']),
  area: z.string().min(1),
  owns: z.array(z.string()),
  beads: z.array(z.string().refine(isLegacyId, 'must be a bead id')),
  aliases: z.array(z.string().refine(isLegacyId, 'must be a legacy id')),
  parent: z.string().regex(KEY_ID).optional(),
  'superseded-by': z.string().regex(KEY_ID).optional(),
} satisfies z.ZodRawShape;

export const sectionNames = (config: NativeSpecConfig): string[] => [
  ...new Set(config.requiredSections ?? ['Problem', 'Design', 'Verify']),
];

export function idsInText(text: string, namespace: string): Set<bigint> {
  return new Set(
    [...text.matchAll(/\b([A-Z][A-Z0-9]*)-(\d+)\b/g)]
      .filter(match => match[1] === namespace)
      .map(match => BigInt(match[2]))
  );
}

export function nativeFrontmatterSchema(config: NativeSpecConfig = {}): z.ZodType<NativeSpec> {
  const extensionShape = config.extensions ?? {};
  const collisions = Object.keys(extensionShape).filter(key => key in base);
  if (collisions.length > 0)
    throw new Error(
      `native spec: extensions cannot replace native fields: ${collisions.join(', ')}`
    );
  return z.object({ ...base, ...extensionShape }).strict() as z.ZodType<NativeSpec>;
}

export function validateNamespace(namespace: string): void {
  if (!/^[A-Z][A-Z0-9]*$/.test(namespace))
    throw new Error(`native spec: invalid key namespace ${namespace}`);
}
