import { parseFrontmatter } from '@broject/brose';
import { z } from 'zod';

import { nativeFrontmatterSchema, sectionNames } from './schema.ts';

export { allocateKey } from './allocation.ts';
export { validateNativeCatalog } from './catalog.ts';
export type { NativeLocation } from './lookup.ts';
export { resolveNativeSpec } from './lookup.ts';
export { KEY_ID, LEGACY_ID, nativeFrontmatterSchema } from './schema.ts';

export type NativeSpecConfig = {
  key?: string;
  keyNamespace?: string;
  requiredSections?: readonly string[];
  subfileRoles?: readonly string[];
  extensions?: Record<string, z.ZodType>;
  root?: string;
};

export type NativeSpec = {
  id: string;
  title: string;
  status: 'draft' | 'active' | 'deprecated' | 'removed';
  area: string;
  owns: string[];
  beads: string[];
  aliases: string[];
  parent?: string;
  'superseded-by'?: string;
  [key: string]: unknown;
};

export type NativeTemplate = {
  schema: Record<string, unknown>;
  frontmatter: string;
  body: string;
  subfileRoles: string[];
};

export function nativeJsonSchema(config: NativeSpecConfig = {}): Record<string, unknown> {
  return z.toJSONSchema(nativeFrontmatterSchema(config), { target: 'draft-2020-12' });
}

export function nativeTemplate(config: NativeSpecConfig = {}): NativeTemplate {
  const sections = sectionNames(config);
  const namespace = config.key ?? config.keyNamespace ?? 'BRO';
  const values = [
    `id: ${namespace}-1`,
    'title: Example product',
    'status: draft',
    'area: area',
    'owns: []',
    'beads: []',
    'aliases: []',
    ...extensionPlaceholders(config),
  ];
  return {
    schema: nativeJsonSchema(config),
    frontmatter: `---\n${values.join('\n')}\n---`,
    body: sections.map(section => `## ${section}\n\n`).join(''),
    subfileRoles: [...(config.subfileRoles ?? [])],
  };
}

export const renderNativeTemplate = nativeTemplate;

function extensionPlaceholders(config: NativeSpecConfig): string[] {
  const properties = nativeJsonSchema(config).properties as Record<string, { type?: string }>;
  return Object.entries(config.extensions ?? {}).map(([key]) => {
    const property = Object.entries(properties).find(([name]) => name === key)?.[1];
    const type = property === undefined ? undefined : property.type;
    return `${key}: ${placeholder(type)}`;
  });
}

function placeholder(type?: string): string {
  const values: Record<string, string> = {
    array: '[]',
    object: '{}',
    boolean: 'false',
    number: '0',
  };
  return values[type ?? ''] ?? '""';
}

export function parseNativeSpec(content: string, config: NativeSpecConfig = {}): NativeSpec {
  const document = parseFrontmatter(content);
  const parsed = nativeFrontmatterSchema(config).safeParse(document.data);
  if (!parsed.success) {
    fail(
      parsed.error.issues
        .map(issue => `${issue.path.join('.') || 'frontmatter'} ${issue.message}`)
        .join('; ')
    );
  }
  const missing = sectionNames(config).filter(
    section =>
      !document.body
        .split(/\r?\n/)
        .some(line => line.startsWith('## ') && line.slice(3).trim() === section)
  );
  if (missing.length > 0) fail(`missing required sections: ${missing.join(', ')}`);
  return parsed.data;
}

export const validateNativeSpec = parseNativeSpec;

export type NativeCatalogItem = NativeSpec & { path: string; parts?: readonly string[] };
export type NativeCatalogHistory = Pick<NativeSpec, 'id' | 'aliases' | 'status'>;
export type NativeLifecycle = NativeSpec['status'];

export function transitionNativeLifecycle(
  from: NativeLifecycle,
  to: NativeLifecycle
): NativeLifecycle {
  const allowed = new Map<NativeLifecycle, NativeLifecycle[]>([
    ['draft', ['draft', 'active', 'removed']],
    ['active', ['active', 'deprecated', 'removed']],
    ['deprecated', ['deprecated', 'removed']],
    ['removed', ['removed']],
  ]);
  if (!allowed.get(from)?.includes(to)) fail(`invalid lifecycle transition ${from} -> ${to}`);
  return to;
}

function fail(message: string): never {
  throw new Error(`native spec: ${message}`);
}
