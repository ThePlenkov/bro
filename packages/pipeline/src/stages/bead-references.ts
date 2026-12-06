/** Bead-reference extraction shared by ship triage and fanout lineage.
 *  The scanner is manual and linear: the prefix derives from the run's
 *  own item, so no caller-controlled regex exists here. */

const idChar = (c: string | undefined): boolean =>
  c !== undefined && ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9'));

const suffixChar = (c: string | undefined): boolean => idChar(c) || c === '.' || c === '-';

/** The id namespace `item` belongs to — `bro-3lzqz` scans `bro-…`
 *  references. Without a hyphen there is no namespace to scan. */
function beadPrefix(item: string): string {
  const at = item.indexOf('-');
  return at > 0 ? item.slice(0, at + 1) : '';
}

interface BeadReference {
  id?: string;
  end: number;
}

function scanReferenceEnd(intent: string, start: number, prefix: string): number {
  const tail = [...intent.slice(start + prefix.length)];
  const stop = tail.findIndex(c => !suffixChar(c));
  const chars = tail.slice(0, stop === -1 ? tail.length : stop);
  const firstNonDotFromEnd = [...chars].reverse().findIndex(c => c !== '.');
  const trailingDots = firstNonDotFromEnd === -1 ? chars.length : firstNonDotFromEnd;
  return start + prefix.length + chars.length - trailingDots;
}

/** One prefix hit scanned into a candidate id — trailing sentence
 *  punctuation is not part of the id. */
function referenceAt(intent: string, start: number, prefix: string): BeadReference {
  const before = intent.charAt(start - 1);
  const end = scanReferenceEnd(intent, start, prefix);
  const validBoundary = !idChar(before) && before !== '.' && before !== '-';
  const id = validBoundary && end > start + prefix.length ? intent.slice(start, end) : undefined;
  return { end, ...(id === undefined ? {} : { id }) };
}

/** Every prefix occurrence's start, without regex — `split` supplies
 *  the driving table and the reduce carries the original-string cursor. */
function referenceStarts(intent: string, prefix: string): number[] {
  return intent
    .split(prefix)
    .slice(0, -1)
    .reduce<{ cursor: number; starts: number[] }>(
      (acc, segment) => {
        const start = acc.cursor + segment.length;
        acc.starts.push(start);
        acc.cursor = start + prefix.length;
        return acc;
      },
      { cursor: 0, starts: [] }
    ).starts;
}

/** Bead ids explicitly named in free-text intent for `item`. A named
 *  bead is input to the work (typically the bead being shipped), never
 *  duplicate backlog it should be triaged or classified against. */
export function referencedBeadIds(intent: string, item: string): string[] {
  const prefix = beadPrefix(item);
  if (prefix === '') return [];
  const ids = referenceStarts(intent, prefix).flatMap(start => {
    const hit = referenceAt(intent, start, prefix);
    return hit.id === undefined ? [] : [hit.id];
  });
  return [...new Set(ids)];
}
