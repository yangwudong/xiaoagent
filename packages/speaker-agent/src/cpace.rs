//! CPace balanced PAKE (draft-irtf-cfrg-cpace-14), suite CPACE-RISTR255-SHA512.
//!
//! Used once, at pairing time: the speaker speaks a 6-digit code (out-of-band, through the
//! loudspeaker), the admin types it into the Web UI, and both sides derive the same high-entropy
//! key only if they used the same code. A network attacker gets at most ONE online guess per
//! pairing attempt (1e-6), and no offline dictionary attack is possible.
//!
//! Mirrors `packages/server/src/pairing/cpace.ts`; both are checked against the draft's
//! Appendix B.3 test vectors.

use curve25519_dalek::ristretto::{CompressedRistretto, RistrettoPoint};
use curve25519_dalek::scalar::Scalar;
use ring::digest::{digest, SHA512};

pub const DSI: &[u8] = b"CPaceRistretto255";
const SHA512_BLOCK: usize = 128;

/// LEB128 length prefix + data (draft A.1.1).
pub fn prepend_len(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() + 3);
    let mut len = data.len();
    loop {
        if len < 128 {
            out.push(len as u8);
        } else {
            out.push(((len & 0x7f) as u8) | 0x80);
        }
        len >>= 7;
        if len == 0 {
            break;
        }
    }
    out.extend_from_slice(data);
    out
}

pub fn lv_cat(parts: &[&[u8]]) -> Vec<u8> {
    let mut out = Vec::new();
    for p in parts {
        out.extend_from_slice(&prepend_len(p));
    }
    out
}

/// generator_string(DSI, PRS, CI, sid, s_in_bytes) (draft 7.1).
pub fn generator_string(prs: &[u8], ci: &[u8], sid: &[u8]) -> Vec<u8> {
    let len_zpad = SHA512_BLOCK
        .saturating_sub(prepend_len(prs).len())
        .saturating_sub(prepend_len(DSI).len())
        .saturating_sub(1);
    let zpad = vec![0u8; len_zpad];
    lv_cat(&[DSI, prs, &zpad, ci, sid])
}

pub fn calculate_generator(prs: &[u8], ci: &[u8], sid: &[u8]) -> RistrettoPoint {
    let h = digest(&SHA512, &generator_string(prs, ci, sid));
    let mut wide = [0u8; 64];
    wide.copy_from_slice(h.as_ref());
    RistrettoPoint::from_uniform_bytes(&wide)
}

/// Sample a scalar per draft 7.3: 32 random bytes, clear bits above 252, little-endian.
pub fn sample_scalar() -> Result<Scalar, String> {
    let mut b = [0u8; 32];
    getrandom_fill(&mut b)?;
    b[31] &= 0x0f;
    Ok(Scalar::from_bytes_mod_order(b))
}

fn getrandom_fill(buf: &mut [u8]) -> Result<(), String> {
    use ring::rand::{SecureRandom, SystemRandom};
    SystemRandom::new()
        .fill(buf)
        .map_err(|_| "system RNG unavailable".to_string())
}

/// scalar_mult_vfy: decode X, multiply, re-encode; returns None for invalid or identity results.
pub fn scalar_mult_vfy(y: &Scalar, x: &[u8]) -> Option<[u8; 32]> {
    let arr: [u8; 32] = x.try_into().ok()?;
    let p = CompressedRistretto(arr).decompress()?;
    let k = (p * y).compress().to_bytes();
    if k == [0u8; 32] {
        None
    } else {
        Some(k)
    }
}

/// Initiator/responder transcript: lv_cat(Ya,ADa) || lv_cat(Yb,ADb).
pub fn transcript_ir(ya: &[u8], ada: &[u8], yb: &[u8], adb: &[u8]) -> Vec<u8> {
    let mut t = lv_cat(&[ya, ada]);
    t.extend_from_slice(&lv_cat(&[yb, adb]));
    t
}

pub fn isk(sid: &[u8], k: &[u8], transcript: &[u8]) -> [u8; 64] {
    let mut dsi_isk = DSI.to_vec();
    dsi_isk.extend_from_slice(b"_ISK");
    let mut msg = lv_cat(&[&dsi_isk, sid, k]);
    msg.extend_from_slice(transcript);
    let h = digest(&SHA512, &msg);
    let mut out = [0u8; 64];
    out.copy_from_slice(h.as_ref());
    out
}

/// One side of a CPace run (the speaker is always the responder "B").
pub struct CpaceResponder {
    y: Scalar,
    pub y_pub: [u8; 32],
}

