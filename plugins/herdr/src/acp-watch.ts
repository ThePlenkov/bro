#!/usr/bin/env node
/**
 * acp-watch — the pane command behind action `acp:watch` (spec bro-5vjpg).
 * Spawns an ACP-server child (`--cmd`, default `devin acp`), drives
 * initialize → session/new → optional session/prompt over NDJSON
 * JSON-RPC, and renders the session/update stream line-mode through
 * AcpRenderer. Readonly: no composer, no mid-turn prompt — a permission
 * request gets the fixed auto-answer policy so the session never
 * stalls on a viewer with no input.
 *
 * Backend-agnostic by contract: the only protocol spoken is ACP — the
 * command is a parameter and nothing here branches on who serves it.
 * Dependency-free like every plugin source: the client is ~100 lines
 * of NDJSON JSON-RPC, so an installed plugin outside the repo keeps
 * working.
 *
 *   node src/acp-watch.ts [--cmd 'devin acp'] [--prompt '…'] [--cwd DIR]
 *   node src/acp-watch.ts --fixture test/fixtures/session.jsonl
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import {
  AcpRenderer,
  type PermissionRequestLike,
  type SessionUpdateLike,
  safe,
} from '../../../packages/acp/session/src/index.ts';
import { pidAlive } from '../../../packages/herdr-kit/src/index.ts';
import { shellWords } from './lib.ts';

const PROTOCOL_VERSION = 1;

function openedFileReplaced(
  opened: { dev: number; ino: number },
  current: { dev: number; ino: number } | undefined
): boolean {
  return current?.dev !== opened.dev || current.ino !== opened.ino;
}

function confinedFilePath(cwd: string, path: string): { real?: string; error?: string } {
  const candidate = resolve(cwd, path);
  const real = realpathSync(candidate);
  const rootPrefix = cwd.endsWith(sep) ? cwd : cwd + sep;
  if (real !== cwd && !real.startsWith(rootPrefix)) {
    return { error: 'path escapes the session cwd' };
  }
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- real is realpath-confined to the session cwd immediately above
  if (!statSync(real).isFile()) {
    return { error: 'path is not a file' };
  }
  return { real };
}

function readVerifiedFile(real: string): string {
  // Read the same opened object that the race check validates. O_NOFOLLOW
  // stops a leaf-symlink swap; O_NONBLOCK keeps a hostile FIFO from hanging
  // the pane before fstat rejects it. The post-open inode comparison catches
  // a parent/leaf replacement before any bytes are returned.
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- caller realpath-confines real to the session cwd; opened inode is rechecked below
  const fd = openSync(real, flags);
  try {
    const opened = fstatSync(fd);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- post-open race probe for the already realpath-confined path
    const current = statSync(real, { throwIfNoEntry: false });
    if (!opened.isFile() || openedFileReplaced(opened, current)) {
      throw new Error('path changed while opening');
    }
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}
const HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_STALL_TIMEOUT_MS = HANDSHAKE_TIMEOUT_MS;
const ACP_WATCH_STATE_DIR =
  process.env.HERDR_PLUGIN_STATE_DIR ??
  join(process.env.HOME ?? homedir(), '.config', 'bro-herdr-plugin');

export interface AcpWatchLane {
  readonly marker: string;
  readonly worktree: string;
  readonly owner: { pid: number; startTime: string };
}

interface LaneMarker {
  pid: number;
  startTime: string;
  worktree: string;
  procStart?: string;
}

/** The marker is content-addressed by the physical cwd, so linked worktrees
 * and symlink spellings cannot accidentally occupy separate lanes. */
export function acpWatchLanePath(worktree: string, stateDir = ACP_WATCH_STATE_DIR): string {
  const key = createHash('sha256').update(worktree).digest('hex').slice(0, 32);
  return join(stateDir, `acp-watch-${key}.lock`);
}

const resolvedWatchCwd = (cwd: string): string => {
  const absolute = resolve(cwd);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
};

