/**
 * The gateway's API surfaces — each under its OWN base path, so a
 * client's base URL picks the dialect and no base ever mixes two wire
 * shapes:
 *
 *    /anthropic/v1/messages               the Anthropic Messages surface
 *    /anthropic/v1/messages/count_tokens
 *    /openai/v1/chat/completions          the OpenAI chat surface
 *    /openai/v1/responses                 the OpenAI responses surface
 *    /systemone/v1/systemone              the typed-judgment surface
 *
 * The flat `/v1/…` address stays the legacy path: there the path itself
 * names the dialect. One model answers on EVERY surface — the mount picks
 * the WIRE a client speaks, the model id never changes (a LiteLLM-style
 * proxy: one model, many dialects).
 */

/** The wire dialects the gateway can speak. */
export const API_SURFACES = ['anthropic', 'openai', 'systemone'] as const;
export type ApiSurface = (typeof API_SURFACES)[number];

/** A surface's base path — the mount every endpoint of that wire sits
 *  under ('/anthropic', '/openai', '/systemone'). */
export const surfaceMount = (surface: ApiSurface): string => `/${surface}`;

/** The surface a request path names, and the path under it. An undefined
 *  surface is the legacy flat address ('/v1/…'). */
export function resolveSurface(pathname: string): {
  surface: ApiSurface | undefined;
  path: string;
} {
  const match = API_SURFACES.map(surface => ({ surface, mount: surfaceMount(surface) })).find(
    ({ mount }) => pathname === mount || pathname.startsWith(`${mount}/`)
  );
  return match === undefined
    ? { surface: undefined, path: pathname }
    : { surface: match.surface, path: pathname.slice(match.mount.length) };
}

/** The endpoints each surface owns. A mounted base speaks ONE dialect:
 *  the anthropic base never answers a chat completion, the openai base
 *  never answers a message — a client that mixes them gets a 404 that
 *  names the right address, never a wrong-shaped answer. The catalog
 *  belongs to both: a model is listed wherever it can be served. */
export const SURFACE_ENDPOINTS: Record<ApiSurface, readonly string[]> = {
  anthropic: ['POST /v1/messages', 'POST /v1/messages/count_tokens', 'GET /v1/models'],
  openai: ['POST /v1/chat/completions', 'POST /v1/responses', 'GET /v1/models'],
  // the typed-judgment surface has no gateway endpoint yet — the judge
  // facade answers it in-process; the mount is claimed so a systemone
  // client never lands on an anthropic-shaped answer
  systemone: [],
};

/** Is this path a provider-plane path?
 *
 * The flat '/v1/…' address is the legacy, dialect-selected path and stays
 * open because the endpoint itself names the wire. A mounted address is
 * different: the mount has already selected the wire, so only endpoints in
 * that wire's catalog may reach the provider. In particular, this prevents
 * forwarding `/anthropic/v1/responses` (or
 * `/openai/v1/messages`) after `forwardUpstream` removes the mount.
 */
export function isProviderPath(pathname: string): boolean {
  const { surface, path } = resolveSurface(pathname);
  if (!path.startsWith('/v1/')) {
    return false;
  }
  if (surface === undefined) {
    return true;
  }
  return SURFACE_ENDPOINTS[surface].some(
    endpoint => endpoint.slice(endpoint.indexOf(' ') + 1) === path
  );
}

/** The path the wire's own endpoint sits at, under its mount — the
 *  address a client of that dialect is told to use. */
export function surfaceAddress(surface: ApiSurface, endpoint: string): string {
  return `${surfaceMount(surface)}${endpoint}`;
}
