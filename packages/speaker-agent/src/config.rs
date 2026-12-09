use serde::Deserialize;
use std::path::Path;

pub const DEFAULT_CONFIG_PATH: &str = "/data/xiaoagent/config.json";
pub const DEFAULT_INSTRUCTION_LOG: &str = "/tmp/mico_aivs_lab/instruction.log";
pub const DEFAULT_LOG_FILE: &str = "/tmp/xiaoagent.log";

#[derive(Debug, Clone, Deserialize)]
pub struct AgentConfig {
    /// Empty => pairing mode (ADR-006).
    #[serde(default)]
    pub server_url: String,
    #[serde(default)]
    pub token: String,
    #[serde(default)]
    pub public_base_url: String,
    /// SHA-256 (hex) of the server's TLS certificate DER, pinned at pairing time.
    /// Present => wss:// with strict pin; absent => legacy ws:// (manual deploy, v0.2).
    #[serde(default)]
    pub cert_sha256: Option<String>,
    #[serde(default)]
    pub device_id: String,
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

impl Default for AgentConfig {
    fn default() -> Self {
        Self {
            server_url: String::new(),
            token: String::new(),
            public_base_url: String::new(),
            cert_sha256: None,
            device_id: String::new(),
            allow_restart_aivs: false,
            instruction_log_path: default_instruction_log(),
            log_file: default_log_file(),
            cmd_timeout_ms: default_cmd_timeout_ms(),
            default_mute_guard_ms: default_mute_guard_ms(),
        }
    }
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

pub enum LoadedConfig {
    /// Fully provisioned: connect to the server.
    Ready(AgentConfig),
    /// No (usable) config: start pairing mode. Carries local-only options if a partial file exists.
    NeedsPairing(AgentConfig),
}

impl AgentConfig {
    /// Missing file or a file without server_url/token => pairing mode. Malformed file => error.
    pub fn load(path: &Path) -> Result<LoadedConfig, String> {
        let raw = match std::fs::read_to_string(path) {
            Ok(r) => r,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(LoadedConfig::NeedsPairing(Self::default()))
            }
            Err(e) => return Err(format!("failed to read config {}: {}", path.display(), e)),
        };
        let cfg: Self = serde_json::from_str(&raw)
            .map_err(|e| format!("failed to parse config {}: {}", path.display(), e))?;
        if cfg.server_url.trim().is_empty() || cfg.token.trim().is_empty() {
            cfg.validate_local()?;
            return Ok(LoadedConfig::NeedsPairing(cfg));
        }
        cfg.validate()?;
        Ok(LoadedConfig::Ready(cfg))
    }

    fn validate_local(&self) -> Result<(), String> {
        if let Some(ref lp) = self.log_file {
            if lp.starts_with("/data") {
                return Err("log_file must NOT be placed under /data (ADR-002 §1.2)".into());
            }
        }
        Ok(())
    }

    pub fn validate(&self) -> Result<(), String> {
        self.validate_local()?;
        let pinned = self.cert_sha256.as_deref().is_some_and(|s| !s.is_empty());
        if pinned {
            if !self.server_url.starts_with("wss://") {
                return Err("server_url must start with wss:// when cert_sha256 is set".into());
            }
            let fp = self.cert_sha256.as_deref().unwrap_or_default();
            if fp.len() != 64 || !fp.chars().all(|c| c.is_ascii_hexdigit()) {
                return Err("cert_sha256 must be 64 hex chars".into());
            }
        } else if !self.server_url.starts_with("ws://") {
            return Err("server_url must start with ws:// (or wss:// together with cert_sha256)".into());
        }
        if self.token.trim().is_empty() {
            return Err("token must not be empty".into());
        }
        if !self.public_base_url.starts_with("http://") && !self.public_base_url.starts_with("https://") {
            return Err("public_base_url must start with http:// or https://".into());
        }
        Ok(())
    }

    pub fn pinned_fingerprint(&self) -> Option<[u8; 32]> {
        let s = self.cert_sha256.as_deref()?;
        if s.len() != 64 {
            return None;
        }
        let mut out = [0u8; 32];
        for (i, chunk) in s.as_bytes().chunks(2).enumerate() {
            out[i] = u8::from_str_radix(std::str::from_utf8(chunk).ok()?, 16).ok()?;
        }
        Some(out)
    }
}
