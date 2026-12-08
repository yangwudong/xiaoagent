export * from './generated.js';
import type {
  AgentToServerMessage,
  DeviceStatus,
  EventMessage,
  HelloMessage,
  ResMessage,
  ServerToAgentMessage,
} from './generated.js';

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

export function isValidDeviceStatus(v: unknown): v is DeviceStatus {
  if (!isObject(v)) return false;
  if (v.status !== 0 && v.status !== 1 && v.status !== 2) return false;
  if (v.audioId !== undefined && v.audioId !== null && typeof v.audioId !== 'string') return false;
  if (v.positionMs !== undefined && v.positionMs !== null && !isNonNegInt(v.positionMs)) return false;
  if (v.durationMs !== undefined && v.durationMs !== null && !isNonNegInt(v.durationMs)) return false;
  if (
    v.volume !== undefined &&
    v.volume !== null &&
    (!isNonNegInt(v.volume) || v.volume > 100)
  ) {
    return false;
  }
  if (v.loopType !== undefined && v.loopType !== null && !isNonNegInt(v.loopType)) return false;
  return true;
}

export function parseAgentMessage(raw: unknown): AgentToServerMessage | null {
  if (!isObject(raw) || typeof raw.type !== 'string') return null;

  if (raw.type === 'hello') {
    if (
      typeof raw.proto !== 'number' ||
      !Number.isInteger(raw.proto) ||
      raw.proto < 1 ||
      typeof raw.sn !== 'string' ||
      raw.sn.length === 0 ||
      typeof raw.model !== 'string' ||
      raw.model.length === 0 ||
      typeof raw.rom !== 'string' ||
      typeof raw.agentVersion !== 'string' ||
      raw.agentVersion.length === 0 ||
      typeof raw.bootId !== 'string' ||
      raw.bootId.length === 0 ||
      !isNonNegInt(raw.t) ||
      !isValidDeviceStatus(raw.status) ||
      (raw.localIp !== undefined &&
        raw.localIp !== null &&
        (typeof raw.localIp !== 'string' || raw.localIp.length > 64))
    ) {
      return null;
    }
    return raw as unknown as HelloMessage;
  }

  if (raw.type === 'event') {
    if (!isNonNegInt(raw.seq) || !isNonNegInt(raw.t) || typeof raw.event !== 'string') return null;
    if (raw.event === 'play_status') {
      if (!isValidDeviceStatus(raw.data)) return null;
      return raw as unknown as EventMessage;
    }
    if (raw.event === 'instruction') {
      if (!isObject(raw.data) || typeof raw.data.raw !== 'string') return null;
      return raw as unknown as EventMessage;
    }
    if (raw.event === 'log') {
      if (
        !isObject(raw.data) ||
        (raw.data.level !== 'info' && raw.data.level !== 'warn' && raw.data.level !== 'error') ||
        typeof raw.data.msg !== 'string'
      ) {
        return null;
      }
      return raw as unknown as EventMessage;
    }
    if (raw.event === 'mute_guard_expired') {
      if (
        !isObject(raw.data) ||
        !isNonNegInt(raw.data.restoredVolume) ||
        raw.data.restoredVolume > 100
      ) {
        return null;
      }
      return raw as unknown as EventMessage;
    }
    return null;
  }

  if (raw.type === 'res') {
    if (typeof raw.id !== 'string' || raw.id.length === 0 || typeof raw.ok !== 'boolean') {
      return null;
    }
    if (raw.error !== null && raw.error !== undefined) {
      if (
        !isObject(raw.error) ||
        typeof raw.error.code !== 'string' ||
        typeof raw.error.message !== 'string'
      ) {
        return null;
      }
    }
    return {
      ...raw,
      error: raw.error ?? null,
    } as unknown as ResMessage;
  }

  return null;
}

export function parseServerMessage(raw: unknown): ServerToAgentMessage | null {
  if (!isObject(raw) || typeof raw.type !== 'string') return null;
  if (raw.type === 'welcome' && isNonNegInt(raw.proto) && isNonNegInt(raw.serverTime)) {
    return raw as unknown as ServerToAgentMessage;
  }
  if (raw.type === 'error' && typeof raw.code === 'string' && typeof raw.message === 'string') {
    return raw as unknown as ServerToAgentMessage;
  }
  if (
    raw.type === 'req' &&
    typeof raw.id === 'string' &&
    raw.id.length > 0 &&
    typeof raw.cmd === 'string' &&
    isObject(raw.params)
  ) {
    return raw as unknown as ServerToAgentMessage;
  }
  return null;
}