/** Atomically claim the cwd lane. A live marker is a hard conflict; a marker
 * whose recorded process is dead is reclaimed, rather than guessed stale by
 * age. The marker is deliberately human-readable for pane operators. */
export function occupyAcpWatchLane(worktree: string, stateDir = ACP_WATCH_STATE_DIR): AcpWatchLane {
  const resolved = resolvedWatchCwd(worktree);
  const marker = acpWatchLanePath(resolved, stateDir);
  mkdirSync(stateDir, { recursive: true });
  const owner: LaneMarker = {
    pid: process.pid,
    startTime: new Date().toISOString(),
    worktree: resolved,
    procStart: process.platform === 'linux' ? readProcStart(process.pid) : undefined,
  };
  for (;;) {
    try {
      writeFileSync(marker, `${JSON.stringify(owner, null, 2)}\n`, { flag: 'wx' });
      return { marker, worktree: resolved, owner };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const incumbent = readLaneMarker(marker);
      if (incumbent !== undefined && laneOwnerLive(incumbent)) {
        throw new Error(
          `acp:watch cwd lane occupied by pid ${incumbent.pid} (marker ${marker}, worktree ${incumbent.worktree})`
        );
      }
      // A torn or dead marker is not an owner. Removing it and retrying the
      // exclusive create handles a reclaim race without stealing a live lane.
      try {
        rmSync(marker, { force: true });
      } catch {
        // another reclaimer may have won; the exclusive create decides.
      }
    }
  }
}

function readLaneMarker(marker: string): LaneMarker | undefined {
  try {
    const value = JSON.parse(readFileSync(marker, 'utf8')) as Partial<LaneMarker>;
    if (
      !Number.isInteger(value.pid) ||
      typeof value.startTime !== 'string' ||
      typeof value.worktree !== 'string'
    ) {
      return undefined;
    }
    return value as LaneMarker;
  } catch {
    return undefined;
  }
}

function readProcStart(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    return close < 0 ? undefined : stat.slice(close + 2).split(' ')[19];
  } catch {
    return undefined;
  }
}

function laneOwnerLive(owner: LaneMarker): boolean {
  return pidAlive(owner.pid, owner.procStart);
}

/** Release only our marker. This protects a reclaimed lane from a late
 * teardown deleting its successor's marker. */
export function releaseAcpWatchLane(lane: AcpWatchLane): void {
  const current = readLaneMarker(lane.marker);
  if (
    current?.pid === lane.owner.pid &&
    current.startTime === lane.owner.startTime &&
    current.worktree === lane.worktree
  ) {
    rmSync(lane.marker, { force: true });
  }
}

/** Loose wire shapes — the plugin carries no SDK dep; the renderer
 *  narrows what it needs. */
interface RpcError {
  code?: number;
  message?: string;
}
interface RpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: RpcError;
}

interface Cli {
  cmd: string;
  /** parsed argv form of cmd — the spawn vector, no shell */
  cmdArgv: string[];
  prompt?: string;
  cwd: string;
  fixture?: string;
  color: boolean;
  permit: PermitMode;
  stallTimeoutMs?: number;
}

/** Permission auto-answer modes — `auto` is the spec's fixed policy
 *  (reads → always, else → once); `reads` approves only read-kind
 *  tools and rejects the rest; `none` rejects everything. The pane
 *  stays readonly either way — this only bounds what the OWNED child
 *  may do unattended. */
export type PermitMode = 'auto' | 'reads' | 'none';

const PERMIT_MODES = new Set<string>(['auto', 'reads', 'none']);

const asPermit = (flag: string, v: string): PermitMode => {
  if (!PERMIT_MODES.has(v)) throw new Error(`${flag} must be auto|reads|none, got ${v}`);
  return v as PermitMode;
};

const asTimeout = (flag: string, v: string): number => {
  const ms = Number(v);
  if (!Number.isInteger(ms) || ms <= 0) {
    throw new Error(`${flag} must be a positive integer number of milliseconds, got ${v}`);
  }
  return ms;
};

