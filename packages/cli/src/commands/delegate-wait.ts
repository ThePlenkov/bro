/** `bro fleet delegate --wait` — the synchronous ask. One pooled ACP
 *  turn on a providers.<name> acp entry, or one prose chat-completions
 *  turn on an api entry whose model exposes chat, bounded by --timeout
 *  and refused by provider walls before any spend. Reply text +
 *  provenance back; no registry entry. (spec bro-z8tng) */
import {
  AcpConfigError,
  acpOpen,
  acpPooledTurn,
  providerClient,
  type ProviderWireOpts,
} from '@broject/providers';
import type { AgentConnectorEnv } from '../agent-connectors.ts';
import { JudgeUnavailable, type ProviderEntry, SpawnError } from '@broject/core';
import { SpawnInputError } from './agents.ts';
import { delegatePrompt } from './delegate-prompt.ts';
import {
  acpEntry,
  delegateWallCheck,
  providerEntry,
  refuseWalled,
  waitProviderName,
} from './delegate-provider.ts';
import {
  DEFAULT_TIMEOUT_SEC,
  MAX_TIMEOUT_SEC,
  type DelegateOpts,
  type DelegateSel,
  type DelegateWaitResult,
} from './delegate.ts';

function validTimeoutSec(sec: number): boolean {
  return Number.isFinite(sec) && sec > 0 && sec <= MAX_TIMEOUT_SEC;
}

function waitDeadline(timeoutSec: number | undefined): number {
  const sec = timeoutSec ?? DEFAULT_TIMEOUT_SEC;
  if (!validTimeoutSec(sec)) {
    throw new SpawnInputError(`--timeout must be 1..${MAX_TIMEOUT_SEC} seconds`);
  }
  return Date.now() + sec * 1000;
}

type ApiEntry = Extract<ProviderEntry, { type: 'api' }>;

/** AcpConfigError is a providers-plane type — across the agents-plane
 *  boundary it must arrive as a classified SpawnError('config'), or a
 *  provider misconfiguration escapes as an unclassified 500 (bro-s2p27). */
const asSpawnError = (err: unknown): unknown =>
  err instanceof AcpConfigError ? new SpawnError(err.message, 'config') : err;

/** The api chat bindings mark availability as JudgeUnavailable; every
 *  other throw at this boundary is the caller's/provider's configuration
 *  (an undeclared model, malformed key field, upstream 400/404), never an
 *  unclassified crash. */
const API_ERROR_PASS_THROUGH = [JudgeUnavailable, SpawnError];
const asApiSpawnError = (err: unknown): unknown =>
  API_ERROR_PASS_THROUGH.some(kind => err instanceof kind)
    ? err
    : new SpawnError(err instanceof Error ? err.message : String(err), 'config');

/** One synchronous prose turn on an api provider's chat surface. The
 *  provider registry already owns the wire; a systemone-only model has
 *  typed judgments, not text, and refuses as config rather than falling
 *  back to a guess. */
interface ApiWaitInput {
  name: string;
  entry: ApiEntry;
  sel: DelegateSel;
  opts: DelegateOpts;
  prompt: string;
  deadline: number;
  dir: string;
}

async function apiWait(input: ApiWaitInput): Promise<DelegateWaitResult> {
  const { name, entry, sel, opts, prompt, deadline, dir } = input;
  const wire = waitWire(sel, dir, opts);
  let chat: ReturnType<typeof providerClient>['chat'];
  try {
    chat = providerClient(name, entry, {
      ...wire,
      fetch: opts.fetch,
      responseFormat: 'text',
    }).chat;
  } catch (err) {
    throw asApiSpawnError(err);
  }
  if (chat === undefined) {
    throw new SpawnError(
      `providers.${name} (type 'api') cannot serve a delegate turn — the resolved model has no chat surface`,
      'config'
    );
  }
  // the early refuseWalled gate and this send are not the same instant —
  // re-read the wall immediately before spend, matching the ACP turn's
  // admission guard.
  refuseWalled(dir, name);
  const r = await chat(prompt, deadline).catch((err: unknown) => {
    throw asApiSpawnError(err);
  });
  return waitResult(name, sel, {
    model: r.model,
    stopReason: r.finishReason ?? null,
    text: r.content,
  });
}

