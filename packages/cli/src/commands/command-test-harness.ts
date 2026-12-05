/** Shared command-test harness: capture console output, convert the
 *  command's process.exit/CommandError contract into a result object,
 *  and scrub session identity env around async command invocations. */

export interface CommandCapture {
  code: number;
  err: string[];
  out: string[];
}

class ExitSignal extends Error {
  constructor(public code: number) {
    super(`exit ${code}`);
  }
}

interface ConsolePins {
  exit: typeof process.exit;
  error: typeof console.error;
  log: typeof console.log;
}

function commandErrorParts(e: unknown): { code: number; message?: string } | undefined {
  if (typeof e !== 'object' || e === null) {
    return undefined;
  }
  const err = e as { name?: unknown; code?: unknown; message?: unknown };
  if (err.name !== 'CommandError') {
    return undefined;
  }
  return {
    code: typeof err.code === 'number' ? err.code : 1,
    ...(err.message !== undefined ? { message: String(err.message) } : {}),
  };
}

function captureResult(e: unknown, err: string[], out: string[]): CommandCapture {
  if (e instanceof ExitSignal) {
    return { code: e.code, err, out };
  }
  const command = commandErrorParts(e);
  if (command?.message !== undefined) {
    err.push(command.message);
  }
  return { code: command?.code ?? -1, err, out };
}

/** Await `fn` while process.exit and both console channels are captured.
 *  `-1` means the command completed without calling exit. */
export async function exits(fn: () => unknown): Promise<CommandCapture> {
  const pins: ConsolePins = {
    exit: process.exit,
    error: console.error,
    log: console.log,
  };
  const err: string[] = [];
  const out: string[] = [];
  console.error = (...args: unknown[]) => err.push(args.join(' '));
  console.log = (...args: unknown[]) => out.push(args.join(' '));
  process.exit = ((code?: number) => {
    throw new ExitSignal(code ?? 0);
  }) as typeof process.exit;
  try {
    await fn();
    return { code: -1, err, out };
  } catch (e) {
    return captureResult(e, err, out);
  } finally {
    process.exit = pins.exit;
    console.error = pins.error;
    console.log = pins.log;
  }
}

const SESSION_ENV_KEYS = [
  'BRO_AGENT_ID',
  'BRO_SESSION_ID',
  'BRO_PIPELINE_KEY',
  'BRO_CUSTOMER',
  'BEADS_ACTOR',
  'BD_ACTOR',
] as const;

const envValue = (key: string): string | undefined => {
  const value = Object.getOwnPropertyDescriptor(process.env, key)?.value;
  return typeof value === 'string' ? value : undefined;
};

/** Remove session/customer identity for the duration of an async test. */
export async function cleanEnv<T>(fn: () => Promise<T>): Promise<T> {
  const before = new Map(SESSION_ENV_KEYS.map(key => [key, envValue(key)]));
  for (const key of SESSION_ENV_KEYS) {
    Reflect.deleteProperty(process.env, key);
  }
  try {
    return await fn();
  } finally {
    for (const key of SESSION_ENV_KEYS) {
      const value = before.get(key);
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else Reflect.set(process.env, key, value);
    }
  }
}
