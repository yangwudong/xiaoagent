/**
 * CPace balanced PAKE (draft-irtf-cfrg-cpace-14), suite CPACE-RISTR255-SHA512.
 * Mirrors packages/speaker-agent/src/cpace.rs; both are checked against Appendix B.3 vectors.
 * The server is always the initiator "A" (it opens the pairing connection).
 */
import crypto from 'node:crypto';
import { ristretto255, ristretto255_hasher } from '@noble/curves/ed25519.js';

const Point = ristretto255.Point as unknown as { fromBytes(b: Uint8Array): GroupElement };
export const DSI = Buffer.from('CPaceRistretto255');
const SHA512_BLOCK = 128;
// group order l = 2^252 + 27742317777372353535851937790883648493
const L = (1n << 252n) + 27742317777372353535851937790883648493n;

export function prependLen(data: Uint8Array): Buffer {
  const lenBytes: number[] = [];
  let len = data.length;
  for (;;) {
    lenBytes.push(len < 128 ? len : (len & 0x7f) | 0x80);
    len >>= 7;
    if (len === 0) break;
  }
  return Buffer.concat([Buffer.from(lenBytes), Buffer.from(data)]);
}

export function lvCat(...parts: Uint8Array[]): Buffer {
  return Buffer.concat(parts.map(prependLen));
}

export function generatorString(prs: Uint8Array, ci: Uint8Array, sid: Uint8Array): Buffer {
  const zpad = Math.max(0, SHA512_BLOCK - prependLen(prs).length - prependLen(DSI).length - 1);
  return lvCat(DSI, prs, Buffer.alloc(zpad), ci, sid);
}

/** Minimal structural view of a ristretto255 point (keeps noble's class type out of .d.ts). */
export interface GroupElement {
  multiply(scalar: bigint): GroupElement;
  toBytes(): Uint8Array;
  is0(): boolean;
}

export function calculateGenerator(prs: Uint8Array, ci: Uint8Array, sid: Uint8Array): GroupElement {
  const h = crypto.createHash('sha512').update(generatorString(prs, ci, sid)).digest();
  return ristretto255_hasher.deriveToCurve!(new Uint8Array(h)) as unknown as GroupElement;
}

function scalarFromLe(bytes: Uint8Array): bigint {
  let n = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i]);
  return n % L;
}

export function sampleScalar(): bigint {
  const b = crypto.randomBytes(32);
  b[31] &= 0x0f;
  const s = scalarFromLe(b);
  return s === 0n ? sampleScalar() : s;
}

/** Decode, multiply, re-encode; null on invalid encoding or identity result. */
export function scalarMultVfy(y: bigint, x: Uint8Array): Buffer | null {
  if (x.length !== 32) return null;
  let p;
  try {
    p = Point.fromBytes(x);
  } catch {
    return null;
  }
  const k = p.multiply(y);
  if (k.is0()) return null;
  return Buffer.from(k.toBytes());
}

export function transcriptIr(ya: Uint8Array, ada: Uint8Array, yb: Uint8Array, adb: Uint8Array): Buffer {
  return Buffer.concat([lvCat(ya, ada), lvCat(yb, adb)]);
}

export function computeIsk(sid: Uint8Array, k: Uint8Array, transcript: Uint8Array): Buffer {
  const dsiIsk = Buffer.concat([DSI, Buffer.from('_ISK')]);
  return crypto.createHash('sha512').update(Buffer.concat([lvCat(dsiIsk, sid, k), transcript])).digest();
}

export class CpaceInitiator {
  readonly yPub: Buffer;
  private readonly y: bigint;

  constructor(prs: Uint8Array, ci: Uint8Array, sid: Uint8Array, scalar: bigint = sampleScalar()) {
    this.y = scalar;
    this.yPub = Buffer.from(calculateGenerator(prs, ci, sid).multiply(scalar).toBytes());
  }

  static scalarFromLeBytes(bytes: Uint8Array): bigint {
    return scalarFromLe(bytes);
  }

  /** Derive ISK from the responder's share; null if the share is invalid. */
  finish(sid: Uint8Array, yb: Uint8Array, ada: Uint8Array, adb: Uint8Array): Buffer | null {
    const k = scalarMultVfy(this.y, yb);
    if (!k) return null;
    return computeIsk(sid, k, transcriptIr(this.yPub, ada, yb, adb));
  }
}
