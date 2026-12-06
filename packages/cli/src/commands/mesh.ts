/**
 * `bro mesh` — inter-rig work federation (specs/mesh/spec.md).
 *
 * m1 scope: identity + the peer list. `peers` manages the
 * `mesh.peers` config map; `me` prints this rig's derived (or pinned)
 * mesh:// URI. Request/lifecycle/wait land in later milestones.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  bd,
  bdAt,
  CommandError,
  EXIT,
  facade,
  gitCommonDir,
  hasHelpFlag,
  loadConfig,
  printUsage,
  taskStore,
  taskStoreAt,
} from '@broject/core';
import {
  acceptWanted,
  claimWanted,
  completeWanted,
  envelopeFromBead,
  formatRigUri,
  issueKey,
  localCheckout,
  MESH_VERSION,
  type MeshEnvelope,
  type MeshKind,
  type MeshPeer,
  type MeshRef,
  meshInbox,
  meshInboxSubject,
  meshThread,
  NatsMeshBinding,
  type NatsMeshConnection,
  parseGithubRemote,
  parsePeer,
  parseRigUri,
  postComment,
  postEnvelope,
  rejectWanted,
  selfRig,
  syncReplica,
  wireDep,
  withMeshConfig,
} from '@broject/mesh';
import { connect } from 'nats';

const USAGE = `Usage: bro mesh <command> [args…]

Commands:
  me                      this rig's mesh:// URI — config pin or derived
                          from origin (exits 2 when unresolvable)
  peers list              configured peers (alias, rig, remote)
  peers add <alias> <rig> <remote> [--login L]
                          bind a peer rig — a filesystem path is the
                          'local' binding (live store via bd -C), a git
                          URL is 'beads-remote' (dolt replica of
                          refs/dolt/data), a github repo url is 'github'
                          (issue+comment transport; --login pins the
                          account whose records prove the peer), a
                          wl:// board is 'wasteland'
  peers remove <alias>    drop a peer binding
  pull                    refresh every beads-remote replica
  inbox [--json] [--no-pull]
                          requests addressed to this rig across peers —
                          pulls replicas first unless --no-pull
  request <rig> <title> [--body T] [--priority N] [--ref K:R]… [--for BEAD]
                          post a request envelope on the local beads
                          store — the target rig pulls it; --for pins
                          a local bead's external:<rig>:<id> dep marker
                          (a marker, not a bd-ready gate)
  claim <thread>          worker verb: bind this rig to the thread
  done <thread> [--ev K:R]…
                          worker verb: submit the result + evidence
  accept|reject <thread> [--body T]
                          requester verdicts on a submitted result
  wait <thread> [--json] [--no-pull]
                          point-check the thread's stage across own
                          store and peer replicas
`;

/** Exact own-property env lookup for a credentials reference. The ref
 *  names the variable; using the descriptor keeps this an exact lookup
 *  rather than a dynamic object-property read, and the value never
 *  enters logs or argv. */
function credentialEnvValue(ref: string): string | undefined {
  return Object.getOwnPropertyDescriptor(process.env, ref)?.value;
}

function cmdPeersList(dir: string): void {
  const entries = Object.entries(loadConfig(dir).mesh.peers).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) {
    console.log('no peers — `bro mesh peers add <alias> <rig> <remote>` binds one');
    return;
  }
  for (const [alias, p] of entries) {
    const login = p.login === undefined ? '' : `\tlogin:${p.login}`;
    console.log(`${alias}\t${p.rig}\t${p.remote}${login}`);
  }
}

/** The binding write — refuses an occupied alias inside the same
 *  config mutation so the check and the set stay atomic. */
function bindPeer(
  dir: string,
  b: { alias: string; rig: string; remote: string; login?: string }
): void {
  try {
    withMeshConfig(dir, cfg => {
      const mesh = cfg.mesh ?? {};
      const peers = new Map(Object.entries(mesh.peers ?? {}));
      if (peers.has(b.alias)) {
        console.error(`error: peer "${b.alias}" already bound — remove it first`);
        throw new CommandError('', EXIT.usage);
      }
      peers.set(b.alias, {
        rig: b.rig,
        remote: b.remote,
        ...(b.login !== undefined ? { login: b.login } : {}),
      });
      cfg.mesh = { ...mesh, peers: Object.fromEntries(peers) };
    });
  } catch (e) {
    if (e instanceof CommandError) throw e;
    console.error(`error: ${e instanceof Error ? e.message : e}`);
    throw new CommandError('', EXIT.usage);
  }
}

function cmdPeersAdd(dir: string, args: string[]): void {
  const [alias = '', rig = '', remote = ''] = args;
  // positional — a non-empty <remote> implies the two before it
  if (remote === '') {
    console.error('usage: bro mesh peers add <alias> <rig> <remote>');
    throw new CommandError('', EXIT.usage);
  }
  if (!/^[A-Za-z0-9_.-]+$/.test(alias)) {
    console.error(`error: peer alias "${alias}" — use letters, digits, ., _, -`);
    throw new CommandError('', EXIT.usage);
  }
  if (parseRigUri(rig) === null) {
    console.error(`error: peer rig "${rig}" is not a mesh://<org>/<repo> uri`);
    throw new CommandError('', EXIT.usage);
  }
  bindPeer(dir, { alias, rig, remote, login: flagValue(args, '--login') });
  console.log(`peer ${alias} → ${rig} (${remote})`);
}

