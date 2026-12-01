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

function npxOptionWidth(option: string): number {
  return option === '--prefix' || option === '--cache' || option === '--node-options' ? 2 : 1;
}

function skipOptions(words: readonly string[], start: number): number {
  let index = start;
  while (index < words.length && words[index].startsWith('-')) {
    index += npxOptionWidth(words[index]);
  }
  return index;
}

function skipCommandOptions(words: readonly string[], start: number): number {
  let index = start;
  while (index < words.length && words[index].startsWith('-')) {
    index++;
    if (index < words.length && !words[index].startsWith('-')) index++;
  }
  return index;
}

function packageIndex(words: readonly string[]): number {
  if (words[0] === 'bro') return 0;
  if (words[0] !== 'npx') return -1;
  const index = skipOptions(words, 1);
  const name = words[index];
  return name === 'bro' ||
    /^bro@[^/]+$/.test(name ?? '') ||
    /^@broject\/bro(?:@[^/]+)?$/.test(name ?? '')
    ? index
    : -1;
}

function commandIndex(words: readonly string[], tool: string): number {
  if (words[0] !== tool) return -1;
  return skipCommandOptions(words, 1);
}

function hasPath(words: readonly string[], start: number, path: readonly string[]): boolean {
  return path.every((part, offset) => words[start + offset] === part);
}

const entries: readonly CommandEntry[] = [
  { tool: 'gh', subcommand: ['pr', 'merge'], flagAspects: [], result: 'pr-merge' },
  { tool: 'gh', subcommand: ['pr', 'create'], flagAspects: [], result: 'pr-create' },
  { tool: 'gh', subcommand: ['pr'], flagAspects: [], result: 'act' },
  { tool: 'git', subcommand: ['push'], flagAspects: [], result: 'act' },
  { tool: 'git', subcommand: ['worktree', 'add'], flagAspects: [], result: 'work' },
  { tool: 'git', subcommand: ['worktree', 'remove'], flagAspects: [], result: 'work' },
  { tool: 'bd', subcommand: ['worktree', 'create'], flagAspects: [], result: 'work' },
  { tool: 'bd', subcommand: ['worktree', 'remove'], flagAspects: [], result: 'work' },
  { tool: 'bd', flagAspects: [['--claim', 'task']], result: 'task' },
  { tool: 'bro', subcommand: ['act'], flagAspects: [], result: 'act' },
  { tool: 'bro', subcommand: ['review', 'act'], flagAspects: [], result: 'act' },
  { tool: 'bro', subcommand: ['drill'], flagAspects: [], result: 'drill' },
  { tool: 'bro', subcommand: ['work', 'drill'], flagAspects: [], result: 'drill' },
  { tool: 'bro', subcommand: ['wtf'], flagAspects: [], result: 'drill' },
  { tool: 'bro', subcommand: ['self', 'wtf'], flagAspects: [], result: 'drill' },
  { tool: 'bro', subcommand: ['work'], flagAspects: [], result: 'work' },
  { tool: 'bro', subcommand: ['work', 'enter'], flagAspects: [], result: 'task' },
];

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
  for (const entry of entries) {
    const result = entryResult(words, entry);
    if (result) return result;
  }
  return null;
}

export type { GateAspect };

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
    if (matchesEntry(segment, entries[16])) {
      out.add('work');
      out.add('task');
    }
  }
  return [...out];
}