/** --wait — one pooled ACP turn. Provider walls refuse first: a
 *  delegate turn is automated spend, not the interactive lane. The
 *  early gate saves the spawn cost; the SAME verdict rides into the
 *  turn admission (`guard.cooldown`) so a wall landed during acpOpen
 *  still refuses before the session spends (spec bro-acjzf). The peer
 *  is per-request (no pool to keep warm across CLI invocations) and
 *  always closes — the 'exit' hook covers a mid-turn kill so the acp
 *  child can never orphan. */
export async function delegateWait(
  dir: string,
  env: AgentConnectorEnv,
  sel: DelegateSel,
  opts: DelegateOpts
): Promise<DelegateWaitResult> {
  const name = waitProviderName(sel.req, sel.routed);
  const configured = providerEntry(env, name, sel.req.provider !== undefined);
  refuseWalled(dir, name);
  // resolve the prompt before the peer exists — a bad request must not
  // spawn (and then tear down) a provider process, nor burn the
  // shared deadline on acpOpen for an ask that can never run
  const prompt = delegatePrompt(sel.req);
  const deadline = waitDeadline(sel.req.timeoutSec);
  if (configured.type === 'api') {
    return apiWait({ name, entry: configured, sel, opts, prompt, deadline, dir });
  }
  const entry = acpEntry(env, name, sel.req.provider !== undefined);
  const wire = waitWire(sel, dir, opts);
  let peer: Awaited<ReturnType<typeof acpOpen>>;
  try {
    peer = await acpOpen(`delegate:${name}`, entry, wire, deadline);
  } catch (err) {
    throw asSpawnError(err);
  }
  const onExit = (): void => peer.close();
  process.once('exit', onExit);
  try {
    const r = await acpPooledTurn(peer, entry, wire, prompt, deadline, {
      by: 'delegate',
      requestModel: sel.req.model,
      signal: opts.acp?.signal,
      onUpdate: opts.acp?.onUpdate,
      // the wall verdict's admission leg — re-read inside
      // acpSessionOpen immediately before session/new (bro-acjzf); the
      // refusal costs no session and surfaces as AcpCooldownError
      guard: { scope: `delegate:${name}`, cooldown: delegateWallCheck(dir, name) },
    });
    return waitResult(name, sel, r);
  } catch (err) {
    throw asSpawnError(err);
  } finally {
    process.removeListener('exit', onExit);
    peer.close();
  }
}

/** --model is the request pin: it outranks the chain's and the
 *  entry's configured model but the reported model stays honest
 *  (resolveTurnModel reports what the agent actually runs); a routed
 *  model only applies to an unpinned ask. */
function waitWire(sel: DelegateSel, dir: string, opts: DelegateOpts): ProviderWireOpts {
  const model = sel.req.model ?? (sel.req.provider === undefined ? sel.routed?.model : undefined);
  return { model, acp: { ...opts.acp, cwd: opts.acp?.cwd ?? dir } };
}

/** The wait contract's result — class/delegatedBy ride as optional
 *  provenance, absent fields omitted honestly. */
function waitResult(
  name: string,
  sel: DelegateSel,
  r: { model: string; stopReason: string | null; text: string }
): DelegateWaitResult {
  return {
    mode: 'wait',
    provider: name,
    model: r.model,
    ...(sel.routed?.class !== undefined ? { class: sel.routed.class } : {}),
    stopReason: r.stopReason,
    text: r.text,
    ...(sel.delegatedBy !== undefined ? { delegatedBy: sel.delegatedBy } : {}),
  };
}
