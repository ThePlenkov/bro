/** Pure command classifiers used by the hook entrypoint.
 *
 * Keep this module dependency-free: hooks are spawned once per event, so this
 * static import must not pull a command registry or other application graph
 * into the latency-sensitive process.
 */

type Token = { readonly value: string };
type CommandWords = readonly Token[];
type GateAspect = 'act' | 'drill' | 'work' | 'task';
type CommandResult = 'pr-merge' | 'pr-create' | GateAspect;
type AspectTuple = readonly [string, GateAspect];
type NpxOption = '--prefix' | '--cache' | '--node-options';
type EntryKey =
  | 'gh-pr-merge'
  | 'gh-pr-create'
  | 'gh-pr'
  | 'git-push'
  | 'git-worktree-add'
  | 'git-worktree-remove'
  | 'bd-worktree-create'
  | 'bd-worktree-remove'
  | 'bd-claim'
  | 'bro-act'
  | 'bro-review-act'
  | 'bro-drill'
  | 'bro-work-drill'
  | 'bro-wtf'
  | 'bro-self-wtf'
  | 'bro-work'
  | 'bro-work-enter';

type CommandEntry = {
  readonly tool: string;
  readonly subcommand?: readonly string[];
  readonly flagAspects: readonly AspectTuple[];
  readonly result: CommandResult;
};

const token = (value: string): Token => ({ value });
const values = (words: CommandWords): readonly string[] => words.map(word => word.value);

function isSeparator(char: string): boolean {
  return char === ';' || char === '&' || char === '|' || char === '\n';
}

function isWhitespace(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\r';
}

type QuoteState = { readonly quote: string; readonly escaped: boolean };

function quotedState(char: string, state: QuoteState): QuoteState {
  if (state.escaped) return { quote: state.quote, escaped: false };
  if (char === '\\') return { quote: state.quote, escaped: true };
  return { quote: char === state.quote ? '' : state.quote, escaped: false };
}

type ScanState = {
  readonly segments: Token[][];
  readonly words: Token[];
  readonly word: string;
  readonly quote: string;
  readonly escaped: boolean;
};

function emitWord(state: ScanState): ScanState {
  if (state.word.length === 0) return state;
  return { ...state, words: [...state.words, token(state.word)], word: '' };
}

function emitSegment(state: ScanState): ScanState {
  const flushed = emitWord(state);
  if (flushed.words.length === 0) return flushed;
  return { ...flushed, segments: [...flushed.segments, flushed.words], words: [] };
}

function scanCharacter(state: ScanState, char: string): ScanState {
  if (state.quote !== '') {
    const next = quotedState(char, state);
    return { ...state, quote: next.quote, escaped: next.escaped };
  }
  if (char === '"' || char === "'") return { ...emitWord(state), quote: char };
  if (isSeparator(char)) return emitSegment(state);
  if (isWhitespace(char)) return emitWord(state);
  return { ...state, word: state.word + char };
}

/**
 * Split a shell command into command-position segments and words.
 *
 * Quoted spans are deliberately discarded rather than interpreted: the hook
 * classifiers must not treat text printed by `echo` as an invocation.
 */
function commandSegments(command: string): readonly CommandWords[] {
  const initial: ScanState = {
    segments: [],
    words: [],
    word: '',
    quote: '',
    escaped: false,
  };
  const scanned = [...command].reduce((state, char) => scanCharacter(state, char), initial);
  return emitSegment(scanned).segments;
}

const npxOptionWidths = new Map<NpxOption, number>([
  ['--prefix', 2],
  ['--cache', 2],
  ['--node-options', 2],
]);

function npxOptionWidth(option: string): number {
  if (option === '--prefix' || option === '--cache' || option === '--node-options') {
    return npxOptionWidths.get(option) ?? 1;
  }
  return 1;
}

function skipOptions(words: readonly string[], start: number): number {
  let index = start;
  let word = words.at(index);
  while (word?.startsWith('-')) {
    index += npxOptionWidth(word);
    word = words.at(index);
  }
  return index;
}

function skipCommandOptions(words: readonly string[], start: number): number {
  let index = start;
  let word = words.at(index);
  while (word?.startsWith('-')) {
    index++;
    word = words.at(index);
    if (word !== undefined && !word.startsWith('-')) index++;
    word = words.at(index);
  }
  return index;
}

function broPackageToken(name: string | undefined): boolean {
  if (name === undefined) return false;
  if (name === 'bro') return true;
  if (name.startsWith('bro@')) {
    const version = name.slice('bro@'.length);
    return version.length > 0 && !version.includes('/');
  }
  const scoped = '@broject/bro';
  if (name === scoped) return true;
  if (!name.startsWith(`${scoped}@`)) return false;
  const version = name.slice(scoped.length + 1);
  return version.length > 0 && !version.includes('/');
}

function packageIndex(words: readonly string[]): number {
  const first = words.at(0);
  if (first === 'bro') return 0;
  if (first !== 'npx') return -1;
  const index = skipOptions(words, 1);
  return broPackageToken(words.at(index)) ? index : -1;
}

function commandIndex(words: readonly string[], tool: string): number {
  if (words.at(0) !== tool) return -1;
  return skipCommandOptions(words, 1);
}

function hasPath(words: readonly string[], start: number, path: readonly string[]): boolean {
  return path.every((part, offset) => words.at(start + offset) === part);
}