function cmdPeersRemove(dir: string, args: string[]): void {
  const alias = args.at(0);
  if (alias === undefined) {
    console.error('usage: bro mesh peers remove <alias>');
    throw new CommandError('', EXIT.usage);
  }
  try {
    withMeshConfig(dir, cfg => {
      const mesh = cfg.mesh ?? {};
      const peers = new Map(Object.entries(mesh.peers ?? {}));
      if (!peers.has(alias)) {
        console.error(`error: no peer "${alias}"`);
        throw new CommandError('', EXIT.usage);
      }
      peers.delete(alias);
      cfg.mesh = { ...mesh, peers: Object.fromEntries(peers) };
    });
  } catch (e) {
    if (e instanceof CommandError) throw e;
    console.error(`error: ${e instanceof Error ? e.message : e}`);
    throw new CommandError('', EXIT.usage);
  }
  console.log(`peer ${alias} removed`);
}

function cmdMe(dir: string): void {
  const rig = selfRig(dir);
  if (rig === null) {
    console.error(
      'this rig is unaddressed: no mesh.rig pin in bro.config.json and origin is not a forge url — set "mesh": { "rig": "mesh://<org>/<repo>" }'
    );
    throw new CommandError('', EXIT.usage);
  }
  console.log(rig);
  const descriptor = join(dir, '.bro-rig.json');
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- descriptor is the fixed .bro-rig.json name inside the already resolved repository dir
  if (!existsSync(descriptor)) {
    console.error(
      'hint: no .bro-rig.json descriptor — peers can still pull requests, but the rig is undiscoverable'
    );
  }
}

export function meshPeers(dir: string): MeshPeer[] {
  return Object.entries(loadConfig(dir).mesh.peers)
    .map(([alias, raw]) => parsePeer(alias, raw))
    .filter((p): p is NonNullable<typeof p> => p !== null);
}

/** The CLI is intentionally a short-lived NATS client.  The daemon bridge
 * owns the long-lived comms connection; mesh commands are request/reply
 * operations and the slice-4 contract explicitly permits a normal NATS
 * connection per invocation. */
async function sendNats(
  peer: MeshPeer,
  rig: string,
  env: MeshEnvelope
): Promise<string | undefined> {
  const url = peer.url ?? peer.remote;
  const ref = peer.credentialsRef;
  const credentials = ref === undefined ? undefined : credentialEnvValue(ref);
  if (ref !== undefined && credentials === undefined) {
    return `credentials reference ${ref} is not set`;
  }
  const connection = await connect({
    servers: url,
    ...(credentials === undefined ? {} : { token: credentials }),
  });
  try {
    const binding = new NatsMeshBinding({
      rig,
      peerRig: peer.rig,
      url,
      ...(peer.credentialsRef === undefined ? {} : { credentialsRef: peer.credentialsRef }),
      ...(credentials === undefined ? {} : { credentials }),
      connection: connection as unknown as NatsMeshConnection,
    });
    const result = await binding.sendMesh(env);
    return result.status === 'published' ? undefined : (result.reason ?? 'NATS publish failed');
  } finally {
    await connection.drain();
  }
}

/** Receive the live core-NATS leg for `mesh inbox`.  Replica scanning remains
 * synchronous and unchanged; this additive leg is what makes a configured
 * NATS peer a real mesh peer rather than a config-only transport. */
type NatsPeerReceiver = (
  peer: MeshPeer,
  rig: string
) => Promise<Array<{ peer: MeshPeer; envelope: MeshEnvelope }>>;

export async function receiveNats(
  peers: MeshPeer[],
  rig: string,
  receivePeer: NatsPeerReceiver = receiveFromNatsPeer
): Promise<{
  messages: Array<{ peer: MeshPeer; envelope: MeshEnvelope }>;
  errors: string[];
}> {
  const natsPeers = peers.filter(p => p.transport === 'nats');
  if (natsPeers.length === 0) return { messages: [], errors: [] };
  const outcomes = await Promise.allSettled(natsPeers.map(peer => receivePeer(peer, rig)));
  const messages: Array<{ peer: MeshPeer; envelope: MeshEnvelope }> = [];
  const errors: string[] = [];
  for (const [i, outcome] of outcomes.entries()) {
    const peer = natsPeers.at(i);
    if (peer === undefined) {
      throw new Error('NATS peer outcome did not have a matching peer');
    }
    if (outcome.status === 'fulfilled') {
      messages.push(...outcome.value);
    } else {
      errors.push(
        `${peer.alias}: nats receive failed — ${
          outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)
        }`
      );
    }
  }
  return { messages, errors };
}

