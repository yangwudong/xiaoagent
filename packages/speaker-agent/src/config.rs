use serde::Deserialize;
use std::path::Path;

pub const DEFAULT_CONFIG_PATH: &str = "/data/xiaomusic-listen/config.json";
pub const DEFAULT_INSTRUCTION_LOG: &str = "/tmp/mico_aivs_lab/instruction.log";
pub const DEFAULT_LOG_FILE: &str = "/tmp/xiaomusic-listen.log";

#[derive(Debug, Clone, Deserialize)]
pub struct AgentConfig {
    pub server_url: String,
    pub token: String,
    pub public_base_url: String,
    #[serde(default)]
    pub allow_restart_aivs: bool,
    #[serde(default = "default_instruction_log")]
    pub instruction_log_path: String,
    #[serde(default = "default_log_file")]
    pub log_file: Option<String>,
    #[serde(default = "default_cmd_timeout_ms")]
    pub cmd_timeout_ms: u64,
    #[serde(default = "default_mute_guard_ms")]
    pub default_mute_guard_ms: u64,
}

fn default_instruction_log() -> String {
    DEFAULT_INSTRUCTION_LOG.to_string()
}

fn default_log_file() -> Option<String> {
    Some(DEFAULT_LOG_FILE.to_string())
}

fn default_cmd_timeout_ms() -> u64 {
    3000
}

fn default_mute_guard_ms() -> u64 {
    8000
}

impl AgentConfig {
    pub fn load(path: &Path) -> Result<Self, String> {
        let raw = std::fs::read_to_string(path)
            .map_err(|e| format!("failed to read config {}: {}", path.display(), e))?;
        let cfg: Self = serde_json::from_str(&raw)
            .map_err(|e| format!("failed to parse config {}: {}", path.display(), e))?;
        cfg.validate()?;
        Ok(cfg)
    }

    pub fn validate(&self) -> Result<(), String> {
        if !self.server_url.starts_with("ws://") {
            return Err("server_url must start with ws:// (LAN plaintext per ADR-002)".into());
        }
        if self.token.trim().is_empty() {
            return Err("token must not be empty".into());
        }
        if !self.public_base_url.starts_with("http://")
            && !self.public_base_url.starts_with("https://")
        {
            return Err("public_base_url must start with http:// or https://".into());
        }
        if let Some(ref lp) = self.log_file {
            if lp.starts_with("/data") {
                return Err("log_file must NOT be placed under /data (ADR-002 §1.2)".into());
            }
        }
        Ok(())
    }
}