/** env transports — the pane command line would otherwise leak the
 *  prompt into `ps` argv (any local user reads it); env is
 *  owner-only. Env overrides flag state by spec. */
const finalizeCli = (cli: Cli, env: NodeJS.ProcessEnv): Cli => {
  cli.prompt ??= env.ACP_WATCH_PROMPT;
  if (env.ACP_WATCH_PERMIT !== undefined) {
    cli.permit = asPermit('ACP_WATCH_PERMIT', env.ACP_WATCH_PERMIT);
  }
  if (env.ACP_WATCH_STALL_TIMEOUT_MS !== undefined) {
    cli.stallTimeoutMs = asTimeout('ACP_WATCH_STALL_TIMEOUT_MS', env.ACP_WATCH_STALL_TIMEOUT_MS);
  }
  cli.cmdArgv = shellWords(cli.cmd);
  if (cli.cmdArgv.length === 0) throw new Error('--cmd must name an executable');
  if (cli.prompt === '') throw new Error('--prompt must not be empty');
  return cli;
};

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): Cli {
  const cli: Cli = {
    cmd: 'devin acp',
    cmdArgv: [],
    cwd: process.cwd(),
    color: env.NO_COLOR === undefined,
    permit: 'auto',
    stallTimeoutMs: DEFAULT_STALL_TIMEOUT_MS,
  };
  const VALUE_FLAGS: Record<
    string,
    'cmd' | 'prompt' | 'cwd' | 'fixture' | 'permit' | 'stallTimeoutMs'
  > = {
    '--cmd': 'cmd',
    '--prompt': 'prompt',
    '--cwd': 'cwd',
    '--fixture': 'fixture',
    '--permit': 'permit',
    '--stall-timeout-ms': 'stallTimeoutMs',
  };
  const TOGGLES = new Set(['--no-color', '--plain']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (TOGGLES.has(a)) {
      cli.color = false;
      continue;
    }
    const key = VALUE_FLAGS[a];
    if (key === undefined) throw new Error(`unknown arg ${a}`);
    const v = argv[++i];
    if (v === undefined) throw new Error(`${a} needs a value`);
    if (key === 'permit') cli.permit = asPermit('--permit', v);
    else if (key === 'stallTimeoutMs') cli.stallTimeoutMs = asTimeout('--stall-timeout-ms', v);
    else cli[key] = v;
  }
  return finalizeCli(cli, env);
}

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const dim = (text: string, color: boolean): string => (color ? `\u001b[2m${text}\u001b[0m` : text);

/**
 * The wire pump: child stdio ↔ NDJSON ↔ the renderer. `send` writes a
 * frame; inbound messages dispatch to response settlement (pending
 * map), inbound requests (permission/fs-read/method-not-found), or
 * notifications (session/update + ext sidebands).
 */
export class Wire {
  readonly renderer: AcpRenderer;
  private readonly write: (msg: RpcMessage) => void;
  private readonly cwd: string;
  private readonly pending = new Map<
    number | string,
    { res: (v: unknown) => void; rej: (e: Error) => void; method: string }
  >();
  private nextId = 0;
  /** The prompt turn's own request — its response is the turn boundary. */
  promptId: number | string | undefined;
  /** Turn-boundary consumer — the runner assigns renderer.turnEnd. */
  onTurnEnd: ((reason: string | undefined) => void) | undefined;
  /** Permission auto-answer mode — run() sets it from --permit/env. */
  permit: PermitMode = 'auto';
  /** Called for every protocol message, including notifications. */
  onActivity: (() => void) | undefined;
  /** prompt settled — resolve(value) with the stopReason. */
  private turnSettled: ((reason: string | undefined) => void) | undefined;
  private turnDone = false;

  constructor(write: (msg: RpcMessage) => void, renderer: AcpRenderer, cwd = process.cwd()) {
    this.write = write;
    this.renderer = renderer;
    try {
      this.cwd = realpathSync(resolve(cwd));
    } catch {
      this.cwd = resolve(cwd);
    }
  }