async function receiveFromNatsPeer(
  peer: MeshPeer,
  rig: string
): Promise<Array<{ peer: MeshPeer; envelope: MeshEnvelope }>> {
  const received: Array<{ peer: MeshPeer; envelope: MeshEnvelope }> = [];
  const url = peer.url ?? peer.remote;
  const ref = peer.credentialsRef;
  const credentials = ref === undefined ? undefined : credentialEnvValue(ref);
  if (ref !== undefined && credentials === undefined)
    throw new Error(`credentials reference ${ref} is not set`);
  const connection = await connect({
    servers: url,
    ...(credentials === undefined ? {} : { token: credentials }),
  });
  const sub = connection.subscribe(meshInboxSubject({ recipient: rig }));
  const binding = new NatsMeshBinding({
    rig,
    peerRig: peer.rig,
    url,
    connection: connection as unknown as NatsMeshConnection,
  });
  const stop = setTimeout(() => sub.unsubscribe(), 100);
  try {
    for await (const message of sub) {
      const decoded = binding.decode(message.subject, message.data);
      if (decoded !== null && !decoded.duplicate)
        received.push({ peer, envelope: decoded.envelope });
    }
  } finally {
    clearTimeout(stop);
    await connection.drain();
  }
  return received;
}

/** One coalesced mailbox/bus drop when requests addressed to us are
 *  visible — the fixed key supersedes a pending drop, so polling loops
 *  can't spam sessions (the notify connector drains it mid-turn).
 *  Best-effort: a misconfigured events connector or a failed publish
 *  must not break pull/inbox. */
function announceInbox(dir: string, rig: string, n: number): void {
  if (n === 0) {
    return;
  }
  try {
    const events = facade('events', { dir }, { prefer: loadConfig(dir).connectors });
    void events
      .publish({
        topic: 'mesh',
        kind: 'info',
        payload: `${n} mesh request(s) addressed to ${rig} — \`bro mesh inbox\``,
        key: 'mesh-inbox',
        // anonymous keyed publishes coalesce nothing — the mesh plane
        // pins its name so a later announce still supersedes this one
        source: 'mesh',
      })
      .catch(() => {});
  } catch {
    // events facade unresolvable — notification is advisory only
  }
}

function cmdPull(dir: string): void {
  const common = gitCommonDir(dir);
  if (common === null) {
    console.error('bro mesh: not inside a git repository');
    throw new CommandError('', EXIT.usage);
  }
  const peers = meshPeers(dir).filter(p => p.transport === 'beads-remote');
  if (peers.length === 0) {
    console.log('no beads-remote peers — nothing to pull');
    return;
  }
  let ok = 0;
  for (const peer of peers) {
    const r = syncReplica(common, peer.alias, peer.remote);
    if (r.error !== undefined) {
      console.error(`! ${r.error}`);
    } else {
      ok++;
    }
  }
  console.log(`pulled ${ok}/${peers.length} peer(s)`);
  const rig = selfRig(dir);
  if (rig !== null) {
    announceInbox(
      dir,
      rig,
      meshInbox(dir, meshPeers(dir), { selfRig: rig, gitCommon: common, pull: false }).requests
        .length
    );
  }
}

async function cmdInboxAsync(dir: string, args: string[]): Promise<void> {
  const context = inboxContext(dir, args);
  const result = meshInbox(dir, context.peers, {
    selfRig: context.rig,
    gitCommon: context.common,
    pull: context.pull,
  });
  try {
    const live = await receiveNats(context.peers, context.rig);
    result.errors.push(...live.errors);
    for (const r of live.messages) {
      if (r.envelope.kind === 'request' && r.envelope.to === context.rig) {
        result.requests.push({
          peer: r.peer.alias,
          peerRig: r.peer.rig,
          transport: 'nats',
          envelope: r.envelope,
          beadId: r.envelope.id,
          mismatch: r.envelope.from !== r.peer.rig,
        });
      }
    }
  } catch (error) {
    result.errors.push(`nats: ${error instanceof Error ? error.message : String(error)}`);
  }
  printInboxResult({ dir, rig: context.rig, result, json: args.includes('--json') });
}

function cmdInbox(dir: string, args: string[]): void | Promise<void> {
  const context = inboxContext(dir, args);
  if (context.peers.some(p => p.transport === 'nats')) return cmdInboxAsync(dir, args);
  const result = meshInbox(dir, context.peers, {
    selfRig: context.rig,
    gitCommon: context.common,
    pull: context.pull,
  });
  printInboxResult({ dir, rig: context.rig, result, json: args.includes('--json') });
}

function inboxContext(
  dir: string,
  args: string[]
): {
  common: string;
  rig: string;
  peers: MeshPeer[];
  pull: boolean;
} {
  const common = gitCommonDir(dir);
  if (common === null) {
    console.error('bro mesh: not inside a git repository');
    throw new CommandError('', EXIT.usage);
  }
  const rig = selfRig(dir);
  if (rig === null) {
    console.error(
      'this rig is unaddressed — set mesh.rig or a forge-url origin (see `bro mesh me`)'
    );
    throw new CommandError('', EXIT.usage);
  }
  return { common, rig, peers: meshPeers(dir), pull: !args.includes('--no-pull') };
}

function printInboxResult(options: {
  dir: string;
  rig: string;
  result: ReturnType<typeof meshInbox>;
  json: boolean;
}): void {
  for (const error of options.result.errors) console.error(`! ${error}`);
  announceInbox(options.dir, options.rig, options.result.requests.length);
  if (options.json) {
    console.log(
      JSON.stringify(
        options.result.requests.map(request => ({
          peer: request.peer,
          bead: request.beadId,
          ...request.envelope,
          mismatch: request.mismatch || undefined,
          unbound: request.unbound || undefined,
        })),
        null,
        2
      )
    );
    return;
  }
  if (options.result.requests.length === 0) {
    console.log(`inbox empty for ${options.rig}`);
    return;
  }
  for (const request of options.result.requests) {
    const flag = request.mismatch ? `  ! from=${request.envelope.from} ≠ ${request.peerRig}` : '';
    const unbound = request.unbound === true ? `  ! from=${request.envelope.from} unbound` : '';
    console.log(`${request.peer}\t${request.beadId}\t${request.envelope.title}${flag}${unbound}`);
  }
}

