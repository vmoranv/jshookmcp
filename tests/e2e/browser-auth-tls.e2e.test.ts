import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createServer, type Server } from 'node:https';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { request } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { createHash, X509Certificate } from 'node:crypto';
import { connect as connectBrowser } from 'rebrowser-puppeteer-core';
import { TEST_CERT_PEM, TEST_KEY_PEM } from '@tests/fixtures/tls-self-signed';
import { MCPTestClient } from '@tests/e2e/helpers/mcp-client';

const CHROME =
  process.env.CHROME_PATH ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const TOKEN = 'real-browser-token';
const COOKIE = 'session_cookie=real-browser-cookie';

interface Fixture {
  server: Server;
  baseUrl: string;
  port: number;
  requests: Array<{ path: string; authorization?: string; cookie?: string }>;
}

function json(res: import('node:http').ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function startFixture(kind: 'auth' | 'other'): Promise<Fixture> {
  const requests: Fixture['requests'] = [];
  const server = createServer({ key: TEST_KEY_PEM, cert: TEST_CERT_PEM }, (req, res) => {
    const url = req.url ?? '/';
    if (url === '/' && kind === 'auth') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': ['session_cookie=real-browser-cookie; Path=/; HttpOnly'],
        'cache-control': 'no-store',
      });
      res.end(
        `<!doctype html><script>localStorage.setItem('token', ${JSON.stringify(TOKEN)});</script>`,
      );
      return;
    }
    if (url.startsWith('/probe')) {
      requests.push({
        path: url,
        authorization:
          typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
        cookie: typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined,
      });
      json(res, {
        ok: true,
        kind,
        authorization: req.headers.authorization ?? null,
        cookie: req.headers.cookie ?? null,
      });
      return;
    }
    json(res, { ok: true, kind });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fixture server did not bind');
  const port = address.port;
  return { server, baseUrl: `https://localhost:${port}`, port, requests };
}

async function closeFixture(fixture: Fixture | null): Promise<void> {
  if (!fixture) return;
  fixture.server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    fixture.server.close((error) => (error ? reject(error) : resolve())),
  );
}

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createNetServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
    });
    server.once('error', reject);
  });
}

async function waitForChrome(port: number): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      await new Promise<void>((resolve, reject) => {
        const req = request({ hostname: '127.0.0.1', port, path: '/json/version' }, (res) => {
          res.resume();
          res.once('end', () =>
            res.statusCode === 200 ? resolve() : reject(new Error('bad status')),
          );
        });
        req.once('error', reject);
        req.end();
      });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error('Chrome DevTools endpoint did not start');
}

const describeReal = process.env.E2E_REAL_BROWSER === '1' ? describe : describe.skip;

