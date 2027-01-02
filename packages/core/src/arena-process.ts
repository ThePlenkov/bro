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

export interface ArenaProcessAbortControl {
  /** Synchronous authoritative abort probe. The process tree is killed the
   *  first time it returns true; callers remain responsible for ledgering
   *  the intervention as `aborted`. */
  requested(): boolean;
  pollMs?: number;
}

function boundedAbortPollMs(control: ArenaProcessAbortControl): number {
  const requested = control.pollMs ?? 100;
  if (!Number.isFinite(requested) || requested <= 0) return 100;
  // Node collapses timeouts above the signed 32-bit platform bound to one
  // millisecond. Clamp before handing the interval to libuv, and keep a
  // small floor so an erroneous caller cannot turn abort supervision into
  // a busy loop.
  return Math.min(Math.max(10, requested), ARENA_PROCESS_TIMEOUT_MAX_MS);
}

function waitForAbort(control: ArenaProcessAbortControl): {
  promise: Promise<'abort'>;
  cancel(): void;
} {
  let timer: NodeJS.Timeout | undefined;
  let cancelled = false;
  const pollMs = boundedAbortPollMs(control);
  const promise = new Promise<'abort'>(resolve => {
    const poll = (): void => {
      if (cancelled) return;
      let requested = false;
      try {
        requested = control.requested();
      } catch {
        requested = false;
      }
      if (requested) {
        resolve('abort');
        return;
      }
      timer = setTimeout(poll, pollMs);
    };
    poll();
  });
  return {
    promise,
    cancel: () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

type ArenaProtocolWaitWinner = { completion: ArenaProcessCompletion } | 'timeout' | 'abort';

function waitForTimeout(timeoutMs: number): { promise: Promise<'timeout'>; cancel(): void } {
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<'timeout'>(resolve => {
    timer = setTimeout(() => {
      resolve('timeout');
    }, timeoutMs);
  });
  return {
    promise,
    cancel: () => {
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

function waitContenders(input: {
  done: Promise<ArenaProcessCompletion>;
  timeoutMs: number;
  abort?: ArenaProcessAbortControl;
}): { race: Promise<ArenaProtocolWaitWinner>; cancel(): void } {
  const completionPromise = input.done.then(completion => ({ completion }));
  const timeoutWait = waitForTimeout(input.timeoutMs);
  const abortWait = input.abort === undefined ? undefined : waitForAbort(input.abort);
  const contenders: Promise<ArenaProtocolWaitWinner>[] = [completionPromise, timeoutWait.promise];
  if (abortWait !== undefined) contenders.push(abortWait.promise);
  return {
    race: Promise.race(contenders),
    cancel: () => {
      timeoutWait.cancel();
      abortWait?.cancel();
    },
  };
}

function waitOutcome(
  winner: ArenaProtocolWaitWinner,
  completion: ArenaProcessCompletion
): { completion: ArenaProcessCompletion; timedOut: boolean; aborted: boolean } {
  return {
    completion,
    timedOut: winner === 'timeout',
    aborted: winner === 'abort',
  };
}

/** Wait for one protocol process with a hard timeout and an optional
 *  authoritative abort probe. Timeout and explicit abort both kill the
 *  detached process tree; the boolean result distinguishes the two causes
 *  instead of laundering operator intervention into infrastructure failure. */
export async function waitArenaProtocolProcess(input: {
  proc: ChildProcess;
  done: Promise<ArenaProcessCompletion>;
  timeoutMs: number;
  abort?: ArenaProcessAbortControl;
}): Promise<{ completion: ArenaProcessCompletion; timedOut: boolean; aborted: boolean }> {
  if (input.timeoutMs > ARENA_PROCESS_TIMEOUT_MAX_MS) {
    throw new RangeError(`arena protocol timeout exceeds ${ARENA_PROCESS_TIMEOUT_MAX_MS} ms`);
  }
  const waits = waitContenders(input);
  const winner = await waits.race;
  waits.cancel();
  if (typeof winner !== 'object') killArenaProtocolTree(input.proc);
  const completion = typeof winner === 'object' ? winner.completion : await input.done;
  return waitOutcome(winner, completion);
}