  /** The turn boundary fires once — a real prompt response draws the
   *  `turn complete` marker; transport death only settles the pump
   *  (the closed marker carries that story). */
  private settleTurn(reason: string | undefined): void {
    if (this.turnDone) return;
    this.turnDone = true;
    this.turnReason = reason;
    if (reason !== undefined) this.onTurnEnd?.(reason);
    this.turnSettled?.(reason);
    this.turnSettled = undefined;
  }

  request(method: string, params: unknown): Promise<unknown> {
    const id = ++this.nextId;
    if (method === 'session/prompt') this.promptId = id;
    const p = new Promise<unknown>((res, rej) => this.pending.set(id, { res, rej, method }));
    this.write({ jsonrpc: '2.0', id, method, params });
    return p;
  }

  /** The fs/read_text_file serve — advertised and readonly-honest:
   *  the file's content, or a JSON-RPC error. */
  private fsRead(params: unknown): RpcMessage {
    const p = (params ?? {}) as { path?: unknown };
    if (typeof p.path !== 'string') {
      return { error: { code: -32602, message: 'fs/read_text_file: path must be a string' } };
    }
    try {
      // The backend is a protocol peer, not the local operator. A read
      // capability must not become a host-file oracle: resolve relative
      // paths against the session cwd, then confine the real target to it.
      const confined = confinedFilePath(this.cwd, p.path);
      if (confined.error !== undefined) {
        return { error: { code: -32000, message: `fs/read_text_file: ${confined.error}` } };
      }
      return { result: { content: readVerifiedFile(confined.real as string) } };
    } catch (err) {
      return { error: { code: -32000, message: `fs/read_text_file: ${errMsg(err)}` } };
    }
  }

  private answer(id: number | string | null, body: RpcMessage): void {
    this.write({ jsonrpc: '2.0', id, ...body });
  }

  /** One decoded wire line — shared by the live child and the fixture. */
  onMessage(msg: RpcMessage): void {
    this.onActivity?.();
    const isResponse = msg.method === undefined;
    if (isResponse) {
      this.onResponse(msg);
    } else if (msg.id === null || msg.id === undefined) {
      this.onNotification(msg);
    } else {
      this.onRequest(msg);
    }
  }

  private onResponse(msg: RpcMessage): void {
    const slot = msg.id === null || msg.id === undefined ? undefined : this.pending.get(msg.id);
    if (slot !== undefined) {
      this.pending.delete(msg.id as number | string);
      if (msg.error !== undefined) {
        slot.rej(
          new Error(`${slot.method} failed (${msg.error.code ?? '?'}): ${msg.error.message ?? '?'}`)
        );
      } else {
        slot.res(msg.result);
      }
    }
    this.maybeSettle(msg);
  }

  /** a response carrying a prompt result settles the turn whether
   *  or not we minted the id (fixture replays carry recorded ids) */
  private maybeSettle(msg: RpcMessage): void {
    const stop = (msg.result as { stopReason?: string } | undefined)?.stopReason;
    if (stop === undefined && msg.id !== this.promptId) return;
    this.settleTurn(
      msg.error !== undefined ? `error: ${msg.error.message ?? '?'}` : (stop ?? 'unknown')
    );
  }

  private onNotification(msg: RpcMessage): void {
    // session/update renders; ext methods notice-dim
    if (msg.method === 'session/update') {
      const params = (msg.params ?? {}) as { update?: SessionUpdateLike };
      if (params.update !== undefined) this.renderer.update(params.update);
    } else {
      this.renderer.notice(msg.method ?? '?', msg.params);
    }
  }

  /** inbound request — serve permission/fs-read, method-not-found the rest */
  private onRequest(msg: RpcMessage): void {
    const id = msg.id as number | string;
    switch (msg.method) {
      case 'session/request_permission': {
        const outcome = this.renderer.permission(
          (msg.params ?? {}) as PermissionRequestLike,
          this.permit
        );
        this.answer(id, { result: { outcome } });
        return;
      }
      case 'fs/read_text_file':
        this.answer(id, this.fsRead(msg.params));
        return;
      default:
        // every other inbound request is an unadvertised cap —
        // visible line, honest method-not-found
        this.renderer.unhandled(msg.method ?? '?');
        this.answer(id, { error: { code: -32601, message: `${msg.method}: method not found` } });
        return;
    }
  }

