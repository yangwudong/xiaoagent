import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { afterAll, describe, expect, it } from 'vitest';
import { buildSelfSignedCert, fingerprintOfPem, loadOrCreateServerTls } from '../pairing/tls.js';

describe('Server self-signed TLS identity (ADR-006 §4)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xa-tls-'));
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('builds a valid ECDSA P-256 v3 certificate that Node parses and self-verifies', () => {
    const { certPem, keyPem } = buildSelfSignedCert({ commonName: 'xiaoagent', years: 10 });
    const x = new crypto.X509Certificate(certPem);
    expect(x.subject).toContain('CN=xiaoagent');
    expect(x.issuer).toBe(x.subject);
    expect(x.publicKey.asymmetricKeyDetails?.namedCurve).toBe('prime256v1');
    expect(x.verify(x.publicKey)).toBe(true);
    expect(x.checkPrivateKey(crypto.createPrivateKey(keyPem))).toBe(true);
    expect(x.ca).toBe(false);
    expect(x.subjectAltName).toBe('DNS:xiaoagent');
    expect(new Date(x.validTo).getUTCFullYear() - new Date().getUTCFullYear()).toBe(10);
  });

  it('persists once, reloads the same fingerprint, key is 0600', () => {
    const a = loadOrCreateServerTls(tmp);
    const b = loadOrCreateServerTls(tmp);
    expect(a.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(b.fingerprint).toBe(a.fingerprint);
    expect(fs.statSync(path.join(tmp, 'tls', 'agent-key.pem')).mode & 0o777).toBe(0o600);
  });

  it('serves TLS 1.3 and the presented cert matches the pinned fingerprint', async () => {
    const id = loadOrCreateServerTls(tmp);
    const server = tls.createServer({ key: id.keyPem, cert: id.certPem, minVersion: 'TLSv1.3' }, (s) => s.end('ok'));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const got = await new Promise<{ fp: string; proto: string | null }>((resolve, reject) => {
      const sock = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => {
        const raw = sock.getPeerX509Certificate()!.raw;
        resolve({ fp: crypto.createHash('sha256').update(raw).digest('hex'), proto: sock.getProtocol() });
        sock.end();
      });
      sock.on('error', reject);
    });
    server.close();
    expect(got.proto).toBe('TLSv1.3');
    expect(got.fp).toBe(id.fingerprint);
    expect(fingerprintOfPem(id.certPem)).toBe(id.fingerprint);
  });
});
