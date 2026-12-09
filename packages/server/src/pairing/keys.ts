/**
 * Pairing key schedule on top of CPace (ADR-006 §3). Mirrors packages/speaker-agent/src/pair_keys.rs.
 */
import crypto from 'node:crypto';
import { lvCat } from './cpace.js';

export const CI_LABEL = Buffer.from('xiaoagent-pair-v1');

/** CI = lv_cat(label, exact hello line bytes as received; the full SN never leaves the speaker). */
export function channelId(helloLine: Uint8Array): Buffer {
  return lvCat(CI_LABEL, helloLine);
}

export function adB(model: string, agentVersion: string): Buffer {
  return Buffer.from(`${model}/${agentVersion}`);
}

export interface SessionKeys {
  kConf: Buffer;
  kEnc: Buffer;
  /** SHA-256 of the CPace initiator/responder transcript. */
  th: Buffer;
}

export function deriveKeys(isk: Uint8Array, sid: Uint8Array, transcript: Uint8Array): SessionKeys {
  const hk = (info: string) => Buffer.from(crypto.hkdfSync('sha256', isk, sid, info, 32));
  return {
    kConf: hk('xiaoagent pair confirm'),
    kEnc: hk('xiaoagent pair enc'),
    th: crypto.createHash('sha256').update(transcript).digest(),
  };
}

export function confirmMac(keys: SessionKeys, role: 'A' | 'B'): Buffer {
  return crypto.createHmac('sha256', keys.kConf).update(Buffer.concat([Buffer.from(role), keys.th])).digest();
}

export function verifyConfirm(keys: SessionKeys, role: 'A' | 'B', mac: Uint8Array): boolean {
  const expected = confirmMac(keys, role);
  return mac.length === expected.length && crypto.timingSafeEqual(expected, mac);
}

export function sealProvision(keys: SessionKeys, plaintext: Uint8Array, nonce: Buffer = crypto.randomBytes(12)) {
  const c = crypto.createCipheriv('chacha20-poly1305', keys.kEnc, nonce, { authTagLength: 16 });
  c.setAAD(keys.th, { plaintextLength: plaintext.length });
  const ct = Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()]);
  return { nonce, ct };
}
