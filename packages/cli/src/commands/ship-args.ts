/**
 * `bro ship` argv and target resolution (specs/BRO-21-ship.spec.md
 * §CLI surface, R11): the flag grammar both the PR fast path and the
 * intent path share, and the target forms → their entry stage.
 */

export type ShipMode = 'interactive' | 'orchestrated';

export interface ShipArgs {
  target?: string;
  dryRun: boolean;
  json: boolean;
  from?: string;
  delegate?: string;
  customer?: string;
  mode?: ShipMode;
  maxSlices?: number;
}

/** Flags that carry a value — `--flag v` or `--flag=v`. */
const VALUE_FLAGS = new Set(['--from', '--delegate', '--customer', '--max-slices']);
const BOOL_FLAGS = new Set(['--dry-run', '--json', '--interactive', '--orchestrated']);
/** The flag (if any) only the intent path reads — a PR target refuses
 *  these. */
export function intentOnlyFlag(a: ShipArgs): string | undefined {
  const set: [string, unknown][] = [
    ['--from', a.from],
    ['--delegate', a.delegate],
    ['--customer', a.customer],
    ['--max-slices', a.maxSlices],
  ];
  return set.find(([, v]) => v !== undefined)?.[0];
}

export type Fail = (msg: string) => never;

interface Scan {
  values: Map<string, string>;
  bools: Set<string>;
  positional: string[];
}

function splitFlag(a: string): [string, string | undefined] {
  const eq = a.indexOf('=');
  return eq < 0 ? [a, undefined] : [a.slice(0, eq), a.slice(eq + 1)];
}

/** A value is absent when empty, or when a spaced value is the next flag. */
function absentValue(v: string | undefined, inline: string | undefined): v is undefined {
  if (v === undefined || v.trim() === '') return true;
  return inline === undefined && v.startsWith('-');
}

/** A value flag (`--x=v` or `--x v`) → the scan; returns tokens eaten. */
function scanValue(
  [name, inline]: [string, string | undefined],
  next: string | undefined,
  s: Scan,
  fail: Fail
): number {
  const v = inline ?? next;
  if (absentValue(v, inline)) fail(`${name} needs a value`);
  if (s.values.has(name)) fail(`${name} given twice`);
  s.values.set(name, v);
  return inline === undefined ? 2 : 1;
}

/** One token (and the value it consumes) → the scan; returns how many
 *  tokens it ate. */
function scanToken(argv: string[], i: number, s: Scan, fail: Fail): number {
  const a = argv.at(i) ?? '';
  const [name, inline] = splitFlag(a);
  if (VALUE_FLAGS.has(name)) return scanValue([name, inline], argv.at(i + 1), s, fail);
  if (BOOL_FLAGS.has(a)) {
    s.bools.add(a);
    return 1;
  }
  if (a.startsWith('-')) fail(`unknown flag ${a} — ship lands only through the act gate`);
  s.positional.push(a);
  return 1;
}

function modeOf(bools: Set<string>, fail: Fail): ShipMode | undefined {
  const i = bools.has('--interactive');
  const o = bools.has('--orchestrated');
  if (i && o) fail('--interactive and --orchestrated are exclusive');
  if (i) return 'interactive';
  return o ? 'orchestrated' : undefined;
}

function maxSlicesOf(raw: string | undefined, fail: Fail): number | undefined {
  if (raw === undefined) return undefined;
  const n = /^\d{1,6}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 1)
    fail(`--max-slices must be a positive integer, got ${JSON.stringify(raw)}`);
  return n;
}

/** Strict argv: at most one target, known flags only. `--admin` and any
 *  other merge override is refused — no ship path bypasses the gate (R8). */
export function parseShipArgv(argv: string[], fail: Fail): ShipArgs {
  const s: Scan = { values: new Map(), bools: new Set(), positional: [] };
  for (let i = 0; i < argv.length; ) i += scanToken(argv, i, s, fail);
  if (s.positional.length > 1) {
    fail('exactly one target — quote free text: bro ship "add a --since flag to bro debt list"');
  }
  return {
    dryRun: s.bools.has('--dry-run'),
    json: s.bools.has('--json'),
    ...present({
      target: s.positional.at(0),
      mode: modeOf(s.bools, fail),
      maxSlices: maxSlicesOf(s.values.get('--max-slices'), fail),
      from: s.values.get('--from'),
      delegate: s.values.get('--delegate'),
      customer: s.values.get('--customer'),
    }),
  };
}

type Present<T> = { [K in keyof T]?: Exclude<T[K], undefined> };

/** Drop the absent optionals — an optional field is omitted, never
 *  `undefined` (exactOptionalPropertyTypes). */
function present<T extends object>(o: T): Present<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Present<T>;
}

export type ShipTarget =
  | { kind: 'pr'; raw: string }
  | { kind: 'spec'; key: string }
  | { kind: 'bead'; id: string }
  | { kind: 'text'; text: string };

/** `KEY-N` — the native spec key form (BRO-21, SVK-4). */
const SPEC_KEY_RE = /^[A-Z][A-Z0-9]{0,15}-[1-9]\d{0,9}$/;
/** A bead id — `<prefix>-<hash>` with up to four `.N` child segments,
 *  checked segment by segment (no nested quantifier). */
const BEAD_BASE_RE = /^[a-z][a-z0-9]{0,15}-[a-z0-9]{2,16}$/;
const BEAD_CHILD_RE = /^\d{1,6}$/;

function beadShaped(t: string): boolean {
  const [base = '', ...children] = t.split('.');
  return (
    BEAD_BASE_RE.test(base) && children.length <= 4 && children.every(c => BEAD_CHILD_RE.test(c))
  );
}
/** A PR number, a PR link, or `owner/repo#N`. */
const PR_RE = /^(?:\d{1,9}|https?:\/\/\S{1,2048}|[\w.-]{1,100}\/[\w.-]{1,100}#\d{1,9})$/;

/** The target forms (§CLI surface): a PR → the fast path; `KEY-N` →
 *  incept; a bead the store knows → interview over its text; anything
 *  else is free text → interview. A bead-shaped word the store does not
 *  know is free text — the interview asks about it. */
export function classifyTarget(raw: string, isBead: (id: string) => boolean): ShipTarget {
  const t = raw.trim();
  if (PR_RE.test(t)) return { kind: 'pr', raw: t };
  if (SPEC_KEY_RE.test(t)) return { kind: 'spec', key: t };
  if (beadShaped(t) && isBead(t)) return { kind: 'bead', id: t };
  return { kind: 'text', text: t };
}
