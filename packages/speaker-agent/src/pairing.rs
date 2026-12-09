//! Pairing mode (ADR-006 §1–§3): listen on :58099, speak a one-time 6-digit code through the
//! loudspeaker, run CPace with the NAS, receive the encrypted provisioning bundle, and write
//! `config.json` exactly once.
//!
//! Wire format: one JSON object per line ("\n"), max 4 KiB per line, one session at a time.

use crate::cpace::CpaceResponder;
use crate::executor::{DeviceIdentity, Executor};
use crate::pair_keys::{self, SessionKeys};
use crate::protocol_generated::TtsParams;
use crate::{agent_info, agent_warn};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

pub const PAIR_PORT: u16 = 58099;
pub const PAIR_PROTO: u32 = 1;
const MAX_LINE: usize = 4096;
/// User must type the code within this window after it is spoken.
const CODE_WINDOW: Duration = Duration::from_secs(90);
const SESSION_TIMEOUT: Duration = Duration::from_secs(120);
const IP_FAIL_LIMIT: u32 = 3;
const IP_LOCKOUT: Duration = Duration::from_secs(60);
const GLOBAL_STARTS_PER_MIN: usize = 5;

#[derive(Serialize)]
struct Hello<'a> {
    xiaoagent: &'a str,
    v: u32,
    model: &'a str,
    #[serde(rename = "snTail")]
    sn_tail: &'a str,
    agent: &'a str,
    rom: &'a str,
}

#[derive(Deserialize)]
#[serde(tag = "t")]
enum FromServer {
    #[serde(rename = "start")]
    Start {
        sid: String,
        #[serde(rename = "serverName")]
        server_name: String,
    },
    #[serde(rename = "msgA")]
    MsgA { ya: String },
    #[serde(rename = "confirmA")]
    ConfirmA { mac: String },
    #[serde(rename = "provision")]
    Provision { nonce: String, ct: String },
}

/// Decrypted provisioning payload written to config.json.
#[derive(Deserialize, Serialize, Clone, Debug)]
pub struct Provision {
    pub server_url: String,
    pub public_base_url: String,
    pub token: String,
    pub cert_sha256: String,
    #[serde(default)]
    pub device_id: String,
}

#[derive(Default)]
struct Limiter {
    fails: HashMap<IpAddr, (u32, Instant)>,
    starts: Vec<Instant>,
}

impl Limiter {
    fn locked(&mut self, ip: IpAddr) -> bool {
        match self.fails.get(&ip) {
            Some((n, at)) if *n >= IP_FAIL_LIMIT && at.elapsed() < IP_LOCKOUT => true,
            Some((n, at)) if *n >= IP_FAIL_LIMIT && at.elapsed() >= IP_LOCKOUT => {
                self.fails.remove(&ip);
                false
            }
            _ => false,
        }
    }
    fn fail(&mut self, ip: IpAddr) {
        let e = self.fails.entry(ip).or_insert((0, Instant::now()));
        e.0 += 1;
        e.1 = Instant::now();
    }
    fn allow_start(&mut self) -> bool {
        self.starts.retain(|t| t.elapsed() < Duration::from_secs(60));
        if self.starts.len() >= GLOBAL_STARTS_PER_MIN {
            return false;
        }
        self.starts.push(Instant::now());
        true
    }
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{:02x}", x)).collect()
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    if s.len() % 2 != 0 || s.len() > 2048 {
        return None;
    }
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok()).collect()
}

