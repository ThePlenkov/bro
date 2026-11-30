import type { SeedPackage } from './types.ts';

function line(label: string, value: string | number | null | undefined): string | null {
  return value === null || value === undefined || value === '' ? null : `- **${label}**: ${value}`;
}

/** The seed package as markdown — designed to precede the continuation
 *  prompt. The halt banner comes FIRST because it decides everything;
 *  the archive pointer last, with the explicit instruction that the
 *  journal is greppable. Deterministic: same package, same bytes. */
export function renderSeed(pkg: SeedPackage): string {
  const out: string[] = [];
  out.push('# Session continuation briefing');
  out.push('');
  out.push(
    'You are continuing work started by another agent. This briefing is deterministic facts extracted from the session journal — not a summary. The full journal is greppable; use it whenever this briefing compressed away detail you need.'
  );
  out.push('');

  out.push('## Halt state');
  out.push('');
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

  const prov = [
    line('agent', pkg.provenance.agentKey),
    line('provider session id', pkg.provenance.sessionId),
    line('cwd', pkg.provenance.cwd),
    line('bead', pkg.provenance.bead),
    line('started', pkg.provenance.startedAt),
    line('last event', pkg.provenance.lastEventAt),
  ].filter((l): l is string => l !== null);
  if (prov.length > 0) {
    out.push('## Provenance');
    out.push('');
    out.push(...prov);
    out.push('');
  }

  if (pkg.task !== null) {
    out.push('## The task — verbatim');
    out.push('');
    out.push(pkg.task);
    out.push('');
  }

  out.push('## Digest of what happened');
  out.push('');
  out.push(`- turns completed: ${pkg.digest.turnsCompleted}`);
  if (pkg.digest.usage) {
    const u = pkg.digest.usage;
    const parts = [
      u.inputTokens !== undefined ? `input ${u.inputTokens}` : null,
      u.outputTokens !== undefined ? `output ${u.outputTokens}` : null,
      u.costUsd !== undefined ? `$${u.costUsd.toFixed(4)}` : null,
    ].filter((p): p is string => p !== null);
    if (parts.length > 0) out.push(`- usage as reported by the provider: ${parts.join(', ')}`);
  }
  out.push('');

  if (pkg.digest.filesTouched.length > 0) {
    out.push('### Files written');
    out.push('');
    for (const f of pkg.digest.filesTouched) {
      out.push(`- \`${f.path}\`${f.writes > 1 ? ` (${f.writes} writes)` : ''}`);
    }
    out.push('');
  }

  if (pkg.digest.commands.length > 0) {
    out.push('### Commands run');
    out.push('');
    for (const c of pkg.digest.commands) {
      const mark =
        c.outcome === 'ok' ? 'ok' : c.outcome === 'failed' ? 'FAILED' : 'outcome unknown';
      out.push(`- [${mark}] \`${c.command.replace(/\n/g, ' ⏎ ')}\``);
    }
    out.push('');
  }

  if (pkg.digest.permissions.length > 0) {
    out.push('### Permission decisions');
    out.push('');
    for (const p of pkg.digest.permissions) {
      out.push(`- ${p.title} — ${p.verdict}`);
    }
    out.push('');
  }

  if (pkg.tail.trim().length > 0) {
    out.push("## The agent's latest output — verbatim tail");
    out.push('');
    out.push(pkg.tail.trim());
    out.push('');
  }

  if (pkg.archivePath) {
    out.push('## The full journal');
    out.push('');
    out.push(
      `The complete session journal is at \`${pkg.archivePath}\` — newline-delimited JSON, one event per row. Grep it when you need detail this briefing compressed: every tool call's full input and output, every thought, the exact interruption point.`
    );
    out.push('');
  }

  return out.join('\n');
}
