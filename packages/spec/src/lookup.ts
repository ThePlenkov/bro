import { join, relative, resolve } from 'node:path';

import { ioExists, ioReadDir } from './io.ts';
import { KEY_ID } from './schema.ts';

export type NativeLocation = { id: string; path: string; kind: 'spec' | 'part' };

/** Resolve by exact KEY-N prefix; slugs and aliases are never identity. */
export function resolveNativeSpec(
  root: string,
  idOrAlias: string,
  aliases: Map<string, string> = new Map()
): NativeLocation | undefined {
  const [requested, part] = idOrAlias.split('/', 2);
  if (part !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part))
    throw new Error('native spec: invalid subfile name');
  const id = aliases.get(requested ?? '') ?? requested;
  if (!KEY_ID.test(id)) return undefined;
  const found: NativeLocation[] = [];
  walk(resolve(root), { root, id, part, found });
  if (found.length > 1)
    throw new Error(
      `native spec: duplicate locations for ${id}: ${found.map(item => item.path).join(', ')}`
    );
  return found[0];
}

type LookupContext = {
  root: string;
  id: string;
  part: string | undefined;
  found: NativeLocation[];
};

function walk(dir: string, context: LookupContext): void {
  if (!ioExists(dir)) return;
  for (const entry of ioReadDir(dir)) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== '.git') walk(path, context);
    if (entry.isFile()) addMatch(path, entry.name, context);
  }
}

function addMatch(path: string, name: string, context: LookupContext): void {
  const { root, id, part, found } = context;
  const rel = relative(resolve(root), resolve(path));
  const matches = [
    { check: () => isMarkdown(name), error: false },
    { check: () => hasNativePrefix(name, id), error: false },
    { check: () => matchesPart(rel, part), error: false },
  ];
  if (!matches.every(rule => rule.check())) return;
  found.push({ id, path: rel, kind: nativeLocationKind(name, id, part) });
}

function isMarkdown(name: string): boolean {
  return name === 'spec.md' || name.endsWith('.md');
}

function hasNativePrefix(name: string, id: string): boolean {
  return name.startsWith(`${id}-`) || name === `${id}.md` || name === `${id}.spec.md`;
}

function matchesPart(path: string, part: string | undefined): boolean {
  return part === undefined || path.endsWith(`/${part}.md`) || path.endsWith(`/${part}.spec.md`);
}

function nativeLocationKind(name: string, id: string, part: string | undefined): 'spec' | 'part' {
  return part === undefined && (name === 'spec.md' || name.startsWith(`${id}-`)) ? 'spec' : 'part';
}
