use crate::config::AgentConfig;
use crate::protocol_generated::{
    DeviceStatus, PlayBehavior, PlayMusicParams, PlayOpAction, PlayOpParams, ProtocolError,
    SeekParams, SetLoopParams, SetVolumeParams, TtsParams,
};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::process::Command;

#[derive(Debug, Clone)]
pub struct DeviceIdentity {
    pub sn: String,
    pub model: String,
    pub rom: String,
}

#[derive(Debug, Clone)]
pub struct Executor {
    public_base_url: String,
    allow_restart_aivs: bool,
    cmd_timeout: Duration,
}

impl Executor {
    pub fn from_config(cfg: &AgentConfig) -> Self {
        Self {
            public_base_url: cfg.public_base_url.trim_end_matches('/').to_string(),
            allow_restart_aivs: cfg.allow_restart_aivs,
            cmd_timeout: Duration::from_millis(cfg.cmd_timeout_ms.clamp(500, 15_000)),
        }
    }

    pub fn validate_play_music(&self, params: &PlayMusicParams) -> Result<(), ProtocolError> {
        if params.audio_id.is_empty()
            || params.audio_id.len() > 128
            || params.audio_id.chars().any(|c| c.is_control())
        {
            return Err(err("E_INVALID_AUDIO_ID", "audioId invalid"));
        }
        if params.url.is_empty()
            || params.url.len() > 1024
            || params.url.chars().any(|c| c.is_control())
        {
            return Err(err("E_INVALID_URL", "url invalid or contains control chars"));
        }
        // Require URL to stay strictly under configured PUBLIC_BASE_URL prefix.
        let prefix_slash = format!("{}/", self.public_base_url);
        if !params.url.starts_with(&prefix_slash) && params.url != self.public_base_url {
            return Err(err(
                "E_URL_FORBIDDEN",
                "url must start with configured public_base_url",
            ));
        }
        Ok(())
    }

    pub fn validate_tts(&self, params: &TtsParams) -> Result<(), ProtocolError> {
        let len = params.text.chars().count();
        if len == 0 || len > 200 {
            return Err(err("E_INVALID_TTS", "tts text must be 1..=200 chars"));
        }
        if params.text.chars().any(|c| c.is_control() && c != ' ') {
            return Err(err("E_INVALID_TTS", "tts text contains control chars"));
        }
        Ok(())
    }

    pub fn validate_volume(&self, volume: u8) -> Result<(), ProtocolError> {
        if volume > 100 {
            return Err(err("E_INVALID_VOLUME", "volume must be 0..=100"));
        }
        Ok(())
    }

    pub fn validate_loop_type(&self, loop_type: u8) -> Result<(), ProtocolError> {
        if loop_type > 10 {
            return Err(err("E_INVALID_LOOP", "loopType must be 0..=10"));
        }
        Ok(())
    }

    pub fn build_play_music_ubus_payload(params: &PlayMusicParams) -> String {
        let behavior = match params.play_behavior {
            Some(PlayBehavior::Enqueue) => "ENQUEUE",
            _ => "REPLACE_ALL",
        };
        let music_obj = json!({
            "payload": {
                "audio_type": "MUSIC",
                "audio_items": [{
                    "item_id": {
                        "audio_id": params.audio_id,
                        "cp": {
                            "album_id": "-1",
                            "episode_index": 0,
                            "id": "355454500",
                            "name": "xiaowei"
                        }
                    },
                    "stream": {
                        "url": params.url
                    }
                }],
                "list_params": {
                    "listId": "-1",
                    "loadmore_offset": 0,
                    "origin": "xiaowei",
                    "type": "MUSIC"
                }
            },
            "play_behavior": behavior
        });
        let wrapper = json!({
            "startaudioid": params.audio_id,
            "music": music_obj.to_string(),
        });
        wrapper.to_string()
    }

    pub async fn play_music(&self, params: &PlayMusicParams) -> Result<Value, ProtocolError> {
        self.validate_play_music(params)?;
        let payload = Self::build_play_music_ubus_payload(params);
        self.ubus_call("mediaplayer", "player_play_music", &payload)
            .await
    }

    pub async fn play_op(&self, params: &PlayOpParams) -> Result<Value, ProtocolError> {
        let action = match params.action {
            PlayOpAction::Play => "play",
            PlayOpAction::Pause => "pause",
            PlayOpAction::Stop => "stop",
        };
        let payload = json!({ "action": action, "media": "common" }).to_string();
        self.ubus_call("mediaplayer", "player_play_operation", &payload)
            .await
    }

    pub async fn set_loop(&self, params: &SetLoopParams) -> Result<Value, ProtocolError> {
        self.validate_loop_type(params.loop_type)?;
        let payload = json!({ "type": params.loop_type, "media": "common" }).to_string();
        self.ubus_call("mediaplayer", "player_set_loop", &payload)
            .await
    }

    pub async fn seek(&self, params: &SeekParams) -> Result<Value, ProtocolError> {
        // Firmware ubus method is literally spelled `player_set_positon` (verified on LX06).
        let payload = json!({ "position": params.position_ms, "media": "common" }).to_string();
        self.ubus_call("mediaplayer", "player_set_positon", &payload)
            .await
    }

    pub async fn set_volume(&self, params: &SetVolumeParams) -> Result<Value, ProtocolError> {
        self.validate_volume(params.volume)?;
        let payload = json!({ "volume": params.volume, "media": "common" }).to_string();
        self.ubus_call("mediaplayer", "player_set_volume", &payload)
            .await
    }

