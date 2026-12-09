//! Pairing key schedule on top of CPace (ADR-006 §3). Mirrors `packages/server/src/pairing/keys.ts`.
//!
//! - CI  = lv_cat("xiaoagent-pair-v1", hello_line)     (binds the PAKE to the exact hello this
//!   speaker sent on this connection: model, SN tail, versions; the full SN never leaves the device)
//! - ADa = server_name, ADb = model || "/" || agent_version
//! - k_conf, k_enc = HKDF-SHA256(ikm=ISK, salt=sid, info="xiaoagent pair confirm"|"xiaoagent pair enc")
//! - macA = HMAC-SHA256(k_conf, "A" || th), macB = HMAC-SHA256(k_conf, "B" || th),  th = SHA-256(transcript)
//! - provision = ChaCha20-Poly1305(k_enc, nonce(12B), aad=th, plaintext=json)

use crate::cpace;
use ring::{aead, digest, hkdf, hmac};

pub const CI_LABEL: &[u8] = b"xiaoagent-pair-v1";

pub fn channel_id(hello_line: &[u8]) -> Vec<u8> {
    cpace::lv_cat(&[CI_LABEL, hello_line])
}

pub fn ad_b(model: &str, agent_version: &str) -> Vec<u8> {
    format!("{}/{}", model, agent_version).into_bytes()
}

pub struct SessionKeys {
    pub k_conf: [u8; 32],
    pub k_enc: [u8; 32],
    /// SHA-256 of the CPace initiator/responder transcript.
    pub th: [u8; 32],
}

struct Len32;
impl hkdf::KeyType for Len32 {
    fn len(&self) -> usize {
        32
    }
}

fn hkdf32(prk: &hkdf::Prk, info: &[u8]) -> [u8; 32] {
    let info_parts = [info];
    let okm = prk.expand(&info_parts, Len32).expect("hkdf expand 32 bytes");
    let mut out = [0u8; 32];
    okm.fill(&mut out).expect("hkdf fill");
    out
}

pub fn derive_keys(isk: &[u8], sid: &[u8], transcript: &[u8]) -> SessionKeys {
    let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, sid).extract(isk);
    let mut th = [0u8; 32];
    th.copy_from_slice(digest::digest(&digest::SHA256, transcript).as_ref());
    SessionKeys {
        k_conf: hkdf32(&prk, b"xiaoagent pair confirm"),
        k_enc: hkdf32(&prk, b"xiaoagent pair enc"),
        th,
    }
}

pub fn confirm_mac(keys: &SessionKeys, role: u8) -> [u8; 32] {
    let key = hmac::Key::new(hmac::HMAC_SHA256, &keys.k_conf);
    let mut msg = Vec::with_capacity(33);
    msg.push(role);
    msg.extend_from_slice(&keys.th);
    let tag = hmac::sign(&key, &msg);
    let mut out = [0u8; 32];
    out.copy_from_slice(tag.as_ref());
    out
}

/// Constant-time verification of the peer's confirmation MAC.
pub fn verify_confirm(keys: &SessionKeys, role: u8, mac: &[u8]) -> bool {
    let key = hmac::Key::new(hmac::HMAC_SHA256, &keys.k_conf);
    let mut msg = Vec::with_capacity(33);
    msg.push(role);
    msg.extend_from_slice(&keys.th);
    hmac::verify(&key, &msg, mac).is_ok()
}

pub fn open_provision(keys: &SessionKeys, nonce: &[u8], ciphertext: &[u8]) -> Option<Vec<u8>> {
    let nonce: [u8; 12] = nonce.try_into().ok()?;
    let key = aead::LessSafeKey::new(aead::UnboundKey::new(&aead::CHACHA20_POLY1305, &keys.k_enc).ok()?);
    let mut buf = ciphertext.to_vec();
    let plain = key
        .open_in_place(aead::Nonce::assume_unique_for_key(nonce), aead::Aad::from(keys.th), &mut buf)
        .ok()?;
    Some(plain.to_vec())
}

