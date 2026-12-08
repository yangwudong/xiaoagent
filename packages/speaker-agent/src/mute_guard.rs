use crate::executor::Executor;
use crate::protocol_generated::{ProtocolError, SetVolumeParams};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, Mutex};
use tokio::task::JoinHandle;

#[derive(Default)]
struct GuardState {
    saved_volume: Option<u8>,
    generation: u64,
    timer_handle: Option<JoinHandle<()>>,
}

/// Device-local mute window (ADR-002 §1.3 & ADR-004 §3.1).
/// Remembers pre-mute volume, sets volume to 0, and guarantees automatic restoration
/// on local timeout OR WebSocket disconnect so the speaker is never stranded at volume 0.
#[derive(Clone)]
pub struct MuteGuard {
    executor: Executor,
    default_max_ms: u64,
    state: Arc<Mutex<GuardState>>,
    expired_tx: mpsc::UnboundedSender<u8>,
}

impl MuteGuard {
    pub fn new(
        executor: Executor,
        default_max_ms: u64,
        expired_tx: mpsc::UnboundedSender<u8>,
    ) -> Self {
        Self {
            executor,
            default_max_ms: default_max_ms.clamp(500, 30_000),
            state: Arc::new(Mutex::new(GuardState::default())),
            expired_tx,
        }
    }

    pub async fn set(&self, on: bool, max_ms: Option<u64>) -> Result<Option<u8>, ProtocolError> {
        if on {
            self.enable(max_ms.unwrap_or(self.default_max_ms)).await
        } else {
            self.disable().await
        }
    }

    async fn enable(&self, max_ms: u64) -> Result<Option<u8>, ProtocolError> {
        let clamped_ms = max_ms.clamp(500, 30_000);
        let need_read_volume = {
            let st = self.state.lock().await;
            st.saved_volume.is_none()
        };

        let captured_vol = if need_read_volume {
            Some(self.executor.get_volume().await.unwrap_or(20))
        } else {
            None
        };

        self.executor
            .set_volume(&SetVolumeParams { volume: 0 })
            .await?;

        let mut st = self.state.lock().await;
        if st.saved_volume.is_none() {
            st.saved_volume = captured_vol;
        }
        if let Some(h) = st.timer_handle.take() {
            h.abort();
        }
        st.generation += 1;
        let gen = st.generation;
        let saved = st.saved_volume;

        let this = self.clone();
        st.timer_handle = Some(tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(clamped_ms)).await;
            this.expire_if_current(gen).await;
        }));

        Ok(saved)
    }

    async fn disable(&self) -> Result<Option<u8>, ProtocolError> {
        let saved = {
            let mut st = self.state.lock().await;
            if let Some(h) = st.timer_handle.take() {
                h.abort();
            }
            st.generation += 1;
            st.saved_volume.take()
        };
        if let Some(vol) = saved {
            self.executor
                .set_volume(&SetVolumeParams { volume: vol })
                .await?;
        }
        Ok(saved)
    }

    /// Called on WS disconnect: restore volume immediately so server crash cannot leave speaker muted.
    pub async fn on_disconnect(&self) {
        let _ = self.disable().await;
    }

    async fn expire_if_current(&self, gen: u64) {
        let saved = {
            let mut st = self.state.lock().await;
            if st.generation != gen {
                return;
            }
            st.timer_handle = None;
            st.saved_volume.take()
        };
        if let Some(vol) = saved {
            let _ = self
                .executor
                .set_volume(&SetVolumeParams { volume: vol })
                .await;
            let _ = self.expired_tx.send(vol);
        }
    }
}
