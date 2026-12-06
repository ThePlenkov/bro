/** Bead-reference extraction shared by ship triage and fanout lineage.
 *  The scanner is manual and linear: the prefix derives from the run's
 *  own item, so no caller-controlled regex exists here. Positions never
 *  leave the scan — one function owns the cursor, and each hit consumes
 *  its whole suffix, so a namespace-looking substring inside a longer id
 *  (`bro-bro-c`) is never re-read as a fresh reference. */

/** The id alphabet drives the scan — data-driven lookup, no predicates.
 *  One table serves both directions: forward it is the suffix charset,
 *  backward the same chars are exactly what breaks a namespace boundary. */
const ID_CHARS = new Set('abcdefghijklmnopqrstuvwxyz0123456789.-');

/** One reference scan: the free-text `intent` and the run's own `item`,
 *  whose namespace (`bro-…` for `bro-epic`) selects the references. */
export interface BeadReferenceQuery {
  intent: string;
  item: string;
}

interface ScanContext {
  intent: string;
  prefix: string;
}

/** The scan context for a query, or undefined when the item carries no
 *  namespace — without a hyphen there is no prefix to scan for. */
function scanContextOf(query: BeadReferenceQuery): ScanContext | undefined {
  const at = query.item.indexOf('-');
  if (at <= 0) return undefined;
  return { intent: query.intent, prefix: query.item.slice(0, at + 1) };
}

/** The id core at the head of one segment: suffix chars, minus trailing
 *  sentence dots that are punctuation, never part of the id. */
function idCore(tail: string): string {
  const chars = [...tail];
  const stop = chars.findIndex(c => !ID_CHARS.has(c));
  const head = stop === -1 ? chars : chars.slice(0, stop);
  let end = head.length;
  while (end > 0 && head.at(end - 1) === '.') end--;
  return head.slice(0, end).join('');
}

/** Every reference in one scan context. The cursor walks each prefix
 *  hit and CONSUMES its suffix: end never retreats, so a hit inside an
 *  id already swallowed is impossible, and progress is guaranteed even
 *  when the hit carries no id. A hit is a reference only at a namespace
 *  boundary — inside a longer word (`xbro-…`) or a longer id it is not. */
function referencesIn(ctx: ScanContext): string[] {
  const ids: string[] = [];
  let cursor = 0;
  for (;;) {
    const start = ctx.intent.indexOf(ctx.prefix, cursor);
    if (start === -1) return ids;
    const after = start + ctx.prefix.length;
    let end = after;
    while (ID_CHARS.has(ctx.intent.charAt(end))) end++;
    cursor = end;
    if (ID_CHARS.has(ctx.intent.charAt(start - 1))) continue;
    const core = idCore(ctx.intent.slice(after, end));
    if (core !== '') ids.push(ctx.prefix + core);
  }
}

/** Bead ids explicitly named in a query's intent. A named bead is input
 *  to the work (typically the bead being shipped), never duplicate
 *  backlog it should be triaged or classified against. */
export function referencedBeadIds(query: BeadReferenceQuery): string[] {
  const ctx = scanContextOf(query);
  if (ctx === undefined) return [];
  return [...new Set(referencesIn(ctx))];
}
