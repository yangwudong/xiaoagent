import crypto from 'node:crypto';
import type WebSocket from 'ws';
import {
  type DeviceStatus,
  type EventMessage,
  type PlayBehavior,
  type ReqMessage,
  type ResMessage,
  type ServerToAgentMessage,
} from '@xiaomusic-listen/protocol';
import type { DeviceAdapter } from './adapter.js';

interface PendingRpc {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const RPC_TIMEOUT_MS = 5000;

export class AgentWsAdapter implements DeviceAdapter {
  private ws: WebSocket | null = null;
  private pending = new Map<string, PendingRpc>();
  private lastBootId: string | null = null;
  private lastSeq = 0;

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

  attachSocket(ws: WebSocket, bootId: string, initialSnapshot: DeviceStatus): void {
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

    this.ws = ws;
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
    // ADR-002 §2.2: immediately fail pending RPCs on disconnect, never replay after reconnect
    this.rejectAllPending('agent disconnected');
    for (const cb of this.connListeners) {
      cb('offline');
    }
  }

  handleEvent(msg: EventMessage): void {
    if (this.lastSeq > 0 && msg.seq !== this.lastSeq + 1) {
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
    }
  }

  handleResponse(msg: ResMessage): void {
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);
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

      this.pending.set(id, { resolve, reject, timer });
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