  onLine(line: string): void {
    const t = line.trim();
    if (t === '') return;
    let msg: RpcMessage;
    try {
      msg = JSON.parse(t) as RpcMessage;
    } catch {
      this.renderer.notice('unparseable', { message: t.slice(0, 120) });
      return;
    }
    try {
      this.onMessage(msg);
    } catch (err) {
      this.renderer.notice('render-error', { message: errMsg(err) });
    }
  }

  /** Fail every in-flight request — transport death settles the pump. */
  kill(reason: string): void {
    for (const [, slot] of this.pending) {
      slot.rej(new Error(reason));
    }
    this.pending.clear();
    this.settleTurn(undefined);
  }

  private turnReason: string | undefined;

  /** The live pump's settle handle — resolves when the turn ends
   *  (prompt response or transport death), already-resolved when the
   *  boundary raced the caller. */
  whenTurnDone(): Promise<string | undefined> {
    if (this.turnDone) return Promise.resolve(this.turnReason);
    return new Promise<string | undefined>(res => {
      this.turnSettled = res;
    });
  }
}

interface Pump {
  wire: Wire;
  child: ChildProcess;
  /** mutable — the exit handler writes, the teardown reads */
  exit: { done: boolean; detail: string };
  flushStderr: () => void;
  clearStallWatchdog: () => void;
}

function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // The process group may already have exited.
    }
  }
  child.kill(signal);
}

