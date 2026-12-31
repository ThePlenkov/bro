/** artifact-http — bounded tarball transport for BRO-66 artifacts.
 *
 *  The tarball URL is registry data, but the tree hash pin is the trust
 *  decision. This transport therefore follows a small explicit redirect
 *  chain, refuses userinfo, bounds every byte stream before decode, and
 *  reports transport details without query strings or credentials.
 */
import { type IncomingMessage, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createGunzip } from 'node:zlib';
import { artifactFailure, type ArtifactContext, locatorDetails } from './artifact-context.ts';
import type { RegistryArtifactLocator } from './resolution.ts';

const MAX_HTTP_REDIRECTS = 5;

interface HttpResult {
  bytes?: Buffer;
  redirect?: string;
  error?: string;
  status?: number;
  tooLarge?: boolean;
}

interface HttpRequestInput {
  url: URL;
  timeoutMs: number;
  maxBytes: number;
}

interface DownloadPosition {
  url: URL;
  redirects: number;
}

function finishOnce(resolve: (result: HttpResult) => void): (result: HttpResult) => void {
  let settled = false;
  return result => {
    if (settled) return;
    settled = true;
    resolve(result);
  };
}

function collectResponse(
  res: IncomingMessage,
  finish: (result: HttpResult) => void,
  maxBytes: number
): void {
  const chunks: Buffer[] = [];
  let bytes = 0;
  res.on('data', chunk => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > maxBytes) {
      res.destroy();
      finish({ error: `artifact response exceeds ${maxBytes} bytes`, tooLarge: true });
      return;
    }
    chunks.push(buffer);
  });
  res.on('end', () => {
    finish({ bytes: Buffer.concat(chunks), status: res.statusCode });
  });
  res.on('error', err => {
    finish({ error: err.message });
  });
}

function redirectLocation(location: string, base: URL): string | null {
  try {
    return new URL(location, base).toString();
  } catch {
    return null;
  }
}

function redirectStatus(status: number): boolean {
  if (status < 300) return false;
  return status < 400;
}

function redirectHeader(status: number, location: string | string[] | undefined): string | null {
  if (!redirectStatus(status)) return null;
  if (typeof location !== 'string') return null;
  return location;
}

function responseRedirect(res: IncomingMessage, base: URL): string | null | undefined {
  const status = res.statusCode ?? 0;
  const location = redirectHeader(status, res.headers.location);
  if (location === null) return undefined;
  res.destroy();
  return redirectLocation(location, base);
}

function requestOnce(input: HttpRequestInput): Promise<HttpResult> {
  return new Promise(resolve => {
    const settle = finishOnce(resolve);
    let timer: NodeJS.Timeout | undefined;
    const finish = (result: HttpResult): void => {
      if (timer !== undefined) clearTimeout(timer);
      settle(result);
    };
    const transport = input.url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = transport(input.url, { method: 'GET' }, res => {
      const redirect = responseRedirect(res, input.url);
      if (redirect !== undefined) {
        finish(
          redirect === null
            ? { error: 'redirect location is invalid', status: res.statusCode }
            : { redirect, status: res.statusCode }
        );
        return;
      }
      collectResponse(res, finish, input.maxBytes);
    });
    timer = setTimeout(() => {
      req.destroy(new Error(`timed out after ${input.timeoutMs}ms`));
    }, input.timeoutMs);
    req.on('error', err => {
      finish({ error: err.message });
    });
    req.end();
  });
}

function artifactHttpUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    const valid = [
      ['http:', 'https:'].includes(url.protocol),
      url.username === '',
      url.password === '',
    ];
    return valid.every(Boolean) ? url : null;
  } catch {
    return null;
  }
}

function successfulBytes(result: HttpResult): Buffer | null {
  if (result.bytes === undefined) return null;
  const status = result.status ?? 0;
  if (status < 200) return null;
  if (status >= 300) return null;
  return result.bytes;
}

