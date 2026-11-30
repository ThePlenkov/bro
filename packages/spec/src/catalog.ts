import { isAbsolute, relative, resolve } from 'node:path';

import { ioRead, ioRealPath } from './io.ts';
import {
  type NativeCatalogHistory,
  type NativeCatalogItem,
  type NativeSpec,
  type NativeSpecConfig,
  parseNativeSpec,
} from './native-schema.ts';

export function validateNativeCatalog(
  items: readonly NativeCatalogItem[],
  config: NativeSpecConfig = {},
  history: readonly NativeCatalogHistory[] = []
): void {
  const current = items.map(item => {
    if (config.root !== undefined && !isContained(config.root, item.path))
      fail(`catalog path escapes root: ${item.path}`);
    return { ...parseNativeSpec(ioRead(item.path), config), path: item.path };
  });
  const seen = new Map<string, string>();
  const parents = new Map<string, string | undefined>();
  const register = (item: NativeCatalogHistory | (NativeSpec & { path: string })): void => {
    const previous = seen.get(item.id);
    if (previous !== undefined)
      fail(`duplicate product id ${item.id}: ${previous}, ${'path' in item ? item.path : item.id}`);
    seen.set(item.id, 'path' in item ? item.path : item.id);
    if ('parent' in item) parents.set(item.id, item.parent);
    for (const alias of item.aliases) {
      const owner = seen.get(alias);
      if (owner !== undefined && owner !== item.id)
        fail(`alias collision ${alias}: ${owner}, ${item.id}`);
      seen.set(alias, item.id);
    }
  };
  history.forEach(register);
  current.forEach(register);
  current.forEach(item => {
    if (item.parent !== undefined && !parents.has(item.parent))
      fail(`${item.id}.parent references unknown ${item.parent}`);
    if (item.parent === item.id) fail(`${item.id}.parent cannot reference itself`);
    if (item['superseded-by'] === item.id) fail(`${item.id}.superseded-by cannot reference itself`);
    if (item['superseded-by'] !== undefined && !parents.has(item['superseded-by']))
      fail(`${item.id}.superseded-by references unknown ${item['superseded-by']}`);
    assertNoCycle(item.id, current, 'parent');
    assertNoCycle(item.id, current, 'superseded-by');
  });
}

function isContained(root: string, path: string): boolean {
  let child: string;
  let parent: string;
  try {
    child = ioRealPath(path);
    parent = ioRealPath(root);
  } catch {
    return false;
  }
  const prefix = relative(resolve(parent), resolve(child));
  return prefix === '' || (!prefix.startsWith('..') && !isAbsolute(prefix));
}

function assertNoCycle(
  start: string,
  items: readonly NativeCatalogItem[],
  relation: 'parent' | 'superseded-by'
): void {
  const visited = new Set<string>();
  let cursor: string | undefined = start;
  while (cursor !== undefined) {
    if (visited.has(cursor)) fail(`${relation} cycle includes ${cursor}`);
    visited.add(cursor);
    cursor = items.find(item => item.id === cursor)?.[relation];
  }
}

function fail(message: string): never {
  throw new Error(`native spec: ${message}`);
}
