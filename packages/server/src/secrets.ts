/**
 * Per-install secret sealing (ADR-008): AES-256-GCM under `data/secret.key` (0600, created once).
 * Each value gets a random IV; the AAD binds it to a purpose string so ciphertexts can't be swapped.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ENC_PREFIX = 'v1:';
const keys = new Map<string, Buffer>();

function masterKey(dataDir: string): Buffer {
  const cached = keys.get(dataDir);
  if (cached) return cached;
  const file = path.join(dataDir, 'secret.key');
  let k: Buffer;
  if (fs.existsSync(file)) {
    k = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64');
    if (k.length !== 32) throw new Error(`${file} is not a 32-byte base64 key`);
  } else {
    k = crypto.randomBytes(32);
    fs.mkdirSync(dataDir, { recursive: true });
    try {
      fs.writeFileSync(file, k.toString('base64') + '\n', { mode: 0o600, flag: 'wx' });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      return masterKey(dataDir); // created concurrently
    }
  }
  keys.set(dataDir, k);
  return k;
}

export function seal(dataDir: string, plain: string, aad: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', masterKey(dataDir), iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ENC_PREFIX + [iv, c.getAuthTag(), ct].map((b) => b.toString('base64')).join(':');
}

/** null when the value is not ours, was tampered with, or secret.key changed. */
export function unseal(dataDir: string, enc: string, aad: string): string | null {
  try {
    if (!enc.startsWith(ENC_PREFIX)) return null;
    const [iv, tag, ct] = enc.slice(ENC_PREFIX.length).split(':').map((s) => Buffer.from(s, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', masterKey(dataDir), iv);
    d.setAAD(Buffer.from(aad));
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/** Test hook: forget cached keys (secret.key removed between cases). */
export function _resetSecretKeyCache(): void {
  keys.clear();
}
