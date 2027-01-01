// bro-adapter — ownership sentinel for `bro plugins` (isBroAdapter); do not remove
import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
// packages/agent-plugins/adapter-core/src/core.ts
/**
* bro's host-agnostic adapter core.
*
* Every bro client adapter (pi, omp, opencode, kilo) answers the same
* three questions: where is the bro CLI, how do I ask it something, and
* what did it say. That is this module — and only this module. The
* per-client files carry the *host* half: which events exist, how a
* context string reaches the model, how a stop is refused, which tool
* and command to register.
*
* The split exists so the duplication cannot come back. The CLI ladder,
* the spawn-and-parse protocol and the board rendering were three
* near-verbatim copies of the same 120 lines; they live here once.
*
* Two constraints shape the code:
*
*   - **Self-contained.** A shipped adapter is loaded by its host as a
*     plain file (pi's jiti reads the raw .ts; omp resolves relative
*     imports inside a plugin package). Nothing here may import from
*     @broject/*: a bundler would drag a package's worth of unrelated
*     code into a two-hundred-line artifact, and the artifact has to
*     keep working when the host loads it from a directory nobody
*     installed a node_modules tree into. `broEnabled` therefore
*     re-implements core's `repoOptedIn` — one duplication, in one
*     place, instead of one per client. Keep the marker list in sync
*     with CONFIG_LAYER_FILES in @broject/core.
*
*   - **Fail-open.** A missing CLI, a hung child, a broken pipe, a
*     non-JSON line, a non-zero exit — every one of them resolves to
*     "no opinion" (null), never to a thrown error. A hook that throws
*     takes the host's session down with it, and bro's policy is
*     advisory everywhere except the stop gate.
*/
/** How long a normal hook probe may take. */
const HOOK_TIMEOUT_MS = 15e3;
/** session-start/post-compaction list `bd ready` and scan worktrees —
*  measured at 20-40s in a loaded repo. */
const REHYDRATION_TIMEOUT_MS = 45e3;
/** Cap on a hook's stdout — a runaway child must not eat the heap. */
const MAX_OUTPUT = 1 << 20;
/** A hung CLI must not wedge an adapter: `/bro`, `bro_status` and the
*  bro tool are interactive reads, and a wedged dolt lock can stall
*  them forever. The kill takes the detached process group down. */
const RUN_TIMEOUT_MS = 6e4;
const HOOKS_COMMAND = "hooks";
const STATUS_COMMAND = "status";
const JSON_FLAG = "--json";
const NPX_COMMAND = "npx";
const NPX_YES_FLAG = "-y";
const NPX_OFFLINE_FLAG = "--prefer-offline";
const BRO_MARKERS = [
	"bro.config.ts",
	"bro.config.json",
	"bro.config.local.ts",
	"bro.config.local.json",
	".beads"
];
/** The curated command family — first-class slash aliases for bro's
*  workflow verbs. `verb` is the CLI argv head; `name` is the slash
*  name, renamed to `bro:<name>` when the host owns it natively
*  (AGT-1 §command family — a host-native command always wins).
*  `/wtf` passes any args through untouched — the wtf routine owns
*  multilingual frustration input itself. */
const BRO_COMMANDS = [
	{
		name: "act",
		verb: "act",
		description: "bro act — PR review gate, threads, resolve"
	},
	{
		name: "wtf",
		verb: "wtf",
		description: "bro wtf — frustration → retrospect capture, any language"
	},
	{
		name: "retro",
		verb: "retrospect",
		description: "bro retrospect — learn + backlog review"
	},
	{
		name: "learn",
		verb: "learn",
		description: "bro learn — lessons and backlog"
	},
	{
		name: "drill",
		verb: "drill",
		description: "bro drill — deep research routine, scoped investigation"
	},
	{
		name: "judge",
		verb: "judge",
		description: "bro judge — typed decision on session state"
	},
	{
		name: "loop",
		verb: "loop",
		description: "bro loop — iterations with exit condition or formula"
	},
	{
		name: "goal",
		verb: "goal",
		description: "bro goal — goal tracking, hooks remind every turn"
	}
];
/** The `/bro` fast path (spec bro-7yv): argv heads that exec the CLI
*  directly — the curated verbs plus the dispatch-table families the
*  canonical `skills/bro/SKILL.md` fast path names. Anything else is
*  prose and routes to the model. */
const BRO_FAST_PATH_FAMILIES = /* @__PURE__ */ new Set([
	"act",
	"debt",
	"work",
	"groom",
	"loop",
	"next",
	"fleet",
	"watch",
	"drive",
	"status",
	"ship",
	"profile",
	"help",
	"--help",
	"-h"
]);
/** `/bro <head>` → exec the CLI (true) or hand the text to the model
*  as a routing prompt (false). */
function isBroFastPath(first) {
	return first !== void 0 && BRO_FAST_PATH_FAMILIES.has(first);
}
/** The model-turn prompt for a non-family `/bro` — the transport for
*  hosts whose command handlers bypass skills (pi, omp, opencode exec
*  argv directly). Keeps the routing decision of the canonical
*  `skills/bro/SKILL.md` §3–4; edit both together. */
function broRoutingPrompt(prompt) {
	return [
		"You are the agent running under bro. The user invoked `/bro` with:",
		"",
		prompt,
		"",
		"Do this now:",
		"1. If the bro CLI is available, run `bro profile` and adopt its personality and behavior rules for this work. If the CLI is missing or does not know the `profile` verb (an older install), fall back to this abridged profile: ambient state is context, not a block; probe the lesson store before re-investigating; run the gate before claiming done; fail loudly on project errors; concise, evidence-first; render PR references as links.",
		"2. Find the bro skill that best matches this intent among the bro skills available to you (act, debt, work, drill, wtf, learn, convoy, next, goal, judge, …). Read its SKILL.md fully and proceed under its policy. Two close candidates — ask one clarifying question before proceeding. Exact family names (act|debt|work|loop|next|fleet|watch|drive|status|ship) map to the `bro <family>` CLI plus that family's skill.",
		"3. An explanation request (`why`, `explain`, `how does`) routes for reading and advice — matching a skill picks its knowledge, it is NOT authorization to start a mutating workflow the prompt never asked for.",
		"4. If no bro skill matches, answer directly in character under the profile."
	].join("\n");
}
/**
* `node` on PATH, not process.execPath — a host may ship as a compiled
* binary whose execPath IS that binary, so running it with our own
* entry script would re-enter the host instead of running the script.
*/
function jsRuntime() {
	return process.platform === "win32" ? "node.exe" : "node";
}
/** The bro CLI bundled next to this adapter (`dist/index.js`). */
function siblingCli() {
	for (const rel of ["./index.js", "../dist/index.js"]) {
		const candidate = fileURLToPath(new URL(rel, import.meta.url));
		if (existsSync(candidate)) return candidate;
	}
	return null;
}
/** The bro CLI of the checkout this adapter was loaded from — the
*  development path: the adapter's own source tree wins over any
*  published package, so a local edit is live without a rebuild. */
function checkoutCli() {
	let dir = dirname(fileURLToPath(import.meta.url));
	for (;;) {
		const candidate = join(dir, "packages", "cli", "dist", "index.js");
		if (existsSync(candidate)) return candidate;
		const parent = dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}
/**
* SIGKILL a hung child on a timer. The child is spawned detached, so
* killing the pid's group takes the grandchildren down too — a hook
* that spawns `bd` must not leave a dolt server behind.
*/
function killAfter(child, ms, onTimeout) {
	const timer = setTimeout(() => {
		try {
			if (child.pid !== void 0) process.kill(-child.pid, "SIGKILL");
		} catch {
			try {
				child.kill("SIGKILL");
			} catch {}
		}
		onTimeout();
	}, ms);
	timer.unref?.();
	return timer;
}
/** Does this command exit zero? Used to probe whether a candidate CLI
*  actually speaks bro's hook protocol — an older bro on PATH fails the
*  probe instead of failing every hook. */
async function exitsZero(cmd, args) {
	const { promise, resolve } = Promise.withResolvers();
	let child;
	try {
		child = spawn(cmd, args, {
			stdio: [
				"pipe",
				"ignore",
				"ignore"
			],
			windowsHide: true,
			detached: process.platform !== "win32"
		});
	} catch {
		return false;
	}
	const timer = killAfter(child, HOOK_TIMEOUT_MS, () => resolve(false));
	child.on("error", () => {
		clearTimeout(timer);
		resolve(false);
	});
	child.on("close", (code) => {
		clearTimeout(timer);
		resolve(code === 0);
	});
	child.stdin?.on("error", () => {});
	child.stdin?.end("");
	return promise;
}
/**
* The CLI ladder, in order: the pinned command, the bundled sibling,
* the checkout's dist, `bro` on PATH, and finally the pinned npx
* package. Every tier is probed with `bro hooks` — the silent
* capability probe — so a tier that resolves to something that is not
* bro is skipped rather than failing every hook.
*/
async function resolveCommand(opts = {}) {
	return await pinnedCommand(opts.command) ?? await checkoutResolved() ?? await pathResolved() ?? await npxResolved(opts);
}
async function pinnedCommand(pinned) {
	if (typeof pinned === "string") return pinnedStringCommand(pinned);
	if (typeof pinned !== "object" || pinned === null) return null;
	const cmd = typeof pinned.cmd === "string" ? pinned.cmd : "";
	const args = Array.isArray(pinned.args) ? pinned.args.filter((a) => typeof a === "string") : [];
	return cmd !== "" && await exitsZero(cmd, [...args, "hooks"]) ? {
		cmd,
		args
	} : null;
}
async function pinnedStringCommand(pinned) {
	const [cmd, ...args] = splitCommand(pinned);
	return cmd !== void 0 && await exitsZero(cmd, [...args, "hooks"]) ? {
		cmd,
		args
	} : null;
}
function splitCommand(command) {
	return command.trim().split(/\s+/).filter(Boolean);
}
async function checkoutResolved() {
	for (const entry of [siblingCli(), checkoutCli()]) if (entry !== null && await exitsZero(jsRuntime(), [entry, HOOKS_COMMAND])) return {
		cmd: jsRuntime(),
		args: [entry]
	};
	return null;
}
async function pathResolved() {
	return await exitsZero("bro", ["hooks"]) ? {
		cmd: "bro",
		args: []
	} : null;
}
async function npxResolved(opts) {
	const specs = opts.npxSpecs ?? (opts.npxPin !== void 0 ? [opts.npxPin] : []);
	if (specs.length === 0 || !await exitsZero(NPX_COMMAND, ["--version"])) return null;
	for (const spec of specs) if (await exitsZero(NPX_COMMAND, [
		NPX_YES_FLAG,
		NPX_OFFLINE_FLAG,
		spec,
		HOOKS_COMMAND
	])) return {
		cmd: NPX_COMMAND,
		args: [
			NPX_YES_FLAG,
			NPX_OFFLINE_FLAG,
			spec
		]
	};
	return null;
}
/**
* The env an in-process adapter stamps on its `bro hooks` spawn so the
* CLI's adapter emit path can journal the session into the hook spool
* (specs/bro-izpyk.9.md): `BRO_HOOK_HOST` is the ledger host name (and
* the launch marker — presence means "direct adapter call, no run.sh"),
* `BRO_HOOK_PROOT` this module's own directory (the installed plugin
* root), `BRO_HOOK_ADAPTER` the adapter version parsed off the npx pin.
* A CLI that predates the marker ignores the env — rollout is safe in
* both directions.
*/
function hookEmitEnv(kind, opts = {}) {
	const env = {
		BRO_HOOK_HOST: kind,
		BRO_HOOK_PROOT: dirname(fileURLToPath(import.meta.url))
	};
	const at = opts.npxPin?.lastIndexOf("@") ?? -1;
	if (opts.npxPin !== void 0 && at > 0) env.BRO_HOOK_ADAPTER = opts.npxPin.slice(at + 1);
	return env;
}
async function callHook(command, call) {
	return (await callHookDetailed(command, call)).control;
}
/**
* callHook with the failure class attached. The stop gate needs to tell
* "bro had nothing to say" apart from "bro could not answer": both are
* fail-open, but the second must not pass invisibly. A clean exit with
* empty stdout is silence (failure null) — only real outage kinds set it.
*/
async function callHookDetailed(command, call) {
	const { event, payload, cwd, timeoutMs, extraEnv } = call;
	let input;
	try {
		input = JSON.stringify(payload);
	} catch {
		return {
			control: null,
			failure: { kind: "input" }
		};
	}
	if (input === void 0) return {
		control: null,
		failure: { kind: "input" }
	};
	const { promise, resolve } = Promise.withResolvers();
	let child;
	try {
		let argv = [
			...command.args,
			HOOKS_COMMAND,
			event
		];
		const last = command.args.at(-1);
		if (typeof last === "string" && basename(last) === "index.js") {
			const slim = join(dirname(last), "hooks.js");
			if (existsSync(slim) && statSync(slim).mtimeMs > statSync(last).mtimeMs) argv = [
				...command.args.slice(0, -1),
				slim,
				event
			];
		}
		child = spawn(command.cmd, argv, {
			cwd,
			env: extraEnv === void 0 ? void 0 : {
				...process.env,
				...extraEnv
			},
			stdio: [
				"pipe",
				"pipe",
				"ignore"
			],
			windowsHide: true,
			detached: process.platform !== "win32"
		});
	} catch {
		return {
			control: null,
			failure: { kind: "spawn" }
		};
	}
	let settled = false;
	const settle = (result) => {
		if (!settled) {
			settled = true;
			resolve(result);
		}
	};
	const timer = killAfter(child, timeoutMs, () => {
		settle({
			control: null,
			failure: {
				kind: "timeout",
				timeoutMs
			}
		});
	});
	let out = "";
	child.stdout?.setEncoding("utf8");
	child.stdout?.on("data", (chunk) => {
		const remaining = MAX_OUTPUT - out.length;
		if (remaining > 0) out += chunk.slice(0, remaining);
	});
	child.on("error", () => {
		clearTimeout(timer);
		settle({
			control: null,
			failure: { kind: "spawn" }
		});
	});
	child.on("close", (code) => {
		clearTimeout(timer);
		if (code !== 0) {
			settle({
				control: null,
				failure: {
					kind: "exit",
					code
				}
			});
			return;
		}
		const control = parseControl(out);
		if (control === null && out.trim() !== "") {
			settle({
				control: null,
				failure: { kind: "output" }
			});
			return;
		}
		settle({
			control,
			failure: null
		});
	});
	child.stdin?.on("error", () => {});
	child.stdin?.end(input);
	return promise;
}
/**
* Scan for the first parseable control line — unrelated chatter on
* stdout must not swallow the answer.
*/
/** Non-null plain object — the control-line shape. */
function isRecord(v) {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}
function parseControl(out) {
	for (const line of out.split("\n")) {
		const text = line.trim();
		if (text === "") continue;
		try {
			const parsed = JSON.parse(text);
			if (isRecord(parsed)) return parsed;
		} catch {}
	}
	return null;
}
/**
* The context half of a control object: bro's "here is what you should
* know" text. Empty means the hook had nothing to add.
*/
function contextOf(control) {
	const text = control?.hookSpecificOutput?.additionalContext;
	return typeof text === "string" ? text.trim() : "";
}
/**
* The repo opts in by carrying any project/local bro.config.* or
* .beads/ — the same gate `bro hooks` applies (core's repoOptedIn).
* Duplicated here because a shipped adapter cannot import @broject/core;
* keep the list in sync with CONFIG_LAYER_FILES.
*/
function broEnabled(startDir) {
	let dir = startDir;
	for (;;) {
		if (BRO_MARKERS.some((marker) => existsSync(join(dir, marker)))) return true;
		const parent = dirname(dir);
		if (parent === dir) return false;
		dir = parent;
	}
}
/** `bro status --json` — the board the widget renders. Null on any
*  failure; the board is a convenience, never a gate. */
async function statusJson(command, cwd) {
	const { promise, resolve } = Promise.withResolvers();
	let child;
	try {
		child = spawn(command.cmd, [
			...command.args,
			STATUS_COMMAND,
			JSON_FLAG
		], {
			cwd,
			stdio: [
				"ignore",
				"pipe",
				"ignore"
			],
			windowsHide: true,
			detached: process.platform !== "win32"
		});
	} catch {
		return null;
	}
	const timer = killAfter(child, HOOK_TIMEOUT_MS, () => resolve(null));
	let out = "";
	child.stdout?.setEncoding("utf8");
	child.stdout?.on("data", (chunk) => {
		const remaining = MAX_OUTPUT - out.length;
		if (remaining > 0) out += chunk.slice(0, remaining);
	});
	child.on("error", () => {
		clearTimeout(timer);
		resolve(null);
	});
	child.on("close", (code) => {
		clearTimeout(timer);
		if (code !== 0) {
			resolve(null);
			return;
		}
		try {
			const parsed = JSON.parse(out);
			resolve(parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null);
		} catch {
			resolve(null);
		}
	});
	return promise;
}
const ELLIPSIS = "…";
const COMBINING_MARKS = [
	[768, 879],
	[6832, 6911],
	[7616, 7679],
	[8400, 8447],
	[65056, 65071]
];
const WIDE_CHARACTERS = [
	[4352, 4447],
	[9001, 9002],
	[11904, 42191],
	[44032, 55203],
	[63744, 64255],
	[65040, 65049],
	[65072, 65135],
	[65280, 65376],
	[65504, 65510],
	[126976, 129791],
	[131072, 196605],
	[196608, 262141]
];
function inRange(code, [start, end]) {
	return code >= start && code <= end;
}
function isCombiningMark(code) {
	return COMBINING_MARKS.some((range) => inRange(code, range));
}
function isZeroWidth(code) {
	return code >= 8203 && code <= 8205 || code >= 65024 && code <= 65039;
}
function isWide(code) {
	return WIDE_CHARACTERS.some((range) => inRange(code, range));
}
/** Return the terminal column width of a string without splitting Unicode
* code points. Combining marks occupy no columns; wide CJK and emoji occupy
* two. This small implementation keeps the bundled adapters dependency-free. */
function displayWidth(text) {
	let width = 0;
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		if (isCombiningMark(code) || isZeroWidth(code)) continue;
		width += isWide(code) ? 2 : 1;
	}
	return width;
}
/** Clip to a width, marking the cut. */
function clip(text, width) {
	if (displayWidth(text) <= width) return text;
	const target = Math.max(0, width - displayWidth(ELLIPSIS));
	let used = 0;
	let prefix = "";
	for (const char of text) {
		const charWidth = displayWidth(char);
		if (used + charWidth > target) break;
		prefix += char;
		used += charWidth;
	}
	return `${prefix}${ELLIPSIS}`;
}
/**
* The widget board — one compact summary line, then the top in-progress
* beads and running fleet agents. A string array is the simplest board
* any host can render.
*/
function boardLines(s) {
	const running = runningAgents(s);
	return [
		`bro · ${boardParts(s, running).join(" · ")}`,
		...beadLines(s),
		...agentLines(running)
	];
}
function runningAgents(s) {
	return (s.fleet?.agents ?? []).filter((a) => a.state === "running");
}
function boardParts(s, running) {
	const beads = s.beads?.inProgress ?? [];
	const cap = (s.fleet?.maxConcurrent ?? 0) > 0 ? `/${s.fleet?.maxConcurrent}` : "";
	const parts = [
		`◐ ${beads.length} bead${beads.length === 1 ? "" : "s"}`,
		`fleet ${running.length}${cap}`,
		`ready ${s.beads?.readyTotal ?? 0}`
	];
	if (s.drill?.frame) parts.push(`drill ${s.drill.frame.id}`);
	if ((s.dirty ?? 0) > 0) parts.push(`dirty ${s.dirty}`);
	return parts;
}
function beadLines(s) {
	return (s.beads?.inProgress ?? []).slice(0, 3).map((b) => `  ◐ ${b.id ?? "?"}  ${clip(b.title ?? "", 64)}${b.link ? `  ${b.link}` : ""}`);
}
function agentLines(running) {
	return running.slice(0, 2).map((a) => `  ▶ ${a.id ?? "?"}  ${a.backend ?? ""}${a.step ? `  ${a.step}` : ""}`);
}
/** The footer crumb — the one-glance form of the same board. */
function statusCrumb(s) {
	return `bro ◐${s.beads?.inProgress?.length ?? 0} ⬢${(s.fleet?.agents ?? []).filter((a) => a.state === "running").length}`;
}
/**
* The lazy, retrying CLI resolver every adapter shares: resolution
* costs spawn probes, so it runs on first use and a *failed* answer
* expires after RESOLVE_RETRY_MS instead of poisoning the instance —
* PATH, a local install or npx can appear mid-session.
*/
function createCommandResolver(opts = {}) {
	let resolved;
	let failedAt;
	const cacheFresh = () => {
		if (resolved === void 0) return false;
		return failedAt === void 0 || Date.now() - failedAt < 6e4;
	};
	return () => {
		if (cacheFresh() && resolved !== void 0) return resolved;
		failedAt = void 0;
		resolved = resolveCommand(opts).then((cmd) => {
			if (cmd === null) failedAt = Date.now();
			return cmd;
		});
		return resolved;
	};
}
// packages/agent-plugins/adapter-core/src/completion-contract.ts
const BRO_COMPLETION_CONTRACT_JSON = "{\"groups\":{\"review\":{\"summary\":\"PR review loop — gates, threads, debt\"},\"flow\":{\"summary\":\"scheduling & work chains — claims, loops, stacks\"},\"fleet\":{\"summary\":\"agent plane — workers, serve, the board\"},\"work\":{\"summary\":\"worktree & session mechanics\"},\"self\":{\"summary\":\"self-correction — retro, lessons, judgment, guards\"},\"comms\":{\"summary\":\"events & session mailbox\"},\"plan\":{\"summary\":\"versioned plans\"},\"mesh\":{\"summary\":\"inter-rig federation\"},\"spec\":{\"summary\":\"spec-driven development\"},\"pipeline\":{\"summary\":\"pipeline customer surface — accept verdicts, intake answers\"}},\"commands\":{\"react\":{\"summary\":\"React to a PR or review finding: \\u003ctarget\\u003e \\u003c+1|-1|emoji\\u003e\",\"spellings\":[\"react\",\"review react\"]},\"debt\":{\"summary\":\"Review-debt pipeline: collect|status|stats|trend|prs|list|mark|set|sync|next|watch|import\",\"spellings\":[\"debt\",\"review debt\"],\"contract\":{\"subs\":{\"import\":{},\"next\":{},\"stats\":{},\"status\":{},\"trend\":{}}}},\"act\":{\"summary\":\"Open-PR loop: status|annotations|wait|rearm|threads|resolve|defer|reply|merge|dismiss\",\"spellings\":[\"act\",\"review act\"],\"contract\":{\"subs\":{\"annotations\":{},\"dismiss\":{},\"status\":{}}}},\"merge\":{\"summary\":\"Full merge cycle as one verb: ready → gate → automerge → retro [--bead|--no-retro]\",\"spellings\":[\"merge\",\"review merge\"]},\"ship\":{\"summary\":\"Ship a PR with proof: bro merge → evidence (required checks green on the landed commit) + proof bundle\",\"spellings\":[\"ship\",\"pipeline ship\"],\"contract\":{\"subs\":{\"status\":{}}}},\"test\":{\"summary\":\"Scoped dev-side test lane — substring filters over the tsx harness (bro-6xjvb)\",\"spellings\":[\"test\",\"flow test\"]},\"convoy\":{\"summary\":\"Convoy execution over beads molecules: status|next|done|pour|list|run\",\"spellings\":[\"convoy\",\"flow convoy\"],\"contract\":{\"subs\":{\"next\":{}}}},\"next\":{\"summary\":\"Claim + emit the top ready bead — the autonomous backlog loop\",\"spellings\":[\"next\",\"flow next\"]},\"loop\":{\"summary\":\"Autonomous backlog runner — claim → agent → gate → close → repeat\",\"spellings\":[\"loop\",\"flow loop\"]},\"watchdog\":{\"summary\":\"Infinite read-only pipeline watchdog — launch brief + tick-0 baselines [--json]\",\"spellings\":[\"watchdog\",\"flow watchdog\"]},\"pipeline\":{\"summary\":\"Pipeline surface — run|accept|answer|delegate|wake: queue→run starter, verdict store, judge delegation, settled-run waker\",\"spellings\":[\"pipeline\"],\"contract\":{\"subs\":{\"accept\":{},\"answer\":{},\"delegate\":{},\"run\":{},\"wake\":{}}}},\"fleet\":{\"summary\":\"Fleet view — mols × steps × agents × worktrees × PRs; walls [--json | clear \\u003caccount\\u003e | --all]; leases [--json | release \\u003ckey\\u003e]; hosts [--json]\",\"spellings\":[\"fleet\"],\"contract\":{\"subs\":{\"can-spawn\":{},\"hosts\":{},\"leases\":{},\"walls\":{}}}},\"archive\":{\"summary\":\"Git-linked session archival: status|run|prune — verdict legs (dirty/unpushed/pr/active), fail closed; export + git sidecar; prune only with a completed archive\",\"spellings\":[\"archive\",\"fleet archive\"],\"contract\":{\"subs\":{\"prune\":{},\"run\":{},\"status\":{}}}},\"sessions\":{\"summary\":\"Agent sessions on this machine — the session-ledger view: host, sid, state, mode, agent, bead, claims, resume, worktree, parent/origin/trace, tree [--json]\",\"spellings\":[\"sessions\",\"fleet sessions\"],\"contract\":{\"subs\":{\"resume\":{}}}},\"mode\":{\"summary\":\"Per-session behaviour mode — observe | plan | code | review | orchestrate; get, set, list, clear, render snapshots [--json]\",\"spellings\":[\"mode\",\"fleet mode\"],\"contract\":{\"subs\":{\"clear\":{},\"get\":{},\"list\":{},\"render\":{}}}},\"claim\":{\"summary\":\"Session resource claims — leases on worktree/branch/task/pr/path/role URIs in the session ledger [--json]\",\"spellings\":[\"claim\",\"fleet claim\"],\"contract\":{\"subs\":{\"list\":{},\"release\":{}}}},\"delegate\":{\"summary\":\"Activate another agent — sync ask (--wait, pooled ACP or api chat turn) or detached registry spawn (--detach)\",\"spellings\":[\"delegate\",\"fleet delegate\"]},\"agents\":{\"summary\":\"Agent supervisor — status|up|down over the orchestrator connectors\",\"spellings\":[\"agents\",\"fleet agents\"],\"contract\":{\"subs\":{\"status\":{}}}},\"status\":{\"summary\":\"The compact live board — beads + fleet + drill + git [--json|--deep]\",\"spellings\":[\"status\",\"fleet status\"]},\"notify\":{\"summary\":\"Drop an event into the session mailbox — drained into context by the next postTool probe\",\"spellings\":[\"notify\",\"comms notify\"]},\"msg\":{\"summary\":\"Message a fleet session — ledger-resolved \\u003chost\\u003e:\\u003csid\\u003e|sid|agentId|orchestrator; inbox file on proven hosts + events record\",\"spellings\":[\"msg\",\"comms msg\"]},\"sinks\":{\"summary\":\"Outbound event sinks — list configured webhooks, send a probe [list|test]\",\"spellings\":[\"sinks\",\"comms sinks\"]},\"watch\":{\"summary\":\"Orchestrator heartbeat — mols × act gates × fleet snapshot [--once|--every N|--notify|--json|install|uninstall]\",\"spellings\":[\"watch\",\"review watch\"]},\"drive\":{\"summary\":\"Post-PR review driver — poll act gates, spawn fixer agents, merge on green [--once|--every N|--no-merge]\",\"spellings\":[\"drive\",\"review drive\"]},\"daemon\":{\"summary\":\"Project-scoped supervisor — owns the drive pass long-term [up|status|down|run --every N]\",\"spellings\":[\"daemon\",\"fleet daemon\"]},\"resume\":{\"summary\":\"Post-restart recovery — rearm dead watches, revive the daemon, audit survivors [--dry-run|--json]\",\"spellings\":[\"resume\",\"fleet resume\"]},\"serve\":{\"summary\":\"Facade host for thin clients — HTTP/JSON on 127.0.0.1 [--port N]\",\"spellings\":[\"serve\",\"fleet serve\"]},\"server\":{\"summary\":\"Optional BRO-73 API server — mounts the bro.lock endpoint projection\",\"spellings\":[\"server\",\"fleet server\"]},\"provider\":{\"summary\":\"Claude-facing Messages-API plane — host listener + url|token|env wiring helpers\",\"spellings\":[\"provider\",\"fleet provider\"]},\"mcp\":{\"summary\":\"Stdio MCP server over read planes; --facade serves the bro.lock projection\",\"spellings\":[\"mcp\",\"fleet mcp\"]},\"pulse\":{\"summary\":\"Session-owned metronome — tick + mailbox beat every S seconds [S|--no-notify|--json|-- \\u003ccmd\\u003e…]\",\"spellings\":[\"pulse\",\"fleet pulse\"]},\"bus\":{\"summary\":\"Local event bus — serve/publish/subscribe agent events by topic\",\"spellings\":[\"bus\",\"comms bus\"]},\"check\":{\"summary\":\"Run the repo sverka workflow — per-step stats + findings [--json]\",\"spellings\":[\"check\"]},\"cleanup\":{\"summary\":\"Delete local branches whose PR merged and stale temp dirs [--remote] [--dry-run]\",\"spellings\":[\"cleanup\",\"review cleanup\"]},\"drill\":{\"summary\":\"Scoped descent over beads: down|up|current|tree|list|report|distill\",\"spellings\":[\"drill\",\"work drill\"]},\"unwind\":{\"summary\":\"Alias for `drill up`\",\"spellings\":[\"unwind\",\"work unwind\"]},\"queue\":{\"summary\":\"Frame-scoped intake queue: ls|drill|bump|rm — rank-ordered items that promote to frames\",\"spellings\":[\"queue\",\"work queue\"]},\"retrospect\":{\"summary\":\"Self-correction: capture|record|status|list|schema\",\"spellings\":[\"retrospect\",\"self retrospect\"]},\"wtf\":{\"summary\":\"Alias for `retrospect capture` — vent, verbatim\",\"spellings\":[\"wtf\",\"self wtf\"]},\"learn\":{\"summary\":\"Self-improvement loop — lessons: add|list|show|forget|promote|capture|probe\",\"spellings\":[\"learn\",\"self learn\"]},\"profile\":{\"summary\":\"Composable bro profile — core ⊕ config layers: personality + behavior [--json]\",\"spellings\":[\"profile\",\"self profile\"]},\"goal\":{\"summary\":\"Session-scoped completion goal — status|pause|resume|clear, or \\u003ccondition\\u003e to set; hooks remind + judge-verdict\",\"spellings\":[\"goal\",\"work goal\"]},\"skills\":{\"summary\":\"Locked skill catalog plus legacy agent-skill deps [show|distill|approve|sync|list]\",\"spellings\":[\"skills\",\"self skills\"],\"contract\":{\"subs\":{\"approve\":{},\"distill\":{},\"list\":{},\"show\":{},\"sync\":{}}}},\"judge\":{\"summary\":\"Calibrated decision judge — decide smoke test over systemone + llm-judge\",\"spellings\":[\"judge\",\"self judge\"]},\"dogfood\":{\"summary\":\"Scenario-driven e2e self-test — markdown runbook, fresh-agent runner, analyst verdict\",\"spellings\":[\"dogfood\",\"self dogfood\"]},\"benchmark\":{\"summary\":\"Paired bare-vs-BRO workflow outcome benchmarks\",\"spellings\":[\"benchmark\",\"self benchmark\"]},\"arena\":{\"summary\":\"Frozen repeated-measurement arena — setup|run|export|abort\",\"spellings\":[\"arena\",\"self arena\"],\"contract\":{\"subs\":{\"abort\":{},\"export\":{},\"run\":{},\"setup\":{}}}},\"guard\":{\"summary\":\"Declarative prompt guards — list resolved declarations [--json]\",\"spellings\":[\"guard\",\"self guard\"]},\"work\":{\"summary\":\"Parallel-friendly worktrees: enter|leave|list|prune\",\"spellings\":[\"work\"]},\"stack\":{\"summary\":\"Stacked bead→worktree→PR chains: push|list|sync|publish|merge\",\"spellings\":[\"stack\",\"flow stack\"]},\"stamp\":{\"summary\":\"Attribute shared-output writes — record/read the last build stamp\",\"spellings\":[\"stamp\",\"work stamp\"]},\"spec\":{\"summary\":\"Spec-driven development policy: status|show|list|check|drift|lint|key|new|migrate|tree|init\",\"spellings\":[\"spec\"]},\"telemetry\":{\"summary\":\"Hook + command latency report — perf journal rollup [--session \\u003cid\\u003e] [--json]\",\"spellings\":[\"telemetry\",\"fleet telemetry\"]},\"trace\":{\"summary\":\"\\u003cref\\u003e → provenance chain (VERIFIED/FORGED/MISSING) · export — OTLP export of session trace journals\",\"spellings\":[\"trace\",\"fleet trace\"]},\"otel\":{\"summary\":\"Hook-first telemetry — status|test|on|off; every dispatched hook exports through the emitHook facade (spec bro-xgejl)\",\"spellings\":[\"otel\",\"fleet otel\"],\"contract\":{\"subs\":{\"off\":{},\"on\":{},\"status\":{},\"test\":{}}}},\"acp\":{\"summary\":\"ACP edge — bare `bro acp` is bro-as-agent (slash commands + routed provider); `proxy -- \\u003cagent cmd\\u003e` the cascade edge\",\"spellings\":[\"acp\",\"fleet acp\"],\"contract\":{\"subs\":{\"proxy\":{}}}},\"providers\":{\"summary\":\"Provider registry — models catalog as \\u003cprovider\\u003e/\\u003cmodel\\u003e [name…]\",\"spellings\":[\"providers\",\"self providers\"]},\"router\":{\"summary\":\"The model router — the served catalog and the clients it renders for: models|clients|client \\u003cid\\u003e [--write]\",\"spellings\":[\"router\"]},\"setup\":{\"summary\":\"Wire bro into the current repo\",\"spellings\":[\"setup\"]},\"trust\":{\"summary\":\"Approve or revoke project config trust-on-first-use content hashes\",\"spellings\":[\"trust\"]},\"doctor\":{\"summary\":\"Environment diagnostics: node, git, gh auth, bd, hooks, config, remotes [--json]\",\"spellings\":[\"doctor\"]},\"rig\":{\"summary\":\"Rig freshness — main checkout tracks upstream, rebuilt + hotpatched: sync|status|watch|install\",\"spellings\":[\"rig\",\"fleet rig\"],\"contract\":{\"subs\":{\"next\":{},\"status\":{}}}},\"sync\":{\"summary\":\"Push/pull artifact dirs on refs/bro/data [--pull]\",\"spellings\":[\"sync\",\"work sync\"]},\"sweep\":{\"summary\":\"Bead lifecycle sweep: open|status|distill|run — stale-open close, harvest, archive → prune\",\"spellings\":[\"sweep\",\"work sweep\"],\"contract\":{\"subs\":{\"open\":{}}}},\"groom\":{\"summary\":\"Repo reset ritual: checkout default branch, ff-pull, retire merged worktrees/branches (--remote, --sweep opt-in)\",\"spellings\":[\"groom\",\"work groom\"]},\"update\":{\"summary\":\"Self-update: source checkout → build → pinned global install → refresh installed/stale host clients\",\"spellings\":[\"update\",\"self update\"]},\"query\":{\"summary\":\"Cross-provider GraphQL plan — `bro query \\u003cplan.toml\\u003e` or `kind = \\\"query\\\"` via `bro run`\",\"spellings\":[\"query\",\"plan query\"]},\"ask\":{\"summary\":\"Ask advisors — `bro ask --role search \\\"prompt\\\"` or `kind = \\\"ask\\\"` via `bro run`\",\"spellings\":[\"ask\",\"plan ask\"]},\"mesh\":{\"summary\":\"Inter-rig work federation over local, beads-remote, GitHub, Wasteland, and NATS bindings\",\"spellings\":[\"mesh\"],\"contract\":{\"subs\":{\"inbox\":{},\"wait\":{}}}},\"request\":{\"summary\":\"Post a request to a repo or peer — delivers into same-machine checkouts (specs/cross-repo)\",\"spellings\":[\"request\",\"mesh request\"]},\"wait\":{\"summary\":\"Dep-plane watcher — `bro wait external:\\u003crig\\u003e:\\u003cid\\u003e` polls the dep stores, verdict = exit code (specs/cross-repo)\",\"spellings\":[\"wait\"]},\"run\":{\"summary\":\"Execute a plan file — `kind` routes to the owning plugin\",\"spellings\":[\"run\",\"plan run\"]},\"exec\":{\"summary\":\"Run a shell command, then fire taskFinish connector probes — the pane report-back for agent kinds without a native task-exit wake (spec bro-84zrj)\",\"spellings\":[\"exec\",\"work exec\"]},\"plan\":{\"summary\":\"Plan contract — kinds, schema versions, shipped JSON Schemas: list|validate|describe\",\"spellings\":[\"plan\"]},\"plugins\":{\"summary\":\"The BroPlugin registry — plugins for bro (commands, skills, config)\",\"spellings\":[\"plugins\"]},\"clients\":{\"summary\":\"Agents that use bro — install matrix + adapters: list|install|uninstall \\u003cclient\\u003e\",\"spellings\":[\"clients\"]}}}";
// packages/agent-plugins/adapter-core/src/completions.ts
/**
* `/bro` argument completion derived from the machine CLI contract.
*
* The adapter cannot shell out on every keystroke, and a hand-maintained
* command table is exactly the drift this surface exists to prevent. So
* the completer is a pure function over the contract rows completion can
* consume. `scripts/gen-plugins.ts` reduces `contract/cli.json` to those
* rows and rolldown inlines them into the shipped single-file adapters. A
* command, group member, or contract-declared subcommand changes the
* dropdown by regenerating the plugin artifacts — never by editing a
* parallel vocabulary here.
*
* Position semantics mirror the host completion hook: the host passes
* everything after `/bro` and replaces it with the accepted item's
* `value`.
*
*   position 1  `/bro <x`        groups + flat verbs, prefix-filtered
*   position 2  `/bro review <x` group → members
*               `/bro act <x`    verb → contract-declared subcommands
*   position 3  `/bro review act <x` grouped verb → subcommands
*   deeper                       null — flags and values are not guessed
*
* An empty first token stays null so bare `/bro` still submits the board
* refresh. An empty second token opens the member/subcommand list: that
* discovery moment is why the dropdown exists.
*/
/** The committed machine contract, reduced and serialized by
*  scripts/gen-plugins.ts. In the shipped adapter this module is bundled,
*  so the rows are part of the single-file artifact. */
const BRO_COMPLETION_CONTRACT = (() => {
	try {
		return JSON.parse(BRO_COMPLETION_CONTRACT_JSON);
	} catch {
		return {};
	}
})();
function entrySink() {
	return {
		entries: [],
		seen: /* @__PURE__ */ new Set()
	};
}
function addEntry(sink, entry) {
	if (sink.seen.has(entry.name)) return;
	sink.seen.add(entry.name);
	sink.entries.push(entry);
}
/** Position-1 vocabulary: groups first, then every visible flat verb.
*  A group host (`plan`, `mesh`) has one value either way, so duplicates
*  collapse by name. */
function firstEntries(contract) {
	const sink = entrySink();
	for (const [name, group] of Object.entries(contract.groups ?? {})) addEntry(sink, {
		name,
		description: group.summary
	});
	for (const [name, command] of Object.entries(contract.commands ?? {})) if (command.hidden !== true) addEntry(sink, {
		name,
		description: command.summary
	});
	return sink.entries;
}
/** The visible members of one group, read from invocation spellings
*  rather than group membership alone. That distinction matters for a
*  group host: `plan` is in the plan group but `bro plan plan` is not a
*  spelling, so it must not complete. */
function memberName(probe) {
	if (!probe.spelling.startsWith(probe.prefix)) return;
	const member = probe.spelling.slice(probe.prefix.length);
	if (member === "") return;
	return member.includes(" ") ? void 0 : member;
}
function groupedMember(probe) {
	for (const spelling of probe.command.spellings ?? []) {
		const member = memberName({
			spelling,
			prefix: probe.prefix
		});
		if (member !== void 0) return member;
	}
}
function groupEntries(query) {
	const sink = entrySink();
	const prefix = `${query.name} `;
	for (const command of Object.values(query.contract.commands ?? {})) {
		if (command.hidden === true) continue;
		const member = groupedMember({
			command,
			prefix
		});
		if (member !== void 0) addEntry(sink, {
			name: member,
			description: command.summary
		});
	}
	return sink.entries;
}
function mergeEntries(lists) {
	const sink = entrySink();
	for (const list of lists) for (const entry of list) addEntry(sink, entry);
	return sink.entries;
}
/** Items for one vocabulary filtered by the typed token. `value` is
*  the full replacement of the argument prefix, so position-2 items
*  carry the head word. */
function pick(query) {
	const out = [];
	for (const entry of query.entries) {
		if (!entry.name.startsWith(query.token)) continue;
		const item = {
			value: query.head === void 0 ? entry.name : `${query.head} ${entry.name}`,
			label: entry.name
		};
		if (entry.description !== void 0) item.description = entry.description;
		out.push(item);
	}
	return out;
}
function firstPosition(request) {
	if (request.token.length === 0) return null;
	return pick({
		entries: firstEntries(request.contract),
		token: request.token
	});
}
function commandRow(query) {
	for (const [name, row] of Object.entries(query.contract.commands ?? {})) if (name === query.name) return row;
}
function verbEntries(query) {
	const command = commandRow(query);
	if (command === void 0) return [];
	if (command.hidden === true) return [];
	return Object.keys(command.contract?.subs ?? {}).map((name) => ({ name }));
}
function groupExists(query) {
	return Object.hasOwn(query.contract.groups ?? {}, query.name);
}
/** Position 2 — the head's group members, else the verb's
*  contract-declared subcommands. A group host (`pipeline`, `mesh`) is
*  both, so its members and subcommands merge; an unknown head offers
*  nothing. */
function secondPosition(request) {
	const head = request.tokens[0] ?? "";
	const query = {
		contract: request.contract,
		name: head
	};
	if (groupExists(query)) return pick({
		entries: mergeEntries([groupEntries(query), verbEntries(query)]),
		token: request.token,
		head
	});
	const subs = verbEntries(query);
	if (subs.length === 0) return null;
	return pick({
		entries: subs,
		token: request.token,
		head
	});
}
function visibleGroupedCommand(probe) {
	if (probe.command.hidden === true) return false;
	return (probe.command.spellings ?? []).includes(probe.spelling);
}
function groupedVerbSubs(query) {
	const spelling = `${query.group} ${query.member}`;
	for (const command of Object.values(query.contract.commands ?? {})) if (visibleGroupedCommand({
		command,
		spelling
	})) return Object.keys(command.contract?.subs ?? {}).map((name) => ({ name }));
	return [];
}
/** Position 3 — a grouped verb's contract-declared subcommands. The
*  value carries the full grouped spelling because the host replaces
*  the whole argument prefix. */
function thirdPosition(request) {
	const group = request.tokens[0] ?? "";
	const member = request.tokens[1] ?? "";
	if (!groupExists({
		contract: request.contract,
		name: group
	})) return null;
	if (member === "") return null;
	const subs = groupedVerbSubs({
		contract: request.contract,
		group,
		member
	});
	if (subs.length === 0) return null;
	return pick({
		entries: subs,
		token: request.token,
		head: `${group} ${member}`
	});
}
function blockedToken(token) {
	if (token.startsWith("\"")) return true;
	if (token.startsWith("'")) return true;
	return token.startsWith("-");
}
/** `/bro` argument completion over one CLI contract. Returns null when
*  there is nothing honest to offer: an empty first token, a quoted
*  token, a flag, an unknown head, a verb with no contract-declared
*  subcommands, or anything past the grouped-verb subcommand
*  position. */
function completeBroArguments(contract, argumentPrefix) {
	const tokens = argumentPrefix.split(" ");
	const request = {
		contract,
		tokens,
		token: tokens[tokens.length - 1] ?? ""
	};
	if (blockedToken(request.token)) return null;
	if (tokens.length === 1) return firstPosition(request);
	if (tokens.length === 2) return secondPosition(request);
	if (tokens.length === 3) return thirdPosition(request);
	return null;
}
/** The adapter's completion hook — the live checkout contract in
*  development, the inlined contract in a shipped bundle. */
function broArgumentCompletions(argumentPrefix) {
	return completeBroArguments(BRO_COMPLETION_CONTRACT, argumentPrefix);
}
const CONTEXT_MESSAGE_TYPE = "bro-context";
const TEXT_CONTENT_TYPE = "text";
const TUI_MODE = "tui";
const SESSION_START_EVENT = "session-start";
const POST_COMPACTION_EVENT = "post-compaction";
const PRE_COMPACT_EVENT = "pre-compact";
const PROMPT_SUBMIT_EVENT = "prompt-submit";
const POST_TOOL_EVENT = "post-tool";
const STOP_EVENT = "stop";
/** The event names this lineage shares. A host that spells one
*  differently overrides it — pi's settle gate is not omp's stop. */
const LINEAGE_EVENTS = {
	sessionStart: "session_start",
	sessionBeforeCompact: "session_before_compact",
	sessionCompact: "session_compact",
	beforeAgentStart: "before_agent_start",
	toolResult: "tool_result",
	turnEnd: "turn_end",
	sessionShutdown: "session_shutdown"
};
/**
* Build a binding for a host in this lineage.
*
* Everything the lineage agrees on — the session id, the cwd, the paint
* check, the message shapes, the event names — is filled in here. A
* binding is left holding only what its host actually spells
* differently, which is the whole point: a binding that re-copies the
* lineage's shape is a binding that will drift.
*/
function hostSessionId(ctx) {
	return ctx.sessionManager.getSessionId() ?? "";
}
function hostCwd(ctx) {
	return ctx.cwd;
}
function hostCanPaint(ctx) {
	return ctx.mode === TUI_MODE;
}
function clearBoardWidgets(ctx) {
	ctx.ui.setWidget("bro", void 0);
	ctx.ui.setStatus("bro", void 0);
}
function promptText(event) {
	const turn = event;
	if (typeof turn.prompt === "string") return turn.prompt;
	return typeof turn.text === "string" ? turn.text : "";
}
function sharedBinding(host) {
	const argumentCompletions = host.argumentCompletions?.bind(host);
	return {
		events: {
			...LINEAGE_EVENTS,
			stop: host.stop
		},
		on: host.on,
		sessionId: hostSessionId,
		cwd: hostCwd,
		canPaint: hostCanPaint,
		paint: host.paint,
		clear: clearBoardWidgets,
		notify: host.notify,
		argumentCompletions,
		refuseStop: host.refuseStop,
		stopAlreadyRefused: host.stopAlreadyRefused,
		stopAborted: host.stopAborted,
		promptOf: promptText,
		inject(text) {
			return { message: {
				customType: CONTEXT_MESSAGE_TYPE,
				content: text,
				display: false
			} };
		},
		appendToolResult(event, text) {
			const result = event;
			const content = Array.isArray(result.content) ? [...result.content] : [];
			content.push({
				type: TEXT_CONTENT_TYPE,
				text
			});
			return { content };
		},
		npxPin: host.npxPin,
		nativeCommands: host.nativeCommands,
		hookEnv: hookEmitEnv(host.kind, { npxPin: host.npxPin })
	};
}
function assembleDriver(parts) {
	return {
		get board() {
			return parts.getBoard();
		},
		boardFor: parts.boardFor,
		run: parts.run,
		refresh: parts.refresh,
		api: parts.api
	};
}
function carryForSession(carry, sessionId) {
	return carry?.sessionId === sessionId ? carry.text : "";
}
function mergeHydration(parts) {
	if (parts.carry === "") return parts.text;
	return parts.text === "" ? parts.carry : `${parts.carry}\n\n${parts.text}`;
}
function trackHydration(raw, started, isCurrent, handlers) {
	raw.then((control) => {
		if (control === null && isCurrent()) handlers.failed();
	}).catch(() => {});
	started.then((text) => {
		if (isCurrent() && text === "") handlers.empty();
	}).catch(() => {});
}
/**
* Wire bro into a host. `api` is the host's own extension API — the
* driver passes it through so the client can register commands and
* tools without a second channel.
*/
function createBroDriver(host, api) {
	const hostArgumentCompletions = host.argumentCompletions?.bind(host);
	let board = null;
	/** The cwd `board` was probed in — the snapshot is repo state, so a
	*  consumer in another repository must never inherit it. Null-board
	*  needs no scoping: there is nothing to leak. */
	let boardCwd = null;
	const setBoard = (next, cwd) => {
		board = next;
		boardCwd = next === null ? null : cwd;
	};
	/** Monotonic token — a refresh that finishes after a newer one
	*  started must not overwrite the newer snapshot. */
	let refreshSeq = 0;
	/** Hydration text + the session it belongs to. Sessions can overlap
	*  (a replaced session's handler still pending while the new one
	*  starts), so the cache and the "already injected" claim are keyed
	*  by session id — one session's context never lands in another,
	*  and the claim is taken synchronously so two concurrent
	*  before-agent handlers cannot both inject. */
	let hydration;
	let hydrated;
	/** The session whose rehydration probe FAILED (not merely came back
	*  empty) — a failed probe is not the session's verdict: bro may not
	*  have been resolvable yet, so a later turn may re-probe once. */
	let hydrationFailed;
	/** The session that already spent its one re-probe — a broken install
	*  must not turn every turn into a spawn. */
	let hydrationRetried;
	/** Pre-compaction carry — kept apart from the hydration probe so a
	*  post-compaction re-probe cannot overwrite what must survive the
	*  summary. Consumed (cleared) by the next hydrate() that runs. */
	let carry;
	/** Set when the stop gate already refused this session — gates, not
	*  loops: the blocker goes back once per session, a later stop is
	*  let through, and a NEW session starts with a fresh gate (the
	*  flag dies with its session instead of leaking into the next). */
	let gatedSession;
	/** Resolve the CLI once — the shared lazy+retrying resolver. Probing
	*  costs a spawn even where bro is inert, so it stays lazy; a failed
	*  resolution expires instead of poisoning the extension instance. */
	const command = createCommandResolver({ npxPin: host.npxPin });
	/** Probe one bro hook. Fail-open: every failure is "no opinion". */
	const probe = async (event, payload, cwd, timeoutMs = HOOK_TIMEOUT_MS) => {
		if (!broEnabled(cwd)) return null;
		const cmd = await command();
		return cmd === null ? null : callHook(cmd, {
			event,
			payload,
			cwd,
			timeoutMs,
			extraEnv: host.hookEnv
		});
	};
	const paint = (ctx) => {
		if (!host.canPaint(ctx)) return;
		if (board === null) {
			host.clear(ctx);
			return;
		}
		host.paint(ctx, boardLines(board), statusCrumb(board));
	};
	const refreshBoard = async (ctx) => {
		const cwd = host.cwd(ctx);
		const seq = ++refreshSeq;
		if (!broEnabled(cwd)) {
			setBoard(null, cwd);
			paint(ctx);
			return;
		}
		const cmd = await command();
		if (cmd === null || seq !== refreshSeq) return;
		const next = await statusJson(cmd, cwd);
		if (seq !== refreshSeq) return;
		if (host.cwd(ctx) !== cwd) {
			setBoard(null, cwd);
			paint(ctx);
			return;
		}
		setBoard(next, cwd);
		paint(ctx);
	};
	/** Hydration runs once per session (re-primed on compaction); the
	*  answer is injected at the next turn start, not pushed into the
	*  transcript eagerly — the user may sit at the prompt for minutes.
	*  A pre-compaction carry rides along: it was already shown to the
	*  model once, so it must survive the summary re-probe. */
	const hydrate = (ctx, event) => {
		const cwd = host.cwd(ctx);
		const sessionId = host.sessionId(ctx);
		const priorCarry = carryForSession(carry, sessionId);
		carry = void 0;
		const raw = probe(event, { session_id: sessionId }, cwd, REHYDRATION_TIMEOUT_MS);
		const started = raw.then(contextOf).then((text) => mergeHydration({
			carry: priorCarry,
			text
		}));
		hydration = {
			sessionId,
			promise: started
		};
		if (hydrated === sessionId) hydrated = void 0;
		hydrationFailed = void 0;
		trackHydration(raw, started, () => hydration?.promise === started, {
			failed: () => {
				hydrationFailed = sessionId;
			},
			empty: () => {
				hydration = void 0;
			}
		});
	};
	/** The session's context text, consumed from the cached probe. An
	*  empty answer is not the session's verdict: the claim is released
	*  and a failed probe is re-run once (fire-and-forget — the next turn
	*  picks the answer up, this turn never waits on it). */
	const consumeHydration = async (sessionId, cwd) => {
		const pending = hydration;
		if (pending === void 0) return "";
		if (pending.sessionId !== sessionId || hydrated === sessionId) return "";
		hydrated = sessionId;
		const text = (await pending.promise).trim();
		if (text !== "") return text;
		hydrated = void 0;
		retryHydration(sessionId, cwd);
		return "";
	};
	const retryHydration = (sessionId, cwd) => {
		if (hydrationFailed !== sessionId || hydrationRetried === sessionId) return;
		hydrationRetried = sessionId;
		hydration = {
			sessionId,
			promise: probe(SESSION_START_EVENT, { session_id: sessionId }, cwd, REHYDRATION_TIMEOUT_MS).then(contextOf)
		};
	};
	/** Register one handler if the host has that event. */
	const bind = (name, handler) => {
		if (name === void 0) return;
		host.on(name, handler);
	};
	bind(host.events.sessionStart, (_event, ctx) => {
		gatedSession = void 0;
		hydrate(ctx, SESSION_START_EVENT);
		refreshBoard(ctx).catch(() => {});
	});
	bind(host.events.sessionCompact, (_event, ctx) => {
		hydrate(ctx, POST_COMPACTION_EVENT);
		refreshBoard(ctx).catch(() => {});
	});
	bind(host.events.sessionBeforeCompact, async (_event, ctx) => {
		const cwd = host.cwd(ctx);
		const sessionId = host.sessionId(ctx);
		const text = contextOf(await probe(PRE_COMPACT_EVENT, { session_id: sessionId }, cwd, REHYDRATION_TIMEOUT_MS));
		if (text === "") return;
		carry = {
			sessionId,
			text
		};
		const pending = hydration;
		if (pending !== void 0 && pending.sessionId === sessionId) {
			hydration = {
				sessionId,
				promise: pending.promise.then((base) => base === "" ? text : `${base}\n\n${text}`)
			};
			carry = void 0;
		}
	});
	bind(host.events.beforeAgentStart, async (event, ctx) => {
		const cwd = host.cwd(ctx);
		const sessionId = host.sessionId(ctx);
		const prompt = host.promptOf(event);
		const nudge = probe(PROMPT_SUBMIT_EVENT, {
			session_id: sessionId,
			prompt
		}, cwd).then(contextOf);
		const parts = [];
		const hydrationText = await consumeHydration(sessionId, cwd);
		if (hydrationText !== "") parts.push(hydrationText);
		const nudgeText = (await nudge).trim();
		if (nudgeText !== "") parts.push(nudgeText);
		if (parts.length === 0) return;
		return host.inject(parts.join("\n\n"));
	});
	bind(host.events.toolResult, async (event, ctx) => {
		const cwd = host.cwd(ctx);
		const tool = event;
		const text = contextOf(await probe(POST_TOOL_EVENT, {
			session_id: host.sessionId(ctx),
			tool_name: tool.toolName ?? "",
			tool_input: tool.input ?? {},
			tool_response: { success: tool.isError !== true }
		}, cwd));
		if (text === "") return;
		return host.appendToolResult(event, text);
	});
	const alreadyGated = (event, sessionId) => gatedSession === sessionId || host.stopAlreadyRefused(event) === true;
	const notifyHint = (ctx, control) => {
		const hint = contextOf(control);
		if (hint !== "") host.notify(ctx, hint, "info");
	};
	const stopReason = (control) => {
		const reason = typeof control.reason === "string" ? control.reason.trim() : "";
		return reason === "" ? "unfinished bro work" : reason;
	};
	/** One silent-gate warning per session — the host's notify surface is
	*  the only channel a plugin has, and per-stop repetition is noise. */
	const warnedSilentGate = /* @__PURE__ */ new Set();
	const warnStopGateSilent = (ctx, sessionId) => {
		if (warnedSilentGate.has(sessionId)) return;
		warnedSilentGate.add(sessionId);
		host.notify(ctx, "bro: stop gate did not run — the stop was allowed without a verdict", "warning");
	};
	const stopGate = async (event, ctx, sessionId) => {
		if (host.stopAborted?.(event) === true) return;
		const control = await probe(STOP_EVENT, {
			session_id: sessionId,
			stop_hook_active: alreadyGated(event, sessionId)
		}, host.cwd(ctx));
		if (control?.decision !== "block") {
			if (control === null) warnStopGateSilent(ctx, sessionId);
			notifyHint(ctx, control);
			return;
		}
		gatedSession = sessionId;
		refreshBoard(ctx).catch(() => {});
		return host.refuseStop(stopReason(control));
	};
	/** In-flight stop probes by session id — two concurrent stops must
	*  not both run the probe and both block: the second awaits the
	*  first's verdict, by which point `already` is true and bro's
	*  one-shot rule lets it through. */
	const stopsInFlight = /* @__PURE__ */ new Map();
	bind(host.events.stop, (event, ctx) => {
		const sessionId = host.sessionId(ctx);
		const inFlight = stopsInFlight.get(sessionId);
		if (inFlight !== void 0) return inFlight;
		const run = stopGate(event, ctx, sessionId).finally(() => {
			stopsInFlight.delete(sessionId);
		});
		stopsInFlight.set(sessionId, run);
		return run;
	});
	bind(host.events.turnEnd, (_event, ctx) => {
		refreshBoard(ctx).catch(() => {});
	});
	bind(host.events.sessionShutdown, (_event, ctx) => {
		host.clear(ctx);
	});
	/** Run a bro subcommand — resolve the CLI first, then hand off. */
	const run = async (args, cwd) => runBro(await command(), args, cwd);
	const driver = assembleDriver({
		getBoard: () => board,
		boardFor: (cwd) => boardCwd === cwd ? board : null,
		run,
		refresh: (ctx) => refreshBoard(ctx),
		api
	});
	/** `/bro <args>` and every family alias share one dispatch: split,
	*  run, surface. Bare family names never reach here — they always
	*  carry their verb. */
	const dispatchArgs = async (argv, ctx) => {
		const result = await run(argv, host.cwd(ctx));
		const text = (result.stdout || result.stderr).trim();
		if (result.code !== 0) {
			host.notify(ctx, `bro ${argv.join(" ")}: exit ${result.code}`, "error");
			return;
		}
		api.sendMessage({
			customType: "bro-output",
			content: `$ bro ${argv.join(" ")}\n${text}`,
			display: true
		}, { triggerTurn: false });
	};
	/** The shared surfaces. `/bro` is the profile-driven router (spec
	*  bro-7yv): a fast-path family execs the CLI; anything else is a
	*  PROMPT to the model — the model adopts the bro profile, finds the
	*  matching bro skill, and proceeds under its policy. `bro_status`
	*  hands the model the same board JSON the widget renders. */
	api.registerCommand("bro", {
		description: "bro — board refresh, `bro <family>` runs the CLI (act|next|fleet|…), anything else routes to the model",
		getArgumentCompletions: hostArgumentCompletions ?? broArgumentCompletions,
		async handler(args, ctx) {
			const trimmed = args.trim();
			if (trimmed === "") {
				await refreshBoard(ctx);
				host.notify(ctx, "bro: board refreshed", "info");
				return;
			}
			const argv = splitArgs(trimmed);
			try {
				if (await host.broCommand?.(argv, ctx, driver) === true) return;
			} catch {
				host.notify(ctx, `bro ${argv.join(" ")}: host command failed`, "error");
				return;
			}
			if (!isBroFastPath(argv[0])) {
				api.sendMessage({
					customType: "bro-prompt",
					content: broRoutingPrompt(trimmed),
					display: true
				}, { triggerTurn: true });
				return;
			}
			await dispatchArgs(argv, ctx);
		}
	});
	const natives = new Set(host.nativeCommands ?? []);
	for (const c of BRO_COMMANDS) {
		const name = natives.has(c.name) ? `bro:${c.name}` : c.name;
		api.registerCommand(name, {
			description: c.description,
			getArgumentCompletions: hostArgumentCompletions,
			async handler(args, ctx) {
				const argv = [c.verb, ...splitArgs(args)];
				await dispatchArgs(argv, ctx);
			}
		});
	}
	api.registerTool({
		name: "bro_status",
		label: "bro status",
		description: "Read the bro project board: in-progress beads, ready count, fleet agents, drill frame, branch/dirty state. Read-only.",
		parameters: {
			type: "object",
			properties: {},
			additionalProperties: false
		},
		loadMode: "essential",
		approval: "read",
		async execute(...args) {
			const ctx = args[4];
			const result = await run(["status", "--json"], host.cwd(ctx));
			return {
				content: [{
					type: "text",
					text: result.code === 0 ? result.stdout : "bro status unavailable"
				}],
				details: void 0
			};
		}
	});
	return driver;
}
function splitArgs(args) {
	return args.trim() === "" ? [] : args.trim().split(/\s+/);
}
/** Run a bro subcommand and capture its output — the read side of the
*  CLI, used by the client's own command and tools. A hung CLI must
*  not wedge the driver: the child gets RUN_TIMEOUT_MS and then the
*  whole process group dies (it is detached, so -pid takes dolt
*  descendants with it). */
async function runBro(command, args, cwd, timeoutMs = RUN_TIMEOUT_MS) {
	if (command === null) return {
		code: 127,
		stdout: "",
		stderr: "bro CLI not found"
	};
	const child = spawnBro(command, args, cwd);
	if (child === null) return {
		code: 127,
		stdout: "",
		stderr: "spawn failed"
	};
	return collectBro(child, timeoutMs);
}
function spawnBro(command, args, cwd) {
	try {
		return spawn(command.cmd, [...command.args, ...args], {
			cwd,
			stdio: [
				"ignore",
				"pipe",
				"pipe"
			],
			windowsHide: true,
			detached: process.platform !== "win32"
		});
	} catch {
		return null;
	}
}
function collectBro(child, timeoutMs) {
	const { promise, resolve } = Promise.withResolvers();
	let out = "";
	let err = "";
	let settled = false;
	const settle = (result) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		resolve(result);
	};
	const timer = setTimeout(() => {
		killTree(child);
		settle({
			code: 1,
			stdout: out,
			stderr: `${err}\nbro CLI timed out after ${timeoutMs}ms`.trim()
		});
	}, timeoutMs);
	child.stdout?.setEncoding("utf8");
	child.stderr?.setEncoding("utf8");
	child.stdout?.on("data", (chunk) => {
		if (out.length < 1 << 20) out += chunk;
	});
	child.stderr?.on("data", (chunk) => {
		if (err.length < 1 << 20) err += chunk;
	});
	child.on("error", () => settle({
		code: 127,
		stdout: "",
		stderr: "spawn failed"
	}));
	child.on("close", (code) => settle({
		code: code ?? 1,
		stdout: out,
		stderr: err
	}));
	return promise;
}
function killTree(child) {
	try {
		if (child.pid !== void 0 && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
		else child.kill("SIGKILL");
	} catch {}
}
// packages/agent-plugins/pi/src/pi.ts
/**
* bro as a pi extension — the project board on pi's TUI, plus the same
* lifecycle mechanics the shell adapters carry, over pi's in-process
* extension API (spec: bro-1qpk.3).
*
* Pi loads this module with jiti (raw TS, no compile) and calls the
* default-export factory with `ExtensionAPI`. Two surfaces come from
* bro; none of bro's policy lives here:
*
*   board     `bro status --json` → ctx.ui.setWidget + setStatus,
*             refreshed on session start, turn end and agent settle.
*             The one-call aggregated read exists precisely so this
*             widget never shells out N times per tick.
*   hooks     pi lifecycle events → `bro hooks <event>` with the
*             payload on stdin, the same contract hooks/run.sh and the
*             opencode adapter speak. The control object on stdout is
*             translated into pi's own result slots.
*
*   pi event                  → bro hook / surface
*   session_start             → session-start  (hydrate + prime board)
*   session_before_compact    → pre-compact    (context carried into the
*                                              post-compaction inject)
*   session_compact           → post-compaction (re-prime hydration)
*   input                    → prompt-submit  (capture the prompt and
*                                             cache its nudge)
*   before_agent_start       → cached nudge + hydration (one hidden message)
*   tool_result               → post-tool      (arming + nudges; nudge
*                                               text appended to content)
*   agent_before_settle       → stop           (block → continue + the
*                                               blocker as a visible
*                                               custom_message entry —
*                                               pi's real settle gate, no
*                                               post-hoc re-prompt needed
*                                               like opencode's)
*
* `tool_call` is deliberately unwired: it can only block, and bro's
* `permission` plane answers approve/ask — neither maps to a block.
* When the guard plane lands (bro guard spec) it slots in here.
*
* `/bro <args>` is a thin passthrough — `bro act|next|fleet|drill`
* reachable without leaving the editor. The `bro_status` tool hands the
* model the same board JSON the widget renders.
*
* Fail-open is the whole contract: the CLI resolves lazily (sibling
* dist → checkout walk-up → PATH probe → npx pin), every spawn is async,
* a missing bro or a non-bro repo yields no widget, no context, no gate
* — never an error thrown into pi.
*
* One pi-specific hazard this file is built around: **ctx goes stale.**
* A session replace/reload invalidates the old ExtensionContext — any
* property read on it throws, and an async handler still holding one
* crashes the host process. Handlers snapshot cwd/sessionId
* synchronously at event time (see snapshot()) and every ui touch is
* wrapped — a stale ctx mid-flight degrades to "no paint".
*/
/** The published version of this adapter — the npx fallback pin. The
*  pin is rewritten by gen-plugins on every gen/release run. */
const NPX_PIN = "@broject/bro@0.3.4";
/**
* The pi binding: the host's own shape, nothing else. Every behavioral
* decision lives in the shared driver, so this file is the whole of
* "what is different about pi".
*/
function binding(pi) {
	return { ...sharedBinding({
		kind: "pi",
		npxPin: NPX_PIN,
		nativeCommands: [
			"settings",
			"model",
			"thinking",
			"scoped-models",
			"login",
			"logout",
			"llama",
			"new",
			"resume",
			"name",
			"session",
			"tree",
			"fork",
			"clone",
			"compact",
			"import",
			"copy",
			"export",
			"share",
			"bug",
			"trust",
			"mcp",
			"reload",
			"hotkeys",
			"changelog",
			"quit"
		],
		stop: "agent_before_settle",
		on(event, handler) {
			pi.on(event, handler);
		},
		notify(ctx, text, level) {
			try {
				ctx.ui.notify(text, level);
			} catch {}
		},
		refuseStop(reason) {
			return {
				continue: true,
				entries: [{
					type: "custom_message",
					customType: "bro-stop-gate",
					content: reason,
					display: true
				}]
			};
		},
		stopAlreadyRefused() {
			return false;
		},
		stopAborted(event) {
			const outcome = event.outcome;
			return outcome === "aborted" || outcome === "error";
		},
		paint(ctx, lines, _crumb) {
			try {
				let one;
				if (lines.length > 0) {
					const links = lines.slice(1).map((l) => (l.match(/\[#\d+\]\([^)]+\)/) ?? [])[0]).filter((x) => typeof x === "string");
					one = [links.length > 0 ? `${lines[0]}  ${links.join(" ")}` : lines[0]];
				}
				ctx.ui.setWidget("bro", one, { placement: "aboveEditor" });
				ctx.ui.setStatus("bro", void 0);
			} catch {}
		}
	}) };
}
/** The extension entry point — pi calls this with its API. */
function broExtension(pi) {
	const driver = createBroDriver(binding(pi), pi);
	pi.on("agent_settled", (_e, ctx) => {
		driver.refresh(ctx).catch(() => {});
	});
}
/**
* Adapter ownership sentinel — `bro plugins install|uninstall` refuses a
* foreign file holding this slot; the marker survives generation into
* integrations/pi/bro.ts.
*/
const adapter = {
	id: "bro",
	kind: "pi-extension"
};
export { adapter, broExtension as default };
