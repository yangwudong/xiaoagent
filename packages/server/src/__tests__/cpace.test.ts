import { describe, expect, it } from 'vitest';
import {
  CpaceInitiator,
  calculateGenerator,
  computeIsk,
  generatorString,
  lvCat,
  prependLen,
  scalarMultVfy,
  transcriptIr,
} from '../pairing/cpace.js';

const hex = (s: string) => Buffer.from(s.replace(/\s+/g, ''), 'hex');

// draft-irtf-cfrg-cpace-14 Appendix A.1 / B.3 (CPACE-RISTR255-SHA512). Same vectors as cpace.rs.
describe('CPace ristretto255/SHA-512 (draft-irtf-cfrg-cpace-14)', () => {
  it('matches lv_cat / prepend_len vectors', () => {
    expect(prependLen(Buffer.alloc(0)).toString('hex')).toBe('00');
    expect(prependLen(Buffer.from('1234')).toString('hex')).toBe('0431323334');
    expect(prependLen(Buffer.from(Array.from({ length: 128 }, (_, i) => i))).subarray(0, 3).toString('hex')).toBe('800100');
    expect(lvCat(Buffer.from('1234'), Buffer.from('5'), Buffer.alloc(0), Buffer.from('678')).toString('hex')).toBe(
      '043132333401350003363738'
    );
  });

  it('matches Appendix B.3 generator, shares, K and ISK', () => {
    const prs = Buffer.from('Password');
    const ci = hex('6f630b425f726573706f6e6465720b415f696e69746961746f72');
    const sid = hex('7e4b4791d6a8ef019b936c79fb7f2c57');

    expect(generatorString(prs, ci, sid).length).toBe(172);
    expect(Buffer.from(calculateGenerator(prs, ci, sid).toBytes()).toString('hex')).toBe(
      'a6fc82c3b8968fbb2e06fee81ca858586dea50d248f0c7ca6a18b0902a30b36b'
    );

    const ya = CpaceInitiator.scalarFromLeBytes(hex('da3d23700a9e5699258aef94dc060dfda5ebb61f02a5ea77fad53f4ff0976d08'));
    const yb = CpaceInitiator.scalarFromLeBytes(hex('d2316b454718c35362d83d69df6320f38578ed5984651435e2949762d900b80d'));
    const a = new CpaceInitiator(prs, ci, sid, ya);
    const b = new CpaceInitiator(prs, ci, sid, yb);
    expect(a.yPub.toString('hex')).toBe('d40fb265a7abeaee7939d91a585fe59f7053f982c296ec413c624c669308f87a');
    expect(b.yPub.toString('hex')).toBe('08bcf6e9777a9c313a3db6daa510f2d398403319c2341bd506a92e672eb7e307');

    const k = scalarMultVfy(ya, b.yPub)!;
    expect(k.toString('hex')).toBe('e22b1ef7788f661478f3cddd4c600774fc0f41e6b711569190ff88fa0e607e09');

    const isk = a.finish(sid, b.yPub, Buffer.from('ADa'), Buffer.from('ADb'))!;
    expect(isk.toString('hex')).toBe(
      '4c5469a16b2364c4b944ebc1a79e51d1674ad47db26e8718154f59faebfaa52d8346f30aa58377117eb20d527f2cbc5c76381f7fd372e89df8239f87f2e02ed1'
    );
    // responder side computes the same ISK
    const kb = scalarMultVfy(yb, a.yPub)!;
    expect(computeIsk(sid, kb, transcriptIr(a.yPub, Buffer.from('ADa'), b.yPub, Buffer.from('ADb')))).toEqual(isk);
  });

  it('rejects identity / invalid encodings', () => {
    const a = new CpaceInitiator(Buffer.from('1'), Buffer.alloc(0), Buffer.alloc(16));
    expect(a.finish(Buffer.alloc(16), Buffer.alloc(32), Buffer.alloc(0), Buffer.alloc(0))).toBeNull();
    expect(a.finish(Buffer.alloc(16), Buffer.alloc(32, 0xff), Buffer.alloc(0), Buffer.alloc(0))).toBeNull();
    expect(a.finish(Buffer.alloc(16), Buffer.alloc(31, 1), Buffer.alloc(0), Buffer.alloc(0))).toBeNull();
  });
});
