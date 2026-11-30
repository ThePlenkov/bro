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
  const walk = (dir: string): void => {
    if (!ioExists(dir)) return;
    for (const entry of ioReadDir(dir)) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && entry.name !== '.git') walk(path);
      else if (entry.isFile() && (entry.name === 'spec.md' || entry.name.endsWith('.md'))) {
        const prefix =
          entry.name.startsWith(`${id}-`) ||
          entry.name === `${id}.md` ||
          entry.name === `${id}.spec.md`;
        const rel = relative(resolve(root), resolve(path));
        const partMatch =
          part === undefined || rel.endsWith(`/${part}.md`) || rel.endsWith(`/${part}.spec.md`);
        if (prefix && partMatch) {
          const isSpec =
            part === undefined && (entry.name === 'spec.md' || entry.name.startsWith(`${id}-`));
          found.push({ id, path: rel, kind: isSpec ? 'spec' : 'part' });
        }
      }
    }
  };
  walk(resolve(root));
  if (found.length > 1)
    throw new Error(
      `native spec: duplicate locations for ${id}: ${found.map(item => item.path).join(', ')}`
    );
  return found[0];
}
