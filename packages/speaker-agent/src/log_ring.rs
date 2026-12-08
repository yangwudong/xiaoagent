use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_LOG_BYTES: u64 = 256 * 1024;

struct RingLogger {
    path: Option<PathBuf>,
}

static LOGGER: OnceLock<Mutex<RingLogger>> = OnceLock::new();

pub fn init(log_file: Option<String>) {
    let path = log_file.map(PathBuf::from);
    let _ = LOGGER.set(Mutex::new(RingLogger { path }));
}

pub fn log_line(level: &str, msg: &str) {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let line = format!("[{}][{}] {}\n", ts, level, msg);
    eprint!("{}", line);

    if let Some(lock) = LOGGER.get() {
        if let Ok(guard) = lock.lock() {
            if let Some(ref path) = guard.path {
                let _ = append_ring(path, line.as_bytes());
            }
        }
    }
}

fn append_ring(path: &PathBuf, bytes: &[u8]) -> std::io::Result<()> {
    if let Ok(meta) = std::fs::metadata(path) {
        if meta.len() + (bytes.len() as u64) > MAX_LOG_BYTES {
            // Keep tail half when rotating in-place so recent logs remain intact.
            if let Ok(existing) = std::fs::read(path) {
                let keep_start = existing.len() / 2;
                let cut = existing[keep_start..]
                    .iter()
                    .position(|&b| b == b'\n')
                    .map(|p| keep_start + p + 1)
                    .unwrap_or(keep_start);
                let mut f = File::create(path)?;
                f.write_all(&existing[cut..])?;
                f.write_all(bytes)?;
                return Ok(());
            }
        }
    }
    let mut f = OpenOptions::new().create(true).append(true).open(path)?;
    f.write_all(bytes)?;
    Ok(())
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
