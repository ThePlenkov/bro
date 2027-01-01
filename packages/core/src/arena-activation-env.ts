/** arena-activation-env — validation law for environment entries declared by
 *  treatment activation. The module is policy-only and performs no process or
 *  filesystem mutation; callers own the typed error boundary. */
import { delimiter, isAbsolute } from 'node:path';
import {
  arenaEnvNamesEqual,
  isArenaCredentialEnvName,
  isArenaRunControlEnvName,
} from './arena-adapter.ts';
import type { ArenaWireIssue } from './arena-wire.ts';

type ArenaActivationEnvIssue = ArenaWireIssue;

interface ArenaActivationIssueInput {
  readonly path: string;
  readonly message: string;
}

interface ArenaActivationEnvNameInput {
  readonly name: string;
}

interface ArenaActivationEnvEntryInput extends ArenaActivationEnvNameInput {
  readonly value: string;
}

function issue(input: ArenaActivationIssueInput): ArenaActivationEnvIssue {
  return { path: input.path, message: input.message };
}

function secretLikeEnvName(input: ArenaActivationEnvNameInput): boolean {
  const lower = input.name.toLowerCase();
  return (
    ['secret', 'token', 'password', 'credential', 'api_key', 'apikey'].some(part =>
      lower.includes(part)
    ) || lower.endsWith('_key')
  );
}

function activationPathValueIssues(input: { readonly value: string }): ArenaActivationEnvIssue[] {
  return input.value.split(delimiter).flatMap((entry, index) =>
    entry !== '' && isAbsolute(entry) && !entry.includes('\0')
      ? []
      : [
          issue({
            path: `env.PATH.${index}`,
            message: 'activation PATH entries must be absolute, empty-free, and NUL-free',
          }),
        ]
  );
}

interface ArenaActivationEnvRule {
  readonly shouldReport: (input: ArenaActivationEnvNameInput) => boolean;
  readonly message: string;
}

const ARENA_ACTIVATION_ENV_RULES: readonly ArenaActivationEnvRule[] = [
  {
    shouldReport: input => !isArenaCredentialEnvName(input.name),
    message: 'environment names must use POSIX variable grammar',
  },
  {
    shouldReport: input =>
      isArenaCredentialEnvName(input.name) &&
      isArenaRunControlEnvName(input.name) &&
      !arenaEnvNamesEqual(input.name, 'PATH'),
    message: 'treatments may not rebind isolation or toolchain variables',
  },
  {
    shouldReport: input => isArenaCredentialEnvName(input.name) && secretLikeEnvName(input),
    message: 'activation env must not carry secret-like credentials',
  },
];

function activationEnvNameIssues(input: ArenaActivationEnvNameInput): ArenaActivationEnvIssue[] {
  return ARENA_ACTIVATION_ENV_RULES.flatMap(rule =>
    rule.shouldReport(input) ? [issue({ path: `env.${input.name}`, message: rule.message })] : []
  );
}

function activationEnvValueIssue(input: ArenaActivationEnvEntryInput): ArenaActivationEnvIssue[] {
  return input.value.includes('\0')
    ? [
        issue({
          path: `env.${input.name}`,
          message: 'environment values must not contain NUL bytes',
        }),
      ]
    : [];
}

function activationEnvEntryIssues(input: ArenaActivationEnvEntryInput): ArenaActivationEnvIssue[] {
  return [
    ...activationEnvNameIssues(input),
    ...activationEnvValueIssue(input),
    ...(arenaEnvNamesEqual(input.name, 'PATH') ? activationPathValueIssues(input) : []),
  ];
}

export function arenaActivationEnvIssues(env: Record<string, string>): ArenaActivationEnvIssue[] {
  return Object.entries(env).flatMap(([name, value]) => activationEnvEntryIssues({ name, value }));
}
