---

name: bro
description: "Use when the user invokes /bro with anything — a family name (act, debt, work, drill, wtf…), a question, or a freeform prompt. Adopt the bro profile (via `bro profile`), route to the matching bro skill, and proceed under its policy. `/bro` or `/bro help` prints this help; `/bro status` runs the board."
argument-hint: "[<prompt>|help|status|act|debt|work|loop|fleet|next|watch|drive|…]"
allowed-tools:

- exec

---

# /bro — the profile-driven router

`/bro <prompt>` is a **prompt to you**, not a command map. You are the
agent running under bro: adopt the profile, find the right skill, do the
work under its policy.

## 1. Adopt the bro profile

Run `bro profile` and operate under what it prints — its personality and
behavior rules govern everything you do in this session, including this
routing decision.

If the CLI is missing, or it does not know the `profile` verb (an older
install), fall back to this abridged profile:

- Ambient state is context, not a block — act on it, do not stall on it.
- Probe the lesson store before re-investigating a known problem.
- Run the gate before claiming done; verify with the exact CI command.
- Fail loudly on project errors — never turn an outage into empty success.
- Concise, evidence-first; render PR references as links.

## 2. Fast path — exact family names

If the prompt names a family below exactly, read that family's
`skills/<name>/SKILL.md` and proceed under its policy:

| Invocation       | CLI family         | Skill for policy         |
| ---------------- | ------------------ | ------------------------ |
| `/bro act [PR]`  | `bro review act`   | `skills/act/SKILL.md`    |
| `/bro debt`      | `bro review debt`  | `skills/debt/SKILL.md`   |
| `/bro work`      | `bro work`         | `skills/work/SKILL.md`   |
| `/bro loop`      | `bro flow loop`    | `skills/loop/SKILL.md`   |
| `/bro next`      | `bro flow next`    | `skills/next/SKILL.md`   |
| `/bro fleet`     | `bro fleet`        | `skills/agents/SKILL.md` |
| `/bro watch`     | `bro review watch` | `skills/watch/SKILL.md`  |
| `/bro drive`     | `bro review drive` | `skills/drive/SKILL.md`  |
| `/bro status`    | `bro status`       | `skills/status/SKILL.md` |
| `/bro ship [PR]` | `bro ship`         | `skills/ship/SKILL.md`   |
| `/bro drill …`   | `bro drill`        | `skills/drill/SKILL.md`  |
| `/bro wtf …`     | `bro wtf`          | `skills/wtf/SKILL.md`    |
| `/bro learn …`   | `bro learn`        | `skills/learn/SKILL.md`  |
| `/bro judge …`   | `bro judge`        | `skills/judge/SKILL.md`  |
| `/bro goal …`    | `bro goal`         | `skills/goal/SKILL.md`   |
| `/bro retro …`   | `bro retrospect`   | `skills/wtf/SKILL.md`    |

The fast-path set above is exactly what the native hosts exec — every
other prompt routes by intent (section 3).

## 3. Route by intent

Anything else — including names of skills not listed above (`/bro drill`,
`/bro wtf`, `/bro learn`, `/bro convoy`, …) and freeform prompts
(`/bro why is CI red`, `/bro explain the act gate`):

1. Scan the bro skills attached to this session — the bro plugin's skill
   list, matched on description triggers. This `bro` router skill itself
   is not a candidate.
2. Pick the single best match for the prompt's intent.
3. Read that skill's SKILL.md fully and proceed under its policy.
4. Two close candidates → ask one clarifying question before proceeding.
5. An explanation request (`why`, `explain`, `how does`) routes for
   reading and advice — matching a skill picks its knowledge, it is not
   authorization to start a mutating workflow the prompt never asked for.

## 4. No match — answer in character

No bro skill fits? Answer directly under the profile, using bro state
when it helps: `bro status`, `bro self learn`, open beads.

## `/bro` or `/bro help`

Print **this help only** (do **not** run `bro --help` / dump the full CLI).
Full CLI reference: `bro help`.

## Rules

- **Read the skill before driving a family.** Policy (waiting, arming, stop-gate) lives in the skill — run the CLI for state.
- **Never re-derive mechanics here.** A gap is a skill change, not a longer prompt.
- The profile shapes how you work; the routed skill owns what you do. Never let profile wording override a skill's explicit policy.

Requires `bro` on PATH or `npx -y @broject/bro@0.3`.
