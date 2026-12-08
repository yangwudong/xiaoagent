use std::collections::VecDeque;
use std::fs::File;
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::mpsc;

/// Lines kept in RAM for on-device debugging (`kill -USR1` dumps them to the tmpfs log file).
const RING_LINES: usize = 200;
/// Cap on lines queued for the server while the WebSocket is down (oldest dropped first).
const PENDING_LINES: usize = 64;
const MAX_LINE_CHARS: usize = 1000;

/// Flash-safe logger (ADR-002 §1.2, revised 2026-12-08):
/// - never writes to disk on the hot path; logs are shipped to the server over the existing
///   WebSocket (`event: "log"`) and kept in a small RAM ring;
/// - the optional `log_file` (must be tmpfs) is written only on explicit dump requests.
struct Logger {
    dump_path: Option<PathBuf>,
    ring: VecDeque<String>,
    pending: VecDeque<(String, String)>,
    notify: Option<mpsc::UnboundedSender<()>>,
    stderr: bool,
}

static LOGGER: OnceLock<Mutex<Logger>> = OnceLock::new();

pub fn init(log_file: Option<String>) {
    let _ = LOGGER.set(Mutex::new(Logger {
        dump_path: log_file.map(PathBuf::from),
        ring: VecDeque::with_capacity(RING_LINES),
        pending: VecDeque::with_capacity(PENDING_LINES),
        notify: None,
        // supervise.sh discards stdio; keep stderr only for interactive runs.
        stderr: std::env::var_os("XIAOAGENT_STDERR").is_some(),
    }));
}

/// The WebSocket loop registers here to be woken when new lines are queued.
pub fn set_notifier(tx: mpsc::UnboundedSender<()>) {
    if let Some(lock) = LOGGER.get() {
        if let Ok(mut g) = lock.lock() {
            g.notify = Some(tx);
        }
    }
}

/// Wakes the WebSocket loop so lines queued while offline get flushed.
pub fn kick() {
    if let Some(lock) = LOGGER.get() {
        if let Ok(g) = lock.lock() {
            if !g.pending.is_empty() {
                if let Some(ref tx) = g.notify {
                    let _ = tx.send(());
                }
            }
        }
    }
}

/// Takes lines queued for the server (level, msg).
pub fn take_pending() -> Vec<(String, String)> {
    LOGGER
        .get()
        .and_then(|l| l.lock().ok())
        .map(|mut g| g.pending.drain(..).collect())
        .unwrap_or_default()
}

/// Writes the RAM ring to the configured tmpfs file (debug aid; never under /data).
pub fn dump_to_file() {
    let Some(lock) = LOGGER.get() else { return };
    let Ok(g) = lock.lock() else { return };
    let Some(ref path) = g.dump_path else { return };
    if let Ok(mut f) = File::create(path) {
        for line in &g.ring {
            let _ = f.write_all(line.as_bytes());
            let _ = f.write_all(b"\n");
        }
    }
}

pub fn log_line(level: &str, msg: &str) {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let msg: String = msg.chars().take(MAX_LINE_CHARS).collect();
    let line = format!("[{}][{}] {}", ts, level, msg);

    let Some(lock) = LOGGER.get() else {
        eprintln!("{}", line);
        return;
    };
    let Ok(mut g) = lock.lock() else { return };
    if g.stderr {
        eprintln!("{}", line);
    }
    if g.ring.len() >= RING_LINES {
        g.ring.pop_front();
    }
    g.ring.push_back(line);
    if g.pending.len() >= PENDING_LINES {
        g.pending.pop_front();
    }
    g.pending.push_back((level.to_ascii_lowercase(), msg));
    if let Some(ref tx) = g.notify {
        let _ = tx.send(());
    }
}

#[cfg(test)]
pub fn ring_len_for_test() -> usize {
    LOGGER.get().and_then(|l| l.lock().ok()).map(|g| g.ring.len()).unwrap_or(0)
}

#[macro_export]
macro_rules! agent_info {
    ($($arg:tt)*) => {
        $crate::log_ring::log_line("INFO", &format!($($arg)*))
    };
}

#[macro_export]
macro_rules! agent_warn {
    ($($arg:tt)*) => {
        $crate::log_ring::log_line("WARN", &format!($($arg)*))
    };
}

#[macro_export]
macro_rules! agent_err {
    ($($arg:tt)*) => {
        $crate::log_ring::log_line("ERROR", &format!($($arg)*))
    };
}
