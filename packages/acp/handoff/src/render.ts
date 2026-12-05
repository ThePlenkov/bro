import type { SeedPackage } from './types.ts';

function line(label: string, value: string | number | null | undefined): string | null {
  return value === null || value === undefined || value === '' ? null : `- **${label}**: ${value}`;
}

function headerSection(): string[] {
  return [
    '# Session continuation briefing',
    '',
    'You are continuing work started by another agent. This briefing is deterministic facts extracted from the session journal — not a summary. The full journal is greppable; use it whenever this briefing compressed away detail you need.',
    '',
  ];
}

function haltSection(pkg: SeedPackage): string[] {
  const out = ['## Halt state', ''];
  if (pkg.halt.state === 'completed') {
    out.push('The previous session ran its turns to completion.');
  } else if (pkg.halt.state === 'interrupted') {
    out.push(
      '**The previous session was interrupted mid-turn** — the worktree may be in a half-edited state. Verify before building on it.'
    );
  } else {
    out.push(
      "**The previous session's last turn failed.** The worktree may be in a half-edited state. Verify before building on it."
    );
  }
  if (pkg.halt.detail) out.push(`- detail: ${pkg.halt.detail}`);
  if (pkg.halt.inFlight.length > 0) {
    out.push(
      `- tool calls in flight when the session stopped (never completed): ${pkg.halt.inFlight.join(', ')}`
    );
  }
  out.push('');
  return out;
}

function provenanceSection(pkg: SeedPackage): string[] {
  const prov = [
    line('agent', pkg.provenance.agentKey),
    line('provider session id', pkg.provenance.sessionId),
    line('cwd', pkg.provenance.cwd),
    line('bead', pkg.provenance.bead),
    line('started', pkg.provenance.startedAt),
    line('last event', pkg.provenance.lastEventAt),
  ].filter((l): l is string => l !== null);
  return prov.length > 0 ? ['## Provenance', '', ...prov, ''] : [];
}

function taskSection(pkg: SeedPackage): string[] {
  return pkg.task !== null ? ['## The task — verbatim', '', pkg.task, ''] : [];
}

function usageLine(pkg: SeedPackage): string | null {
  const u = pkg.digest.usage;
  if (!u) return null;
  const parts = [
    u.inputTokens !== undefined ? `input ${u.inputTokens}` : null,
    u.outputTokens !== undefined ? `output ${u.outputTokens}` : null,
    u.costUsd !== undefined ? `$${u.costUsd.toFixed(4)}` : null,
  ].filter((p): p is string => p !== null);
  return parts.length > 0 ? `- usage as reported by the provider: ${parts.join(', ')}` : null;
}

function digestSection(pkg: SeedPackage): string[] {
  const out = ['## Digest of what happened', '', `- turns completed: ${pkg.digest.turnsCompleted}`];
  const usage = usageLine(pkg);
  if (usage) out.push(usage);
  out.push('');
  return out;
}

function filesSection(pkg: SeedPackage): string[] {
  if (pkg.digest.filesTouched.length === 0) return [];
  return [
    '### Files written',
    '',
    ...pkg.digest.filesTouched.map(
      f => `- \`${f.path}\`${f.writes > 1 ? ` (${f.writes} writes)` : ''}`
    ),
    '',
  ];
}

/** Backticks escape — a command like `` echo `date` `` must not break
 *  the inline-code span it renders inside. */
function escapeBackticks(text: string): string {
  // backslashes first — escaping order matters: a pre-existing backslash
  // must not compose with an escaping one into a false sequence (CodeQL)
  return text.replace(/\\/g, '\\\\').replace(/`/g, '\\`');
}

function commandsSection(pkg: SeedPackage): string[] {
  if (pkg.digest.commands.length === 0) return [];
  return [
    '### Commands run',
    '',
    ...pkg.digest.commands.map(c => {
      const mark =
        c.outcome === 'ok' ? 'ok' : c.outcome === 'failed' ? 'FAILED' : 'outcome unknown';
      return `- [${mark}] \`${escapeBackticks(c.command).replace(/\n/g, ' ⏎ ')}\``;
    }),
    '',
  ];
}

function permissionsSection(pkg: SeedPackage): string[] {
  if (pkg.digest.permissions.length === 0) return [];
  return [
    '### Permission decisions',
    '',
    ...pkg.digest.permissions.map(p => `- ${p.title} — ${p.verdict}`),
    '',
  ];
}

function tailSection(pkg: SeedPackage): string[] {
  if (pkg.tail.trim().length === 0) return [];
  return ["## The agent's latest output — verbatim tail", '', pkg.tail.trim(), ''];
}

function archiveSection(pkg: SeedPackage): string[] {
  if (!pkg.archivePath) return [];
  return [
    '## The full journal',
    '',
    `The complete session journal is at \`${pkg.archivePath}\` — newline-delimited JSON, one event per row. Grep it when you need detail this briefing compressed: every tool call's full input and output, every thought, the exact interruption point.`,
    '',
  ];
}

const SECTIONS: ((pkg: SeedPackage) => string[])[] = [
  haltSection,
  provenanceSection,
  taskSection,
  digestSection,
  filesSection,
  commandsSection,
  permissionsSection,
  tailSection,
  archiveSection,
];

/** The seed package as markdown — designed to precede the continuation
 *  prompt. The halt banner comes FIRST because it decides everything;
 *  the archive pointer last, with the explicit instruction that the
 *  journal is greppable. Deterministic: same package, same bytes. */
export function renderSeed(pkg: SeedPackage): string {
  return [...headerSection(), ...SECTIONS.flatMap(section => section(pkg))].join('\n');
}
