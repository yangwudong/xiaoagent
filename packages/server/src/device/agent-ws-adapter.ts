import crypto from 'node:crypto';
import type WebSocket from 'ws';
import {
  type DeviceStatus,
  type EventMessage,
  type PlayBehavior,
  type ReqMessage,
  type ResMessage,
  type ServerToAgentMessage,
} from '@xiaoagent/protocol';
import type { DeviceTelemetry } from '@xiaoagent/shared';
import type { DeviceAdapter } from './adapter.js';

interface PendingRpc {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  sentAt: number;
}

const RPC_TIMEOUT_MS = 5000;

export class AgentWsAdapter implements DeviceAdapter {
  private ws: WebSocket | null = null;
  private pending = new Map<string, PendingRpc>();
  private lastBootId: string | null = null;
  private lastSeq = 0;
  private seqGaps = 0;
  private remoteIp: string | null = null;
  private connectedAt: number | null = null;
  private lastRttMs: number | null = null;
  private lastEventAt: number | null = null;
  private secure = false;
  private reconnectCount = 0;
  private proto: number | null = null;

  private instructionListeners = new Set<(raw: unknown, rawText: string, t: number) => void>();
  private playStatusListeners = new Set<(s: DeviceStatus, t: number) => void>();
  private muteExpiredListeners = new Set<(restoredVolume: number, t: number) => void>();
  private connListeners = new Set<
    (state: 'online' | 'offline', snapshot?: DeviceStatus, bootId?: string) => void
  >();

  constructor(
    public readonly deviceId: string,
    private readonly log: { info: (m: string) => void; warn: (m: string) => void } = console
  ) {}

  isOnline(): boolean {
    return this.ws !== null && this.ws.readyState === 1;
  }

  getTelemetry(): DeviceTelemetry {
    return {
      remoteIp: this.remoteIp,
      connectedAt: this.connectedAt,
      lastRttMs: this.lastRttMs,
      lastEventAt: this.lastEventAt,
      lastResolveMs: null,
      eventSeq: this.lastSeq,
      seqGaps: this.seqGaps,
      reconnectCount: this.reconnectCount,
      proto: this.proto,
      bootId: this.lastBootId,
      secure: this.ws ? this.secure : null,
    };
  }

  attachSocket(
    ws: WebSocket,
    bootId: string,
    initialSnapshot: DeviceStatus,
    meta: { remoteIp?: string | null; proto?: number; secure?: boolean } = {}
  ): void {
    // Replace any stale socket cleanly without triggering duplicate offline races
    if (this.ws && this.ws !== ws) {
      const old = this.ws;
      this.ws = null;
      this.rejectAllPending('replaced by new agent connection');
      try {
        old.close(1000, 'replaced');
      } catch {
        // ignore
      }
    }

    const hadPrior = this.connectedAt !== null || this.lastBootId !== null;
    this.ws = ws;
    this.connectedAt = Date.now();
    this.lastEventAt = this.connectedAt;
    if (meta.remoteIp) this.remoteIp = meta.remoteIp;
    if (meta.proto !== undefined) this.proto = meta.proto;
    this.secure = Boolean(meta.secure);
    if (hadPrior) this.reconnectCount += 1;

    if (this.lastBootId !== bootId) {
      this.lastBootId = bootId;
      this.lastSeq = 0;
    }

    for (const cb of this.connListeners) {
      cb('online', initialSnapshot, bootId);
    }
  }

  detachSocket(ws: WebSocket): void {
    if (this.ws !== ws) return;
    this.ws = null;
    this.connectedAt = null;
    // ADR-002 §2.2: immediately fail pending RPCs on disconnect, never replay after reconnect
    this.rejectAllPending('agent disconnected');
    for (const cb of this.connListeners) {
      cb('offline');
    }
  }

