import type {
  DeviceWithPlayer,
  PlayerSnapshot,
  VoiceLogRecord,
} from '@xiaoagent/shared';
import type { AppDatabase } from '../db/index.js';
import type { DeviceGateway } from '../device/gateway.js';
import type { MusicResolver } from '../resolver/index.js';
import type { StreamProxy } from '../stream/proxy.js';
import { SpeakerSession, type DirectMedia } from './session.js';
import type { AiConfig } from '../ai/huajuan.js';
import type { AudioLibrary } from '../media/audio-library.js';

export class PlayerManager {
  private sessions = new Map<string, SpeakerSession>();
  private playerUpdateListeners = new Set<(deviceId: string, snapshot: PlayerSnapshot) => void>();
  private voiceLogListeners = new Set<(log: VoiceLogRecord) => void>();

  constructor(
    private readonly db: AppDatabase,
    private readonly gateway: DeviceGateway,
    private readonly resolver: MusicResolver,
    private readonly streamProxy: StreamProxy,
    private readonly publicBaseUrl: string,
    private readonly hasWebSubscribers?: () => boolean,
    private readonly ai: (() => AiConfig | null) | null = null,
    private readonly log?: (m: string) => void,
    private readonly media: { directMedia?: DirectMedia; audio?: AudioLibrary } = {}
  ) {
    for (const dev of db.listDevices()) {
      this.ensureSession(dev.id);
    }
  }

  onPlayerUpdate(cb: (deviceId: string, snapshot: PlayerSnapshot) => void): () => void {
    this.playerUpdateListeners.add(cb);
    return () => this.playerUpdateListeners.delete(cb);
  }

  onVoiceLog(cb: (log: VoiceLogRecord) => void): () => void {
    this.voiceLogListeners.add(cb);
    return () => this.voiceLogListeners.delete(cb);
  }

  ensureSession(deviceId: string): SpeakerSession | null {
    let session = this.sessions.get(deviceId);
    if (session) return session;
    const row = this.db.getDevice(deviceId);
    if (!row) return null;
    const adapter = this.gateway.ensureAdapter(deviceId);
    session = new SpeakerSession(row, {
      db: this.db,
      adapter,
      resolver: this.resolver,
      streamProxy: this.streamProxy,
      publicBaseUrl: this.publicBaseUrl,
      hasWebSubscribers: this.hasWebSubscribers,
      ai: this.ai ?? undefined,
      log: this.log,
      directMedia: this.media.directMedia,
      audio: this.media.audio,
      onPlayerUpdate: (id, snapshot) => {
        for (const cb of this.playerUpdateListeners) cb(id, snapshot);
      },
      onVoiceLog: (log) => {
        for (const cb of this.voiceLogListeners) cb(log);
      },
    });
    this.sessions.set(deviceId, session);
    return session;
  }

  getSession(deviceId: string): SpeakerSession | undefined {
    return this.sessions.get(deviceId) ?? this.ensureSession(deviceId) ?? undefined;
  }

  removeSession(deviceId: string): void {
    const s = this.sessions.get(deviceId);
    if (s) {
      s.dispose();
      this.sessions.delete(deviceId);
    }
    this.gateway.removeAdapter(deviceId);
  }

  notifyStreamReadToEnd(deviceId: string, audioId: string): void {
    this.sessions.get(deviceId)?.onStreamReadToEnd(audioId);
  }

  listDevicesWithPlayers(): DeviceWithPlayer[] {
    return this.db
      .listDevices()
      .map((d) => this.ensureSession(d.id)?.getDeviceWithPlayer())
      .filter((x): x is DeviceWithPlayer => Boolean(x));
  }

  disposeAll(): void {
    for (const s of this.sessions.values()) s.dispose();
    this.sessions.clear();
  }
}