describeReal('Real Chrome TLS/browser auth integration', () => {
  let authFixture: Fixture | null = null;
  let otherFixture: Fixture | null = null;
  let profileDir = '';
  let certPath = '';
  let chrome: ChildProcess | null = null;
  let client: MCPTestClient | null = null;
  let browserUrl = '';

  beforeAll(async () => {
    authFixture = await startFixture('auth');
    otherFixture = await startFixture('other');
    profileDir = await mkdtemp(join(tmpdir(), 'jshook-real-chrome-'));
    certPath = join(profileDir, 'ca.pem');
    await writeFile(certPath, TEST_CERT_PEM, 'utf8');
    const cdpPort = await getFreePort();
    browserUrl = `http://127.0.0.1:${cdpPort}`;
    const spki = new X509Certificate(TEST_CERT_PEM).publicKey.export({
      type: 'spki',
      format: 'der',
    });
    const spkiPin = createHash('sha256').update(spki).digest('base64');
    chrome = spawn(
      CHROME,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        `--ignore-certificate-errors-spki-list=${spkiPin}`,
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${profileDir}`,
        'about:blank',
      ],
      { windowsHide: true, stdio: 'ignore' },
    );
    await waitForChrome(cdpPort);
    client = new MCPTestClient({ envOverrides: { NODE_EXTRA_CA_CERTS: certPath } });
    await client.connect();
    const attached = await client.call(
      'browser_attach',
      { browserURL: browserUrl, pageIndex: 0 },
      30_000,
    );
    expect(attached.result.status).toBe('PASS');
  }, 60_000);

  afterAll(async () => {
    try {
      await client?.cleanup();
    } finally {
      try {
        if (browserUrl) {
          const connected = await connectBrowser({ browserURL: browserUrl });
          await connected.close();
        }
      } catch {
        // Chrome may already have exited after browser_close.
      } finally {
        chrome?.kill();
        await Promise.all([closeFixture(authFixture), closeFixture(otherFixture)]);
        if (profileDir) {
          await rm(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        }
      }
    }
  });

  test('uses real Chrome localStorage and same-origin cookies for pinned HTTPS API probes', async () => {
    expect(authFixture).not.toBeNull();
    expect(otherFixture).not.toBeNull();
    expect(client).not.toBeNull();
    const c = client!;
    const auth = authFixture!;
    const other = otherFixture!;
    expect(
      (
        await c.call(
          'page_navigate',
          { url: auth.baseUrl, waitUntil: 'load', timeout: 20_000 },
          30_000,
        )
      ).result.status,
    ).toBe('PASS');

    const assertProbe = (parsed: unknown, path: string): void => {
      expect(parsed).toMatchObject({ success: true, results: { [path]: { status: 200 } } });
      const results = (parsed as { results: Record<string, { snippet?: string }> }).results;
      expect(results[path]?.snippet).toContain('"ok":true');
    };
    const autoCount = auth.requests.length;
    const auto = await c.call(
      'api_probe_batch',
      {
        baseUrl: auth.baseUrl,
        paths: ['/probe-auto'],
        includeBodyStatuses: [200],
        maxBodySnippetLength: 1000,
        networkPolicy: { allowPrivateNetwork: true, allowedHosts: [`localhost:${auth.port}`] },
      },
      30_000,
    );
    expect(auto.result.status).toBe('PASS');
    assertProbe(auto.parsed, '/probe-auto');
    expect(auth.requests).toHaveLength(autoCount + 1);
    expect(auth.requests.at(-1)).toEqual({
      path: '/probe-auto',
      authorization: `Bearer ${TOKEN}`,
      cookie: COOKIE,
    });

    const explicitCount = auth.requests.length;
    const explicit = await c.call(
      'api_probe_batch',
      {
        baseUrl: auth.baseUrl,
        paths: ['/probe-explicit'],
        headers: { Authorization: 'Bearer explicit-token' },
        includeBodyStatuses: [200],
        maxBodySnippetLength: 1000,
        networkPolicy: { allowPrivateNetwork: true, allowedHosts: [`localhost:${auth.port}`] },
      },
      30_000,
    );
    expect(explicit.result.status).toBe('PASS');
    assertProbe(explicit.parsed, '/probe-explicit');
    expect(auth.requests).toHaveLength(explicitCount + 1);
    expect(auth.requests.at(-1)).toEqual({
      path: '/probe-explicit',
      authorization: 'Bearer explicit-token',
      cookie: COOKIE,
    });

    const disabledCount = auth.requests.length;
    const disabled = await c.call(
      'api_probe_batch',
      {
        baseUrl: auth.baseUrl,
        paths: ['/probe-disabled'],
        autoInjectAuth: false,
        includeBodyStatuses: [200],
        maxBodySnippetLength: 1000,
        networkPolicy: { allowPrivateNetwork: true, allowedHosts: [`localhost:${auth.port}`] },
      },
      30_000,
    );
    expect(disabled.result.status).toBe('PASS');
    assertProbe(disabled.parsed, '/probe-disabled');
    expect(auth.requests).toHaveLength(disabledCount + 1);
    expect(auth.requests.at(-1)).toEqual({
      path: '/probe-disabled',
      authorization: undefined,
      cookie: COOKIE,
    });

    const crossCount = other.requests.length;
    const crossOrigin = await c.call(
      'api_probe_batch',
      {
        baseUrl: other.baseUrl,
        paths: ['/probe-cross-origin'],
        includeBodyStatuses: [200],
        maxBodySnippetLength: 1000,
        networkPolicy: { allowPrivateNetwork: true, allowedHosts: [`localhost:${other.port}`] },
      },
      30_000,
    );
    expect(crossOrigin.result.status).toBe('PASS');
    assertProbe(crossOrigin.parsed, '/probe-cross-origin');
    expect(other.requests).toHaveLength(crossCount + 1);
    expect(other.requests.at(-1)).toEqual({
      path: '/probe-cross-origin',
      authorization: undefined,
      cookie: undefined,
    });

    const authRequestCount = auth.requests.length;
    const wrongHostPath = '/probe-wrong-host';
    const wrongHost = await c.call(
      'api_probe_batch',
      {
        baseUrl: `https://127.0.0.1:${auth.port}`,
        paths: [wrongHostPath],
        networkPolicy: { allowPrivateNetwork: true, allowedHosts: [`127.0.0.1:${auth.port}`] },
      },
      30_000,
    );
    expect(wrongHost.result.status).toBe('PASS');
    expect(wrongHost.parsed).toMatchObject({
      success: true,
      results: { [wrongHostPath]: { status: -1 } },
    });
    const wrongHostResults = (
      wrongHost.parsed as {
        results: Record<string, { error?: string }>;
      }
    ).results;
    expect(wrongHostResults[wrongHostPath]?.error).toMatch(
      /certificate|hostname|subject alternative/i,
    );
    expect(auth.requests).toHaveLength(authRequestCount);
  });
});
