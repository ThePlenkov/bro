import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type {
  AgentCapabilities,
  AuthMethod,
  SessionUpdate,
  ToolCallContent,
} from '@agentclientprotocol/sdk/unstable';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const SDK_RANGE = '^2.15.0';
const SDK_VERSION = '2.15.0';
const SDK_PACKAGES = ['packages/acp/model/package.json', 'packages/providers/package.json'];
const SDK_WORKSPACES = ['packages/providers', 'packages/acp/model'];

function packageFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return packageFiles(path);
    return entry.name === 'package.json' ? [path] : [];
  });
}

function json(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

type Lockfile = {
  packages: Record<string, { version?: string; dependencies?: Record<string, string> }>;
};

function readLockfile(): Lockfile {
  return json(join(ROOT, 'package-lock.json')) as Lockfile;
}

function declaresSdk(path: string): boolean {
  const pkg = json(path) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  return (
    pkg.dependencies?.['@agentclientprotocol/sdk'] !== undefined ||
    pkg.devDependencies?.['@agentclientprotocol/sdk'] !== undefined
  );
}

function sdkDeclaringPackages(): string[] {
  return (
    packageFiles(join(ROOT, 'packages'))
      .filter(declaresSdk)
      // relative() is backslash-separated on Windows — normalize before the POSIX compare
      .map(path => relative(ROOT, path).replaceAll('\\', '/'))
      .sort()
  );
}

function assertWorkspaceRanges(lock: Lockfile): void {
  for (const workspace of SDK_WORKSPACES) {
    assert.equal(lock.packages[workspace]?.dependencies?.['@agentclientprotocol/sdk'], SDK_RANGE);
  }
}

test('the ACP SDK pin is deliberate: exactly one v2 copy, shared with acpx', () => {
  const lock = readLockfile();
  assert.equal(lock.packages['node_modules/@agentclientprotocol/sdk']?.version, SDK_VERSION);
  // acpx >= 0.27 moved onto the same ^2.15.0 range as the first-party
  // consumers — the v1/v2 boundary the original pin guarded against
  // dissolved upstream. The invariant is now the inverse: NO nested
  // copy may exist, or acpx silently split off the shared boundary again.
  assert.equal(
    lock.packages['node_modules/acpx/node_modules/@agentclientprotocol/sdk']?.version,
    undefined,
    'acpx shares the first-party v2 copy — a nested copy means the boundary split again'
  );
  assert.deepEqual(sdkDeclaringPackages(), SDK_PACKAGES);
  assertWorkspaceRanges(lock);
});

test('the live dependency typechecks the unstable v2 surfaces this migration consumes', () => {
  const sessionContent: ToolCallContent = { type: 'session', sessionId: 'child-session' };
  const cursorUpdate: SessionUpdate = { sessionUpdate: 'cursor_update', cursorId: 'cursor-1' };
  assert.equal(sessionContent.type, 'session');
  assert.equal(cursorUpdate.sessionUpdate, 'cursor_update');
});

test('the unstable entry exports the auth/capability types the resume path consumes', () => {
  // a rename of either type in a future v2 fails THIS test's compile,
  // not the acp-worker usage site — the pin guard exercises them directly
  const authMethod: AuthMethod = { type: 'terminal', id: 'devin', name: 'Devin login' };
  const capabilities: AgentCapabilities = {};
  assert.equal(authMethod.id, 'devin');
  assert.deepEqual(capabilities, {});
});
