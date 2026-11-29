/**
 * Generate the provider client's hook manifest.
 *
 * This is provider-owned material. The shared plugin generator only
 * materializes the returned JSON alongside the other client adapters.
 */
export function providerHooksJson(): string {
  const cmd = (event: string) => `"\${DEVIN_PLUGIN_ROOT}/hooks/run.sh" ${event} || true`;
  const cmdDetached = (event: string) =>
    `if _f=$(mktemp 2>/dev/null) && [ -n "$_f" ]; then if cat > "$_f"; then ` +
    `("\${DEVIN_PLUGIN_ROOT}/hooks/run.sh" ${event} < "$_f"; rm -f "$_f") </dev/null >/dev/null 2>&1 & ` +
    `else rm -f "$_f"; fi; fi; exit 0`;
  const hook = (event: string, timeout: number, matcher = '', command = cmd) => ({
    matcher,
    hooks: [{ type: 'command', command: command(event), timeout }],
  });
  const body = {
    SessionStart: [hook('session-start', 20)],
    PostCompaction: [hook('post-compaction', 20)],
    UserPromptSubmit: [hook('prompt-submit', 15)],
    PostToolUse: [hook('post-tool', 10, '^exec$', cmdDetached)],
    Stop: [hook('stop', 25)],
    PermissionRequest: [hook('permission', 10, '^exec$')],
  };
  return `${JSON.stringify(body, null, 2)}\n`;
}
