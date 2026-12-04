/** Total ordering over UTF-16 code units — the same ordering `.sort()`
 *  uses by default, named explicitly for hashes, canonical records, and
 *  machine-stable output. Unlike locale-aware comparison, the result is
 *  independent of the host locale. */
export function compareCodeUnits(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}