function requireRig(dir: string): string {
  const rig = selfRig(dir);
  if (rig === null) {
    console.error(
      'this rig is unaddressed — set mesh.rig or a forge-url origin (see `bro mesh me`)'
    );
    throw new CommandError('', EXIT.usage);
  }
  return rig;
}

/** User-facing wording for a wired external edge. `--for` must not
 *  read as a bd-ready gate: bd 1.3.1 stores the edge but never resolves
 *  it, so the point check stays explicit. Kept in the CLI layer — this
 *  is operator wording, while @broject/mesh owns the edge itself. */
export function externalDepNote(input: {
  waiting: string;
  toRig: string;
  requestId: string;
}): string {
  const ref = `external:${input.toRig}:${input.requestId}`;
  return (
    `${input.waiting} now carries ${ref} — ` +
    `a dep marker, not a bd-ready gate; point-check with \`bro mesh wait ${input.requestId}\``
  );
}

export function parseRefs(args: string[], flag: string): MeshRef[] {
  const out: MeshRef[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args.at(i) !== flag) continue;
    const v = args.at(i + 1);
    if (v === undefined) continue;
    i++;
    const colon = v.indexOf(':');
    const kind = colon === -1 ? '' : v.slice(0, colon);
    const ref = v.slice(colon + 1);
    if (kind !== 'bead' && kind !== 'url' && kind !== 'pr') {
      console.error(`error: ${flag} wants <bead|url|pr>:<ref> — got "${v}"`);
      throw new CommandError('', EXIT.usage);
    }
    if (ref === '') {
      console.error(`error: empty ref in "${v}"`);
      throw new CommandError('', EXIT.usage);
    }
    out.push({ kind, ref });
  }
  return out;
}

export function flagValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i !== -1 ? args[i + 1] : undefined;
}

function commonSetup(dir: string): { rig: string; common: string; peers: MeshPeer[] } {
  const common = gitCommonDir(dir);
  if (common === null) {
    console.error('bro mesh: not inside a git repository');
    throw new CommandError('', EXIT.usage);
  }
  return { rig: requireRig(dir), common, peers: meshPeers(dir) };
}

async function cmdRequest(dir: string, args: string[]): Promise<void> {
  const setup = commonSetup(dir);
  const request = parseRequestArgs(args);
  const posted = postEnvelope({
    dir,
    kind: request.kind,
    thread: request.thread,
    from: setup.rig,
    to: formatRigUri(request.to),
    title: request.title,
    body: request.body,
    refs: request.refs,
    priority: request.priority,
  });
  if (posted.error !== undefined) {
    console.error(`error: ${posted.error}`);
    throw new CommandError('', EXIT.error);
  }
  const targetRig = formatRigUri(request.to);
  await deliverNatsRequest({
    dir,
    rig: setup.rig,
    peer: setup.peers.find(peer => peer.rig === targetRig),
    postedId: posted.id,
  });
  console.log(`request ${posted.id} → ${targetRig}`);
  wireRequestDependency({ dir, waiting: request.waiting, targetRig, postedId: posted.id });
  console.log(`thread: ${posted.id} — track it with \`bro mesh wait ${posted.id}\``);
}

function parseRequestArgs(args: string[]): {
  kind: 'request';
  thread: string;
  to: ReturnType<typeof parseRigUri> & object;
  title: string;
  body: string | undefined;
  refs: MeshRef[];
  priority: number | undefined;
  waiting: string | undefined;
} {
  const to = args.at(0);
  const title = args.at(1);
  const rest = args.slice(2);
  const target = to === undefined ? null : parseRigUri(to);
  if (target === null || title === undefined || title.startsWith('--')) {
    console.error('usage: bro mesh request <rig> <title> [--body T] [--priority N] [--ref K:R]…');
    throw new CommandError('', EXIT.usage);
  }
  const rawPriority = flagValue(rest, '--priority');
  const priority = rawPriority === undefined ? undefined : Number.parseInt(rawPriority, 10);
  if (priority !== undefined && (!Number.isInteger(priority) || priority < 0 || priority > 4)) {
    console.error('error: --priority wants 0-4');
    throw new CommandError('', EXIT.usage);
  }
  return {
    kind: 'request',
    thread: '',
    to: target,
    title,
    body: flagValue(rest, '--body'),
    refs: parseRefs(rest, '--ref'),
    priority,
    waiting: flagValue(rest, '--for'),
  };
}

async function deliverNatsRequest(options: {
  dir: string;
  rig: string;
  peer: MeshPeer | undefined;
  postedId: string | undefined;
}): Promise<void> {
  if (options.peer?.transport !== 'nats' || options.postedId === undefined) return;
  const bead = taskStore(options.dir).get<Parameters<typeof envelopeFromBead>[0]>(options.postedId);
  if (bead === undefined) {
    console.error('error: request posted but its envelope could not be read');
    throw new CommandError('', EXIT.error);
  }
  const env = envelopeFromBead(bead);
  if (env === null) {
    console.error('error: request posted but its envelope could not be read');
    throw new CommandError('', EXIT.error);
  }
  const error = await sendNats(options.peer, options.rig, env);
  if (error !== undefined) {
    console.error(`error: request recorded locally but NATS delivery failed: ${error}`);
    throw new CommandError('', EXIT.error);
  }
}

