---

name: ask
description: "Use when asking read-only advisors for parallel answers with `bro ask` or writing a `kind = \"ask\"` plan. Select by role or name and read the attributed results."
---

# /ask (bro)

Use `bro ask` for a single question to trusted advisors. Advisors answer;
they do not perform actions or claim work.

```sh
bro ask --role search "Where is plan validation implemented?"
bro ask --agents docs,wiki "Which plan versions are supported?"
```

Choose at least one selector. With both selectors, only named advisors
with the requested role are asked. Check the configured names and roles
with `bro_askers_list` on MCP. `bro_askers_ask` accepts a prompt, selectors
and an optional `timeoutSec` (default and maximum 120).

## Separate questions

Use a plan for different prompts or repeated calls to one advisor:

```toml
kind = "ask"
version = 1

[[steps]]
id = "validation"
asker = "docs"
prompt = "How do I validate a plan without running it?"

[[steps]]
id = "versions"
asker = "docs"
prompt = "Which plan versions are supported?"
```

Check the file with `bro plan validate questions.toml`. Run it with
`bro ask --plan questions.toml` or `bro run questions.toml`. Do not
combine `--plan` with selectors or a prompt.

Read `asks` in declaration order. Each row includes the original `id`,
`asker` and either `answer` or `error`. To preserve order in JSON, keys
that are array indices or start with `~` get one extra `~` prefix.
On exit 1 with `ok: false`, keep successful answers and inspect the
failed steps before retrying.

## Bindings and privacy

- Use only operator-approved, read-only `ask.askers` bindings. A shell-free
  invocation does not restrict what a binary or server can do.
- CLI bindings read stdin by default; argv mode needs a standalone
  `{prompt}` argument. MCP tools must accept `{ prompt }`; use a wrapper
  for any other input schema.
- Keep credentials out of config, plans and prompts. Events record answer
  length and SHA-256 by default. `ask.events.fullAnswers` sends full answer
  text to event sinks; error diagnostics stay out of events.
