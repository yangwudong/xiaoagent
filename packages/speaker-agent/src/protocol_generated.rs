// AUTO-GENERATED from packages/protocol/schema/protocol.schema.json
// Do NOT edit by hand. Run `pnpm protocol:gen` to regenerate.
// Unknown fields are intentionally ignored (no deny_unknown_fields) for forward compatibility.

#![allow(dead_code)]

use serde::{Deserialize, Serialize};

pub const PROTOCOL_VERSION: u64 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum PlayBehavior {
    #[serde(rename = "REPLACE_ALL")]
    ReplaceAll,
    #[serde(rename = "ENQUEUE")]
    Enqueue,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum PlayOpAction {
    #[serde(rename = "play")]
    Play,
    #[serde(rename = "pause")]
    Pause,
    #[serde(rename = "stop")]
    Stop,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct DeviceStatus {
    pub status: u8,
    #[serde(rename = "audioId")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_id: Option<String>,
    #[serde(rename = "positionMs")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position_ms: Option<u64>,
    #[serde(rename = "durationMs")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub volume: Option<u8>,
    #[serde(rename = "loopType")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub loop_type: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ProtocolError {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstructionEventData {
    pub raw: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MuteGuardExpiredData {
    #[serde(rename = "restoredVolume")]
    pub restored_volume: u8,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentLogData {
    pub level: String,
    pub msg: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlayMusicParams {
    #[serde(rename = "audioId")]
    pub audio_id: String,
    pub url: String,
    #[serde(rename = "playBehavior")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub play_behavior: Option<PlayBehavior>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlayOpParams {
    pub action: PlayOpAction,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetLoopParams {
    #[serde(rename = "loopType")]
    pub loop_type: u8,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SeekParams {
    #[serde(rename = "positionMs")]
    pub position_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetVolumeParams {
    pub volume: u8,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct EmptyParams {
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TtsParams {
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MuteGuardParams {
    pub on: bool,
    #[serde(rename = "maxMs")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HelloMessage {
    pub proto: u64,
    pub sn: String,
    pub model: String,
    pub rom: String,
    #[serde(rename = "agentVersion")]
    pub agent_version: String,
    #[serde(rename = "bootId")]
    pub boot_id: String,
    pub t: u64,
    pub status: DeviceStatus,
    #[serde(rename = "localIp")]
    pub local_ip: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WelcomeMessage {
    pub proto: u64,
    #[serde(rename = "serverTime")]
    pub server_time: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ErrorMessage {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResMessage {
    pub id: String,
    pub ok: bool,
    #[serde(default)]
    pub data: Option<serde_json::Value>,
    #[serde(default)]
    pub error: Option<ProtocolError>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "event", content = "data")]
pub enum EventPayload {
    #[serde(rename = "play_status")]
    PlayStatus(DeviceStatus),
    #[serde(rename = "instruction")]
    Instruction(InstructionEventData),
    #[serde(rename = "mute_guard_expired")]
    MuteGuardExpired(MuteGuardExpiredData),
    #[serde(rename = "log")]
    Log(AgentLogData),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EventMessage {
    pub seq: u64,
    pub t: u64,
    #[serde(flatten)]
    pub payload: EventPayload,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "cmd", content = "params")]
pub enum RpcCommand {
    #[serde(rename = "play_music")]
    PlayMusic(PlayMusicParams),
    #[serde(rename = "play_op")]
    PlayOp(PlayOpParams),
    #[serde(rename = "set_loop")]
    SetLoop(SetLoopParams),
    #[serde(rename = "seek")]
    Seek(SeekParams),
    #[serde(rename = "set_volume")]
    SetVolume(SetVolumeParams),
    #[serde(rename = "get_volume")]
    GetVolume(EmptyParams),
    #[serde(rename = "get_status")]
    GetStatus(EmptyParams),
    #[serde(rename = "tts")]
    Tts(TtsParams),
    #[serde(rename = "mute_guard")]
    MuteGuard(MuteGuardParams),
    #[serde(rename = "restart_aivs")]
    RestartAivs(EmptyParams),
    #[serde(rename = "unpair")]
    Unpair(EmptyParams),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReqMessage {
    pub id: String,
    #[serde(flatten)]
    pub command: RpcCommand,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum AgentToServerMessage {
    #[serde(rename = "hello")]
    Hello(HelloMessage),
    #[serde(rename = "event")]
    Event(EventMessage),
    #[serde(rename = "res")]
    Res(ResMessage),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum ServerToAgentMessage {
    #[serde(rename = "welcome")]
    Welcome(WelcomeMessage),
    #[serde(rename = "error")]
    Error(ErrorMessage),
    #[serde(rename = "req")]
    Req(ReqMessage),
}