function wireRequestDependency(options: {
  dir: string;
  waiting: string | undefined;
  targetRig: string;
  postedId: string | undefined;
}): void {
  if (options.waiting === undefined) return;
  if (options.postedId === undefined) {
    console.error('! request posted but no thread id returned — dep wiring skipped');
    return;
  }
  const depErr = wireDep(options.dir, options.waiting, options.targetRig, options.postedId);
  if (depErr !== undefined) {
    console.error(`! request posted but dep wiring failed: ${depErr}`);
    return;
  }
  console.log(
    externalDepNote({
      waiting: options.waiting,
      toRig: options.targetRig,
      requestId: options.postedId,
    })
  );
}

/** Find the thread's request envelope — own store first, then peers.
 *  The `to` a reply needs is always the other side's `from`. */
function threadAnchor(dir: string, thread: string, pull: boolean) {
  const { rig, common, peers } = commonSetup(dir);
  const state = meshThread(dir, peers, thread, { gitCommon: common, pull });
  if (state.request === undefined) {
    for (const e of state.errors) {
      console.error(`! ${e}`);
    }
    console.error(
      `error: no request for thread "${thread}" — not in own store or any peer replica`
    );
    throw new CommandError('', EXIT.usage);
  }
  return { rig, state };
}

/** The reply target for a lifecycle verb — the other side's rig,
 *  resolved through peer-binding provenance when the record arrived
 *  over a replica (the binding is the authoritative sender) and the
 *  envelope's own `from` for own-store rows. Exits 2 with a precise
 *  reason when the verb is illegal for the thread's stage or this
 *  rig's role. */
/** The role/stage checks share one context — kind, this rig, the
 *  reduced thread state, and the anchor request the verb acts on. */
interface LifecycleCtx {
  kind: MeshKind;
  rig: string;
  state: ReturnType<typeof meshThread>;
  thread: string;
  request: MeshEnvelope;
}

/** `claim`/`result` are the worker's verbs — only the addressed rig
 *  may run them, and only at the matching stage. */
function workerTarget(ctx: LifecycleCtx): string {
  const { kind, rig, state, thread, request } = ctx;
  if (request.to !== rig) {
    console.error(`error: thread "${thread}" is addressed to ${request.to}, not this rig (${rig})`);
    throw new CommandError('', EXIT.usage);
  }
  const expected = kind === 'claim' ? 'posted' : 'claimed';
  if (state.stage !== expected) {
    const verb = kind === 'result' ? 'done' : kind;
    console.error(`error: cannot ${verb} thread "${thread}" in stage "${state.stage}"`);
    throw new CommandError('', EXIT.usage);
  }
  return state.provenance[request.id] ?? request.from;
}

/** `accept`/`reject` are the requester's verbs — only the request's
 *  sender may run them, and only once a result is submitted. */
function requesterTarget(ctx: LifecycleCtx): string {
  const { kind, rig, state, thread, request } = ctx;
  const senderOf = (e: { id: string; from: string }): string => state.provenance[e.id] ?? e.from;
  if (senderOf(request) !== rig) {
    console.error(
      `error: only the requester (${senderOf(request)}) can ${kind} thread "${thread}"`
    );
    throw new CommandError('', EXIT.usage);
  }
  if (state.stage !== 'submitted') {
    console.error(`error: nothing to ${kind} — no result submitted on thread "${thread}" yet`);
    throw new CommandError('', EXIT.usage);
  }
  const worker = [...state.envelopes].reverse().find(e => e.kind === 'result');
  if (worker === undefined) {
    console.error(`error: no result record on thread "${thread}"`);
    throw new CommandError('', EXIT.usage);
  }
  return senderOf(worker);
}

function lifecycleTarget(
  kind: MeshKind,
  rig: string,
  state: ReturnType<typeof meshThread>,
  thread: string
): string {
  const request = state.request;
  if (request === undefined) {
    console.error(
      `error: no request for thread "${thread}" — not in own store or any peer replica`
    );
    throw new CommandError('', EXIT.usage);
  }
  if (state.stage === 'accepted' || state.stage === 'rejected') {
    console.error(`error: thread "${thread}" is already ${state.stage}`);
    throw new CommandError('', EXIT.usage);
  }
  const ctx: LifecycleCtx = { kind, rig, state, thread, request };
  return kind === 'claim' || kind === 'result' ? workerTarget(ctx) : requesterTarget(ctx);
}

/** A foreign anchor's `.beads` pins over ambient BEADS_DIR — the
 *  caller's env belongs to its own store; an own anchor honors the
 *  ambient pin (a spawned worker's shared store) */
function anchorStore(anchor: string, dir: string) {
  return anchor !== dir ? taskStoreAt(join(anchor, '.beads')) : taskStore(anchor);
}