/// Runs until a provisioning bundle is successfully written; returns it.
pub async fn run_pairing_mode(
    config_path: PathBuf,
    identity: DeviceIdentity,
    executor: Executor,
    agent_version: &'static str,
) -> Provision {
    // XIAOAGENT_PAIR_PORT only exists for host-side integration tests; production uses 58099.
    let port: u16 = std::env::var("XIAOAGENT_PAIR_PORT").ok().and_then(|v| v.parse().ok()).unwrap_or(PAIR_PORT);
    let listener = loop {
        match TcpListener::bind(("0.0.0.0", port)).await {
            Ok(l) => break l,
            Err(e) => {
                agent_warn!("pairing: bind :{} failed: {}; retrying in 5s", port, e);
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        }
    };
    agent_info!("pairing mode: waiting for XiaoAgent on :{}", port);
    let mut limiter = Limiter::default();

    loop {
        let Ok((stream, peer)) = listener.accept().await else { continue };
        let ip = peer.ip();
        if limiter.locked(ip) {
            drop(stream);
            continue;
        }
        let outcome = tokio::time::timeout(
            SESSION_TIMEOUT,
            handle_session(stream, &identity, &executor, agent_version, &mut limiter),
        )
        .await;
        match outcome {
            Ok(Ok(Some(p))) => match write_config(&config_path, &p) {
                Ok(()) => {
                    agent_info!("pairing: provisioned by {} (device {}); config written", ip, p.device_id);
                    let _ = executor
                        .tts(&TtsParams { text: "配对成功".into() })
                        .await;
                    return p;
                }
                Err(e) => agent_warn!("pairing: failed to write config: {}", e),
            },
            Ok(Ok(None)) => {} // probe / scan only
            Ok(Err(reason)) => {
                limiter.fail(ip);
                agent_warn!("pairing: session from {} failed: {}", ip, reason);
            }
            Err(_) => {
                limiter.fail(ip);
                agent_warn!("pairing: session from {} timed out", ip);
            }
        }
    }
}

async fn send_line<T: Serialize>(w: &mut tokio::net::tcp::OwnedWriteHalf, v: &T) -> Result<(), String> {
    let mut s = serde_json::to_string(v).map_err(|e| e.to_string())?;
    s.push('\n');
    w.write_all(s.as_bytes()).await.map_err(|e| e.to_string())
}

async fn read_line(r: &mut BufReader<tokio::net::tcp::OwnedReadHalf>, limit: Duration) -> Result<Option<FromServer>, String> {
    let mut buf = Vec::with_capacity(256);
    let read = tokio::time::timeout(limit, async {
        loop {
            let chunk = r.fill_buf().await.map_err(|e| e.to_string())?;
            if chunk.is_empty() {
                return Ok::<bool, String>(false);
            }
            if let Some(pos) = chunk.iter().position(|&b| b == b'\n') {
                buf.extend_from_slice(&chunk[..pos]);
                r.consume(pos + 1);
                return Ok(true);
            }
            let n = chunk.len();
            buf.extend_from_slice(chunk);
            r.consume(n);
            if buf.len() > MAX_LINE {
                return Err("line too long".into());
            }
        }
    })
    .await
    .map_err(|_| "read timeout".to_string())??;
    if !read {
        return Ok(None);
    }
    serde_json::from_slice::<FromServer>(&buf).map(Some).map_err(|e| format!("bad frame: {}", e))
}

/// Ok(None) = peer disconnected before `start` (a scan probe). Ok(Some) = provisioned.
async fn handle_session(
    stream: TcpStream,
    identity: &DeviceIdentity,
    executor: &Executor,
    agent_version: &str,
    limiter: &mut Limiter,
) -> Result<Option<Provision>, String> {
    let _ = stream.set_nodelay(true);
    let (r, mut w) = stream.into_split();
    let mut r = BufReader::new(r);

    let sn_tail: String = identity.sn.chars().rev().take(5).collect::<Vec<_>>().into_iter().rev().collect();
    let hello_line = serde_json::to_string(&Hello {
        xiaoagent: "pair",
        v: PAIR_PROTO,
        model: &identity.model,
        sn_tail: &sn_tail,
        agent: agent_version,
        rom: &identity.rom,
    })
    .map_err(|e| e.to_string())?;
    w.write_all(format!("{}\n", hello_line).as_bytes()).await.map_err(|e| e.to_string())?;

    let (sid, server_name) = match read_line(&mut r, Duration::from_secs(10)).await? {
        None => return Ok(None),
        Some(FromServer::Start { sid, server_name }) => (sid, server_name),
        Some(_) => return Err("expected start".into()),
    };
    let sid = unhex(&sid).filter(|s| s.len() == 16).ok_or("sid must be 16 bytes")?;
    let server_name: String = server_name.chars().filter(|c| !c.is_control()).take(64).collect();
    if !limiter.allow_start() {
        return Err("too many pairing attempts; try again in a minute".into());
    }

    let code = pair_keys::random_code()?;
    // CI binds the exact hello bytes both sides saw (ADR-006 §3); tampering with it breaks the PAKE.
    let ci = pair_keys::channel_id(hello_line.as_bytes());
    let adb = pair_keys::ad_b(&identity.model, agent_version);
    let responder = CpaceResponder::new(code.as_bytes(), &ci, &sid)?;

    // Out-of-band channel: the human hears the code from THIS speaker.
    // All Chinese: the LX06 TTS mangles the English word "XiaoAgent". Say the code twice.
    let digits = pair_keys::spoken_code(&code);
    let spoken = format!("音箱配对码 {digits}。再说一遍，{digits}");
    if let Err(e) = executor.tts(&TtsParams { text: spoken }).await {
        agent_warn!("pairing: tts failed: {}", e.message);
    }
    send_line(&mut w, &serde_json::json!({ "t": "spoken" })).await?;

    let ya = match read_line(&mut r, CODE_WINDOW).await? {
        Some(FromServer::MsgA { ya }) => unhex(&ya).ok_or("bad ya")?,
        _ => return Err("expected msgA".into()),
    };
    let isk = responder
        .finish(&sid, &ya, server_name.as_bytes(), &adb)
        .ok_or("invalid share")?;
    let transcript = crate::cpace::transcript_ir(&ya, server_name.as_bytes(), &responder.y_pub, &adb);
    let keys: SessionKeys = pair_keys::derive_keys(&isk, &sid, &transcript);
    send_line(&mut w, &serde_json::json!({ "t": "msgB", "yb": hex(&responder.y_pub), "adb": String::from_utf8_lossy(&adb) })).await?;

    // Key confirmation: A proves first. One code => one guess; any failure discards this code.
    let mac_a = match read_line(&mut r, Duration::from_secs(10)).await? {
        Some(FromServer::ConfirmA { mac }) => unhex(&mac).ok_or("bad mac")?,
        _ => return Err("expected confirmA".into()),
    };
    if !pair_keys::verify_confirm(&keys, b'A', &mac_a) {
        let _ = send_line(&mut w, &serde_json::json!({ "t": "error", "code": "E_BAD_CODE" })).await;
        let _ = executor.tts(&TtsParams { text: "配对码错误".into() }).await;
        return Err("confirmation failed (wrong code)".into());
    }
    send_line(&mut w, &serde_json::json!({ "t": "confirmB", "mac": hex(&pair_keys::confirm_mac(&keys, b'B')) })).await?;

    let (nonce, ct) = match read_line(&mut r, Duration::from_secs(10)).await? {
        Some(FromServer::Provision { nonce, ct }) => (unhex(&nonce).ok_or("bad nonce")?, unhex(&ct).ok_or("bad ct")?),
        _ => return Err("expected provision".into()),
    };
    let plain = pair_keys::open_provision(&keys, &nonce, &ct).ok_or("provision decrypt failed")?;
    let p: Provision = serde_json::from_slice(&plain).map_err(|e| format!("bad provision: {}", e))?;
    validate_provision(&p)?;
    send_line(&mut w, &serde_json::json!({ "t": "done", "ok": true })).await?;
    let _ = w.shutdown().await;
    Ok(Some(p))
}

pub fn validate_provision(p: &Provision) -> Result<(), String> {
    if !p.server_url.starts_with("wss://") {
        return Err("server_url must be wss://".into());
    }
    if !p.public_base_url.starts_with("http://") && !p.public_base_url.starts_with("https://") {
        return Err("public_base_url must be http(s)".into());
    }
    if p.token.len() < 16 || p.token.len() > 256 {
        return Err("token length invalid".into());
    }
    if p.cert_sha256.len() != 64 || !p.cert_sha256.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("cert_sha256 must be 64 hex chars".into());
    }
    Ok(())
}

