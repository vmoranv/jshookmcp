import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { gzipSync, deflateSync, brotliCompressSync } from 'node:zlib';
import type { RequestOptions } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinnedLookup, requestPinnedText } from '@utils/network/pinned-request';
import { TEST_URLS, TEST_HTTP_URLS } from '@tests/shared/test-urls';

const { httpRequest, httpsRequest } = vi.hoisted(() => ({
  httpRequest: vi.fn(),
  httpsRequest: vi.fn(),
}));
vi.mock('node:http', () => ({ request: httpRequest }));
vi.mock('node:https', () => ({ request: httpsRequest }));

function mockRequest(headers: Record<string, string> = {}) {
  const request = Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() });
  const response = Object.assign(new PassThrough(), {
    statusCode: 200,
    statusMessage: 'OK',
    headers,
    complete: false,
    destroy: vi.fn(),
  });
  httpsRequest.mockImplementation((_options, callback) => {
    queueMicrotask(() => callback(response));
    return request;
  });
  httpRequest.mockImplementation((_options, callback) => {
    queueMicrotask(() => callback(response));
    return request;
  });
  return { request, response };
}

const options = { address: '93.184.216.34', timeoutMs: 100, maxBytes: 4 };

describe('pinned request', () => {
  beforeEach(() => vi.resetAllMocks());
  afterEach(() => vi.useRealTimers());

  it('keeps the TLS hostname and returns only the authorized address from lookup', async () => {
    const { response } = mockRequest();
    const pending = requestPinnedText(new URL(TEST_URLS.root), options);
    await Promise.resolve();
    response.emit('data', Buffer.from('ok'));
    response.complete = true;
    response.emit('end');
    expect((await pending).text).toBe('ok');
    const requestOptions = httpsRequest.mock.calls[0]![0] as RequestOptions & {
      servername: string;
    };
    expect(requestOptions.hostname).toBe(new URL(TEST_URLS.root).hostname);
    expect(requestOptions.servername).toBe(new URL(TEST_URLS.root).hostname);
    expect(requestOptions.agent).toBe(false);
    const lookup = createPinnedLookup(options.address);
    const single = vi.fn();
    lookup('ignored', {}, single);
    expect(single).toHaveBeenCalledWith(null, options.address, 4);
    const all = vi.fn();
    lookup('ignored', { all: true }, all);
    expect(all).toHaveBeenCalledWith(null, [{ address: options.address, family: 4 }]);
  });

  it('rejects a multibyte response while streaming and destroys both ends', async () => {
    const { request, response } = mockRequest();
    const pending = requestPinnedText(new URL(TEST_URLS.root), options);
    const failure = expect(pending).rejects.toThrow('4 byte limit');
    await Promise.resolve();
    response.emit('data', Buffer.from('中'));
    response.emit('data', Buffer.from('文'));
    await failure;
    expect(request.destroy).toHaveBeenCalledOnce();
    expect(response.destroy).toHaveBeenCalledOnce();
  });

  it('cancels redirect responses before reading their body', async () => {
    const { request, response } = mockRequest();
    response.statusCode = 302;
    const result = await requestPinnedText(new URL(TEST_HTTP_URLS.root), options);
    expect(result.status).toBe(302);
    expect(result.text).toBe('');
    expect(response.listenerCount('data')).toBe(0);
    expect(request.destroy).toHaveBeenCalledOnce();
    expect(response.destroy).toHaveBeenCalledOnce();
  });

  it('times out during body receipt and destroys the response', async () => {
    vi.useFakeTimers();
    const { request, response } = mockRequest();
    const pending = requestPinnedText(new URL(TEST_URLS.root), options);
    const failure = expect(pending).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(101);
    await failure;
    expect(request.destroy).toHaveBeenCalledOnce();
    expect(response.destroy).toHaveBeenCalledOnce();
  });

  it('supports caller cancellation and bounded truncation', async () => {
    const { response } = mockRequest();
    const pending = requestPinnedText(new URL(TEST_URLS.root), { ...options, truncate: true });
    await Promise.resolve();
    response.emit('data', Buffer.from('abcdef'));
    expect(await pending).toMatchObject({ text: 'abcd', truncated: true });

    const { request } = mockRequest();
    const controller = new AbortController();
    const aborted = requestPinnedText(new URL(TEST_URLS.root), {
      ...options,
      signal: controller.signal,
    });
    const failure = expect(aborted).rejects.toThrow('aborted');
    controller.abort();
    await failure;
    expect(request.destroy).toHaveBeenCalledOnce();
  });

  it.each([
    ['gzip', gzipSync],
    ['deflate', deflateSync],
    ['br', brotliCompressSync],
  ] as const)('decodes %s while enforcing the decoded byte bound', async (encoding, encode) => {
    const { response } = mockRequest({ 'content-encoding': encoding });
    const pending = requestPinnedText(new URL(TEST_URLS.root), options);
    await Promise.resolve();
    response.complete = true;
    response.end(encode(Buffer.from('ok')));
    expect((await pending).text).toBe('ok');

    const oversized = mockRequest({ 'content-encoding': encoding });
    const rejected = requestPinnedText(new URL(TEST_URLS.root), options);
    const failure = expect(rejected).rejects.toThrow('4 byte limit');
    await Promise.resolve();
    oversized.response.complete = true;
    oversized.response.end(encode(Buffer.from('a'.repeat(65_536))));
    await failure;
    expect(oversized.response.destroy).toHaveBeenCalled();
  });

  it('closes a response delivered after cancellation', async () => {
    const { request, response } = mockRequest();
    const controller = new AbortController();
    const pending = requestPinnedText(new URL(TEST_URLS.root), {
      ...options,
      signal: controller.signal,
    });
    const failure = expect(pending).rejects.toThrow('aborted');
    controller.abort();
    await failure;
    expect(request.destroy).toHaveBeenCalledOnce();
    expect(response.destroy).toHaveBeenCalledOnce();
    expect(response.listenerCount('data')).toBe(0);
  });

  it('rejects a body policy exception and cleans up the response', async () => {
    const { request, response } = mockRequest();
    await expect(
      requestPinnedText(new URL(TEST_URLS.root), {
        ...options,
        readBody: () => {
          throw new Error('invalid response policy');
        },
      }),
    ).rejects.toThrow('invalid response policy');
    expect(request.destroy).toHaveBeenCalledOnce();
    expect(response.destroy).toHaveBeenCalledOnce();
  });

  it('rejects premature response closure', async () => {
    const { response } = mockRequest();
    const pending = requestPinnedText(new URL(TEST_URLS.root), options);
    const failure = expect(pending).rejects.toThrow('before completion');
    await Promise.resolve();
    response.emit('close');
    await failure;
  });
});
