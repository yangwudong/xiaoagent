/**
 * Server TLS identity for the agent wss endpoint (ADR-006 §4).
 *
 * On first start, generate an ECDSA P-256 key and a self-signed X.509 v3 certificate (10 years)
 * under DATA_DIR/tls/. Agents pin the SHA-256 of the certificate DER, learned over the PAKE
 * pairing channel, so no CA, hostname or IP SAN is involved.
 *
 * Node has X509Certificate (parse) but no certificate *creation*; this module contains a minimal
 * DER encoder for exactly this one certificate shape. It is verified by parsing with
 * crypto.X509Certificate and by a real TLS 1.3 handshake in tests.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface ServerTlsIdentity {
  keyPem: string;
  certPem: string;
  /** lowercase hex SHA-256 of the certificate DER */
  fingerprint: string;
  notAfter: string;
}

// ---- minimal DER ----
function derLen(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag: number, body: Buffer) => Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
const seq = (...items: Buffer[]) => tlv(0x30, Buffer.concat(items));
const set = (...items: Buffer[]) => tlv(0x31, Buffer.concat(items));
const ctx = (n: number, body: Buffer) => tlv(0xa0 | n, body);
const octet = (b: Buffer) => tlv(0x04, b);
const bool = (v: boolean) => tlv(0x01, Buffer.from([v ? 0xff : 0x00]));
const utf8 = (s: string) => tlv(0x0c, Buffer.from(s, 'utf8'));

function oid(dotted: string): Buffer {
  const parts = dotted.split('.').map(Number);
  const out: number[] = [parts[0] * 40 + parts[1]];
  for (const p of parts.slice(2)) {
    const stack: number[] = [p & 0x7f];
    let v = p >>> 7;
    while (v > 0) {
      stack.unshift((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    out.push(...stack);
  }
  return tlv(0x06, Buffer.from(out));
}

function int(b: Buffer): Buffer {
  let v = b;
  while (v.length > 1 && v[0] === 0 && (v[1] & 0x80) === 0) v = v.subarray(1);
  if (v[0] & 0x80) v = Buffer.concat([Buffer.from([0]), v]);
  return tlv(0x02, v);
}

function genTime(d: Date): Buffer {
  // GeneralizedTime is valid for all dates (UTCTime stops at 2049).
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  const s = `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return tlv(0x18, Buffer.from(s, 'ascii'));
}

const OID_ECDSA_SHA256 = '1.2.840.10045.4.3.2';
const OID_CN = '2.5.4.3';
const OID_O = '2.5.4.10';

export function buildSelfSignedCert(opts: { commonName: string; years: number; now?: Date }) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const now = opts.now ?? new Date();
  const notBefore = new Date(now.getTime() - 60_000);
  const notAfter = new Date(now);
  notAfter.setUTCFullYear(notAfter.getUTCFullYear() + opts.years);

  const name = seq(set(seq(oid(OID_O), utf8('XiaoAgent'))), set(seq(oid(OID_CN), utf8(opts.commonName))));
  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f;
  const algo = seq(oid(OID_ECDSA_SHA256));
  const extensions = ctx(
    3,
    seq(
      // basicConstraints: CA=false (critical)
      seq(oid('2.5.29.19'), bool(true), octet(seq())),
      // keyUsage: digitalSignature (critical)
      seq(oid('2.5.29.15'), bool(true), octet(tlv(0x03, Buffer.from([0x07, 0x80])))),
      // extKeyUsage: serverAuth
      seq(oid('2.5.29.37'), octet(seq(oid('1.3.6.1.5.5.7.3.1')))),
      // subjectAltName: DNS:<cn>
      seq(oid('2.5.29.17'), octet(seq(tlv(0x82, Buffer.from(opts.commonName, 'ascii')))))
    )
  );
  const tbs = seq(
    ctx(0, int(Buffer.from([2]))), // v3
    int(serial),
    algo,
    name,
    seq(genTime(notBefore), genTime(notAfter)),
    name,
    spki,
    extensions
  );
  const sig = crypto.sign('sha256', tbs, { key: privateKey, dsaEncoding: 'der' });
  const cert = seq(tbs, algo, tlv(0x03, Buffer.concat([Buffer.from([0]), sig])));
  const certPem = `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`;
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  return { certPem, keyPem, der: cert };
}

export function fingerprintOfPem(certPem: string): string {
  const x = new crypto.X509Certificate(certPem);
  return crypto.createHash('sha256').update(x.raw).digest('hex');
}

/** Load DATA_DIR/tls/{key,cert}.pem, creating them (key 0600) on first start. */
export function loadOrCreateServerTls(dataDir: string): ServerTlsIdentity {
  const dir = path.join(dataDir, 'tls');
  const keyPath = path.join(dir, 'agent-key.pem');
  const certPath = path.join(dir, 'agent-cert.pem');
  if (!fs.existsSync(keyPath) || !fs.existsSync(certPath)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const { certPem, keyPem } = buildSelfSignedCert({ commonName: 'xiaoagent', years: 10 });
    fs.writeFileSync(keyPath, keyPem, { mode: 0o600 });
    fs.writeFileSync(certPath, certPem, { mode: 0o644 });
  }
  const keyPem = fs.readFileSync(keyPath, 'utf8');
  const certPem = fs.readFileSync(certPath, 'utf8');
  const x = new crypto.X509Certificate(certPem);
  if (!x.checkPrivateKey(crypto.createPrivateKey(keyPem))) {
    throw new Error(`TLS key does not match certificate in ${dir}`);
  }
  return { keyPem, certPem, fingerprint: fingerprintOfPem(certPem), notAfter: x.validTo };
}
