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
  walk(resolve(root), root, id, part, found);
  if (found.length > 1)
    throw new Error(
      `native spec: duplicate locations for ${id}: ${found.map(item => item.path).join(', ')}`
    );
  return found[0];
}

function walk(
  dir: string,
  root: string,
  id: string,
  part: string | undefined,
  found: NativeLocation[]
): void {
  if (!ioExists(dir)) return;
  for (const entry of ioReadDir(dir)) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== '.git') walk(path, root, id, part, found);
    if (entry.isFile()) addMatch(path, entry.name, root, id, part, found);
  }
}

function addMatch(
  path: string,
  name: string,
  root: string,
  id: string,
  part: string | undefined,
  found: NativeLocation[]
): void {
  if (name !== 'spec.md' && !name.endsWith('.md')) return;
  const prefix = name.startsWith(`${id}-`) || name === `${id}.md` || name === `${id}.spec.md`;
  const rel = relative(resolve(root), resolve(path));
  const partMatch =
    part === undefined || rel.endsWith(`/${part}.md`) || rel.endsWith(`/${part}.spec.md`);
  if (!prefix || !partMatch) return;
  const isSpec = part === undefined && (name === 'spec.md' || name.startsWith(`${id}-`));
  found.push({ id, path: rel, kind: isSpec ? 'spec' : 'part' });
}
