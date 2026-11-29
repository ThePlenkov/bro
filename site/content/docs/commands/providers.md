---

title: Providers
description: The named provider registry — model-plane connections that judge and fleet consume by name.
---

A provider is a named entry in the `providers` section of
[`bro.config.json`](/docs/configuration#providers) — `{ type,
…connection }`. Consumers pick **by name**; the name carries no
semantics. The `type` fixes the connection shape and which surfaces the
entry can serve. The `bro providers` command _(0.3.0)_ catalogs the
resolved set — until then providers are configured, and `bro doctor`
reports them (a misnamed
`apiKeyEnv`, an unset env var, a bad model).

```jsonc
{
  "providers": {
    // One API host, many models — each model declares its wire.
    "orcarouter": {
      "type": "api",
      "baseUrl": "https://api.orcarouter.ai",
      "apiKeyCommand": "secret-tool lookup service typesafe.ai",
      "models": {
        "typesafe/jev-1.13": "systemone",
        "acme/cheap-chat": "openai-compat",
        "acme/auto-x": null // inferred
      }
    },
    "kilo-cli": { "type": "acp", "command": "kilo --acp", "model": "typesafe/jev-1.13" },
    "local": {
      "type": "cli",
      "command": "provider-a -p --prompt-file {promptFile}",
      "model": "provider-a-1"
    }
  }
}
```

## Kinds and surfaces

| kind  | call ([judge](/docs/commands/judge))                     | spawn (fleet)                            |
| ----- | -------------------------------------------------------- | ---------------------------------------- |
| `api` | by model wire — `systemone` typed, `openai-compat` prose | —                                        |
| `acp` | typed on a `jev`-family model, else prose                | yes                                      |
| `cli` | prose — stdout parsed                                    | yes — the `loop.agent` template contract |
- An `api` entry is a host + auth + a **`models` allowlist** —
  `{ "<model-id>": "systemone" | "openai-compat" | { "wire": … } | null }`.
  `null`/absent infers the wire: `jev`-family ids → `systemone`,
  everything else → `openai-compat`. `model` pins the default; a
  `judge.model` or per-call override must name an allowed id — anything
  else is a config error listing the allowlist. Auth is `apiKeyEnv`
  (the env var _name_) or `apiKeyCommand` (a secret-store lookup —
  the key never sits in the config file).
- `cli.command` is a shell template: `{promptFile}` expands to the
  quoted prompt-file path (appended as the last arg when absent),
  `{model}` to the resolved effective model. stdout is the answer. A
  model override the template can't consume is a loud error, not a
  relabel — provenance never claims a model the worker didn't run.
- An `acp` entry's call grade is decided by the served model —
  `typesafe/jev-*` (or bare `jev-*`) is typed transport; anything else
  is prose and stamps `provider:<name>:prose` in `decidedBy`.
- An `acp` entry may also carry `mcpServers` — an opt-in list of MCP
  servers handed to fleet worker sessions at `session/new` (absent or
  `[]` keeps the worker tool-less). Stdio descriptors only —
  `{ "name", "command", "args", "env"? }` with `type` defaulting to
  `"stdio"`; HTTP/SSE transports are refused until the session
  negotiates the capability. Descriptors reach the worker as a 0600
  artifact (`BRO_MCP_FILE`), never argv, and `env` values never reach
  diagnostics — the file may carry credentials. The BRO read planes are
  one descriptor away: `{ "name": "bro", "command": "bro", "args":
  ["mcp"], "env": [] }` gives the worker the same board/fleet/tasks
  context an interactive agent gets (narrow with `mcp.planes`). The
  judge path stays tool-less.

## Consumer wiring

- **Judge** — `judge.provider: '<name>'` + `judge.model: '<allowed-id>'`
  (+ `judge.fallback: '<name>'`). The resolved model's wire picks the
  adapter. A prose-grade answer is never counted as a calibrated typed
  judgment — `decidedBy` says which.
- **Fleet** — `agents.<backend>.provider: '<name>'` or
  `fleet.profiles.<p>.provider` — the provider supplies what runs inside
  the backend's spawn; provenance rides `BRO_AGENT_PROVIDER` /
  `BRO_AGENT_MODEL` into the registry entry and `bro fleet` output.
- **Conductor** — `BRO_PROVIDER_BACKEND=<name>` in the
  `bro fleet serve` env mounts an `acp` entry behind `/v1/messages` —
  the hosted-session plane for interactive clients; see
  [serve](/docs/commands/status). It is session-grade by design: a
  client's internal/classifier models belong on a direct Messages-API
  endpoint — the `bro fleet serve` byte-proxy or the real upstream —
  never on this path.

The registry is the config-plane half of model transport — the
`/v1/*` listener that serves interactive clients is its own opt-in
plane; see [provider](/docs/commands/provider) for the boundary
contract (credential, retention, approval).

No defaults, no hardcoding: absent `providers` means provider behavior
is off — a consumer naming a missing entry errors rather than silently
vendoring a fallback.
---

## Add presets

`bro providers add <preset> [--name <name>] [--global] [--force]`
writes a provider entry for verified presets — `acp` entries (kilo, claude-code, claude-acp, codex, gemini-cli, goose, opencode, provider-a) and the `cli` preset `claude` (`claude -p --dangerously-skip-permissions --output-format stream-json --verbose < {promptFile}` — a fleet worker line; `claude-acp` rides the `claude-code-acp` adapter binary instead).
The default target is `bro.config.json` (project config); `--global` targets `$XDG_CONFIG_HOME/bro/config.json` (global operator config). Without `--global`, refuses if `bro.config.ts` shadows. With `--global`, refuses if `config.ts` shadows. Use `--force` to overwrite.

`bro providers test <name>`
smoke-tests the ACP connection for a configured provider.
