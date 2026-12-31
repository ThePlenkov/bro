/**
 * `bro server` — the optional BRO-73 API transport.
 *
 * This is intentionally a new layer beside legacy `bro serve`: no conductor,
 * no plane catalog, no rewrite of the existing thin-client host. The process
 * mounts exactly the endpoint projection in `bro.lock`; facade execution
 * itself remains the loud 501 skeleton until a later bead.
 *
 * The token never rides argv. Operators export BRO_SERVER_TOKEN (or name a
 * different environment variable with --token-env); argv is observable in
 * process tables and shell history, so the token must never join it.
 */
import { CommandError, defaultBroLockPath, EXIT, hasHelpFlag, printUsage } from '@broject/core';
import { flag, positionals } from './args.ts';
import { BroApiServer } from '../server/api.ts';

const VALUE_FLAGS: ReadonlySet<string> = new Set(['--host', '--port', '--lock', '--token-env']);
const DEFAULT_TOKEN_ENV = 'BRO_SERVER_TOKEN';
const ASCII_DIGITS = new Set('0123456789');
const ENV_START = new Set('ABCDEFGHIJKLMNOPQRSTUVWXYZ_');
const ENV_CHARS = new Set('ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789');

function usage(exitCode: 0 | 2 = 2): never {
  printUsage(
    `usage: bro server [--host HOST] [--port N] [--lock PATH] [--token-env NAME]

Run the optional BRO-73 API server over the endpoint projection in bro.lock.

  --host HOST       bind host (default: 127.0.0.1; use an explicit LAN bind
                    only when the operator intends network exposure)
  --port N          TCP port, 0-65535 (default: 0 — choose an ephemeral port)
  --lock PATH       bro.lock path (default: the current repo/machine lock path)
  --token-env NAME  environment variable holding the bearer token
                    (default: BRO_SERVER_TOKEN; the token itself is never argv)

Authentication is required for every endpoint:
  Authorization: Bearer <token>

The server prints one JSON listening row on stdout. Stop with SIGINT/SIGTERM;
restart after bro setup — there is no hot runtime resolution.`,
    exitCode
  );
}

function die(message: string): never {
  throw new CommandError(`error: ${message}`, EXIT.usage);
}

function parsePort(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (raw.length === 0 || ![...raw].every(ch => ASCII_DIGITS.has(ch))) {
    die('--port must be an integer from 0 through 65535');
  }
  const port = Number.parseInt(raw, 10);
  if (port > 65_535) die('--port must be an integer from 0 through 65535');
  return port;
}

function parseHost(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (raw.trim() === '' || [...raw].some(ch => ch.trim() === '')) {
    die('--host must be a non-empty host without whitespace');
  }
  return raw;
}

function validEnvName(name: string): boolean {
  const first = name.at(0);
  return first !== undefined && ENV_START.has(first) && [...name].every(ch => ENV_CHARS.has(ch));
}

function tokenFromEnv(name: string): string {
  if (!validEnvName(name)) die('--token-env must name an uppercase environment variable');
  const token = Object.getOwnPropertyDescriptor(process.env, name)?.value;
  if (token === undefined || token.trim() === '') {
    die(`${name} is required; export the operator bearer token before starting bro server`);
  }
  return token;
}

interface ServerCliOptions {
  host?: string;
  port?: number;
  lockPath: string;
  token: string;
}

function parseServerCli(argv: string[]): ServerCliOptions {
  const extras = positionals(argv, VALUE_FLAGS, { strict: true });
  if (extras.length > 0) usage();
  const tokenEnv = flag(argv, '--token-env') ?? DEFAULT_TOKEN_ENV;
  const host = parseHost(flag(argv, '--host'));
  const port = parsePort(flag(argv, '--port'));
  return {
    ...(host === undefined ? {} : { host }),
    ...(port === undefined ? {} : { port }),
    lockPath: flag(argv, '--lock') ?? defaultBroLockPath(process.cwd()),
    token: tokenFromEnv(tokenEnv),
  };
}

function waitForShutdown(server: BroApiServer): Promise<void> {
  return new Promise((resolve, reject) => {
    let stopping = false;
    const listeners: [NodeJS.Signals, () => void][] = [];
    const cleanup = (): void => {
      for (const [signal, listener] of listeners) process.off(signal, listener);
    };
    const shutdown = (): void => {
      if (stopping) return;
      stopping = true;
      cleanup();
      server.stop().then(
        () => {
          console.error(JSON.stringify({ event: 'bro.server.stopped' }));
          resolve();
        },
        (error: unknown) => {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      );
    };
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      const listener = (): void => {
        shutdown();
      };
      listeners.push([signal, listener]);
      process.once(signal, listener);
    }
  });
}

export async function runServerCommand(argv: string[]): Promise<void> {
  if (hasHelpFlag(argv)) usage(0);
  const options = parseServerCli(argv);
  const server = new BroApiServer(options);
  const address = await server.start();
  console.log(
    JSON.stringify({
      event: 'bro.server.listening',
      host: address.host,
      port: address.port,
      url: address.url,
      lockPath: options.lockPath,
    })
  );
  await waitForShutdown(server);
}
