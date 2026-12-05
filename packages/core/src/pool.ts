/** Run `fn` over `items` with at most `cap` in flight — a Promise pool,
 *  not a thread pool: the win is overlapping spawned CLI processes (`gh`,
 *  `glab`). A cap <= 0 clamps to one serial worker — zero workers would
 *  silently process nothing.
 *
 *  Shared monotonic index instead of `pending.shift()` — shift is O(n)
 *  per take, so the queue degrades to O(n²) on bulk scans/writes. The
 *  index is safe across workers because JS runs each worker's
 *  take-and-increment synchronously between awaits. */
export async function pooled<T>(
  items: T[],
  cap: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(cap, items.length)) }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        const item = items.at(index);
        if (item === undefined) break;
        await fn(item); // NOSONAR — serial within a worker; the workers overlap
      }
    })
  );
}
