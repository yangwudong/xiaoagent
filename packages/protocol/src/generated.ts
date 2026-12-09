// AUTO-GENERATED from packages/protocol/schema/protocol.schema.json
// Do NOT edit by hand. Run `pnpm protocol:gen` to regenerate.

export const PROTOCOL_VERSION = 1 as const;

export type PlayStatusCode = 0 | 1 | 2;

export type PlayBehavior = "REPLACE_ALL" | "ENQUEUE";

export type PlayOpAction = "play" | "pause" | "stop";

export interface DeviceStatus {
  status: PlayStatusCode;
  audioId?: string | null;
  positionMs?: number | null;
  durationMs?: number | null;
  volume?: number | null;
  loopType?: number | null;
}

export interface ProtocolError {
  code: string;
  message: string;
}

export interface HelloMessage {
  type: "hello";
  proto: number;
  sn: string;
  model: string;
  rom: string;
  agentVersion: string;
  bootId: string;
  t: number;
  status: DeviceStatus;
  localIp?: string | null;
}

export interface WelcomeMessage {
  type: "welcome";
  proto: number;
  serverTime: number;
}

export interface ErrorMessage {
  type: "error";
  code: string;
  message: string;
}

export interface InstructionEventData {
  raw: string;
}

export interface MuteGuardExpiredData {
  restoredVolume: number;
}

export interface AgentLogData {
  level: "info" | "warn" | "error";
  msg: string;
}

export type EventMessage =
  | { type: "event"; seq: number; t: number; event: "play_status"; data: DeviceStatus }
  | { type: "event"; seq: number; t: number; event: "instruction"; data: InstructionEventData }
  | { type: "event"; seq: number; t: number; event: "mute_guard_expired"; data: MuteGuardExpiredData }
  | { type: "event"; seq: number; t: number; event: "log"; data: AgentLogData }
;

export interface PlayMusicParams {
  audioId: string;
  url: string;
  playBehavior?: PlayBehavior;
}

export interface PlayOpParams {
  action: PlayOpAction;
}

export interface SetLoopParams {
  loopType: number;
}

export interface SeekParams {
  positionMs: number;
}

export interface SetVolumeParams {
  volume: number;
}

export interface EmptyParams {
}

export interface TtsParams {
  text: string;
}

export interface MuteGuardParams {
  on: boolean;
  maxMs?: number | null;
}

export type ReqMessage =
  | { type: "req"; id: string; cmd: "play_music"; params: PlayMusicParams }
  | { type: "req"; id: string; cmd: "play_op"; params: PlayOpParams }
  | { type: "req"; id: string; cmd: "set_loop"; params: SetLoopParams }
  | { type: "req"; id: string; cmd: "seek"; params: SeekParams }
  | { type: "req"; id: string; cmd: "set_volume"; params: SetVolumeParams }
  | { type: "req"; id: string; cmd: "get_volume"; params: EmptyParams }
  | { type: "req"; id: string; cmd: "get_status"; params: EmptyParams }
  | { type: "req"; id: string; cmd: "tts"; params: TtsParams }
  | { type: "req"; id: string; cmd: "mute_guard"; params: MuteGuardParams }
  | { type: "req"; id: string; cmd: "restart_aivs"; params: EmptyParams }
  | { type: "req"; id: string; cmd: "unpair"; params: EmptyParams }
;

export interface ResMessage {
  type: "res";
  id: string;
  ok: boolean;
  data?: unknown;
  error: ProtocolError | null;
}

export type AgentToServerMessage = HelloMessage | EventMessage | ResMessage;
export type ServerToAgentMessage = WelcomeMessage | ErrorMessage | ReqMessage;
export type RpcCommandName = ReqMessage["cmd"];
export type EventName = EventMessage["event"];