// the thread's home is the anchor store — a `local` peer binding
// names the checkout the request was delivered into; own store
// otherwise (pull topology: verdicts ship on the author's side)
function resolveAnchor(dir: string, state: ReturnType<typeof meshThread>, thread: string): string {
  if (state.requestPeer?.transport !== 'local') {
    return dir;
  }
  const checkout = localCheckout(state.requestPeer.remote);
  if (checkout === null) {
    console.error(
      `error: thread "${thread}" anchors at ${state.requestPeer.remote} — the checkout does not resolve`
    );
    throw new CommandError('', EXIT.usage);
  }
  return checkout;
}

// delivered threads carry `export:<thread>` — `done` ships the
// capability so the requester's `external:` dep can release. The
// guard is the pin itself: pull-topology threads anchor on stores
// whose request bead has no export:, and shipping there would only
// fail. `bd ship` refuses an open bead — `done` IS the completion, so
// the lifecycle closes the anchor request first (never --force: the
// close is the honest record, force would release the dep on work the
// store still calls open)
function shipCapability(anchor: string, dir: string, thread: string): void {
  let bead: { id: string; labels?: string[]; status?: string } | undefined;
  try {
    bead = anchorStore(anchor, dir).get<{ id: string; labels?: string[]; status?: string }>(thread);
  } catch (e) {
    console.error(
      `! result posted but the anchor bead could not be read — capability NOT shipped ` +
        `(${e instanceof Error ? e.message : String(e)})`
    );
    return;
  }
  if (bead?.labels?.includes(`export:${thread}`) !== true) {
    return;
  }
  try {
    if (bead.status !== 'closed') {
      bdAnchor(anchor, dir, ['close', thread]);
    }
    bdAnchor(anchor, dir, ['ship', thread]);
  } catch {
    console.error(
      `! result posted but capability not shipped — close the request bead, then \`bd -C ${anchor} ship ${thread}\``
    );
  }
}

/** bd on the anchor store — pinned `bdAt` for foreign checkouts, the
 *  ambient-env `bd` for our own (the pin contract: own-store env is
 *  the caller's contract, a stale worktree `.beads` must not win). */
function bdAnchor(anchor: string, dir: string, args: string[]): void {
  if (anchor !== dir) {
    const r = bdAt(join(anchor, '.beads'), args);
    if (r.code !== 0 || !r.ran) {
      throw new Error(r.err || 'bd unreachable');
    }
    return;
  }
  bd(args, anchor);
}

/** Github side of the remote write — the envelope rides an issue
 *  comment on the thread's issue; the bound peer is what the far
 *  side provenance-checks against, so a missing binding warns. */
function ghLifecycle(ctx: {
  peers: MeshPeer[];
  thread: string;
  repo: { owner: string; repo: string };
  env: MeshEnvelope;
}): string | undefined {
  const peer = ctx.peers.find(p => {
    const r = parseGithubRemote({ remote: p.remote });
    return (
      p.transport === 'github' &&
      r !== null &&
      r.owner === ctx.repo.owner &&
      r.repo === ctx.repo.repo
    );
  });
  if (peer === undefined) {
    console.error(
      `! ${ctx.repo.owner}/${ctx.repo.repo}: no github peer binding — the far side can't provenance-check this record`
    );
  }
  return postComment({ thread: ctx.thread, env: ctx.env }).error;
}

/** Wasteland side of the remote write — the matching `wl` move on
 *  the board the request's record arrived over (first binding only
 *  as fallback). */
function wlLifecycle(ctx: {
  kind: MeshKind;
  wl: string;
  peers: MeshPeer[];
  requestPeer?: MeshPeer;
  evidence?: MeshRef[];
  body?: string;
}): string | undefined {
  const wlPeer =
    ctx.requestPeer?.transport === 'wasteland'
      ? ctx.requestPeer
      : ctx.peers.find(p => p.transport === 'wasteland');
  if (wlPeer === undefined) {
    console.error('! no wasteland peer binding — writing to the default commons');
  }
  const t = { remote: wlPeer?.remote ?? '', id: ctx.wl };
  if (ctx.kind === 'claim') {
    return claimWanted(t).error;
  }
  if (ctx.kind === 'result') {
    return completeWanted({ ...t, evidence: ctx.evidence }).error;
  }
  return ctx.kind === 'accept'
    ? acceptWanted(t).error
    : rejectWanted({ ...t, body: ctx.body }).error;
}

/** The remote leg's plumbing in one record — callers build it once,
 *  the transport branches read fields off it. */
interface RemoteCtx {
  dir: string;
  kind: MeshKind;
  rig: string;
  state: ReturnType<typeof meshThread>;
  thread: string;
  to: string;
  peers: MeshPeer[];
  rest: string[];
}

/** The remote envelope — id/thread name the remote plane's record,
 *  title/body/evidence inherit the verb's flags. */
function remoteEnv(ctx: {
  kind: MeshKind;
  rig: string;
  to: string;
  remoteThread: string;
  title?: string;
  body?: string;
  evidence?: MeshRef[];
}): MeshEnvelope {
  return {
    v: MESH_VERSION,
    id: `${ctx.remoteThread}#${ctx.kind}`,
    kind: ctx.kind,
    thread: ctx.remoteThread,
    from: ctx.rig,
    to: ctx.to,
    title: `${ctx.kind === 'result' ? 'result' : ctx.kind}: ${ctx.title}`,
    body: ctx.body ?? '',
    refs: [],
    terms: {},
    evidence: ctx.evidence ?? [],
  };
}

