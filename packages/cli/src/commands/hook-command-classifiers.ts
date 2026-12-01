/** Pure command classifiers used by the hook entrypoint.
 *
 * Keep this module dependency-free: hooks are spawned once per event, so this
 * static import must not pull a command registry or other application graph
 * into the latency-sensitive process.
 */

/** Which gh lifecycle a shell command belongs to, if any. */
export function classifyExecCommand(cmd: string): 'pr-merge' | 'pr-create' | null {
  const flags = '(?:\\s+-{1,2}[\\w-]+(?:[= ]\\S+)?)*';
  if (new RegExp(`(^|[;&|]\\s*)gh${flags}\\s+pr\\s+merge\\b`).test(cmd)) {
    return 'pr-merge';
  }
  if (new RegExp(`(^|[;&|]\\s*)gh${flags}\\s+pr\\s+create\\b`).test(cmd)) {
    return 'pr-create';
  }
  return null;
}

function unquoted(cmd: string): string {
  return cmd.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, ' ');
}

export type GateAspect = 'act' | 'drill' | 'work' | 'task';

const BRO_CMD = String.raw`(?:bro|npx(?:\s+--?[\w-]+(?:=\S+)?)*\s+(?:@broject\/)?bro(?:@[\w.:-]+)?(?![\w./-]))`;

/** Identify the session-gate aspect armed by a command. */
export function classifyArmCommand(cmd: string): GateAspect | null {
  const c = unquoted(cmd);
  const at = '(^|[;&|\\n])\\s*';
  const bro = BRO_CMD;
  if (new RegExp(`${at}${bro}\\s+(?:review\\s+)?act\\b`).test(c)) {
    return 'act';
  }
  if (
    /(^|[;&|\n])\s*(?:bro|npx(?:\s+-\S+)*\s+(?:@broject\/)?bro(?:@[\w.:-]+)?(?![\w./-]))\s+(?:(?:work\s+)?drill|(?:self\s+)?wtf)\b/.test(
      c
    )
  ) {
    return 'drill';
  }
  if (new RegExp(String.raw`${at}${bro}\s+work\b`).test(c)) {
    return 'work';
  }
  const flags = '(?:\\s+-\\S+(?:\\s+[^-\\s]\\S*)?)*';
  if (new RegExp(`${at}gh${flags}\\s+pr\\b`).test(c)) {
    return 'act';
  }
  if (new RegExp(`${at}git${flags}\\s+push\\b`).test(c)) {
    return 'act';
  }
  if (new RegExp(String.raw`${at}git${flags}\s+worktree\s+(?:add|remove)\b`).test(c)) {
    return 'work';
  }
  if (new RegExp(String.raw`${at}bd${flags}\s+worktree\s+(?:create|remove)\b`).test(c)) {
    return 'work';
  }
  if (new RegExp(`${at}bd\\b[^;&|\\n]*--claim\\b`).test(c)) {
    return 'task';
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
  if (new RegExp(`(^|[;&|\\n])\\s*${BRO_CMD}\\s+work\\s+enter\\b`).test(c)) {
    out.add('work');
    out.add('task');
  }
  return [...out];
}
