import crypto from 'node:crypto';
import WebSocket from 'ws';
import {
  PROTOCOL_VERSION,
  parseServerMessage,
  type AgentToServerMessage,
  type DeviceStatus,
  type ReqMessage,
} from '@xiaoagent/protocol';

export interface FakeAgentOptions {
  url: string;
  token: string;
  sn: string;
  model?: string;
  rom?: string;
  proto?: number;
  bootId?: string;
  initialStatus?: DeviceStatus;
  allowRestartAivs?: boolean;
  autoEmitPlayingOnPlayMusic?: boolean;
  simulateTtsPlayback?: boolean;
}

/**
 * Simulated XiaoAi speaker Agent implementing packages/protocol for automated tests (ADR-001 §6).
 */
export class FakeAgent {
  private ws: WebSocket | null = null;
  private seq = 0;
  private bootId: string;
  public status: DeviceStatus;
  public readonly receivedCommands: ReqMessage[] = [];
  public welcomeReceived = false;
  public lastError: { code: string; message: string } | null = null;
  public muteGuardActive = false;
  public savedVolume: number | null = null;
  public readonly ttsLog: string[] = [];

  constructor(private readonly opts: FakeAgentOptions) {
    this.bootId = opts.bootId ?? crypto.randomBytes(8).toString('hex');
    this.status = opts.initialStatus ?? { status: 0, volume: 25, loopType: 0 };
  }

  async connect(): Promise<void> {
    this.welcomeReceived = false;
    this.lastError = null;
    this.seq = 0;

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.opts.url, {
        headers: { Authorization: `Bearer ${this.opts.token}` },
      });
      this.ws = ws;

      const onOpen = () => {
        const hello: AgentToServerMessage = {
          type: 'hello',
          proto: this.opts.proto ?? PROTOCOL_VERSION,
          sn: this.opts.sn,
          model: this.opts.model ?? 'LX06',
          rom: this.opts.rom ?? '1.94.13',
          agentVersion: '0.1.0-fake',
          bootId: this.bootId,
          t: Date.now(),
          status: { ...this.status },
        };
        ws.send(JSON.stringify(hello));
      };

      ws.once('open', onOpen);
      ws.once('error', (err) => reject(err));
      ws.once('unexpected-response', (_req, res) => {
        reject(new Error(`HTTP ${res.statusCode}`));
      });

      ws.on('message', (data) => {
        const parsed = parseServerMessage(JSON.parse(data.toString('utf8')));
        if (!parsed) return;
        if (parsed.type === 'welcome') {
          this.welcomeReceived = true;
          resolve();
        } else if (parsed.type === 'error') {
          this.lastError = { code: parsed.code, message: parsed.message };
          reject(new Error(`${parsed.code}: ${parsed.message}`));
        } else if (parsed.type === 'req') {
          this.handleReq(ws, parsed);
        }
      });
    });
  }

  private handleReq(ws: WebSocket, req: ReqMessage): void {
    this.receivedCommands.push(req);
    let ok = true;
    let data: unknown = { code: 0 };
    let error: { code: string; message: string } | null = null;

    switch (req.cmd) {
      case 'play_music':
        this.status = {
          ...this.status,
          status: 1,
          audioId: req.params.audioId,
          positionMs: 0,
        };
        if (this.opts.autoEmitPlayingOnPlayMusic !== false) {
          queueMicrotask(() => this.emitPlayStatus({ ...this.status }));
        }
        break;
      case 'play_op':
        if (req.params.action === 'pause') this.status.status = 2;
        if (req.params.action === 'play') this.status.status = 1;
        if (req.params.action === 'stop') this.status.status = 0;
        queueMicrotask(() => this.emitPlayStatus({ ...this.status }));
        break;
      case 'set_loop':
        this.status.loopType = req.params.loopType;
        break;
      case 'seek':
        this.status.positionMs = req.params.positionMs;
        break;
      case 'set_volume':
        this.status.volume = req.params.volume;
        break;
      case 'get_volume':
        data = { volume: this.status.volume ?? 25 };
        break;
      case 'get_status':
        data = { ...this.status };
        break;
      case 'tts':
        this.ttsLog.push(req.params.text);
        // Like LX06: TTS plays for a while, then play_status 0 is broadcast.
        if (this.opts.simulateTtsPlayback) {
          setTimeout(() => this.emitPlayStatus({ ...this.status, status: 0 }), 30);
        }
        break;
      case 'mute_guard':
        if (req.params.on) {
          if (!this.muteGuardActive) {
            this.savedVolume = this.status.volume ?? 25;
            this.muteGuardActive = true;
          }
          this.status.volume = 0;
        } else {
          if (this.savedVolume !== null) {
            this.status.volume = this.savedVolume;
            this.savedVolume = null;
          }
          this.muteGuardActive = false;
        }
        break;
      case 'restart_aivs':
        if (!this.opts.allowRestartAivs) {
          ok = false;
          data = null;
          error = { code: 'E_DISABLED', message: 'restart_aivs disabled' };
        }
        break;
    }

    const res: AgentToServerMessage = { type: 'res', id: req.id, ok, data, error };
    ws.send(JSON.stringify(res));
  }

  emitPlayStatus(status: DeviceStatus): void {
    this.status = { ...status };
    if (!this.ws || this.ws.readyState !== 1) return;
    this.seq += 1;
    const ev: AgentToServerMessage = {
      type: 'event',
      seq: this.seq,
      t: Date.now(),
      event: 'play_status',
      data: { ...status },
    };
    this.ws.send(JSON.stringify(ev));
  }

  emitInstruction(rawLine: string | Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== 1) return;
    this.seq += 1;
    const raw = typeof rawLine === 'string' ? rawLine : JSON.stringify(rawLine);
    const ev: AgentToServerMessage = {
      type: 'event',
      seq: this.seq,
      t: Date.now(),
      event: 'instruction',
      data: { raw },
    };
    this.ws.send(JSON.stringify(ev));
  }

  async disconnect(): Promise<void> {
    if (!this.ws) return;
    const ws = this.ws;
    this.ws = null;
    await new Promise<void>((resolve) => {
      if (ws.readyState === WebSocket.CLOSED) return resolve();
      ws.once('close', () => resolve());
      ws.close();
    });
  }
}