/** Everything a remote write needs — the caller's plumbing plus the
 *  verb flags and the envelope it just built. */
interface RemoteWrite {
  ctx: RemoteCtx;
  plane: { gh?: string; wl?: string };
  env: MeshEnvelope;
  evidence?: MeshRef[];
  body?: string;
}

/** The transport write — github takes precedence when the thread has
 *  both planes. Exits 1 on a remote error, before any mirror. */
function writeRemote(w: RemoteWrite): void {
  const { ctx, plane, env, evidence, body } = w;
  const ghRepo = plane.gh === undefined ? null : issueKey({ thread: plane.gh }).repo;
  let remoteErr: string | undefined;
  if (plane.gh !== undefined && ghRepo !== null) {
    remoteErr = ghLifecycle({ peers: ctx.peers, thread: plane.gh, repo: ghRepo, env });
  } else if (plane.wl !== undefined) {
    remoteErr = wlLifecycle({
      kind: ctx.kind,
      wl: plane.wl,
      peers: ctx.peers,
      requestPeer: ctx.state.requestPeer,
      evidence,
      body,
    });
  }
  if (remoteErr !== undefined) {
    console.error(`error: ${remoteErr}`);
    throw new CommandError('', EXIT.error);
  }
}

/** Own-store mirror of the remote write — the beads-side alias
 *  anchors it into the same reduction. */
function mirrorRemote(w: RemoteWrite): void {
  const { ctx, plane, env, evidence, body } = w;
  const anchorThread = ctx.state.threads.find(t => t !== plane.gh && t !== plane.wl) ?? ctx.thread;
  const mirror = postEnvelope({
    dir: ctx.dir,
    kind: ctx.kind,
    thread: anchorThread,
    from: ctx.rig,
    to: ctx.to,
    title: env.title,
    body,
    evidence,
  });
  if (mirror.error !== undefined) {
    console.error(`! remote record posted but the mirror bead failed: ${mirror.error}`);
  }
  console.log(
    `${ctx.kind} → ${env.thread}${mirror.id !== undefined ? ` (mirror ${mirror.id})` : ''}`
  );
}

function postRemote(ctx: RemoteCtx, plane: { gh?: string; wl?: string }): void {
  const { kind, rig, state, to, rest } = ctx;
  const evidence = kind === 'result' ? parseRefs(rest, '--ev') : undefined;
  const body = flagValue(rest, '--body');
  const env = remoteEnv({
    kind,
    rig,
    to,
    remoteThread: plane.gh ?? plane.wl ?? '',
    title: state.request?.title,
    body,
    evidence,
  });
  writeRemote({ ctx, plane, env, evidence, body });
  mirrorRemote({ ctx, plane, env, evidence, body });
}

/** Remote planes (specs/cross-repo/bro-kim1e) — the record lands on
 *  the transport's own channel: an issue comment carrying the
 *  envelope on github, the matching `wl` move on wasteland. A mirror
 *  bead still lands in OUR store so the local reduction keeps a
 *  complete record of what we wrote. Returns false when the thread
 *  anchors on no remote plane — the caller runs the store leg. */
function remoteLifecycle(ctx: RemoteCtx): boolean {
  const plane = {
    gh: ctx.state.threads.find(t => issueKey({ thread: t }).repo !== null),
    wl: ctx.state.threads.find(t => /^w-\w+$/i.test(t)),
  };
  if (plane.gh === undefined && plane.wl === undefined) {
    return false;
  }
  postRemote(ctx, plane);
  return true;
}

async function cmdLifecycleAsync(dir: string, kind: MeshKind, args: string[]): Promise<void> {
  const thread = args.at(0);
  const rest = args.slice(1);
  if (thread === undefined) {
    console.error(`usage: bro mesh ${kind === 'result' ? 'done' : kind} <thread>`);
    throw new CommandError('', EXIT.usage);
  }
  const { rig, state } = threadAnchor(dir, thread, !args.includes('--no-pull'));
  const peers = meshPeers(dir);
  const request = state.request;
  if (request === undefined) {
    console.error(
      `error: no request for thread "${thread}" — not in own store or any peer replica`
    );
    throw new CommandError('', EXIT.usage);
  }
  const to = lifecycleTarget(kind, rig, state, thread);
  const natsPeer = peers.find(p => p.transport === 'nats' && p.rig === to);
  if (natsPeer !== undefined) {
    const evidence = kind === 'result' ? parseRefs(rest, '--ev') : undefined;
    const body = flagValue(rest, '--body');
    const env: MeshEnvelope = {
      v: MESH_VERSION,
      id: `${thread}#${kind}`,
      kind,
      thread,
      from: rig,
      to,
      title: `${kind === 'result' ? 'result' : kind}: ${request.title}`,
      body: body ?? '',
      refs: [],
      terms: {},
      evidence: evidence ?? [],
    };
    const error = await sendNats(natsPeer, rig, env);
    if (error !== undefined) {
      console.error(`error: ${kind} recorded nowhere — NATS delivery failed: ${error}`);
      throw new CommandError('', EXIT.error);
    }
    // Keep the local ledger as the source of record. The remote peer's
    // inbox performs the corresponding delivery into its own store.
    const posted = postEnvelope({
      dir,
      kind,
      thread,
      from: rig,
      to,
      title: env.title,
      body,
      evidence,
    });
    if (posted.error !== undefined) {
      console.error(`error: NATS record delivered but local mirror failed: ${posted.error}`);
      throw new CommandError('', EXIT.error);
    }
    console.log(`${kind} ${posted.id} → ${to} (thread ${thread})`);
    return;
  }
  if (remoteLifecycle({ dir, kind, rig, state, thread, to, peers, rest })) {
    return;
  }

  postLocalLifecycle({ dir, kind, rig, state, thread, to, rest });
}

