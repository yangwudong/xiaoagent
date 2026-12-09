use std::path::PathBuf;
use std::time::Instant;
use tokio::sync::mpsc;
use xiaoagent_speaker::config::{AgentConfig, LoadedConfig, DEFAULT_CONFIG_PATH};
use xiaoagent_speaker::executor::{read_device_identity, Executor};
use xiaoagent_speaker::instruction_watcher::run_instruction_watcher;
use xiaoagent_speaker::log_ring;
use xiaoagent_speaker::mute_guard::MuteGuard;
use xiaoagent_speaker::pairing;
use xiaoagent_speaker::ubus_listener::run_ubus_listener;
use xiaoagent_speaker::ws_client::{generate_boot_id, run_ws_loop, EventChannels, AGENT_VERSION};
use xiaoagent_speaker::{agent_err, agent_info, agent_warn};

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let config_path = std::env::args()
        .nth(1)
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(DEFAULT_CONFIG_PATH));

    let loaded = match AgentConfig::load(&config_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("fatal: {}", e);
            std::process::exit(1);
        }
    };
    let (mut cfg, needs_pairing) = match loaded {
        LoadedConfig::Ready(c) => (c, false),
        LoadedConfig::NeedsPairing(c) => (c, true),
    };

    log_ring::init(cfg.log_file.clone());
    let start_instant = Instant::now();
    let boot_id = generate_boot_id();
    let identity = read_device_identity().await;
    agent_info!(
        "starting xiaoagent-speaker v{} (sn={}, model={}, rom={}, bootId={}, mode={})",
        AGENT_VERSION,
        identity.sn,
        identity.model,
        identity.rom,
        boot_id,
        if needs_pairing { "pairing" } else if cfg.cert_sha256.is_some() { "wss-pinned" } else { "ws-legacy" }
    );

    // ADR-006: unprovisioned speakers only expose the pairing port; no playback RPC, no server link.
    if needs_pairing {
        let exec = Executor::from_config(&cfg);
        let p = pairing::run_pairing_mode(config_path.clone(), identity.clone(), exec, AGENT_VERSION).await;
        cfg.server_url = p.server_url;
        cfg.public_base_url = p.public_base_url;
        cfg.token = p.token;
        cfg.cert_sha256 = Some(p.cert_sha256.to_ascii_lowercase());
        cfg.device_id = p.device_id;
        if let Err(e) = cfg.validate() {
            agent_err!("provisioned config invalid: {}", e);
            std::process::exit(1);
        }
    }

    let (unpair_tx, mut unpair_rx) = mpsc::unbounded_channel::<()>();
    pairing::set_unpair_handler(config_path.clone(), unpair_tx);

    let executor = Executor::from_config(&cfg);
    let (log_tx, log_rx) = mpsc::unbounded_channel();
    log_ring::set_notifier(log_tx);
    let (play_status_tx, play_status_rx) = mpsc::unbounded_channel();
    let (instruction_tx, instruction_rx) = mpsc::unbounded_channel();
    let (mute_expired_tx, mute_expired_rx) = mpsc::unbounded_channel();

    let mute_guard = MuteGuard::new(executor.clone(), cfg.default_mute_guard_ms, mute_expired_tx);
    if let Some(vol) = mute_guard.recover_after_crash().await {
        agent_warn!("previous agent exited while muted; restored volume to {}", vol);
    }

    // `kill -USR1 <pid>` dumps the in-RAM log ring to the tmpfs log file for on-device debugging.
    #[cfg(unix)]
    tokio::spawn(async {
        use tokio::signal::unix::{signal, SignalKind};
        if let Ok(mut s) = signal(SignalKind::user_defined1()) {
            while s.recv().await.is_some() {
                log_ring::dump_to_file();
            }
        }
    });

    // Spawn event-driven ubus listener (zero polling)
    let ubus_exec = executor.clone();
    tokio::spawn(async move {
        run_ubus_listener(ubus_exec, play_status_tx).await;
    });

    // Spawn inotify + stat-fallback instruction.log watcher
    let log_path = PathBuf::from(&cfg.instruction_log_path);
    tokio::spawn(async move {
        run_instruction_watcher(log_path, instruction_tx).await;
    });

    // Handle SIGINT and SIGTERM cleanly: restore mute guard before exiting.
    let mg_sig = mute_guard.clone();
    tokio::select! {
        _ = run_ws_loop(
            cfg,
            identity,
            boot_id,
            start_instant,
            executor,
            mute_guard,
            EventChannels {
                play_status_rx,
                instruction_rx,
                mute_expired_rx,
                log_rx,
            },
        ) => {}
        _ = wait_shutdown_signal() => {
            agent_info!("received shutdown signal, restoring mute_guard and exiting");
            mg_sig.on_disconnect().await;
        }
        _ = unpair_rx.recv() => {
            // The RPC response was flushed before this fires; supervise.sh restarts us into
            // pairing mode (config.json is gone).
            mg_sig.on_disconnect().await;
            agent_info!("unpaired; exiting to restart into pairing mode");
            std::process::exit(0);
        }
    }
    agent_err!("agent main loop exited");
}

async fn wait_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = signal(SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = async {
                if let Some(ref mut s) = sigterm {
                    s.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