impl CpaceResponder {
    pub fn new(prs: &[u8], ci: &[u8], sid: &[u8]) -> Result<Self, String> {
        let g = calculate_generator(prs, ci, sid);
        let y = sample_scalar()?;
        Ok(Self { y_pub: (g * y).compress().to_bytes(), y })
    }

    #[cfg(test)]
    fn with_scalar(prs: &[u8], ci: &[u8], sid: &[u8], y: Scalar) -> Self {
        let g = calculate_generator(prs, ci, sid);
        Self { y_pub: (g * y).compress().to_bytes(), y }
    }

    /// Given the initiator's share, derive ISK. Returns None on an invalid share.
    pub fn finish(&self, sid: &[u8], ya: &[u8], ada: &[u8], adb: &[u8]) -> Option<[u8; 64]> {
        let k = scalar_mult_vfy(&self.y, ya)?;
        Some(isk(sid, &k, &transcript_ir(ya, ada, &self.y_pub, adb)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(s: &str) -> Vec<u8> {
        let s: String = s.split_whitespace().collect();
        (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
    }

    // draft-irtf-cfrg-cpace-14 Appendix A.1 / B.3
    #[test]
    fn lv_cat_vectors() {
        assert_eq!(prepend_len(b""), hex("00"));
        assert_eq!(prepend_len(b"1234"), hex("0431323334"));
        let r128: Vec<u8> = (0..128u8).collect();
        assert_eq!(&prepend_len(&r128)[..3], &hex("800100")[..]);
        assert_eq!(lv_cat(&[b"1234", b"5", b"", b"678"]), hex("043132333401350003363738"));
    }

    #[test]
    fn ristretto255_sha512_vectors() {
        let prs = b"Password";
        let ci = hex("6f630b425f726573706f6e6465720b415f696e69746961746f72");
        let sid = hex("7e4b4791d6a8ef019b936c79fb7f2c57");

        let gs = generator_string(prs, &ci, &sid);
        assert_eq!(gs.len(), 172);
        let g = calculate_generator(prs, &ci, &sid);
        assert_eq!(
            g.compress().to_bytes().to_vec(),
            hex("a6fc82c3b8968fbb2e06fee81ca858586dea50d248f0c7ca6a18b0902a30b36b")
        );

        let ya_s = Scalar::from_bytes_mod_order(
            hex("da3d23700a9e5699258aef94dc060dfda5ebb61f02a5ea77fad53f4ff0976d08").try_into().unwrap(),
        );
        let yb_s = Scalar::from_bytes_mod_order(
            hex("d2316b454718c35362d83d69df6320f38578ed5984651435e2949762d900b80d").try_into().unwrap(),
        );
        let ya = (g * ya_s).compress().to_bytes();
        assert_eq!(ya.to_vec(), hex("d40fb265a7abeaee7939d91a585fe59f7053f982c296ec413c624c669308f87a"));

        let b = CpaceResponder::with_scalar(prs, &ci, &sid, yb_s);
        assert_eq!(b.y_pub.to_vec(), hex("08bcf6e9777a9c313a3db6daa510f2d398403319c2341bd506a92e672eb7e307"));

        let k = scalar_mult_vfy(&ya_s, &b.y_pub).unwrap();
        assert_eq!(k.to_vec(), hex("e22b1ef7788f661478f3cddd4c600774fc0f41e6b711569190ff88fa0e607e09"));

        let isk_b = b.finish(&sid, &ya, b"ADa", b"ADb").unwrap();
        assert_eq!(
            isk_b.to_vec(),
            hex("4c5469a16b2364c4b944ebc1a79e51d1674ad47db26e8718154f59faebfaa52d8346f30aa58377117eb20d527f2cbc5c76381f7fd372e89df8239f87f2e02ed1")
        );
    }

    #[test]
    fn rejects_identity_and_invalid_points() {
        let y = sample_scalar().unwrap();
        assert!(scalar_mult_vfy(&y, &[0u8; 32]).is_none()); // identity
        assert!(scalar_mult_vfy(&y, &[0xffu8; 32]).is_none()); // non-canonical
        assert!(scalar_mult_vfy(&y, &[1u8; 31]).is_none()); // wrong length
    }

    #[test]
    fn different_codes_yield_different_keys() {
        let sid = b"0123456789abcdef";
        let a = CpaceResponder::new(b"482913", b"ci", sid).unwrap();
        let b = CpaceResponder::new(b"482914", b"ci", sid).unwrap();
        let isk_a = a.finish(sid, &b.y_pub, b"", b"").unwrap();
        let isk_b = b.finish(sid, &a.y_pub, b"", b"").unwrap();
        assert_ne!(isk_a, isk_b);
    }
}