function failDownload(ctx: ArtifactContext, result: HttpResult): never {
  const tooLarge = result.tooLarge === true;
  artifactFailure({
    plugin: ctx.plugin,
    code: tooLarge ? 'fetch.artifact_too_large' : 'fetch.artifact_failed',
    message: tooLarge
      ? 'artifact tarball download exceeds its byte bound'
      : 'artifact tarball download failed',
    details: {
      ...locatorDetails(ctx.locator),
      ...(result.status === undefined ? {} : { status: result.status }),
      cause: result.error ?? `HTTP status ${result.status ?? 'unknown'}`,
    },
  });
}

function invalidTarballUrl(ctx: ArtifactContext): never {
  artifactFailure({
    plugin: ctx.plugin,
    code: 'fetch.artifact_invalid',
    message: 'artifact tarball URL is invalid',
    details: {
      ...locatorDetails(ctx.locator),
      issue: 'tarball URL must be http(s) and must not carry userinfo',
    },
  });
}

function redirectFailure(ctx: ArtifactContext): never {
  artifactFailure({
    plugin: ctx.plugin,
    code: 'fetch.artifact_failed',
    message: 'artifact tarball redirect chain failed',
    details: {
      ...locatorDetails(ctx.locator),
      maxRedirects: MAX_HTTP_REDIRECTS,
    },
  });
}

async function downloadPosition(ctx: ArtifactContext, position: DownloadPosition): Promise<Buffer> {
  const result = await requestOnce({
    url: position.url,
    timeoutMs: ctx.options.timeoutMs,
    maxBytes: ctx.options.maxArtifactBytes,
  });
  const bytes = successfulBytes(result);
  if (bytes !== null) return bytes;
  if (result.redirect === undefined) failDownload(ctx, result);
  if (position.redirects === MAX_HTTP_REDIRECTS) redirectFailure(ctx);
  const next = artifactHttpUrl(result.redirect);
  if (next === null) redirectFailure(ctx);
  return downloadPosition(ctx, { url: next, redirects: position.redirects + 1 });
}

async function downloadHttpBytes(urlText: string, ctx: ArtifactContext): Promise<Buffer> {
  const current = artifactHttpUrl(urlText);
  if (current === null) invalidTarballUrl(ctx);
  return downloadPosition(ctx, { url: current, redirects: 0 });
}

interface GunzipResult {
  bytes?: Buffer;
  error?: string;
  tooLarge?: boolean;
}

function gunzipBounded(bytes: Buffer, maxBytes: number): Promise<GunzipResult> {
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (result: GunzipResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const gunzip = createGunzip();
    gunzip.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        gunzip.destroy();
        finish({ error: `uncompressed artifact exceeds ${maxBytes} bytes`, tooLarge: true });
        return;
      }
      chunks.push(chunk);
    });
    gunzip.on('end', () => {
      finish({ bytes: Buffer.concat(chunks) });
    });
    gunzip.on('error', err => {
      finish({ error: err.message });
    });
    gunzip.end(bytes);
  });
}

function failGzip(
  ctx: ArtifactContext,
  locator: RegistryArtifactLocator,
  inflated: GunzipResult
): never {
  const tooLarge = inflated.tooLarge === true;
  artifactFailure({
    plugin: ctx.plugin,
    code: tooLarge ? 'fetch.artifact_too_large' : 'fetch.artifact_invalid',
    message: tooLarge
      ? 'artifact tarball gzip payload exceeds its byte bound'
      : 'artifact tarball gzip payload is invalid',
    details: {
      ...locatorDetails(locator),
      cause: inflated.error ?? 'unknown gzip error',
    },
  });
}

function gzipMagic(bytes: Buffer): boolean {
  if (bytes.length < 2) return false;
  if (bytes[0] !== 0x1f) return false;
  return bytes[1] === 0x8b;
}

export async function tarballArchive(ctx: ArtifactContext): Promise<{ bytes: Buffer }> {
  const locator = ctx.locator;
  if (locator.type !== 'tarball') {
    throw new TypeError('tarball handler received a non-tarball locator');
  }
  const downloaded = await downloadHttpBytes(locator.url, ctx);
  if (!gzipMagic(downloaded)) return { bytes: downloaded };
  const inflated = await gunzipBounded(downloaded, ctx.options.maxArtifactBytes);
  if (inflated.bytes !== undefined) return { bytes: inflated.bytes };
  failGzip(ctx, locator, inflated);
}