const workEnterEntry: CommandEntry = {
  tool: 'bro',
  subcommand: ['work', 'enter'],
  flagAspects: [],
  result: 'task',
};

const entries = new Map<EntryKey, CommandEntry>([
  ['gh-pr-merge', { tool: 'gh', subcommand: ['pr', 'merge'], flagAspects: [], result: 'pr-merge' }],
  [
    'gh-pr-create',
    { tool: 'gh', subcommand: ['pr', 'create'], flagAspects: [], result: 'pr-create' },
  ],
  ['gh-pr', { tool: 'gh', subcommand: ['pr'], flagAspects: [], result: 'act' }],
  ['git-push', { tool: 'git', subcommand: ['push'], flagAspects: [], result: 'act' }],
  [
    'git-worktree-add',
    { tool: 'git', subcommand: ['worktree', 'add'], flagAspects: [], result: 'work' },
  ],
  [
    'git-worktree-remove',
    { tool: 'git', subcommand: ['worktree', 'remove'], flagAspects: [], result: 'work' },
  ],
  [
    'bd-worktree-create',
    { tool: 'bd', subcommand: ['worktree', 'create'], flagAspects: [], result: 'work' },
  ],
  [
    'bd-worktree-remove',
    { tool: 'bd', subcommand: ['worktree', 'remove'], flagAspects: [], result: 'work' },
  ],
  ['bd-claim', { tool: 'bd', flagAspects: [['--claim', 'task']], result: 'task' }],
  ['bro-act', { tool: 'bro', subcommand: ['act'], flagAspects: [], result: 'act' }],
  [
    'bro-review-act',
    { tool: 'bro', subcommand: ['review', 'act'], flagAspects: [], result: 'act' },
  ],
  ['bro-drill', { tool: 'bro', subcommand: ['drill'], flagAspects: [], result: 'drill' }],
  [
    'bro-work-drill',
    { tool: 'bro', subcommand: ['work', 'drill'], flagAspects: [], result: 'drill' },
  ],
  ['bro-wtf', { tool: 'bro', subcommand: ['wtf'], flagAspects: [], result: 'drill' }],
  ['bro-self-wtf', { tool: 'bro', subcommand: ['self', 'wtf'], flagAspects: [], result: 'drill' }],
  ['bro-work', { tool: 'bro', subcommand: ['work'], flagAspects: [], result: 'work' }],
  ['bro-work-enter', workEnterEntry],
]);

function matchesFlags(words: readonly string[], entry: CommandEntry): boolean {
  return entry.flagAspects.some(([flag]) =>
    words.some(word => word === flag || word.startsWith(`${flag}=`))
  );
}

function matchesEntry(words: CommandWords, entry: CommandEntry): boolean {
  const raw = values(words);
  const index = entry.tool === 'bro' ? packageIndex(raw) : commandIndex(raw, entry.tool);
  if (index < 0) return false;
  const path = entry.subcommand ?? [];
  const start = entry.tool === 'bro' ? index + 1 : index;
  return path.length > 0 ? hasPath(raw, start, path) : matchesFlags(raw, entry);
}

function entryResult(words: CommandWords, entry: CommandEntry): CommandResult | null {
  return matchesEntry(words, entry) ? entry.result : null;
}

function classify(words: CommandWords): CommandResult | null {
  for (const entry of entries.values()) {
    const result = entryResult(words, entry);
    if (result) return result;
  }
  return null;
}

export type { GateAspect };

/** Command-position segments as plain words, with quoted spans discarded.
 *  Shared by hook-entry classifiers whose policy differs from arm/exec
 *  classification but whose shell-position rule must not drift. */
export function shellCommandSegments(command: string): readonly (readonly string[])[] {
  return commandSegments(command).map(values);
}

/** Command tokens after a bro package invocation, or null when the segment
 *  does not invoke bro at command position. Shared by classifiers that need
 *  the same npx/package spelling rules without reimplementing them. */
export function broCommandTail(words: readonly string[]): readonly string[] | null {
  const index = packageIndex(words);
  return index < 0 ? null : words.slice(index + 1);
}

export function classifyExecCommand(cmd: string): 'pr-merge' | 'pr-create' | null {
  for (const segment of commandSegments(cmd)) {
    const result = classify(segment);
    if (result === 'pr-merge' || result === 'pr-create') return result;
  }
  return null;
}

/** Identify the session-gate aspect armed by a command. */
export function classifyArmCommand(cmd: string): GateAspect | null {
  for (const segment of commandSegments(cmd)) {
    const result = classify(segment);
    // PR lifecycle commands are execution-classified separately, but every
    // `gh pr` invocation arms the act gate (including create/merge).
    if (result === 'pr-merge' || result === 'pr-create') return 'act';
    if (result) return result;
  }
  return null;
}

/** Include the task side effect of `bro work enter`, in addition to work. */
export function classifyArmCommands(cmd: string): GateAspect[] {
  const out = new Set<GateAspect>();
  for (const segment of commandSegments(cmd)) {
    const result = classify(segment);
    if (result === 'pr-merge' || result === 'pr-create') out.add('act');
    else if (result) out.add(result);
    if (matchesEntry(segment, workEnterEntry)) {
      out.add('work');
      out.add('task');
    }
  }
  return [...out];
}
