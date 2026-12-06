/**
 * A brotocol/spec@2 body → the incept stage's slice drafts
 * (specs/BRO-21-ship.spec.md slice S4). The default `slice` seam:
 * a spec that carries an ordered `Slices` list is planned exactly as
 * written; a spec without one (the S3 spec-author renders none) plans
 * one slice when its exact owned surface is narrow, otherwise one slice
 * per requirement in requirement order. Requirement rows are acceptance
 * facets, not evidence that each row is independently landable work.
 *
 * Every scan is a line walk with `indexOf`/`startsWith` and anchored,
 * bounded token patterns — linear on any input.
 */
import { parseFrontmatter } from '@broject/brose';

/** One planned slice as a draft — what the `slice` seam returns. */
export interface SliceDraft {
  /** the slice's stable key inside its spec — `S4` */
  key: string;
  title: string;
  /** the requirement anchors the slice cites — `R5` */
  requirements: string[];
  /** the slice's outcome sentence — the item's prose before `AC:` */
  outcome?: string;
  /** the slice's acceptance text */
  ac?: string;
  /** earlier slice keys this one waits on — absent means the previous
   *  slice (the spec's slice order), `[]` an independent slice */
  after?: string[];
}

/** A requirement anchor — `R1`…`R9999`. */
export const REQUIREMENT_ANCHOR = /^R[1-9]\d{0,3}$/;

/** A requirement bullet's anchor: `- **R5** — …` or `- R5: …`. */
const REQUIREMENT_LINE = /^[-*]\s+(?:\*\*)?(R[1-9]\d{0,3})(?:\*\*)?\s*[:—-]?\s*/;

/** A numbered list item: `4. …`. */
const NUMBERED = /^\d{1,4}\.\s+/;

/** Title bound — a bead title, not the requirement's prose. */
const TITLE_MAX = 80;

interface Line {
  text: string;
}

/** A heading's text without its `#`s — `Requirements`. */
interface Heading {
  title: string;
}

const linesOf = (text: string): Line[] => text.split(/\r?\n/).map(line => ({ text: line }));

const isHeading = (line: Line): boolean => line.text.startsWith('#');

function headingOf({ text }: Line): Heading {
  let at = 0;
  while (text.charAt(at) === '#') at++;
  return { title: text.slice(at).trim() };
}

/** The lines under the first heading `matches` accepts, up to the next
 *  heading of any level. */
function section(lines: readonly Line[], matches: (heading: Heading) => boolean): Line[] {
  const start = lines.findIndex(l => isHeading(l) && matches(headingOf(l)));
  if (start === -1) return [];
  const out: Line[] = [];
  for (const line of lines.slice(start + 1)) {
    if (isHeading(line)) break;
    out.push(line);
  }
  return out;
}

const isRequirementsHeading = ({ title }: Heading): boolean => title === 'Requirements';
const isSlicesHeading = ({ title }: Heading): boolean =>
  title === 'Slices' || title.startsWith('Slices ');

interface Requirement {
  id: string;
  text: string;
}

type RequirementLineCase =
  | { kind: 'requirement'; id: string; text: string }
  | { kind: 'continuation'; text: string }
  | { kind: 'other' };

/** One physical line → the parser case it drives. Keeping the match
 *  here lets the scan itself be a pipeline instead of a branchful loop. */
function requirementLineCase(line: string): RequirementLineCase {
  const trimmed = line.trim();
  const m = REQUIREMENT_LINE.exec(trimmed);
  if (m?.[1] !== undefined) {
    return { kind: 'requirement', id: m[1], text: trimmed.slice(m[0].length) };
  }
  if (isContinuation({ text: line })) return { kind: 'continuation', text: trimmed };
  return { kind: 'other' };
}

type RequirementCaseHandler = (out: Requirement[], line: RequirementLineCase) => void;

/** Line-kind table — adding a line case extends the classifier and its
 *  handler, not the scan loop's control flow. */
const REQUIREMENT_CASE_HANDLERS: Readonly<
  Record<RequirementLineCase['kind'], RequirementCaseHandler>
> = {
  requirement: (out, line) => {
    if (line.kind === 'requirement') out.push({ id: line.id, text: line.text });
  },
  continuation: (out, line) => {
    const last = out.at(-1);
    if (line.kind === 'continuation' && last !== undefined) {
      last.text = `${last.text} ${line.text}`;
    }
  },
  other: () => {},
};

/** Dispatch through the descriptor, not a computed call — a bare
 *  `TABLE[key](…)` is semgrep's unsafe-dynamic-method sink even with a
 *  closed union key, and the descriptor lookup is the repo's idiom. */
