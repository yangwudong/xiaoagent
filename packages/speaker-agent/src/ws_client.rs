use crate::config::AgentConfig;
use crate::executor::{DeviceIdentity, Executor};
use crate::mute_guard::MuteGuard;
use crate::log_ring;
use crate::protocol_generated::{
    AgentLogData, AgentToServerMessage, DeviceStatus, EventMessage, EventPayload, HelloMessage,
    InstructionEventData, MuteGuardExpiredData, ReqMessage, ResMessage, RpcCommand,
    ServerToAgentMessage, PROTOCOL_VERSION,
};
use crate::{agent_err, agent_info, agent_warn};
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message;

pub const AGENT_VERSION: &str = env!("CARGO_PKG_VERSION");

pub struct EventChannels {
    pub play_status_rx: mpsc::UnboundedReceiver<DeviceStatus>,
    pub instruction_rx: mpsc::UnboundedReceiver<String>,
    pub mute_expired_rx: mpsc::UnboundedReceiver<u8>,
    /// Woken by `log_ring` whenever a line is queued for the server.
    pub log_rx: mpsc::UnboundedReceiver<()>,
}

/// A connection must survive this long before the reconnect backoff resets, so a server that
/// accepts and then immediately rejects (e.g. SN mismatch) cannot cause a 1 Hz reconnect storm.
const STABLE_CONNECTION: Duration = Duration::from_secs(30);

