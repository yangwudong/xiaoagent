import type { DeviceStatus, PlayBehavior } from '@xiaomusic-listen/protocol';

export interface DeviceAdapter {
  readonly deviceId: string;
  isOnline(): boolean;
  playTrack(item: { audioId: string; url: string }, behavior?: PlayBehavior): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<void>;
  seek(positionMs: number): Promise<void>;
  setLoop(loopType: number): Promise<void>;
  setVolume(v: number): Promise<void>;
  getStatus(): Promise<DeviceStatus>;
  tts(text: string): Promise<void>;
  muteGuard(on: boolean, maxMs?: number): Promise<void>;
  interrupt(level: 'stop' | 'restart'): Promise<void>;
  onInstruction(cb: (raw: unknown, rawText: string, t: number) => void): () => void;
  onPlayStatus(cb: (s: DeviceStatus, t: number) => void): () => void;
  onMuteGuardExpired(cb: (restoredVolume: number, t: number) => void): () => void;
  onConnection(cb: (state: 'online' | 'offline', snapshot?: DeviceStatus, bootId?: string) => void): () => void;
}