const scanRequirementLine = (out: Requirement[], line: RequirementLineCase): Requirement[] => {
  Object.getOwnPropertyDescriptor(REQUIREMENT_CASE_HANDLERS, line.kind)?.value?.(out, line);
  return out;
};

function requirementsOf(lines: readonly Line[]): Requirement[] {
  return section(lines, isRequirementsHeading)
    .map(({ text }) => requirementLineCase(text))
    .reduce<Requirement[]>((out, line) => scanRequirementLine(out, line), []);
}

/** The spec's requirement anchors, in order. */
export function specRequirements(text: string): string[] {
  return requirementsOf(linesOf(text)).map(r => r.id);
}

/** The spec's requirements — anchor and the text on its line, in
 *  order (the develop stage's work orders quote them). */
export function specRequirementTexts(text: string): Array<{ id: string; text: string }> {
  return requirementsOf(linesOf(text)).map(r => ({ id: r.id, text: r.text }));
}

const isOwnsEntry = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/** The spec frontmatter's `owns` paths — the scope boundary incept
 *  copies into every slice bead. A malformed shape fails loud: a
 *  silently narrowed scope would turn the bead's DoR into a weaker
 *  contract than the spec it cites. */
function ownsEntries(owns: unknown): string[] | undefined {
  if (typeof owns === 'string') return isOwnsEntry(owns) ? [owns] : undefined;
  if (!Array.isArray(owns) || !owns.every(isOwnsEntry)) return undefined;
  return [...owns];
}

export function specOwns(text: string): string[] {
  const owns = parseFrontmatter(text).data.owns;
  if (owns === undefined || owns === null) return [];
  const entries = ownsEntries(owns);
  if (entries === undefined) {
    throw new Error(
      'spec-slices: frontmatter owns must be a string or a list of non-empty strings'
    );
  }
  return entries;
}

/** Bound a title at a word edge. */
function boundTitle(text: string): string {
  const t = text.trim();
  if (t.length <= TITLE_MAX) return t;
  const cut = t.slice(0, TITLE_MAX - 1);
  const edge = cut.lastIndexOf(' ');
  return `${(edge > 0 ? cut.slice(0, edge) : cut).trimEnd()}…`;
}

/** An indented, non-blank line — the current item's next line. */
const isContinuation = ({ text }: Line): boolean => text.startsWith(' ') && text.trim() !== '';

/** Numbered items, continuation lines folded in — one `Line` each. */
function listItems(lines: readonly Line[]): Line[] {
  const items: Line[] = [];
  for (const line of lines) {
    const head = NUMBERED.exec(line.text);
    const last = items.at(-1);
    if (head !== null) items.push({ text: line.text.slice(head[0].length).trim() });
    else if (last !== undefined && isContinuation(line))
      last.text = `${last.text} ${line.text.trim()}`;
  }
  return items;
}

/** `**S4 — incept.** rest` → key, title, rest; an item without the
 *  bold head is keyed by position. */
function itemHead({ text: item }: Line, n: number): { key: string; title: string; rest: Line } {
  const close = item.startsWith('**') ? item.indexOf('**', 2) : -1;
  const head = close === -1 ? '' : item.slice(2, close);
  const dash = head.indexOf(' — ');
  if (dash === -1) return { key: `S${n}`, title: boundTitle(head || item), rest: { text: item } };
  const title = head.slice(dash + 3).trim();
  return {
    key: head.slice(0, dash).trim(),
    title: boundTitle(title.endsWith('.') ? title.slice(0, -1) : title),
    rest: { text: item.slice(close + 2).trim() },
  };
}

/** The anchors of the item's last parenthesized group — `(R8, R9)`;
 *  a group that is not a pure anchor list cites nothing. */
function citedAnchors({ text: rest }: Line): string[] {
  const open = rest.lastIndexOf('(');
  const close = open === -1 ? -1 : rest.indexOf(')', open);
  if (close === -1) return [];
  const tokens = rest
    .slice(open + 1, close)
    .split(',')
    .map(t => t.trim());
  return tokens.every(t => REQUIREMENT_ANCHOR.test(t)) ? tokens : [];
}

/** The item's `AC:` text, its trailing citation trimmed. */
function acOf({ text: rest }: Line): string | undefined {
  const at = rest.indexOf('AC:');
  if (at === -1) return undefined;
  const ac = rest.slice(at + 3).trim();
  const open = ac.lastIndexOf('(');
  return (citedAnchors({ text: ac }).length > 0 ? ac.slice(0, open) : ac).trim();
}