#[cfg(test)]
pub fn seal_provision(keys: &SessionKeys, nonce: [u8; 12], plaintext: &[u8]) -> Vec<u8> {
    let key = aead::LessSafeKey::new(aead::UnboundKey::new(&aead::CHACHA20_POLY1305, &keys.k_enc).unwrap());
    let mut buf = plaintext.to_vec();
    key.seal_in_place_append_tag(aead::Nonce::assume_unique_for_key(nonce), aead::Aad::from(keys.th), &mut buf)
        .unwrap();
    buf
}

/// Uniform 6-digit pairing code (rejection sampling, no modulo bias).
pub fn random_code() -> Result<String, String> {
    use ring::rand::{SecureRandom, SystemRandom};
    let rng = SystemRandom::new();
    loop {
        let mut b = [0u8; 4];
        rng.fill(&mut b).map_err(|_| "rng".to_string())?;
        let v = u32::from_le_bytes(b);
        // 4_294_000_000 is the largest multiple of 1_000_000 below 2^32
        if v < 4_294_000_000 {
            return Ok(format!("{:06}", v % 1_000_000));
        }
    }
}

/// Spoken form: digits separated by spaces in groups of three, e.g. "4 8 2，9 1 3".
pub fn spoken_code(code: &str) -> String {
    let d: Vec<String> = code.chars().map(|c| c.to_string()).collect();
    if d.len() == 6 {
        format!("{}，{}", d[..3].join(" "), d[3..].join(" "))
    } else {
        d.join(" ")
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    pub fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{:02x}", x)).collect()
    }

    /// Cross-language fixture: the Node test (pairing-keys.test.ts) asserts the same outputs.
    #[test]
    fn key_schedule_fixture() {
        let isk = [7u8; 64];
        let sid = [9u8; 16];
        let transcript = b"transcript-fixture";
        let k = derive_keys(&isk, &sid, transcript);
        // Expected values computed independently with Node's built-in crypto (hkdfSync / HMAC /
        // chacha20-poly1305); packages/server/src/__tests__/pairing-keys.test.ts asserts the same.
        assert_eq!(hex(&k.th), "d3d458058e78cbaff897bc732295bc696c5e47774b0fbd4c5f519cff2eef6205");
        assert_eq!(hex(&k.k_conf), "ce3551bb655930c4ee71084fd8d2ee44633d89d824714fe2c7a1abafcd3afe52");
        assert_eq!(hex(&k.k_enc), "e80a26a39e6678f5957bf54e8c1e2fedc80b7e0d4069c9dbf9367372245993b7");
        let mac_a = confirm_mac(&k, b'A');
        let mac_b = confirm_mac(&k, b'B');
        assert_eq!(hex(&mac_a), "52b221bf248a298db63d0b9163e3b550f61888b81ace71b8d302f995d9af61b9");
        assert_eq!(hex(&mac_b), "e4d944bc1eb3787b723ccbc51e4f82b5e498ada130bb2f0bec6bc77f4ec35c0e");
        assert!(verify_confirm(&k, b'A', &mac_a));
        assert!(!verify_confirm(&k, b'B', &mac_a));
        let ct = seal_provision(&k, [1u8; 12], b"{\"ok\":1}");
        assert_eq!(hex(&ct), "b6fbeda69cfb91f294f7bd2bdd9f87a70098bbfeda347cfb");
        assert_eq!(open_provision(&k, &[1u8; 12], &ct).unwrap(), b"{\"ok\":1}");
        // tamper -> reject
        let mut bad = ct.clone();
        bad[0] ^= 1;
        assert!(open_provision(&k, &[1u8; 12], &bad).is_none());
    }

    #[test]
    fn code_shape() {
        for _ in 0..50 {
            let c = random_code().unwrap();
            assert_eq!(c.len(), 6);
            assert!(c.chars().all(|ch| ch.is_ascii_digit()));
        }
        assert_eq!(spoken_code("482913"), "4 8 2，9 1 3");
    }
}
