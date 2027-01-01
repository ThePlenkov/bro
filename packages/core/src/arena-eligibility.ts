/** arena-eligibility — pure arm/network eligibility law. Host enforcement and
 *  typed failure boundaries stay with the isolation orchestrator; these
 *  predicates only report evidence issues. */
import { join } from 'node:path';
import { sortedArenaWireIssues, type ArenaWireIssue } from './arena-wire.ts';
import { ioPathKind } from './io.ts';

type ArenaEligibilityIssue = ArenaWireIssue;

interface ArenaEligibilityPathInput {
  readonly path: string;
}

interface ArenaEligibilityIssueInput {
  readonly path: string;
  readonly message: string;
}

function issue(input: ArenaEligibilityIssueInput): ArenaEligibilityIssue {
  return { path: input.path, message: input.message };
}

function broLikeProvisionedPath(input: ArenaEligibilityPathInput): boolean {
  return input.path.split(/[\\/]/).some(segment => {
    const lower = segment.toLowerCase();
    return (
      lower === 'bro' || lower === '.bro' || lower === 'bro.lock' || lower.startsWith('bro.config.')
    );
  });
}

function defaultWindowsPathExtensions(): string[] {
  return (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';');
}

function normalizedWindowsPathExtension(input: { readonly extension: string }): string {
  const lower = input.extension.toLowerCase();
  return lower.startsWith('.') ? lower : `.${lower}`;
}

function windowsBroExecutableNames(input: {
  readonly pathExtensions?: readonly string[];
}): string[] {
  const effectiveExtensions = input.pathExtensions ?? defaultWindowsPathExtensions();
  const extensions = ['.com', '.exe', '.bat', '.cmd', ...effectiveExtensions];
  return [
    ...new Set([
      'bro',
      ...extensions.flatMap(extension =>
        extension === '' ? [] : [`bro${normalizedWindowsPathExtension({ extension })}`]
      ),
    ]),
  ];
}

function broExecutableNames(input: {
  readonly platform: NodeJS.Platform;
  readonly pathExtensions?: readonly string[];
}): string[] {
  return input.platform === 'win32' ? windowsBroExecutableNames(input) : ['bro'];
}

function arenaPathDelimiter(input: { readonly platform: NodeJS.Platform }): string {
  return input.platform === 'win32' ? ';' : ':';
}

function broExecutableIssues(input: {
  readonly pathValue: string;
  readonly platform: NodeJS.Platform;
  readonly pathExtensions?: readonly string[];
}): ArenaEligibilityIssue[] {
  return input.pathValue.split(arenaPathDelimiter(input)).flatMap((dir, index) =>
    broExecutableNames(input).flatMap(name =>
      ioPathKind(join(dir, name)) === 'file'
        ? [
            issue({
              path: `PATH.${index}`,
              message: 'bare cells must not expose a bro executable',
            }),
          ]
        : []
    )
  );
}

/** Eligibility law unique to the bare arm. `provisionedFiles` are files the
 *  runner/host integration is about to provision; repository content already
 *  inside the canonical checkout is task input and is not mislabeled as
 *  provisioning. */
export function arenaBareEligibilityIssues(input: {
  pathValue: string;
  provisionedFiles: readonly string[];
  platform?: NodeJS.Platform;
  pathExtensions?: readonly string[];
}): ArenaEligibilityIssue[] {
  return sortedArenaWireIssues([
    ...broExecutableIssues({
      pathValue: input.pathValue,
      platform: input.platform ?? process.platform,
      pathExtensions: input.pathExtensions,
    }),
    ...input.provisionedFiles.flatMap(path =>
      broLikeProvisionedPath({ path })
        ? [
            issue({
              path,
              message: 'bare cells must not provision bro config, hooks, or instructions',
            }),
          ]
        : []
    ),
  ]);
}

/** Network enforcement is host-provided, but eligibility is part of the
 *  isolation contract: a frozen offline/allowlist/open policy may enter a
 *  cell only when the runner image explicitly supports the enforcement
 *  mechanism named by the manifest. The host mechanism itself is outside
 *  this portable core module; pretending support here would be measurement
 *  fraud. */
export function arenaNetworkEligibilityIssues(input: {
  policy: { mode: 'offline' | 'allowlist' | 'open'; enforcement: string };
  supportedEnforcements: readonly string[];
}): ArenaEligibilityIssue[] {
  return input.supportedEnforcements.includes(input.policy.enforcement)
    ? []
    : [
        issue({
          path: 'networkPolicy.enforcement',
          message: `host image does not support frozen enforcement ${input.policy.enforcement}`,
        }),
      ];
}