  handleEvent(msg: EventMessage): void {
    this.lastEventAt = Date.now();
    if (this.lastSeq > 0 && msg.seq !== this.lastSeq + 1) {
      this.seqGaps += 1;
      this.log.warn(
        `[device:${this.deviceId}] event seq gap/out-of-order: expected ${this.lastSeq + 1}, got ${msg.seq}`
      );
    }
    this.lastSeq = msg.seq;

    if (msg.event === 'play_status') {
      for (const cb of this.playStatusListeners) {
        cb(msg.data, msg.t);
      }
    } else if (msg.event === 'instruction') {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(msg.data.raw);
      } catch {
        return;
      }
      for (const cb of this.instructionListeners) {
        cb(parsed, msg.data.raw, msg.t);
      }
    } else if (msg.event === 'mute_guard_expired') {
      for (const cb of this.muteExpiredListeners) {
        cb(msg.data.restoredVolume, msg.t);
      }
    } else if (msg.event === 'log') {
      // Speaker logs live on the server only (the speaker never persists logs to flash).
      const line = `[agent:${this.deviceId}] ${msg.data.msg.slice(0, 1024)}`;
      if (msg.data.level === 'info') this.log.info(line);
      else this.log.warn(line);
    }
  }

  handleResponse(msg: ResMessage): void {
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);
    this.lastRttMs = Math.max(0, Date.now() - entry.sentAt);
    this.lastEventAt = Date.now();
    if (msg.ok) {
      entry.resolve(msg.data);
    } else {
      const code = msg.error?.code ?? 'E_AGENT';
      const message = msg.error?.message ?? 'agent rpc failed';
      entry.reject(new Error(`${code}: ${message}`));
    }
  }

  private rejectAllPending(reason: string): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  private sendReq(req: Omit<ReqMessage, 'type' | 'id'>, timeoutMs = RPC_TIMEOUT_MS): Promise<unknown> {
    if (!this.ws || this.ws.readyState !== 1) {
      return Promise.reject(new Error('device offline'));
    }
    const id = crypto.randomUUID();
    const sentAt = Date.now();
    const payload: ServerToAgentMessage = {
      type: 'req',
      id,
      ...req,
    } as ReqMessage;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC ${req.cmd} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer, sentAt });
      try {
        this.ws!.send(JSON.stringify(payload));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  async playTrack(item: { audioId: string; url: string }, behavior: PlayBehavior = 'REPLACE_ALL'): Promise<void> {
    await this.sendReq({
      cmd: 'play_music',
      params: { audioId: item.audioId, url: item.url, playBehavior: behavior },
    });
  }

  async pause(): Promise<void> {
    await this.sendReq({ cmd: 'play_op', params: { action: 'pause' } });
  }

  async resume(): Promise<void> {
    await this.sendReq({ cmd: 'play_op', params: { action: 'play' } });
  }

  async stop(): Promise<void> {
    await this.sendReq({ cmd: 'play_op', params: { action: 'stop' } });
  }

  async seek(positionMs: number): Promise<void> {
    await this.sendReq({ cmd: 'seek', params: { positionMs: Math.max(0, Math.round(positionMs)) } });
  }

  async setLoop(loopType: number): Promise<void> {
    await this.sendReq({ cmd: 'set_loop', params: { loopType } });
  }

  async setVolume(v: number): Promise<void> {
    const clamped = Math.max(0, Math.min(100, Math.round(v)));
    await this.sendReq({ cmd: 'set_volume', params: { volume: clamped } });
  }

  async getStatus(): Promise<DeviceStatus> {
    const data = await this.sendReq({ cmd: 'get_status', params: {} });
    const obj = (data && typeof data === 'object' ? data : {}) as Partial<DeviceStatus>;
    return {
      status: obj.status === 1 || obj.status === 2 ? obj.status : 0,
      audioId: obj.audioId ?? null,
      positionMs: obj.positionMs ?? null,
      durationMs: obj.durationMs ?? null,
      volume: obj.volume ?? null,
      loopType: obj.loopType ?? null,
    };
  }

  async tts(text: string): Promise<void> {
    await this.sendReq({ cmd: 'tts', params: { text: text.slice(0, 200) } });
  }

  /** ADR-006: ask the agent to forget its pairing and restart into pairing mode. */
  async unpair(): Promise<void> {
    await this.sendReq({ cmd: 'unpair', params: {} });
  }

  /** Whether this agent connected over the pinned TLS listener. */
  isSecure(): boolean {
    return this.secure;
  }

  async muteGuard(on: boolean, maxMs?: number): Promise<void> {
    await this.sendReq({ cmd: 'mute_guard', params: { on, ...(maxMs !== undefined ? { maxMs } : {}) } });
  }

  async interrupt(level: 'stop' | 'restart'): Promise<void> {
    if (level === 'restart') {
      await this.sendReq({ cmd: 'restart_aivs', params: {} }, 8000);
    } else {
      await this.stop();
    }
  }

  onInstruction(cb: (raw: unknown, rawText: string, t: number) => void): () => void {
    this.instructionListeners.add(cb);
    return () => this.instructionListeners.delete(cb);
  }

  onPlayStatus(cb: (s: DeviceStatus, t: number) => void): () => void {
    this.playStatusListeners.add(cb);
    return () => this.playStatusListeners.delete(cb);
  }

  onMuteGuardExpired(cb: (restoredVolume: number, t: number) => void): () => void {
    this.muteExpiredListeners.add(cb);
    return () => this.muteExpiredListeners.delete(cb);
  }

  onConnection(
    cb: (state: 'online' | 'offline', snapshot?: DeviceStatus, bootId?: string) => void
  ): () => void {
    this.connListeners.add(cb);
    return () => this.connListeners.delete(cb);
  }
}