const withDeadline = async <T>(promise: Promise<T>, method: string): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${method} handshake deadline exceeded`)),
          HANDSHAKE_TIMEOUT_MS
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

/** Child + wire + stderr tally — the plumbing half of a run. */
function spawnPump(cli: Cli, renderer: AcpRenderer, out: (s: string) => void): Pump {
  // --cmd is argv words, never a shell line: shellWords parses quotes
  // and escapes but performs no expansion, so the command cannot
  // re-parse into a different program (CodeQL: no env-derived shell).
  // eslint-disable-next-line security/detect-child-process -- running the operator's own
  // --cmd IS this watcher's job (a pane supervisor); shellWords keeps it argv-only
  // with no shell re-parse, so the spawned program cannot differ from what the
  // operator typed. Same seam class as the .codacy.yml exclude-path entries.
  const child: ChildProcess = spawn(cli.cmdArgv[0] as string, cli.cmdArgv.slice(1), {
    cwd: cli.cwd,
    // BRO_HOOKS=0 — a machine backend: bro hooks no-op in the child
    // tree (same pin the acp provider sets for its spawns)
    env: { BRO_HOOKS: '0', ...process.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  const exit = { done: false, detail: 'transport closed' };
  const stallTimeoutMs = cli.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
  const wire = new Wire(
    msg => {
      try {
        child.stdin?.write(`${JSON.stringify(msg)}\n`);
      } catch {
        /* transport already gone */
      }
    },
    renderer,
    cli.cwd
  );
  let stallTimer: NodeJS.Timeout | undefined;
  const clearStallWatchdog = (): void => {
    if (stallTimer !== undefined) {
      clearTimeout(stallTimer);
      stallTimer = undefined;
    }
  };
  const resetStallWatchdog = (): void => {
    clearStallWatchdog();
    if (stallTimeoutMs <= 0 || exit.done) return;
    stallTimer = setTimeout(() => {
      stallTimer = undefined;
      if (exit.done) return;
      exit.done = true;
      exit.detail = `child stalled (no output for ${stallTimeoutMs}ms)`;
      wire.kill(exit.detail);
      killProcessTree(child, 'SIGKILL');
    }, stallTimeoutMs);
    // The child is the thing being supervised; this timer must not keep a
    // watcher that is otherwise finished alive.
    stallTimer.unref();
  };
  wire.onActivity = resetStallWatchdog;
  // stdin EPIPE arrives as a stream error, not a write() throw —
  // transport death is already handled on 'exit'
  child.stdin?.on('error', () => {});
  child.once('error', err => {
    if (!exit.done) {
      exit.done = true;
      exit.detail = `spawn failed: ${err.message}`;
      clearStallWatchdog();
      wire.kill(exit.detail);
    }
  });
  child.once('close', (code, signal) => {
    if (!exit.done) {
      exit.done = true;
      exit.detail = `child exited (code ${String(code)}, signal ${String(signal)})`;
      clearStallWatchdog();
      wire.kill(exit.detail);
    }
  });
  // stderr is the child's diagnostic stream, not the protocol — an
  // INFO-tracing backend would drown the session render. Only
  // error-ish lines surface; the rest tally into one line at close.
  let stderrSuppressed = 0;
  const stderrIsSignal = (l: string): boolean => /error|panic|warn|fatal/i.test(l);
  let stderrPartial = '';
  child.stderr?.on('data', (d: Buffer) => {
    resetStallWatchdog();
    const lines = (stderrPartial + d.toString()).split('\n');
    stderrPartial = lines.pop() ?? '';
    for (const l of lines) {
      if (l === '') continue;
      if (stderrIsSignal(l)) out(dim(`‹stderr› ${safe(l)}`, cli.color));
      else stderrSuppressed++;
    }
  });
  const flushStderr = (): void => {
    if (stderrPartial !== '') {
      if (stderrIsSignal(stderrPartial)) out(dim(`‹stderr› ${safe(stderrPartial)}`, cli.color));
      else stderrSuppressed++;
      stderrPartial = '';
    }
    if (stderrSuppressed > 0) out(dim(`‹stderr› ${stderrSuppressed} diagnostic lines`, cli.color));
    stderrSuppressed = 0;
  };
  child.stdout?.on('data', resetStallWatchdog);
  createInterface({ input: child.stdout as NodeJS.ReadableStream }).on('line', l => wire.onLine(l));
  resetStallWatchdog();
  return { wire, child, exit, flushStderr, clearStallWatchdog };
}

/** initialize → protocol check → session/new. Returns the session id,
 *  or undefined after rendering `closed` — the caller exits 1. */
async function handshake(
  pump: Pump,
  cli: Cli,
  renderer: AcpRenderer,
  out: (s: string) => void
): Promise<string | undefined> {
  const die = (why: string): undefined => {
    pump.clearStallWatchdog();
    pump.flushStderr();
    renderer.closed(why);
    killProcessTree(pump.child, 'SIGKILL');
    return undefined;
  };
  const request = async <T>(method: string, params: unknown): Promise<T | Error> =>
    (await withDeadline(
      pump.wire.request(method, params).catch(err => err),
      method
    )) as T | Error;
  const init = await request<{ protocolVersion?: number }>('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    clientInfo: { name: 'bro-acp-watch', version: '0.1.0' },
    clientCapabilities: { fs: { readTextFile: true, writeTextFile: false }, terminal: false },
  });
  if (init instanceof Error) return die(`initialize — ${init.message}; ${pump.exit.detail}`);
  if (init.protocolVersion !== PROTOCOL_VERSION) {
    return die(
      `agent negotiated protocol ${String(init.protocolVersion)} — this watcher speaks v${PROTOCOL_VERSION} only`
    );
  }
  out(dim(`── acp watch: ${cli.cmd} (cwd ${cli.cwd}) ──`, cli.color));
  const session = await request<{ sessionId?: string }>('session/new', {
    cwd: cli.cwd,
    mcpServers: [],
  });
  if (session instanceof Error) return die(`session/new — ${session.message}; ${pump.exit.detail}`);
  const sessionId = session.sessionId ?? '?';
  out(dim(`── session ${sessionId} ──`, cli.color));
  return sessionId;
}

/** TERM first so a graceful backend can flush, KILL is the grace
 *  timer's backstop; resolves once the child is gone. */
async function reap(pump: Pump): Promise<void> {
  const grave = setTimeout(() => killProcessTree(pump.child, 'SIGKILL'), 1500);
  killProcessTree(pump.child, 'SIGTERM');
  await new Promise<void>(res => {
    if (pump.exit.done) res();
    else pump.child.once('close', () => res());
  });
  clearTimeout(grave);
}

/** spawn → wire → handshake → optional prompt → teardown. Returns the
 *  process exit code — 0 when the turn ended `end_turn` or no prompt
 *  was asked, non-zero on everything else. */
export async function run(
  cli: Cli,
  renderer: AcpRenderer,
  out: (s: string) => void
): Promise<number> {
  const lane = occupyAcpWatchLane(cli.cwd);
  try {
    return await runOccupied({ ...cli, cwd: lane.worktree }, renderer, out, lane);
  } finally {
    releaseAcpWatchLane(lane);
  }
}

async function runOccupied(
  cli: Cli,
  renderer: AcpRenderer,
  out: (s: string) => void,
  lane: AcpWatchLane
): Promise<number> {
  const pump = spawnPump(cli, renderer, out);
  const { wire, child, exit, flushStderr } = pump;
  wire.onTurnEnd = reason => renderer.turnEnd(reason);
  wire.permit = cli.permit;
  const turnDone = wire.whenTurnDone();

  // pane close / ctrl+c — courtesy-cancel the session then die; the
  // child's own exit settles the pump regardless
  let sessionId: string | undefined;
  const onSignal = (sig: 'SIGINT' | 'SIGTERM'): void => {
    if (sessionId !== undefined) {
      try {
        child.stdin?.write(
          `${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })}\n`
        );
      } catch {
        /* transport already gone */
      }
    }
    pump.clearStallWatchdog();
    flushStderr();
    renderer.closed(`watcher ${sig}`);
    killProcessTree(child, 'SIGKILL');
    releaseAcpWatchLane(lane);
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  sessionId = await handshake(pump, cli, renderer, out);
  if (sessionId === undefined) return 1;

  if (cli.prompt === undefined) {
    out(`\u001b[2m── no prompt — watching; close the pane to exit ──\u001b[0m`);
    await turnDone; // settles only on transport death
    flushStderr();
    renderer.closed(exit.detail);
    return exit.detail.startsWith('child stalled') ? 1 : 0;
  }

  // prompt answers carry the stop reason — the turn's own boundary.
  // The request rejection is read through the settle path, so the
  // direct promise just swallows it (no unhandled rejection).
  void wire
    .request('session/prompt', { sessionId, prompt: [{ type: 'text', text: cli.prompt }] })
    .catch(() => {});
  const stopReason = await turnDone;
  pump.clearStallWatchdog();
  // readonly v1: the turn's end is the session's end
  await reap(pump);
  flushStderr();
  renderer.closed(exit.detail);
  return stopReason === 'end_turn' ? 0 : 1;
}

/** Fixture replay — the recorded wire (one JSON-RPC message per line)
 *  feeds the same onMessage path the live child does, so the test
 *  exercises notification dispatch, the permission answer, and the
 *  turn boundary without spawning an agent. */
export function runFixture(file: string, renderer: AcpRenderer): number {
  const wire = new Wire(() => {}, renderer);
  wire.onTurnEnd = reason => renderer.turnEnd(reason);
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    wire.onLine(line);
  }
  renderer.end();
  renderer.closed('fixture replayed');
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`) {
  const out = (s: string): void => {
    process.stdout.write(`${s}\n`);
  };
  let cli: Cli;
  try {
    cli = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`acp-watch: ${errMsg(err)}`);
    process.exit(2);
  }
  const renderer = new AcpRenderer(out, { color: cli.color });
  let code: number;
  try {
    code =
      cli.fixture !== undefined ? runFixture(cli.fixture, renderer) : await run(cli, renderer, out);
  } catch (err) {
    renderer.closed(errMsg(err));
    code = 1;
  }
  process.exit(code);
}
