use crate::agent_warn;
use crate::executor::Executor;
use crate::protocol_generated::DeviceStatus;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;

/// Parses a `ubus listen` line such as:
/// `{ "play_status_broadcast_event": {"status":1} }`
pub fn parse_ubus_play_status_line(line: &str) -> Option<u8> {
    let v: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
    let st = v
        .get("play_status_broadcast_event")
        .and_then(|ev| ev.get("status"))
        .and_then(|s| s.as_u64())?;
    match st {
        0 => Some(0),
        1 => Some(1),
        2 => Some(2),
        _ => None,
    }
}

/// Coalesces duplicate status notifications within 100ms (ADR-002 §1.3).
pub struct StatusCoalescer {
    last: Option<(u8, Instant)>,
    window: Duration,
}

impl StatusCoalescer {
    pub fn new(window_ms: u64) -> Self {
        Self {
            last: None,
            window: Duration::from_millis(window_ms),
        }
    }

    pub fn should_emit(&mut self, status: u8, now: Instant) -> bool {
        if let Some((prev_status, prev_time)) = self.last {
            if prev_status == status && now.duration_since(prev_time) < self.window {
                return false;
            }
        }
        self.last = Some((status, now));
        true
    }
}

/// Runs a persistent `ubus listen` child process (zero polling, zero periodic forks).
/// On each play_status_broadcast_event, fetches an enriched `get_status` snapshot.
/// Automatically restarts `ubus listen` if it exits and pushes a fresh snapshot.
pub async fn run_ubus_listener(
    executor: Executor,
    tx: mpsc::UnboundedSender<DeviceStatus>,
) {
    let mut coalescer = StatusCoalescer::new(100);
    let mut first_start = true;

    loop {
        if !first_start {
            // After a child restart, emit a fresh snapshot so server stays in sync.
            if let Ok(snapshot) = executor.get_status().await {
                let _ = tx.send(snapshot);
            }
        }
        first_start = false;

        let mut cmd = Command::new("ubus");
        cmd.arg("listen")
            .kill_on_drop(true)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null());

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                agent_warn!("failed to spawn `ubus listen`: {}; retrying in 2s", e);
                tokio::time::sleep(Duration::from_secs(2)).await;
                continue;
            }
        };

        if let Some(stdout) = child.stdout.take() {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if let Some(code) = parse_ubus_play_status_line(&line) {
                    if !coalescer.should_emit(code, Instant::now()) {
                        continue;
                    }
                    let mut status = executor.get_status().await.unwrap_or(DeviceStatus {
                        status: code,
                        ..Default::default()
                    });
                    // Trust broadcast event's status code if get_status lagged slightly.
                    status.status = code;
                    if tx.send(status).is_err() {
                        return;
                    }
                }
            }
        }

        let _ = child.wait().await;
        agent_warn!("`ubus listen` exited unexpectedly; restarting in 1s");
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}
