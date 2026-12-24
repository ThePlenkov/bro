# bro-r70pl — `bro goal set` swallows the verb into the condition

## Problem

`bro goal <positional…>` treats all positionals as the condition text —
there is no `set` subcommand. But `set` is the natural verb users reach
for (`bro goal set "…"`, observed in the wild via `bro work goal set`
during the trading-bot dogfooding run), and the word then becomes part
of the recorded condition forever: the goal reads `set <actual
condition>` in every status line, hook evaluation, and judge prompt.

## Decision

`set` is stripped as a no-op verb in non-verbatim mode: `bro goal set
x` records condition `x`. Bare `set` with nothing after it falls to the
status path like any empty condition. Verbatim mode (`--`) is untouched
— explicit literals never dispatch verbs (spec bro-5fg2h invariants
hold).

## Non-goals

- No new subcommand surface — `set` is tolerance, not a feature.
- No change to clear/pause/resume/status dispatch.
