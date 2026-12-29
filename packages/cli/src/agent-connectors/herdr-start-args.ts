/**
 * Argv appended after `--` for a herdr-started agent, per kind — a leaf
 * module so tests pin the argv without the connector graph (the
 * herdr-open.ts pattern, bro-2dc).
 *
 * `cursor` defaults to --trust: without it a fresh workspace's trust
 * dialog races the prompt delivery and swallows the brief (bro-8zs
 * dogfood); approval policy itself stays the user's cli-config choice.
 *
 * `model` — the operator's `agents.herdr.model` pin. It rides the
 * separator as the agent CLI's own --model flag, so the pane's model
 * banner is the configured one (an unpinned interactive claude drifts
 * to its auto lane — observed Haiku on a planner turn). The knob is
 * kind-agnostic: bro cannot know which CLI dialect herdr launches, so
 * pinning it for a kind whose CLI rejects --model fails loudly at
 * `agent start` rather than being silently dropped.
 *
 * The separator is required when any args follow — herdr rejects
 * unknown options before `--`.
 */
export function startAgentArgs(kind: string, model?: string): string[] {
  const pinned = model?.trim() === '' ? undefined : model?.trim();
  const base = kind === 'cursor' ? ['--', '--trust'] : pinned ? ['--'] : [];
  return pinned ? [...base, '--model', pinned] : base;
}
