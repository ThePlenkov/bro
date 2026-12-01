/** Pure command classifiers used by the hook entrypoint.
 *
 * Keep this module dependency-free: hooks are spawned once per event, so this
 * static import must not pull a command registry or other application graph
 * into the latency-sensitive process.
 */

type CommandWords = string[];

function isCommandSeparator(char: string): boolean {
  return char === ';' || char === '&' || char === '|' || char === '\n';
}

function isWordWhitespace(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\r';
}

function updateQuotedState(
  char: string,
  quote: string,
  escaped: boolean
): { quote: string; escaped: boolean } {
  if (escaped) {
    return { quote, escaped: false };
  }
  if (char === '\\') {
    return { quote, escaped: true };
  }
  return { quote: char === quote ? '' : quote, escaped: false };
}

/**
 * Split a shell command into command-position segments and words.
 *
 * Quoted spans are deliberately discarded rather than interpreted: the hook
 * classifiers must not treat text printed by `echo` as an invocation. This is
 * the same contract as the old unquoted() pass, but is linear and does not
 * use a backtracking pattern.
 */
function commandSegments(command: string): CommandWords[] {
  const segments: CommandWords[] = [];
  let words: string[] = [];
  let word = '';
  let quote = '';
  let escaped = false;
  const flushWord = () => {
    if (word.length > 0) {
      words.push(word);
      word = '';
    }
  };
  const flushSegment = () => {
    flushWord();
    if (words.length > 0) {
      segments.push(words);
      words = [];
    }
  };

  for (const char of command) {
    if (quote !== '') {
      ({ quote, escaped } = updateQuotedState(char, quote, escaped));
      continue;
    }
    if (char === '"' || char === "'") {
      flushWord();
      quote = char;
    } else if (isCommandSeparator(char)) {
      flushSegment();
    } else if (isWordWhitespace(char)) {
      flushWord();
    } else {
      word += char;
    }
  }
  flushSegment();
  return segments;
}

function hasPrefixWord(token: string, prefix: string): boolean {
  return token === prefix || token.startsWith(`${prefix}@`);
}

function isBroPackage(token: string): boolean {
  const packageName = token.startsWith('@broject/bro') ? '@broject/bro' : 'bro';
  if (!hasPrefixWord(token, packageName)) {
    return false;
  }
  const version = token.slice(packageName.length);
  return (
    version === '' || (version.length > 1 && version.startsWith('@') && !version.includes('/'))
  );
}

function broPackageIndex(words: CommandWords): number {
  if (words[0] === 'bro') {
    return 0;
  }
  if (words[0] !== 'npx') {
    return -1;
  }
  const i = npxPackageIndex(words);
  return i < words.length && isBroPackage(words[i]) ? i : -1;
}

function npxPackageIndex(words: CommandWords): number {
  let index = 1;
  while (index < words.length && words[index].startsWith('-')) {
    index += npxOptionWidth(words[index]);
  }
  return index;
}

function npxOptionWidth(option: string): number {
  return option === '--prefix' || option === '--cache' || option === '--node-options' ? 2 : 1;
}

function commandAfterFlags(words: CommandWords, command: string): boolean {
  let i = 1;
  while (i < words.length && words[i].startsWith('-')) {
    i++;
    if (i < words.length && !words[i].startsWith('-')) {
      i++;
    }
  }
  return words[i] === command;
}

function ghLifecycle(words: CommandWords, verb: 'merge' | 'create'): boolean {
  return (
    words[0] === 'gh' && commandAfterFlags(words, 'pr') && words[words.indexOf('pr') + 1] === verb
  );
}

export function classifyExecCommand(cmd: string): 'pr-merge' | 'pr-create' | null {
  for (const words of commandSegments(cmd)) {
    if (ghLifecycle(words, 'merge')) return 'pr-merge';
    if (ghLifecycle(words, 'create')) return 'pr-create';
  }
  return null;
}

export type GateAspect = 'act' | 'drill' | 'work' | 'task';

type ArmCommandRule = {
  predicate: (words: CommandWords) => boolean;
  classify: GateAspect;
};

const isSubcommand = (words: CommandWords, ...subcommands: string[]): boolean => {
  const packageIndex = broPackageIndex(words);
  return (
    packageIndex >= 0 &&
    subcommands.every((part, index) => words[packageIndex + index + 1] === part)
  );
};
const isGhPr = (words: CommandWords): boolean =>
  words[0] === 'gh' && commandAfterFlags(words, 'pr');
const isGitPush = (words: CommandWords): boolean =>
  words[0] === 'git' && commandAfterFlags(words, 'push');
const isGitWorktreeMutation = (words: CommandWords): boolean =>
  words[0] === 'git' &&
  commandAfterFlags(words, 'worktree') &&
  (words[words.indexOf('worktree') + 1] === 'add' ||
    words[words.indexOf('worktree') + 1] === 'remove');
const isBdWorktreeMutation = (words: CommandWords): boolean =>
  words[0] === 'bd' &&
  commandAfterFlags(words, 'worktree') &&
  (words[words.indexOf('worktree') + 1] === 'create' ||
    words[words.indexOf('worktree') + 1] === 'remove');
const isBdClaim = (words: CommandWords): boolean =>
  words[0] === 'bd' && words.some(word => word === '--claim' || word.startsWith('--claim='));

const ARM_COMMAND_RULES: ArmCommandRule[] = [
  {
    predicate: words => isSubcommand(words, 'act') || isSubcommand(words, 'review', 'act'),
    classify: 'act',
  },
  {
    predicate: words =>
      isSubcommand(words, 'drill') ||
      isSubcommand(words, 'work', 'drill') ||
      isSubcommand(words, 'wtf') ||
      isSubcommand(words, 'self', 'wtf'),
    classify: 'drill',
  },
  {
    predicate: words => isSubcommand(words, 'work'),
    classify: 'work',
  },
  {
    predicate: isGhPr,
    classify: 'act',
  },
  {
    predicate: isGitPush,
    classify: 'act',
  },
  {
    predicate: isGitWorktreeMutation,
    classify: 'work',
  },
  {
    predicate: isBdWorktreeMutation,
    classify: 'work',
  },
  {
    predicate: isBdClaim,
    classify: 'task',
  },
];

/** Identify the session-gate aspect armed by a command. */
export function classifyArmCommand(cmd: string): GateAspect | null {
  const segments = commandSegments(cmd);
  for (const rule of ARM_COMMAND_RULES) {
    if (segments.some(rule.predicate)) {
      return rule.classify;
    }
  }
  return null;
}

/** Include the task side effect of `bro work enter`, in addition to work. */
export function classifyArmCommands(cmd: string): GateAspect[] {
  const out = new Set<GateAspect>();
  const primary = classifyArmCommand(cmd);
  if (primary) {
    out.add(primary);
  }
  if (commandSegments(cmd).some(words => isSubcommand(words, 'work', 'enter'))) {
    out.add('work');
    out.add('task');
  }
  return [...out];
}
