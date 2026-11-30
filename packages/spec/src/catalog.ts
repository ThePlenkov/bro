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
  const current = readCurrentCatalog(items, config);
  const seen = new Map<string, string>();
  const parents = new Map<string, string | undefined>();
  registerItems([...history, ...current], seen, parents);
  validateRelationships(current, parents);
}

function readCurrentCatalog(
  items: readonly NativeCatalogItem[],
  config: NativeSpecConfig
): Array<NativeSpec & { path: string }> {
  return items.map(item => readCatalogItem(item, config));
}

function readCatalogItem(
  item: NativeCatalogItem,
  config: NativeSpecConfig
): NativeSpec & { path: string } {
  if (config.root !== undefined && !isContained(config.root, item.path))
    fail(`catalog path escapes root: ${item.path}`);
  return { ...parseNativeSpec(ioRead(item.path), config), path: item.path };
}

function registerItems(
  items: readonly (NativeCatalogHistory | (NativeSpec & { path: string }))[],
  seen: Map<string, string>,
  parents: Map<string, string | undefined>
): void {
  items.forEach(item => {
    registerItem(item, seen, parents);
  });
}

function registerItem(
  item: NativeCatalogHistory | (NativeSpec & { path: string }),
  seen: Map<string, string>,
  parents: Map<string, string | undefined>
): void {
  const previous = seen.get(item.id);
  if (previous !== undefined)
    fail(`duplicate product id ${item.id}: ${previous}, ${'path' in item ? item.path : item.id}`);
  seen.set(item.id, 'path' in item ? item.path : item.id);
  if ('parent' in item) parents.set(item.id, item.parent);
  item.aliases.forEach(alias => {
    registerAlias(alias, item.id, seen);
  });
}

function registerAlias(alias: string, id: string, seen: Map<string, string>): void {
  const owner = seen.get(alias);
  if (owner !== undefined && owner !== id) fail(`alias collision ${alias}: ${owner}, ${id}`);
  seen.set(alias, id);
}

function validateRelationships(
  items: readonly (NativeSpec & { path: string })[],
  parents: Map<string, string | undefined>
): void {
  items.forEach(item => {
    const rules = [
      {
        check: () => item.parent === undefined || parents.has(item.parent),
        error: `${item.id}.parent references unknown ${item.parent}`,
      },
      { check: () => item.parent !== item.id, error: `${item.id}.parent cannot reference itself` },
      {
        check: () => item['superseded-by'] !== item.id,
        error: `${item.id}.superseded-by cannot reference itself`,
      },
      {
        check: () => item['superseded-by'] === undefined || parents.has(item['superseded-by']),
        error: `${item.id}.superseded-by references unknown ${item['superseded-by']}`,
      },
    ];
    rules.forEach(rule => {
      if (!rule.check()) fail(rule.error);
    });
    assertNoCycle(item.id, items, 'parent');
    assertNoCycle(item.id, items, 'superseded-by');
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
    const item = items.find(candidate => candidate.id === cursor);
    cursor = nextRelation(item, relation);
  }
}

function nextRelation(
  item: NativeCatalogItem | undefined,
  relation: 'parent' | 'superseded-by'
): string | undefined {
  if (item === undefined) return undefined;
  return relation === 'parent' ? item.parent : item['superseded-by'];
}

function fail(message: string): never {
  throw new Error(`native spec: ${message}`);
}