static UNPAIR: std::sync::OnceLock<(PathBuf, tokio::sync::mpsc::UnboundedSender<()>)> = std::sync::OnceLock::new();

/// Registered by main: where config.json lives and how to signal a restart into pairing mode.
pub fn set_unpair_handler(config_path: PathBuf, tx: tokio::sync::mpsc::UnboundedSender<()>) {
    let _ = UNPAIR.set((config_path, tx));
}

/// `unpair` RPC: delete config.json (one flash write) and restart into pairing mode.
pub fn request_unpair() -> Result<serde_json::Value, crate::protocol_generated::ProtocolError> {
    let Some((path, tx)) = UNPAIR.get() else {
        return Err(crate::executor::err("E_UNSUPPORTED", "unpair not available"));
    };
    match std::fs::remove_file(path) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(crate::executor::err("E_IO", &e.to_string())),
    }
    agent_warn!("unpaired by server; config removed, entering pairing mode");
    // Signal after a short delay so the RPC `res` is written to the socket first.
    let tx = tx.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        let _ = tx.send(());
    });
    Ok(serde_json::json!({ "unpaired": true }))
}

/// The only flash write in the agent's lifetime (ADR-005): atomic replace, mode 0600.
pub fn write_config(path: &Path, p: &Provision) -> Result<(), String> {
    let json = serde_json::json!({
        "server_url": p.server_url,
        "public_base_url": p.public_base_url,
        "token": p.token,
        "cert_sha256": p.cert_sha256.to_ascii_lowercase(),
        "device_id": p.device_id,
    });
    let tmp = path.with_extension("json.tmp");
    {
        use std::io::Write;
        #[cfg(unix)]
        use std::os::unix::fs::OpenOptionsExt;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        opts.mode(0o600);
        let mut f = opts.open(&tmp).map_err(|e| e.to_string())?;
        f.write_all(serde_json::to_string_pretty(&json).unwrap().as_bytes()).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
    }
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}
