/** arena-process — the frozen runner's protocol-process primitive.
 *
 *  Protocol evidence belongs in files, so stdio is intentionally ignored
 *  rather than accumulated without a bound. Children are detached process
 *  group leaders; timeout waiting always kills the whole group before the
 *  caller classifies infrastructure state. */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { killGroup } from './live-procs.ts';

export interface ArenaProcessCompletion {
  code: number | null;
  error?: Error;
}

export function spawnArenaProtocolProcess(input: {
  executable: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}): { proc: ChildProcess; done: Promise<ArenaProcessCompletion> } {
  const proc = spawn(input.executable, input.args, {
    cwd: input.cwd,
    detached: true,
    env: input.env,
    stdio: 'ignore',
    windowsHide: true,
  });
  const done = new Promise<ArenaProcessCompletion>(resolve => {
    proc.once('error', error => {
      resolve({ code: null, error });
    });
    proc.once('close', code => {
      resolve({ code });
    });
  });
  return { proc, done };
}

function killArenaProtocolTree(proc: ChildProcess): void {
  if (process.platform === 'win32') {
    const pid = proc.pid;
    if (pid !== undefined) {
      spawnSync('taskkill.exe', ['/pid', String(pid), '/T', '/F'], {
        shell: false,
        stdio: 'ignore',
        windowsHide: true,
      });
    }
    try {
      proc.kill('SIGKILL');
    } catch {
      // The direct child is already gone; taskkill remains the tree-owner verdict.
    }
    return;
  }
  killGroup(proc);
}

export async function waitArenaProtocolProcess(input: {
  proc: ChildProcess;
  done: Promise<ArenaProcessCompletion>;
  timeoutMs: number;
}): Promise<{ completion: ArenaProcessCompletion; timedOut: boolean }> {
  const timeoutState = { expired: false };
  const timer = setTimeout(() => {
    timeoutState.expired = true;
    killArenaProtocolTree(input.proc);
  }, input.timeoutMs);
  const completion = await input.done;
  clearTimeout(timer);
  return { completion, timedOut: timeoutState.expired };
}
