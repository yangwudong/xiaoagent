use crate::dedup::InstructionLogReader;
#[cfg(target_os = "linux")]
use crate::agent_info;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};
use tokio::sync::mpsc;

/// Watches `/tmp/mico_aivs_lab/instruction.log` with Linux `inotify` (zero forks, zero polling
/// in the steady state) plus a 500ms `stat` fallback for anything inotify misses.
///
/// The firmware creates `/tmp/mico_aivs_lab` ~30s after boot — usually *after* the agent starts —
/// and may recreate it when `mico_aivs_lab` restarts. So we also watch the grandparent (`/tmp`)
/// for the directory appearing and (re)attach the directory watch whenever it does.
pub async fn run_instruction_watcher(log_path: PathBuf, tx: mpsc::UnboundedSender<String>) {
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

fn emit_fresh(
    reader: &mut InstructionLogReader,
    path: &Path,
    tx: &mpsc::UnboundedSender<String>,
) -> bool {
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
    use inotify::{Inotify, WatchDescriptor, WatchMask};
    use std::os::unix::io::AsRawFd;
    use tokio::io::unix::AsyncFd;
    use tokio::io::Interest;

    let dir = log_path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("/tmp"));
    let dir_name = dir.file_name().map(|n| n.to_os_string());
    let grandparent = dir.parent().map(Path::to_path_buf);

    let ino = match Inotify::init() {
        Ok(i) => i,
        Err(_) => return run_stat_fallback_watcher(log_path, reader, tx).await,
    };
    set_nonblocking(ino.as_raw_fd());

    // SAFETY: `Inotify` owns its fd for its entire lifetime and `as_raw_fd()` always returns
    // that same fd; the AsyncFd takes ownership of the Inotify, so the fd cannot be closed
    // or replaced while registered.
    let mut async_ino = match unsafe { AsyncFd::register_with_interest(ino, Interest::READABLE) } {
        Ok(a) => a,
        Err(e) => {
            drop(e.into_parts());
            return run_stat_fallback_watcher(log_path, reader, tx).await;
        }
    };

    let dir_mask = WatchMask::MODIFY
        | WatchMask::CLOSE_WRITE
        | WatchMask::MOVED_TO
        | WatchMask::CREATE
        | WatchMask::ATTRIB
        | WatchMask::DELETE_SELF;
    let parent_mask = WatchMask::CREATE | WatchMask::MOVED_TO | WatchMask::ONLYDIR;

    let mut dir_wd: Option<WatchDescriptor> = None;
    let try_attach_dir = |ino: &mut Inotify, wd: &mut Option<WatchDescriptor>| -> bool {
        if wd.is_some() || !dir.is_dir() {
            return false;
        }
        match ino.watches().add(&dir, dir_mask) {
            Ok(w) => {
                *wd = Some(w);
                true
            }
            Err(_) => false,
        }
    };

    if let Some(ref gp) = grandparent {
        let _ = async_ino.get_mut().watches().add(gp, parent_mask);
    }
    if try_attach_dir(async_ino.get_mut(), &mut dir_wd) {
        agent_info!("instruction watcher: inotify attached to {}", dir.display());
    }

    let mut last_stamp = read_stamp(&log_path);
    let mut fallback = tokio::time::interval(Duration::from_millis(500));
    fallback.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut buf = [0u8; 4096];

    loop {
        tokio::select! {
            ready = async_ino.readable_mut() => {
                let Ok(mut guard) = ready else { continue };
                let mut dir_gone = false;
                let mut dir_appeared = false;
                match guard.get_inner_mut().read_events(&mut buf) {
                    Ok(events) => {
                        for ev in events {
                            let is_dir_wd = dir_wd.as_ref().is_some_and(|w| *w == ev.wd);
                            if is_dir_wd && ev.mask.contains(inotify::EventMask::DELETE_SELF) {
                                dir_gone = true;
                            } else if !is_dir_wd
                                && ev.name.map(|n| n.to_os_string()) == dir_name
                            {
                                dir_appeared = true;
                            }
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        guard.clear_ready();
                        continue;
                    }
                    Err(_) => {}
                }
                drop(guard);
                if dir_gone {
                    dir_wd = None;
                }
                if (dir_appeared || dir_gone) && try_attach_dir(async_ino.get_mut(), &mut dir_wd) {
                    agent_info!("instruction watcher: inotify (re)attached to {}", dir.display());
                }
                last_stamp = read_stamp(&log_path);
                if !emit_fresh(&mut reader, &log_path, &tx) {
                    return;
                }
            }
            _ = fallback.tick() => {
                // Cheap safety net (stat only). Also covers the window before the dir exists.
                if dir_wd.is_none() && try_attach_dir(async_ino.get_mut(), &mut dir_wd) {
                    agent_info!("instruction watcher: inotify attached to {}", dir.display());
                }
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
}

#[cfg(target_os = "linux")]
fn set_nonblocking(fd: i32) {
    const F_GETFL: i32 = 3;
    const F_SETFL: i32 = 4;
    const O_NONBLOCK: i32 = 0o4000;
    extern "C" {
        fn fcntl(fd: i32, cmd: i32, ...) -> i32;
    }
    // SAFETY: plain fcntl on an fd we own.
    unsafe {
        let flags = fcntl(fd, F_GETFL);
        if flags >= 0 {
            fcntl(fd, F_SETFL, flags | O_NONBLOCK);
        }
    }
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
