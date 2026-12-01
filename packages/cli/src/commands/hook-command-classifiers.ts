/** Pure command classifiers used by the hook entrypoint.
 *
 * Keep this module dependency-free: hooks are spawned once per event, so this
 * static import must not pull a command registry or other application graph
 * into the latency-sensitive process.
 */

/** Which gh lifecycle a shell command belongs to, if any. */
const GH_PR_MERGE = /(^|[;&|]\s*)gh(?:\s+-{1,2}[\w-]+(?:[= ]\S+)?)*\s+pr\s+merge\b/;
const GH_PR_CREATE = /(^|[;&|]\s*)gh(?:\s+-{1,2}[\w-]+(?:[= ]\S+)?)*\s+pr\s+create\b/;

export function classifyExecCommand(cmd: string): 'pr-merge' | 'pr-create' | null {
  if (GH_PR_MERGE.test(cmd)) {
    return 'pr-merge';
  }
  if (GH_PR_CREATE.test(cmd)) {
    return 'pr-create';
  }
  return null;
}

function unquoted(cmd: string): string {
  return cmd.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, ' ');
}

export type GateAspect = 'act' | 'drill' | 'work' | 'task';

const BRO_CMD = String.raw`(?:bro|npx(?:\s+--?[\w-]+(?:=\S+)?)*\s+(?:@broject\/)?bro(?:@[\w.:-]+)?(?![\w./-]))`;
const BRO_WORK_ENTER =
  /(^|[;&|\n])\s*(?:bro|npx(?:\s+--?[\w-]+(?:=\S+)?)*\s+(?:@broject\/)?bro(?:@[\w.:-]+)?(?![\w./-]))\s+work\s+enter\b/;

type ArmCommandRule = {
  match: RegExp;
  predicate: (command: string) => boolean;
  classify: GateAspect;
};

const alwaysMatches = (): boolean => true;
const ARM_COMMAND_RULES: ArmCommandRule[] = [
  {
    match:
      /(^|[;&|\n])\s*(?:bro|npx(?:\s+--?[\w-]+(?:=\S+)?)*\s+(?:@broject\/)?bro(?:@[\w.:-]+)?(?![\w./-]))\s+(?:review\s+)?act\b/,
    predicate: alwaysMatches,
    classify: 'act',
  },
  {
    match:
      /(^|[;&|\n])\s*(?:bro|npx(?:\s+-\S+)*\s+(?:@broject\/)?bro(?:@[\w.:-]+)?(?![\w./-]))\s+(?:(?:work\s+)?drill|(?:self\s+)?wtf)\b/,
    predicate: alwaysMatches,
    classify: 'drill',
  },
  {
    match:
      /(^|[;&|\n])\s*(?:bro|npx(?:\s+--?[\w-]+(?:=\S+)?)*\s+(?:@broject\/)?bro(?:@[\w.:-]+)?(?![\w./-]))\s+work\b/,
    predicate: alwaysMatches,
    classify: 'work',
  },
  {
    match: /(^|[;&|\n])\s*gh(?:\s+-\S+(?:\s+[^-\s]\S+)?)*\s+pr\b/,
    predicate: alwaysMatches,
    classify: 'act',
  },
  {
    match: /(^|[;&|\n])\s*git(?:\s+-\S+(?:\s+[^-\s]\S+)?)*\s+push\b/,
    predicate: alwaysMatches,
    classify: 'act',
  },
  {
    match: /(^|[;&|\n])\s*git(?:\s+-\S+(?:\s+[^-\s]\S+)?)*\s+worktree\s+(?:add|remove)\b/,
    predicate: alwaysMatches,
    classify: 'work',
  },
  {
    match: /(^|[;&|\n])\s*bd(?:\s+-\S+(?:\s+[^-\s]\S+)?)*\s+worktree\s+(?:create|remove)\b/,
    predicate: alwaysMatches,
    classify: 'work',
  },
  {
    match: /(^|[;&|\n])\s*bd\b[^;&|\n]*--claim\b/,
    predicate: alwaysMatches,
    classify: 'task',
  },
];

/** Identify the session-gate aspect armed by a command. */
export function classifyArmCommand(cmd: string): GateAspect | null {
  const c = unquoted(cmd);
  for (const rule of ARM_COMMAND_RULES) {
    if (rule.match.test(c) && rule.predicate(c)) {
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
  const c = unquoted(cmd);
  if (BRO_WORK_ENTER.test(c)) {
    out.add('work');
    out.add('task');
  }
  return [...out];
}
