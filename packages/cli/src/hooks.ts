#!/usr/bin/env node
/**
 * dist/hooks.js — the slim `bro hooks <event>` entry (review #9,
 * specs/sessions/bro-36sx7.md). Every hook event is a fresh process on
 * the host agent's critical path; the full CLI entry (index.ts)
 * cold-loads the ~81-plugin command registry for a dispatch that needs
 * only the hook runner and the connector plane. This entry keeps the
 * registry out of the static graph:
 *
 *   - connectors.ts registers the built-in connectors at module load —
 *     the same set plugins.ts registers, shared so order can't drift
 *   - log-timestamps.ts owns the BRO_LOG_TIMESTAMP console wrap both
 *     entries install — one module, no parallel copy to drift
 *   - external plugin connectors still load through the real
 *     loadExternalPlugins, but only when config actually lists
 *     `plugins` — an empty list makes that call a no-op anyway, so the
 *     dynamic import costs nothing on a stock install
 *   - the otel command span + ambient parent match index.ts, so
 *     hook.event spans keep their `bro.cmd hooks` parent
 *
 * journalCommand is deliberately absent: the hook writes its own perf
 * row through flushPerf (bro-36sx7.9 removes the duplicate for the
 * `bro hooks` spelling too). registerTelegramSink is absent: no sink
 * delivery happens on the hook path.
 */
import { otelSpan, setAmbient } from '@broject/providers';
import { installLogTimestamps } from './log-timestamps.ts';

// Same env-gated console wrap index.ts installs — shared module so the
// two entries can't drift; hook answers go through writeSync(1) and
// were never affected, this keeps the operator subcommands
// (install/perf/status) byte-identical under the pin.
installLogTimestamps();

// Command telemetry — the same span contract index.ts gives every bro
// command; the ambient ctx is what hooks.ts's hook.event span resolves
// its parent against. No OTLP endpoint configured → enqueue drops
// before any spawn, so this is free on a stock install.
const t0 = Date.now();
const cmdSpan = otelSpan('bro.cmd hooks', { cmd: 'hooks' }, { startMs: t0 });
setAmbient(cmdSpan.ctx);
process.on('exit', code => {
  cmdSpan.endDetached(
    { 'cmd.exit_code': code, 'cmd.duration_ms': Date.now() - t0 },
    code === 0 ? 'ok' : 'error'
  );
});

// argv is already the post-`hooks` spelling the plugin's `run` receives
// (`bro hooks post-tool` → runHooksCommand(['post-tool'])), so
// `node dist/hooks.js post-tool` is the same dispatch. hooks.ts keeps
// its own fail-open contract and never throws CommandError — a
// rejection here is a bug, reported and exited nonzero like
// index.ts's dispatchFatal tail.
try {
  // Keep the launcher itself independent from the hook command and connector
  // graphs.  In particular, a capability probe and a malformed/failing
  // invocation must not evaluate the command registry just because this
  // entrypoint was selected.  A bare capability probe still goes through the
  // command for its spool contract, but avoids loading the connector plane;
  // real events load both graphs as runtime chunks.
  const argv = process.argv.slice(2);
  const { runHooksCommand } = await import('./commands/hooks.ts');
  if (argv.length > 0) {
    await import('./connectors.ts');
  }
  await runHooksCommand(argv);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