function cmdLifecycle(dir: string, kind: MeshKind, args: string[]): void | Promise<void> {
  if (meshPeers(dir).some(p => p.transport === 'nats')) return cmdLifecycleAsync(dir, kind, args);
  const thread = args.at(0);
  const rest = args.slice(1);
  if (thread === undefined) {
    console.error(`usage: bro mesh ${kind === 'result' ? 'done' : kind} <thread>`);
    throw new CommandError('', EXIT.usage);
  }
  const { rig, state } = threadAnchor(dir, thread, !args.includes('--no-pull'));
  const peers = meshPeers(dir);
  const request = state.request;
  if (request === undefined) throw new CommandError('', EXIT.usage);
  const to = lifecycleTarget(kind, rig, state, thread);
  if (remoteLifecycle({ dir, kind, rig, state, thread, to, peers, rest })) return;
  postLocalLifecycle({ dir, kind, rig, state, thread, to, rest });
}

function postLocalLifecycle(options: {
  dir: string;
  kind: MeshKind;
  rig: string;
  state: ReturnType<typeof threadAnchor>['state'];
  thread: string;
  to: string;
  rest: string[];
}): void {
  const request = options.state.request;
  if (request === undefined) throw new CommandError('', EXIT.usage);
  const anchor = resolveAnchor(options.dir, options.state, options.thread);
  const posted = postEnvelope({
    dir: anchor,
    pinStore: anchor !== options.dir,
    kind: options.kind,
    thread: options.thread,
    from: options.rig,
    to: options.to,
    title: `${options.kind === 'result' ? 'result' : options.kind}: ${request.title}`,
    body: flagValue(options.rest, '--body'),
    evidence: options.kind === 'result' ? parseRefs(options.rest, '--ev') : undefined,
  });
  if (posted.error !== undefined) {
    console.error(`error: ${posted.error}`);
    throw new CommandError('', EXIT.error);
  }
  console.log(`${options.kind} ${posted.id} → ${options.to} (thread ${options.thread})`);
  if (options.kind === 'result') shipCapability(anchor, options.dir, options.thread);
}

function cmdWait(dir: string, args: string[]): void {
  const thread = args.at(0);
  if (thread === undefined) {
    console.error('usage: bro mesh wait <thread> [--json] [--no-pull]');
    throw new CommandError('', EXIT.usage);
  }
  const { common, peers } = commonSetup(dir);
  const state = meshThread(dir, peers, thread, {
    gitCommon: common,
    pull: !args.includes('--no-pull'),
  });
  for (const e of state.errors) {
    console.error(`! ${e}`);
  }
  if (args.includes('--json')) {
    console.log(
      JSON.stringify(
        { thread, stage: state.stage, turn: state.turn, envelopes: state.envelopes },
        null,
        2
      )
    );
    return;
  }
  if (state.request === undefined) {
    console.log(`${thread}: no request visible — pull peers or check the id`);
    throw new CommandError('', EXIT.error);
  }
  const next = state.turn === undefined ? 'done' : `${state.turn}'s move`;
  console.log(`${thread}: ${state.stage} — ${next} (${state.envelopes.length} envelope(s))`);
}

export function runMeshCommand(argv: string[]): void | Promise<void> {
  const dir = process.cwd();
  const verb = argv.at(0);
  const rest = argv.slice(1);
  if (verb !== undefined && hasHelpFlag(rest)) {
    printUsage(USAGE, 0);
  }
  switch (verb) {
    case 'me':
      return cmdMe(dir);
    case 'peers': {
      const sub = rest.at(0);
      const subArgs = rest.slice(1);
      if (sub === 'list' || sub === undefined) {
        return cmdPeersList(dir);
      }
      if (sub === 'add') {
        return cmdPeersAdd(dir, subArgs);
      }
      if (sub === 'remove' || sub === 'rm') {
        return cmdPeersRemove(dir, subArgs);
      }
      break;
    }
    case 'add':
      // `bro mesh peers add` reads better; tolerate `bro mesh add`
      return cmdPeersAdd(dir, rest);
    case 'list':
      return cmdPeersList(dir);
    case 'pull':
      return cmdPull(dir);
    case 'inbox':
      return cmdInbox(dir, rest);
    case 'request':
      return cmdRequest(dir, rest);
    case 'claim':
      return cmdLifecycle(dir, 'claim', rest);
    case 'done':
      return cmdLifecycle(dir, 'result', rest);
    case 'accept':
      return cmdLifecycle(dir, 'accept', rest);
    case 'reject':
      return cmdLifecycle(dir, 'reject', rest);
    case 'wait':
      return cmdWait(dir, rest);
    default:
      break;
  }
  printUsage(
    USAGE,
    verb === undefined || verb === 'help' || verb === '--help' || verb === '-h' ? 0 : 2
  );
}
