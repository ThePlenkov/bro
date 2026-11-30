import { z } from 'zod';

import type { NativeSpec, NativeSpecConfig } from './native-schema.ts';

export const KEY_ID = /^[A-Z][A-Z0-9]{0,99}-[1-9][0-9]{0,18}$/;
export const LEGACY_ID = /^[A-Za-z][A-Za-z0-9-]{0,4095}(?:\.[0-9]{1,20})?$/;

function isLegacyId(value: string): boolean {
  return value.length > 0 && value.length <= 4096 && LEGACY_ID.test(value);
}

export const base = {
  template: z.string().optional(),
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
    [...text.matchAll(/\b([A-Z][A-Z0-9]{0,99})-([0-9]{1,19})\b/g)]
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
  if (!/^[A-Z][A-Z0-9]{0,99}$/.test(namespace))
    throw new Error(`native spec: invalid key namespace ${namespace}`);
}
