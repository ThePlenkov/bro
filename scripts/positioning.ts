/**
 * positioning — the single source of truth for bro's public voice.
 *
 * Every user-facing description string in every manifest, marketplace
 * file, and generated readme is composed here. To change what bro says
 * about itself, edit THIS file and run `npm run gen:plugins` —
 * `check:plugins` fails CI when any downstream file drifts.
 *
 * Voice contract: playful hook first, then the honest shape — what
 * ships today, then the ratified direction. No marketing fluff, no
 * aspirational claims presented as shipped.
 */

/** The hook. Petr's line — keep the joke exact. */
export const PUNCHLINE = 'Every agent needs a bro — your agent\u2019s best friend.';

/** What bro IS, host-neutral, one sentence. */
export const IDENTITY =
  'An extendable swiss knife of hooks and skills: bookkeeping core, orchestration engine, and self-correction machinery for coding agents';

/** The shared skills migration state — true today, delete when done. */
export const SKILLS_CLAUSE = 'shared skills in migration toward instruction programs';

/** The ratified direction (interview 2026-12-28, specs/bro-381-cli-groups.md). */
export const DIRECTION =
  'Direction: a limited facade core, an unbounded plugin marketplace, and instruction-program skills.';

/** The honest framing of the wedge — entry point, never identity. */
export const ENTRY = 'The review gate and debt ledger are the entry point, not the identity.';

/** The root description: what the repo-level plugin.json and the
 *  marketplace entries say about bro itself (no host qualifier). */
export function coreDescription(): string {
  return `${PUNCHLINE} ${IDENTITY}. ${ENTRY} ${DIRECTION}`;
}

/** A host adapter description: the same vision, one host-specific
 *  middle sentence naming what the adapter genuinely ships today. */
export function hostDescription(subject: string, shipsClause: string): string {
  return `${subject} for bro. ${PUNCHLINE} Ships today: ${shipsClause} ${DIRECTION}`;
}