    pub async fn get_volume(&self) -> Result<u8, ProtocolError> {
        // Prefer player_get_play_status volume (0..100 scale matching player_set_volume).
        if let Ok(st) = self.get_status().await {
            if let Some(v) = st.volume {
                return Ok(v);
            }
        }
        let val = self
            .ubus_call("mediaplayer", "get_media_volume", "{}")
            .await?;
        val.get("volume")
            .and_then(|v| v.as_u64())
            .map(|v| v.min(100) as u8)
            .ok_or_else(|| err("E_PARSE", "failed to parse volume"))
    }

    pub async fn get_status(&self) -> Result<DeviceStatus, ProtocolError> {
        let val = self
            .ubus_call("mediaplayer", "player_get_play_status", "{}")
            .await?;
        Ok(parse_play_status_value(&val))
    }

    pub async fn tts(&self, params: &TtsParams) -> Result<Value, ProtocolError> {
        self.validate_tts(params)?;
        let payload = json!({ "text": params.text, "save": 0 }).to_string();
        self.ubus_call("mibrain", "text_to_speech", &payload).await
    }

    pub async fn restart_aivs(&self) -> Result<Value, ProtocolError> {
        if !self.allow_restart_aivs {
            return Err(err(
                "E_DISABLED",
                "restart_aivs is disabled by device-local config",
            ));
        }
        let out = self
            .run_argv("/etc/init.d/mico_aivs_lab", &["restart"])
            .await?;
        Ok(json!({ "stdout": out.trim() }))
    }

    /// Execute `ubus call <obj> <method> <json>` strictly via argv (never via shell).
    async fn ubus_call(
        &self,
        obj: &str,
        method: &str,
        payload_json: &str,
    ) -> Result<Value, ProtocolError> {
        let stdout = self
            .run_argv("ubus", &["call", obj, method, payload_json])
            .await?;
        let trimmed = stdout.trim();
        if trimmed.is_empty() {
            return Ok(json!({ "code": 0 }));
        }
        serde_json::from_str::<Value>(trimmed).or_else(|_| Ok(json!({ "raw": trimmed })))
    }

    async fn run_argv(&self, bin: &str, args: &[&str]) -> Result<String, ProtocolError> {
        let mut cmd = Command::new(bin);
        cmd.args(args)
            .kill_on_drop(true)
            .stdin(std::process::Stdio::null());
        let output = tokio::time::timeout(self.cmd_timeout, cmd.output())
            .await
            .map_err(|_| err("E_TIMEOUT", &format!("{} timed out", bin)))?
            .map_err(|e| err("E_SPAWN", &format!("failed to spawn {}: {}", bin, e)))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(err(
                "E_EXEC_FAILED",
                &format!(
                    "{} exited with {:?}: {}",
                    bin,
                    output.status.code(),
                    stderr.trim()
                ),
            ));
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }
}

pub fn parse_play_status_value(root: &Value) -> DeviceStatus {
    // LX06 returns: { "code": 0, "info": "{ \"status\": 1, \"volume\": 18, \"loop_type\": 1, ... }" }
    let info_val: Option<Value> = root
        .get("info")
        .and_then(|v| {
            if let Some(s) = v.as_str() {
                serde_json::from_str::<Value>(s).ok()
            } else if v.is_object() {
                Some(v.clone())
            } else {
                None
            }
        });

    let src = info_val.as_ref().unwrap_or(root);
    let status = src
        .get("status")
        .and_then(|v| v.as_u64())
        .map(|v| match v {
            1 => 1,
            2 => 2,
            _ => 0,
        })
        .unwrap_or(0);

    let volume = src
        .get("volume")
        .and_then(|v| v.as_u64())
        .map(|v| v.min(100) as u8);

    let loop_type = src.get("loop_type").and_then(|v| v.as_u64());

    let detail = src.get("play_song_detail");
    let audio_id = detail
        .and_then(|d| d.get("audio_id"))
        .and_then(|v| v.as_str())
        .or_else(|| src.get("audio_id").and_then(|v| v.as_str()))
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

    let position_ms = detail
        .and_then(|d| d.get("position"))
        .and_then(|v| v.as_u64())
        .or_else(|| src.get("position").and_then(|v| v.as_u64()));

    let duration_ms = detail
        .and_then(|d| d.get("duration"))
        .and_then(|v| v.as_u64())
        .or_else(|| src.get("duration").and_then(|v| v.as_u64()));

    DeviceStatus {
        status,
        audio_id,
        position_ms,
        duration_ms,
        volume,
        loop_type,
    }
}

pub async fn read_device_identity() -> DeviceIdentity {
    let sn = run_simple_cmd("micocfg_sn")
        .await
        .unwrap_or_else(|| "UNKNOWN_SN".into());
    let model = run_simple_cmd("micocfg_model")
        .await
        .unwrap_or_else(|| "LX06".into());
    let rom = read_rom_version().await;
    DeviceIdentity { sn, model, rom }
}

async fn run_simple_cmd(bin: &str) -> Option<String> {
    let mut cmd = Command::new(bin);
    cmd.kill_on_drop(true);
    let out = tokio::time::timeout(Duration::from_secs(2), cmd.output())
        .await
        .ok()?
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

async fn read_rom_version() -> String {
    if let Ok(content) = tokio::fs::read_to_string("/usr/share/mico/version").await {
        for line in content.lines() {
            let trimmed = line.trim();
            if let Some(rest) = trimmed.strip_prefix("option ROM ") {
                return rest.trim_matches('\'').trim_matches('"').to_string();
            }
        }
        let first = content.lines().next().unwrap_or("").trim();
        if !first.is_empty() {
            return first.to_string();
        }
    }
    "unknown".to_string()
}

pub fn err(code: &str, message: &str) -> ProtocolError {
    ProtocolError {
        code: code.to_string(),
        message: message.to_string(),
    }
}
