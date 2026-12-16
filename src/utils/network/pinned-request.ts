import * as http from 'node:http';
import * as https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import type { Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

export interface PinnedRequestOptions {
  address: string;
  timeoutMs: number;
  maxBytes: number;
  signal?: AbortSignal;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  truncate?: boolean;
  readBody?: (status: number, headers: http.IncomingHttpHeaders) => boolean;
}

export interface PinnedTextResponse {
  status: number;
  statusText: string;
  headers: http.IncomingHttpHeaders;
  text: string;
  truncated: boolean;
}

/** Use the authorized address while retaining the URL hostname for Host and TLS/SNI. */
export function createPinnedLookup(address: string): LookupFunction {
  const family = isIP(address);
  if (family === 0) throw new Error('Pinned request requires a valid IP address');
  return (_hostname, options, callback): void => {
    if (typeof options === 'object' && options.all) {
      callback(null, [{ address, family }]);
    } else {
      callback(null, address, family);
    }
  };
}

/** One hop only. Callers authorize each redirect before making another request. */
export function requestPinnedText(
  url: URL,
  options: PinnedRequestOptions,
): Promise<PinnedTextResponse> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return Promise.reject(new Error('Pinned request only supports HTTP(S)'));
  }
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0) {
    return Promise.reject(new Error('Pinned request maxBytes must be a non-negative integer'));
  }
  if (url.username || url.password) {
    return Promise.reject(new Error('Credentials in request URLs are not supported'));
  }

  return new Promise((resolve, reject) => {
    let request: http.ClientRequest | undefined;
    let response: http.IncomingMessage | undefined;
    let decoder: Transform | undefined;
    let settled = false;

    const finish = (error?: Error, value?: PinnedTextResponse): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      decoder?.destroy();
      response?.destroy();
      request?.destroy();
      if (error) reject(error);
      else if (value) resolve(value);
    };
    const onAbort = (): void => {
      const error = new Error('The operation was aborted', { cause: options.signal?.reason });
      error.name = 'AbortError';
      finish(error);
    };
    const timer = setTimeout(() => {
      const error = new Error(
        'Request timed out after ' + options.timeoutMs + 'ms: ' + url.toString(),
      );
      error.name = 'TimeoutError';
      finish(error);
    }, options.timeoutMs);
    timer.unref();
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const hostname = url.hostname.replace(/^\[|\]$/g, '');
      const factory = url.protocol === 'https:' ? https.request : http.request;
      request = factory(
        {
          protocol: url.protocol,
          hostname,
          port: url.port || undefined,
          path: url.pathname + url.search,
          method: options.method ?? 'GET',
          headers: { ...options.headers, 'accept-encoding': 'gzip, deflate, br' },
          lookup: createPinnedLookup(options.address),
          agent: false,
          ...(url.protocol === 'https:' && isIP(hostname) === 0 ? { servername: hostname } : {}),
        },
        (incoming) => {
          incoming.on('error', (error) => {
            finish(error);
          });
          if (settled) {
            incoming.destroy();
            return;
          }
          response = incoming;
          incoming.on('aborted', () => {
            finish(new Error('Response aborted before completion'));
          });
          incoming.on('close', () => {
            if (!incoming.complete) finish(new Error('Response closed before completion'));
          });
          try {
            const result: PinnedTextResponse = {
              status: incoming.statusCode ?? 0,
              statusText: incoming.statusMessage ?? '',
              headers: incoming.headers,
              text: '',
              truncated: false,
            };
            const wantsBody = options.readBody
              ? options.readBody(result.status, result.headers)
              : result.status >= 200 && result.status < 300;
            if (!wantsBody) {
              finish(undefined, result);
              return;
            }
            const encoding = String(incoming.headers['content-encoding'] ?? 'identity')
              .trim()
              .toLowerCase();
            if (encoding === 'gzip' || encoding === 'x-gzip') decoder = createGunzip();
            else if (encoding === 'deflate') decoder = createInflate();
            else if (encoding === 'br') decoder = createBrotliDecompress();
            else if (encoding !== 'identity') {
              throw new Error('Unsupported response content encoding: ' + encoding);
            }
            const chunks: Buffer[] = [];
            let totalBytes = 0;
            const complete = (truncated: boolean): void => {
              if (settled) return;
              result.text = Buffer.concat(chunks, totalBytes).toString('utf8');
              result.truncated = truncated;
              finish(undefined, result);
            };
            const body = decoder ?? incoming;
            body.on('data', (chunk: Buffer | string) => {
              if (settled) return;
              const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              const remaining = options.maxBytes - totalBytes;
              if (data.length > remaining) {
                if (!options.truncate) {
                  finish(
                    new Error('Response too large: exceeds ' + options.maxBytes + ' byte limit'),
                  );
                  return;
                }
                chunks.push(data.subarray(0, remaining));
                totalBytes += remaining;
                complete(true);
                return;
              }
              chunks.push(data);
              totalBytes += data.length;
            });
            body.on('end', () => {
              complete(false);
            });
            if (decoder) {
              // Limit encoded input as well as decoded output; allow compression framing overhead.
              let encodedBytes = 0;
              const encodedLimit = Math.max(options.maxBytes + 65_536, 65_536);
              incoming.on('data', (chunk: Buffer) => {
                encodedBytes += chunk.length;
                if (encodedBytes > encodedLimit) finish(new Error('Encoded response too large'));
              });
              decoder.on('error', (error) => {
                finish(error);
              });
              incoming.pipe(decoder);
            }
          } catch (error) {
            finish(error instanceof Error ? error : new Error(String(error)));
          }
        },
      );
      request.on('error', (error) => {
        finish(error);
      });
      request.end(options.body);
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
