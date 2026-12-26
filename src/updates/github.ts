import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { Agent, get } from 'node:https';
import type { IncomingMessage } from 'node:http';
import { pipeline } from 'node:stream/promises';

export const repository = 'https://github.com/ZhuchenZhong/NovelCreater';
const releases = repository + '/releases';
export const stable = /^(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})$/u;
export const hexDigest = /^[0-9a-f]{64}$/u;
export const packageName = (version: string) => 'NovelCreater-' + version + '-win-x64';
export interface Release {
  format: 1; version: string; file: string; bytes: number;
  sha256: string; manifestSha256: string; commit: string;
}
export function compareVersions(a: string, b: string) {
  if (!stable.test(a) || !stable.test(b)) throw new UpdateError('invalid');
  const other = b.split('.').map(Number);
  for (const [index, n] of a.split('.').entries()) {
    const diff = Number(n) - other[index]!;
    if (diff !== 0) return diff;
  }
  return 0;
}

export class UpdateError extends Error {
  constructor(readonly reason: 'invalid' | 'integrity' | 'network' | 'missing' | 'limited' | 'storage' | 'dependency') {
    super(reason);
  }
}

// Use only public HTTPS endpoints. No GitHub CLI, cookies, application tokens or model credentials.
export type Request = (url: string, signal: AbortSignal) => Promise<IncomingMessage>;
export const request: Request = (url, signal) => new Promise((resolve, reject) => {
  const proxy = process.env.NOVEL_UPDATE_PROXY;
  const agent = new Agent({ keepAlive: false, ...(proxy && { proxyEnv: { HTTPS_PROXY: proxy } }) });
  const req = get(url, { signal, agent, headers: { 'User-Agent': 'NovelCreater-updater', 'Accept-Encoding': 'identity' } }, resolve);
  req.on('error', reject);
  req.setTimeout(45_000, () => req.destroy(new UpdateError('network')));
});
const redirected = (status?: number) => [301, 302, 303, 307, 308].includes(status ?? 0);
function rejectResponse(response: IncomingMessage): never {
  response.destroy();
  if (response.statusCode === 404) throw new UpdateError('missing');
  if (response.statusCode === 429 || response.statusCode === 403) throw new UpdateError('limited');
  throw new UpdateError('network');
}
export async function asset(release: string, file: string, signal: AbortSignal, send: Request) {
  let url = releases + '/download/v' + release + '/' + file;
  for (let i = 0; i < 4; i++) {
    const response = await send(url, signal);
    if (response.statusCode === 200) return response;
    if (!redirected(response.statusCode) || !response.headers.location) rejectResponse(response);
    response.destroy();
    const next = new URL(response.headers.location, url);
    if (next.protocol !== 'https:' || next.port || next.username || next.password ||
      !['release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(next.hostname)) throw new UpdateError('invalid');
    url = next.href;
  }
  throw new UpdateError('invalid');
}

// GitHub's stable permalink avoids consuming the shared unauthenticated REST quota.
// Resolve the tag once; never combine a manifest and a ZIP from two different "latest" releases.
export async function latestVersion(signal: AbortSignal, send: Request = request): Promise<string> {
  const response = await send(releases + '/latest', signal);
  const location = response.headers.location;
  if (!redirected(response.statusCode) || !location) rejectResponse(response);
  response.destroy();
  const url = new URL(location, releases + '/latest').href;
  if (url === releases || url === releases + '/') throw new UpdateError('missing');
  const prefix = releases + '/tag/v', version = url.slice(prefix.length);
  if (!url.startsWith(prefix) || !stable.test(version)) throw new UpdateError('invalid');
  return version;
}
export async function releaseInfo(version: string, signal: AbortSignal, send: Request = request): Promise<Release> {
  if (!stable.test(version)) throw new UpdateError('invalid');
  const response = await asset(version, 'windows-x64.json', signal, send);
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response) {
    if ((bytes += chunk.length) > 8192) throw new UpdateError('invalid');
    chunks.push(chunk);
  }
  let value: Release;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new UpdateError('invalid'); }
  if (value?.format !== 1 || value.version !== version || value.file !== packageName(version) + '.zip' ||
    !Number.isSafeInteger(value.bytes) || value.bytes <= 0 || value.bytes > 512 * 1024 * 1024 ||
    typeof value.sha256 !== 'string' || !hexDigest.test(value.sha256) ||
    typeof value.manifestSha256 !== 'string' || !hexDigest.test(value.manifestSha256) ||
    typeof value.commit !== 'string' || !/^[0-9a-f]{40}$/u.test(value.commit)) throw new UpdateError('invalid');
  return { format: 1, version, file: value.file, bytes: value.bytes, sha256: value.sha256,
    manifestSha256: value.manifestSha256, commit: value.commit };
}

export async function saveChecked(response: IncomingMessage, path: string, expected: { sha256: string; bytes: number } | { sha512: string },
  signal: AbortSignal, progress?: (received: number) => void) {
  if (response.statusCode !== 200) rejectResponse(response);
  const isZip = 'sha256' in expected, max = isZip ? expected.bytes : 64 * 1024 * 1024;
  if (Number(response.headers['content-length']) > max) {
    response.destroy();
    throw new UpdateError('integrity');
  }
  const hash = createHash(isZip ? 'sha256' : 'sha512');
  let n = 0;
  await pipeline(response, async function* (chunks) {
    for await (const chunk of chunks) {
      n += chunk.length;
      if (n > max) throw new UpdateError('integrity');
      hash.update(chunk); progress?.(n);
      yield chunk;
    }
  }, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal });
  if (isZip ? n !== expected.bytes || hash.digest('hex') !== expected.sha256 : hash.digest('base64') !== expected.sha512) {
    throw new UpdateError('integrity');
  }
}
