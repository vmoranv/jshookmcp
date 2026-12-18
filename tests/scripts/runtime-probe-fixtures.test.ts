import { createPrivateKey, createPublicKey, X509Certificate } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const { TEST_CERT_PEM: runtimeCert, TEST_KEY_PEM: runtimeKey } = createRequire(import.meta.url)(
  '../../scripts/runtime-probes/constants.mjs',
) as { TEST_CERT_PEM: string; TEST_KEY_PEM: string };
import {
  TEST_CERT_PEM as sharedCert,
  TEST_KEY_PEM as sharedKey,
} from '../fixtures/tls-self-signed';

describe('runtime probe TLS fixtures', () => {
  it('keeps the runtime probe certificate and key valid and in sync with the shared fixture', () => {
    expect(runtimeKey).toBe(sharedKey);
    expect(runtimeCert).toBe(sharedCert);

    const certificate = new X509Certificate(runtimeCert);
    const privateKey = createPrivateKey(runtimeKey);
    const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
    const certificateKey = certificate.publicKey.export({ type: 'spki', format: 'der' });

    expect(certificate.subjectAltName).toContain('DNS:localhost');
    expect(publicKey.equals(certificateKey)).toBe(true);
  });
});