/// Reads the first IPv4 of `wlan0` via `ip -4 -o addr show wlan0` (once per connection).
pub async fn read_wlan0_ipv4() -> Option<String> {
    let out = tokio::time::timeout(
        Duration::from_secs(2),
        tokio::process::Command::new("ip")
            .args(["-4", "-o", "addr", "show", "wlan0"])
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    parse_ipv4_from_ip_addr(&String::from_utf8_lossy(&out.stdout))
}

/// Extracts "10.20.30.208" from `... inet 10.20.30.208/24 brd ...`.
pub fn parse_ipv4_from_ip_addr(text: &str) -> Option<String> {
    let mut it = text.split_whitespace();
    while let Some(tok) = it.next() {
        if tok == "inet" {
            let addr = it.next()?.split('/').next()?;
            let parts: Vec<&str> = addr.split('.').collect();
            if parts.len() == 4 && parts.iter().all(|p| p.parse::<u8>().is_ok()) {
                return Some(addr.to_string());
            }
        }
    }
    None
}

fn set_tcp_keepalive(stream: &tokio::net::TcpStream) {
    // SO_KEEPALIVE backstop for half-open links; idle/interval use kernel defaults on LX06.
    use std::os::unix::io::AsRawFd;
    const SOL_SOCKET: i32 = 1;
    const SO_KEEPALIVE: i32 = 9;
    extern "C" {
        fn setsockopt(fd: i32, level: i32, name: i32, val: *const core::ffi::c_void, len: u32) -> i32;
    }
    let one: i32 = 1;
    // SAFETY: valid fd owned by `stream`, pointer to a live i32 with matching length.
    unsafe {
        setsockopt(
            stream.as_raw_fd(),
            SOL_SOCKET,
            SO_KEEPALIVE,
            &one as *const i32 as *const core::ffi::c_void,
            std::mem::size_of::<i32>() as u32,
        );
    }
}

pub fn generate_boot_id() -> String {
    let mut bytes = [0u8; 16];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        use std::io::Read;
        let _ = f.read_exact(&mut bytes);
    } else {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        bytes[..16].copy_from_slice(&nanos.to_le_bytes());
    }
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

/// Deterministic ±20% jittered exponential backoff (1s -> 10s).
pub fn next_backoff_ms(attempt: u32, jitter_seed: u64) -> u64 {
    let base = (1000u64).saturating_mul(1u64 << attempt.min(4)).min(10_000);
    // Jitter in [-20%, +20%]
    let span = (base * 40) / 100;
    let offset = if span > 0 { jitter_seed % span } else { 0 };
    base.saturating_sub(span / 2).saturating_add(offset)
}

pub async fn run_ws_loop(
    cfg: AgentConfig,
    identity: DeviceIdentity,
    boot_id: String,
    start_instant: Instant,
    executor: Executor,
    mute_guard: MuteGuard,
    mut channels: EventChannels,
) {
    let mut attempt: u32 = 0;

    loop {
        let mut req = match cfg.server_url.as_str().into_client_request() {
            Ok(r) => r,
            Err(e) => {
                agent_err!("invalid server_url {}: {}", cfg.server_url, e);
                tokio::time::sleep(Duration::from_secs(5)).await;
                continue;
            }
        };

        let auth_val = format!("Bearer {}", cfg.token);
        if let Ok(hv) = HeaderValue::from_str(&auth_val) {
            req.headers_mut().insert("Authorization", hv);
        }

        // ADR-006: pinned wss when paired via PAKE; legacy plain ws for manual (v0.2) configs.
        let connector = match cfg.pinned_fingerprint() {
            Some(fp) => match crate::tls_pin::pinned_client_config(fp) {
                Ok(tls) => Some(tokio_tungstenite::Connector::Rustls(tls)),
                Err(e) => {
                    agent_err!("tls config error: {}", e);
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    continue;
                }
            },
            None => Some(tokio_tungstenite::Connector::Plain),
        };
        let ws_stream = match tokio_tungstenite::connect_async_tls_with_config(req, None, true, connector).await {
            Ok((stream, _)) => {
                match stream.get_ref() {
                    tokio_tungstenite::MaybeTlsStream::Plain(tcp) => set_tcp_keepalive(tcp),
                    tokio_tungstenite::MaybeTlsStream::Rustls(tls) => set_tcp_keepalive(tls.get_ref().0),
                    _ => {}
                }
                stream
            }
            Err(e) => {
                let seed = start_instant.elapsed().as_nanos() as u64;
                let delay = next_backoff_ms(attempt, seed);
                attempt = attempt.saturating_add(1);
                // Only the first failure of an outage is logged, so a long NAS outage stays quiet.
                if attempt == 1 {
                    agent_warn!("connect to {} failed: {}; retrying with backoff", cfg.server_url, e);
                }
                // Drain events while offline (ADR-002 §2.3: no offline event queue)
                drain_offline_events(&mut channels);
                tokio::time::sleep(Duration::from_millis(delay)).await;
                continue;
            }
        };
        let connected_at = Instant::now();

        let (mut ws_tx, mut ws_rx) = ws_stream.split();

        // Drain stale events that accumulated while disconnected before sending hello snapshot.
        drain_offline_events(&mut channels);

        let initial_status = executor.get_status().await.unwrap_or_default();
        let local_ip = read_wlan0_ipv4().await;
        let hello = AgentToServerMessage::Hello(HelloMessage {
            proto: PROTOCOL_VERSION,
            sn: identity.sn.clone(),
            model: identity.model.clone(),
            rom: identity.rom.clone(),
            agent_version: AGENT_VERSION.to_string(),
            boot_id: boot_id.clone(),
            t: start_instant.elapsed().as_millis() as u64,
            status: initial_status,
            local_ip,
        });

        if let Ok(txt) = serde_json::to_string(&hello) {
            if ws_tx.send(Message::Text(txt.into())).await.is_err() {
                agent_warn!("failed to send hello");
                mute_guard.on_disconnect().await;
                continue;
            }
        }

        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Message>();
        let mut seq: u64 = 0;
        let mut ping_interval = tokio::time::interval(Duration::from_secs(15));
        ping_interval.tick().await; // consume immediate first tick
        let mut last_pong = Instant::now();

        loop {
            tokio::select! {
                Some(msg) = out_rx.recv() => {
                    if ws_tx.send(msg).await.is_err() {
                        agent_warn!("ws send failed; closing connection");
                        break;
                    }
                }
                Some(status) = channels.play_status_rx.recv() => {
                    seq += 1;
                    let ev = AgentToServerMessage::Event(EventMessage {
                        seq,
                        t: start_instant.elapsed().as_millis() as u64,
                        payload: EventPayload::PlayStatus(status),
                    });
                    if let Ok(txt) = serde_json::to_string(&ev) {
                        let _ = out_tx.send(Message::Text(txt.into()));
                    }
                }
                Some(raw) = channels.instruction_rx.recv() => {
                    seq += 1;
                    let ev = AgentToServerMessage::Event(EventMessage {
                        seq,
                        t: start_instant.elapsed().as_millis() as u64,
                        payload: EventPayload::Instruction(InstructionEventData { raw }),
                    });
                    if let Ok(txt) = serde_json::to_string(&ev) {
                        let _ = out_tx.send(Message::Text(txt.into()));
                    }
                }
                Some(restored_volume) = channels.mute_expired_rx.recv() => {
                    seq += 1;
                    let ev = AgentToServerMessage::Event(EventMessage {
                        seq,
                        t: start_instant.elapsed().as_millis() as u64,
                        payload: EventPayload::MuteGuardExpired(MuteGuardExpiredData { restored_volume }),
                    });
                    if let Ok(txt) = serde_json::to_string(&ev) {
                        let _ = out_tx.send(Message::Text(txt.into()));
                    }
                }
                Some(()) = channels.log_rx.recv() => {
                    while channels.log_rx.try_recv().is_ok() {}
                    for (level, msg) in log_ring::take_pending() {
                        seq += 1;
                        let ev = AgentToServerMessage::Event(EventMessage {
                            seq,
                            t: start_instant.elapsed().as_millis() as u64,
                            payload: EventPayload::Log(AgentLogData { level, msg }),
                        });
                        if let Ok(txt) = serde_json::to_string(&ev) {
                            let _ = out_tx.send(Message::Text(txt.into()));
                        }
                    }
                }
                _ = ping_interval.tick() => {
                    if last_pong.elapsed() > Duration::from_secs(45) {
                        agent_warn!("pong timeout (>45s); reconnecting");
                        break;
                    }
                    let _ = out_tx.send(Message::Ping(Vec::new().into()));
                }
                incoming = ws_rx.next() => {
                    match incoming {
                        Some(Ok(Message::Text(text))) => {
                            last_pong = Instant::now();
                            match serde_json::from_str::<ServerToAgentMessage>(&text) {
                                Ok(ServerToAgentMessage::Welcome(w)) => {
                                    agent_info!(
                                        "connected (proto={}, agent v{}, reconnect attempts={})",
                                        w.proto, AGENT_VERSION, attempt
                                    );
                                    // Flush anything logged while offline (e.g. the connect failure).
                                    log_ring::kick();
                                }
                                Ok(ServerToAgentMessage::Error(e)) => {
                                    agent_err!("server protocol error [{}]: {}", e.code, e.message);
                                    break;
                                }
                                Ok(ServerToAgentMessage::Req(req_msg)) => {
                                    let exec = executor.clone();
                                    let mg = mute_guard.clone();
                                    let reply_tx = out_tx.clone();
                                    tokio::spawn(async move {
                                        let res = handle_rpc(req_msg, &exec, &mg).await;
                                        if let Ok(txt) = serde_json::to_string(&AgentToServerMessage::Res(res)) {
                                            let _ = reply_tx.send(Message::Text(txt.into()));
                                        }
                                    });
                                }
                                Err(e) => {
                                    agent_warn!("ignoring unparseable server message: {}", e);
                                }
                            }
                        }
                        Some(Ok(Message::Pong(_))) => {
                            last_pong = Instant::now();
                        }
                        Some(Ok(Message::Ping(payload))) => {
                            last_pong = Instant::now();
                            let _ = out_tx.send(Message::Pong(payload));
                        }
                        Some(Ok(Message::Close(_))) | None => {
                            agent_warn!("server closed ws connection");
                            break;
                        }
                        Some(Err(e)) => {
                            agent_warn!("ws read error: {}", e);
                            break;
                        }
                        _ => {}
                    }
                }
            }
        }

        // Critical safety guarantee: never leave speaker muted on disconnect!
        mute_guard.on_disconnect().await;
        if connected_at.elapsed() >= STABLE_CONNECTION {
            attempt = 0;
            tokio::time::sleep(Duration::from_secs(1)).await;
        } else {
            let delay = next_backoff_ms(attempt, start_instant.elapsed().as_nanos() as u64);
            attempt = attempt.saturating_add(1);
            tokio::time::sleep(Duration::from_millis(delay)).await;
        }
    }
}

fn drain_offline_events(channels: &mut EventChannels) {
    while channels.play_status_rx.try_recv().is_ok() {}
    while channels.instruction_rx.try_recv().is_ok() {}
    while channels.mute_expired_rx.try_recv().is_ok() {}
    // Log lines are NOT dropped: they stay queued (bounded) in log_ring until reconnect.
    while channels.log_rx.try_recv().is_ok() {}
}

pub async fn handle_rpc(
    req: ReqMessage,
    executor: &Executor,
    mute_guard: &MuteGuard,
) -> ResMessage {
    let id = req.id;
    let outcome = match req.command {
        RpcCommand::PlayMusic(p) => executor.play_music(&p).await,
        RpcCommand::PlayOp(p) => executor.play_op(&p).await,
        RpcCommand::SetLoop(p) => executor.set_loop(&p).await,
        RpcCommand::Seek(p) => executor.seek(&p).await,
        RpcCommand::SetVolume(p) => executor.set_volume(&p).await,
        RpcCommand::GetVolume(_) => executor.get_volume().await.map(|v| json!({ "volume": v })),
        RpcCommand::GetStatus(_) => executor
            .get_status()
            .await
            .and_then(|s| serde_json::to_value(s).map_err(|e| crate::executor::err("E_SER", &e.to_string()))),
        RpcCommand::Tts(p) => executor.tts(&p).await,
        RpcCommand::MuteGuard(p) => mute_guard
            .set(p.on, p.max_ms)
            .await
            .map(|saved| json!({ "on": p.on, "savedVolume": saved })),
        RpcCommand::RestartAivs(_) => executor.restart_aivs().await,
        RpcCommand::Unpair(_) => crate::pairing::request_unpair(),
    };

    match outcome {
        Ok(data) => ResMessage {
            id,
            ok: true,
            data: Some(data),
            error: None,
        },
        Err(error) => ResMessage {
            id,
            ok: false,
            data: None,
            error: Some(error),
        },
    }
}
