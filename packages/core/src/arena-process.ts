/** arena-process — the frozen runner's protocol-process primitive.
 *
 *  Protocol evidence belongs in files, so stdio is intentionally ignored
 *  rather than accumulated without a bound. Children are detached process
 *  group leaders; timeout waiting always kills the whole group before the
 *  caller classifies infrastructure state. */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { ioPathKind } from './io.ts';
import { killGroup } from './live-procs.ts';

/** Fixed host-toolchain executable candidates. BRO-70 measures frozen host
 *  images, so runner infrastructure is not resolved through the mutable PATH
 *  handed to the measured process. A host image that installs git elsewhere
 *  must provide it at the fixed toolchain location. */
type ArenaInfrastructureExecutable = 'git' | 'taskkill';

const INFRASTRUCTURE_EXECUTABLES: ReadonlyMap<ArenaInfrastructureExecutable, readonly string[]> =
  new Map([
    [
      'git',
      process.platform === 'win32' ? ['C:\\Program Files\\Git\\cmd\\git.exe'] : ['/usr/bin/git'],
    ],
    ['taskkill', ['C:\\Windows\\System32\\taskkill.exe']],
  ]);

export function arenaInfrastructureExecutable(name: ArenaInfrastructureExecutable): string {
  const candidates = INFRASTRUCTURE_EXECUTABLES.get(name) ?? [];
  const path = candidates.find(candidate => ioPathKind(candidate) === 'file');
  if (path === undefined) {
    throw new Error(`arena host image does not provide fixed infrastructure executable ${name}`);
  }
  return path;
}

export const ARENA_PROCESS_TIMEOUT_MAX_MS = 2_147_483_647;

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
  const pid = proc.pid;
  if (process.platform === 'win32') {
    if (pid !== undefined && pid > 0) {
      spawnSync(arenaInfrastructureExecutable('taskkill'), ['/pid', String(pid), '/T', '/F'], {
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
  if (pid !== undefined && pid > 0) {
    killGroup(proc);
    return;
  }
  try {
    proc.kill('SIGKILL');
  } catch {
    // The direct child is already gone; the missing positive pid cannot target a group.
  }
}

export async function waitArenaProtocolProcess(input: {
  proc: ChildProcess;
  done: Promise<ArenaProcessCompletion>;
  timeoutMs: number;
}): Promise<{ completion: ArenaProcessCompletion; timedOut: boolean }> {
  if (input.timeoutMs > ARENA_PROCESS_TIMEOUT_MAX_MS) {
    throw new RangeError(`arena protocol timeout exceeds ${ARENA_PROCESS_TIMEOUT_MAX_MS} ms`);
  }
  const completionPromise = input.done.then(completion => ({ completion }));
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<'timeout'>(resolve => {
    timer = setTimeout(() => {
      resolve('timeout');
    }, input.timeoutMs);
  });
  const winner = await Promise.race([completionPromise, timeoutPromise]);
  if (timer !== undefined) clearTimeout(timer);
  if (winner === 'timeout') {
    killArenaProtocolTree(input.proc);
    return { completion: await input.done, timedOut: true };
  }
  killArenaProtocolTree(input.proc);
  return { completion: winner.completion, timedOut: false };
}