/** The item prose before `AC:`, with a trailing pure-anchor citation
 *  group trimmed. This is the outcome statement a slice bead's DoR
 *  carries; the bold head is only the bead title. */
function outcomeOf({ text: rest }: Line): string | undefined {
  const at = rest.indexOf('AC:');
  const raw = (at === -1 ? rest : rest.slice(0, at)).trim();
  const open = raw.lastIndexOf('(');
  const close = open === -1 ? -1 : raw.indexOf(')', open);
  const cited = close === raw.length - 1 && citedAnchors({ text: raw }).length > 0;
  const out = (cited ? raw.slice(0, open) : raw).trim();
  return out === '' ? undefined : out;
}

function sliceOf(item: Line, i: number): SliceDraft {
  const { key, title, rest } = itemHead(item, i + 1);
  const ac = acOf(rest);
  const draft: SliceDraft = { key, title, requirements: citedAnchors(rest) };
  const outcome = outcomeOf(rest);
  if (outcome !== undefined) draft.outcome = outcome;
  if (ac !== undefined) draft.ac = ac;
  return draft;
}

/** The frontmatter title when it is usable as the fallback slice's
 *  bead title. */
function specTitle(text: string): string | undefined {
  const title = parseFrontmatter(text).data.title;
  return typeof title === 'string' && title.trim() !== '' ? boundTitle(title) : undefined;
}

/** A narrow fix's outer bound: an implementation file plus its test (or
 *  two coupled files) still reads as one unit of work. */
const NARROW_SCOPE_OWNED_FILES = 2;

/** One declared ownership entry — a repo pathspec, not loose text. */
interface OwnedEntry {
  path: string;
}

/** The frontmatter-owned surface the fallback slice heuristic reads. */
interface OwnedScope {
  owns: readonly string[];
}

/** The parsed inputs of the requirement-only fallback plan. */
interface FallbackInput extends OwnedScope {
  requirements: readonly Requirement[];
  title: string | undefined;
}

const hasControlSpace = ({ path }: OwnedEntry): boolean =>
  [...path].some(char => char.charCodeAt(0) <= 32);

/** Whether one owns entry names an exact file rather than a directory,
 *  glob, or prose scope note. The read is deliberately conservative —
 *  an unknown shape stays broad rather than collapsing a large change. */
function exactOwnedFile(entry: OwnedEntry): boolean {
  const base = entry.path.split('/').at(-1) ?? '';
  return (
    !entry.path.endsWith('/') &&
    !entry.path.includes('*') &&
    !entry.path.includes('?') &&
    !hasControlSpace(entry) &&
    base.includes('.')
  );
}

/** The scope signal for the tiny-fix heuristic: at most an implementation
 *  file and one coupled file, both exact. Directory, glob, prose, and empty
 *  ownership are all unknown-sized scope and keep the historical fallback. */
function narrowExactScope({ owns }: OwnedScope): boolean {
  return (
    owns.length > 0 &&
    owns.length <= NARROW_SCOPE_OWNED_FILES &&
    owns.every(path => exactOwnedFile({ path }))
  );
}

/** Requirement-only fallback. A narrow exact scope is one unit of work —
 *  inventing a serialized chain there over-slices a tiny fix. Broad or
 *  unknown scope keeps the historical one-slice-per-requirement plan;
 *  those slices are serialized by order, never treated as independently
 *  landable without an authored Slices list. */
function fallbackSlices({ requirements, owns, title }: FallbackInput): SliceDraft[] {
  if (requirements.length === 0) return [];
  const first = requirements[0];
  if (narrowExactScope({ owns })) {
    return [
      {
        key: 'S1',
        title: title ?? boundTitle(first.text),
        requirements: requirements.map(r => r.id),
        outcome: first.text,
      },
    ];
  }
  return requirements.map((r, i) => ({
    key: `S${i + 1}`,
    title: boundTitle(r.text),
    requirements: [r.id],
    outcome: r.text,
  }));
}

/** The spec's slices: its ordered `Slices` list, else the scoped fallback.
 *  An empty result is the caller's to reject. */
export function specSlices(text: string): SliceDraft[] {
  const lines = linesOf(text);
  const items = listItems(section(lines, isSlicesHeading));
  if (items.length > 0) return items.map((item, i) => sliceOf(item, i));
  return fallbackSlices({
    requirements: requirementsOf(lines),
    owns: specOwns(text),
    title: specTitle(text),
  });
}
