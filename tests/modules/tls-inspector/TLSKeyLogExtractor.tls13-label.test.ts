import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TLSKeyLogExtractor } from '@modules/tls-inspector/TLSKeyLogExtractor';
import { TlsInspectorTlsHandlers } from '@server/domains/tls-inspector/handlers/tls-handlers';

describe('TLSKeyLogExtractor TLS 1.3 multi-label hot cache', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('distinguishes multiple TLS 1.3 secrets sharing one clientRandom by label', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'jshook-tls13-'));
    tempDirs.push(dir);
    const keyLogPath = join(dir, 'sslkeylog.log');

    const randomHex = 'a1'.repeat(32);
    const hsSecret = '11'.repeat(32);
    const appClientSecret = '22'.repeat(32);
    const appServerSecret = '33'.repeat(32);

    await writeFile(
      keyLogPath,
      [
        `CLIENT_HANDSHAKE_TRAFFIC_SECRET ${randomHex} ${hsSecret}`,
        `CLIENT_TRAFFIC_SECRET_0 ${randomHex} ${appClientSecret}`,
        `SERVER_TRAFFIC_SECRET_0 ${randomHex} ${appServerSecret}`,
      ].join('\n'),
      'utf8',
    );

    const extractor = new TLSKeyLogExtractor(keyLogPath);
    await extractor.parseKeyLog();

    expect(extractor.lookupSecret(randomHex, 'CLIENT_HANDSHAKE_TRAFFIC_SECRET')).toBe(hsSecret);
    expect(extractor.lookupSecret(randomHex, 'CLIENT_TRAFFIC_SECRET_0')).toBe(appClientSecret);
    expect(extractor.lookupSecret(randomHex, 'SERVER_TRAFFIC_SECRET_0')).toBe(appServerSecret);
    expect(extractor.lookupSecret(randomHex, 'EXPORTER_SECRET')).toBeNull();
    expect(extractor.lookupSecret(randomHex)).toBe(hsSecret);

    const handlers = new TlsInspectorTlsHandlers({} as never);
    Reflect.set(handlers, 'keyLogExtractor', extractor);

    const res = (await handlers.handleTlsKeylogLookupSecret({
      clientRandom: randomHex,
      label: 'CLIENT_TRAFFIC_SECRET_0',
    })) as { ok: boolean; secret: string | null };

    expect(res.ok).toBe(true);
    expect(res.secret).toBe(appClientSecret);
  });
});
