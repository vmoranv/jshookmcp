import type { CodeCollector } from '@server/domains/shared/modules/collector';
import { requestPinnedText } from '@utils/network/pinned-request';
import { awaitWithSignal } from '@utils/async';
import {
  isLocalSsrfBypassEnabled,
  isPrivateHost,
  resolveNetworkTargets,
} from '@utils/network/ssrf-policy';

export const SOURCE_MAP_MAX_BYTES = 20 * 1024 * 1024;
const SOURCE_MAP_TIMEOUT_MS = 10_000;
const SOURCE_MAP_MAX_REDIRECTS = 5;

/** Resolve and validate once; the returned address is used for the connection. */
async function authorizeSourceMapUrl(url: string): Promise<{ parsedUrl: URL; address: string }> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error('Invalid URL: ' + url);
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('Blocked: unsupported protocol "' + parsedUrl.protocol + '"');
  }
  const target = await resolveNetworkTargets(url).catch((error) => {
    throw new Error('SSRF blocked: unable to resolve ' + parsedUrl.hostname, { cause: error });
  });
  const address = target.addresses[0];
  if (!address) throw new Error('DNS resolution failed: ' + target.hostname);
  if (
    !isLocalSsrfBypassEnabled() &&
    (isPrivateHost(target.hostname) || target.addresses.some(isPrivateHost))
  ) {
    throw new Error('SSRF blocked: "' + target.hostname + '" resolves to a protected address');
  }
  return { parsedUrl: target.parsedUrl, address };
}

export async function validateSourceMapFetchUrl(url: string): Promise<void> {
  await awaitWithSignal(
    () => authorizeSourceMapUrl(url),
    AbortSignal.timeout(SOURCE_MAP_TIMEOUT_MS),
  );
}

/** Apply the same decoded-byte limit to embedded maps before JSON parsing. */
export function decodeSourceMapDataUri(dataUri: string): string {
  const commaIndex = dataUri.indexOf(',');
  if (commaIndex === -1) throw new Error('Invalid data URI source map');
  const metadata = dataUri.slice(0, commaIndex);
  const dataPart = dataUri.slice(commaIndex + 1);
  if (dataPart.length > SOURCE_MAP_MAX_BYTES * 3) {
    throw new Error('SourceMap response too large');
  }
  const decoded = /;base64/i.test(metadata)
    ? Buffer.from(dataPart, 'base64').toString('utf8')
    : decodeURIComponent(dataPart);
  if (Buffer.byteLength(decoded, 'utf8') > SOURCE_MAP_MAX_BYTES) {
    throw new Error('SourceMap response too large');
  }
  return decoded;
}

/** Auth retry reads only cookies scoped to the requested URL, then uses the same pinned transport. */
export async function fetchSourceMapTextSecure(
  resolvedUrl: string,
  collector: CodeCollector,
): Promise<string> {
  const signal = AbortSignal.timeout(SOURCE_MAP_TIMEOUT_MS);
  let currentUrl = resolvedUrl;
  for (let hops = 0; hops <= SOURCE_MAP_MAX_REDIRECTS; hops += 1) {
    const target = await awaitWithSignal(() => authorizeSourceMapUrl(currentUrl), signal);
    signal.throwIfAborted();
    const request = (cookie?: string) =>
      requestPinnedText(target.parsedUrl, {
        address: target.address,
        signal,
        timeoutMs: SOURCE_MAP_TIMEOUT_MS,
        maxBytes: SOURCE_MAP_MAX_BYTES,
        ...(cookie ? { headers: { Cookie: cookie } } : {}),
      });
    let response = await request();
    if (response.status === 401 || response.status === 403) {
      const page = await awaitWithSignal(() => collector.getActivePage(), signal);
      let sameOrigin = false;
      try {
        sameOrigin = new URL(page.url()).origin === target.parsedUrl.origin;
      } catch {
        /* No matching page origin. */
      }
      if (!sameOrigin) throw new Error('HTTP ' + response.status + ' ' + response.statusText);
      const cookies = await awaitWithSignal(
        () => page.cookies(target.parsedUrl.toString()),
        signal,
      );
      const cookie = cookies.map((entry) => entry.name + '=' + entry.value).join('; ');
      if (cookie) response = await request(cookie);
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.location;
      if (!location) throw new Error('Redirect ' + response.status + ' without Location header');
      if (hops === SOURCE_MAP_MAX_REDIRECTS) throw new Error('Too many SourceMap redirects');
      currentUrl = new URL(location, target.parsedUrl).toString();
      continue;
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error('HTTP ' + response.status + ' ' + response.statusText);
    }
    return response.text;
  }
  return Promise.reject(new Error('Too many SourceMap redirects'));
}
