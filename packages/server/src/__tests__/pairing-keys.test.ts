import { describe, expect, it } from 'vitest';
import { confirmMac, deriveKeys, sealProvision, verifyConfirm } from '../pairing/keys.js';

// Same fixture as packages/speaker-agent/src/pair_keys.rs::key_schedule_fixture.
describe('Pairing key schedule (cross-language fixture with Rust agent)', () => {
  it('derives identical keys, MACs and ciphertext', () => {
    const k = deriveKeys(Buffer.alloc(64, 7), Buffer.alloc(16, 9), Buffer.from('transcript-fixture'));
    expect(k.th.toString('hex')).toBe('d3d458058e78cbaff897bc732295bc696c5e47774b0fbd4c5f519cff2eef6205');
    expect(k.kConf.toString('hex')).toBe('ce3551bb655930c4ee71084fd8d2ee44633d89d824714fe2c7a1abafcd3afe52');
    expect(k.kEnc.toString('hex')).toBe('e80a26a39e6678f5957bf54e8c1e2fedc80b7e0d4069c9dbf9367372245993b7');
    const macA = confirmMac(k, 'A');
    expect(macA.toString('hex')).toBe('52b221bf248a298db63d0b9163e3b550f61888b81ace71b8d302f995d9af61b9');
    expect(confirmMac(k, 'B').toString('hex')).toBe('e4d944bc1eb3787b723ccbc51e4f82b5e498ada130bb2f0bec6bc77f4ec35c0e');
    expect(verifyConfirm(k, 'A', macA)).toBe(true);
    expect(verifyConfirm(k, 'B', macA)).toBe(false);
    expect(verifyConfirm(k, 'A', macA.subarray(0, 31))).toBe(false);
    const { ct } = sealProvision(k, Buffer.from('{"ok":1}'), Buffer.alloc(12, 1));
    expect(ct.toString('hex')).toBe('b6fbeda69cfb91f294f7bd2bdd9f87a70098bbfeda347cfb');
  });
});
