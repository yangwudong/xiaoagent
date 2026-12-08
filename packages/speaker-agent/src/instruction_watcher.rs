use crate::dedup::InstructionLogReader;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};
use tokio::sync::mpsc;

/// Watches `/tmp/mico_aivs_lab/instruction.log` (parent directory via Linux `inotify`
/// + 500ms low-frequency stat fallback, zero forks).
pub async fn run_instruction_watcher(
    log_path: PathBuf,
    tx: mpsc::UnboundedSender<String>,
) {
    let mut reader = InstructionLogReader::default();
    reader.seed_from_path(&log_path);

    #[cfg(target_os = "linux")]
    {
        run_linux_inotify_watcher(log_path, reader, tx).await;
    }

    #[cfg(not(target_os = "linux"))]
    {
        run_stat_fallback_watcher(log_path, reader, tx).await;
    }
}

#[derive(PartialEq, Eq, Default)]
struct FileStamp {
    len: u64,
    modified: Option<SystemTime>,
}

fn read_stamp(path: &Path) -> Option<FileStamp> {
    let meta = std::fs::metadata(path).ok()?;
    Some(FileStamp {
        len: meta.len(),
        modified: meta.modified().ok(),
    })
}

fn emit_fresh(reader: &mut InstructionLogReader, path: &Path, tx: &mpsc::UnboundedSender<String>) -> bool {
    for line in reader.read_new_lines_from_path(path) {
        if tx.send(line).is_err() {
            return false;
        }
    }
    true
}

#[cfg(target_os = "linux")]
async fn run_linux_inotify_watcher(
    log_path: PathBuf,
    mut reader: InstructionLogReader,
    tx: mpsc::UnboundedSender<String>,
) {
    use inotify::{Inotify, WatchMask};
    use std::os::unix::io::AsRawFd;
    use tokio::io::unix::AsyncFd;

    let parent_dir = log_path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("/tmp"));

    let mut last_stamp = read_stamp(&log_path);
    let mut fallback = tokio::time::interval(Duration::from_millis(500));

    let inotify_async = Inotify::init().ok().and_then(|ino| {
        // Set nonblocking for AsyncFd
        unsafe {
            let fd = ino.as_raw_fd();
            let flags = libc_fcntl_getfl(fd);
            if flags >= 0 {
                libc_fcntl_setfl(fd, flags | O_NONBLOCK);
            }
        }
        if parent_dir.exists() {
            let _ = ino.watches().add(
                &parent_dir,
                WatchMask::MODIFY
                    | WatchMask::CLOSE_WRITE
                    | WatchMask::MOVED_TO
                    | WatchMask::CREATE
                    | WatchMask::ATTRIB,
            );
        }
        AsyncFd::new(ino).ok()
    });

    if let Some(mut async_ino) = inotify_async {
        let mut buf = [0u8; 4096];
        loop {
            tokio::select! {
                ready = async_ino.readable_mut() => {
                    if let Ok(mut guard) = ready {
                        let _ = guard.get_inner_mut().read_events(&mut buf);
                        guard.clear_ready();
                        last_stamp = read_stamp(&log_path);
                        if !emit_fresh(&mut reader, &log_path, &tx) {
                            return;
                        }
                    }
                }
                _ = fallback.tick() => {
                    let cur = read_stamp(&log_path);
                    if cur != last_stamp {
                        last_stamp = cur;
                        if !emit_fresh(&mut reader, &log_path, &tx) {
                            return;
                        }
                    }
                }
            }
        }
    } else {
        run_stat_fallback_watcher(log_path, reader, tx).await;
    }
}

#[cfg(target_os = "linux")]
const O_NONBLOCK: i32 = 0o4000;

#[cfg(target_os = "linux")]
extern "C" {
    fn fcntl(fd: i32, cmd: i32, ...) -> i32;
}

#[cfg(target_os = "linux")]
unsafe fn libc_fcntl_getfl(fd: i32) -> i32 {
    fcntl(fd, 3) // F_GETFL
}

#[cfg(target_os = "linux")]
unsafe fn libc_fcntl_setfl(fd: i32, flags: i32) -> i32 {
    fcntl(fd, 4, flags) // F_SETFL
}

async fn run_stat_fallback_watcher(
    log_path: PathBuf,
    mut reader: InstructionLogReader,
    tx: mpsc::UnboundedSender<String>,
) {
    let mut last_stamp = read_stamp(&log_path);
    let mut interval = tokio::time::interval(Duration::from_millis(500));
    loop {
        interval.tick().await;
        let cur = read_stamp(&log_path);
        if cur != last_stamp {
            last_stamp = cur;
            if !emit_fresh(&mut reader, &log_path, &tx) {
                return;
            }
        }
    }
}
