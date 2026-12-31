/** immutableMap — a read-only live view over fixed bootstrap-core entries.
 *  The backing map is module-private to the caller; the exported view exposes
 *  lookup/iteration only, so catalog law cannot be rewritten by mutation. */
export function immutableMap<K, V>(entries: readonly (readonly [K, V])[]): ReadonlyMap<K, V> {
  const backing = new Map(entries);
  let view: ReadonlyMap<K, V>;
  view = Object.freeze({
    size: backing.size,
    get: (key: K) => backing.get(key),
    has: (key: K) => backing.has(key),
    entries: () => backing.entries(),
    keys: () => backing.keys(),
    values: () => backing.values(),
    forEach: (
      callbackfn: (value: V, key: K, map: ReadonlyMap<K, V>) => void,
      thisArg?: unknown
    ) => {
      backing.forEach((value, key) => callbackfn.call(thisArg, value, key, view));
    },
    [Symbol.iterator]: () => backing.entries(),
  });
  return view;
}
