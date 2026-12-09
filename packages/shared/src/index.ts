export type Quality = '128k' | '320k' | 'flac' | 'flac24bit';

export type BuiltinPlatform = 'kw' | 'tx' | 'wy' | 'kg' | 'mg';
export type Platform = BuiltinPlatform | (string & {});

export type LoopMode = 'list' | 'single' | 'random' | 'order';
export type InterruptLevel = 'tier1' | 'tier2';
export type PlayerPhase = 'idle' | 'loading' | 'playing' | 'paused' | 'preempted';

export interface TrackCandidate {
  id: string;
  platform: Platform;
  title: string;
  artist: string;
  album?: string;
  durationSec?: number;
  picUrl?: string;
  qualities: Quality[];
  /**
   * Preserves platform-specific fields required by LX custom sources (toOldMusicInfo shape)
   * or any-listen extensions (MusicInfoOnline shape).
   */
  rawMeta: Record<string, unknown>;
  /** Set when track came from an any-listen extension instead of builtin search. */
  extensionId?: string;
}

export interface ResolvedStream {
  url: string;
  quality: Quality;
  headers?: Record<string, string>;
  expiresAt?: number;
  sourceId: string;
}

export interface QueueItem {
  queueId: string;
  track: TrackCandidate;
  addedAt: number;
}

export interface DeviceConfig {
  id: string;
  name: string;
  sn: string | null;
  model: string | null;
  rom: string | null;
  agentVersion: string | null;
  qualityPref: Quality[];
  interruptLevel: InterruptLevel;
  looseMode: boolean;
  autoAppendArtist: boolean;
  volume: number;
  loopMode: LoopMode;
  createdAt: number;
  lastSeenAt: number | null;
}

export interface DeviceTelemetry {
  remoteIp: string | null;
  connectedAt: number | null;
  lastRttMs: number | null;
  lastEventAt: number | null;
  lastResolveMs: number | null;
  eventSeq: number;
  seqGaps: number;
  reconnectCount: number;
  proto: number | null;
  bootId: string | null;
  /** true = wss with pinned cert (ADR-006), false = legacy ws, null = offline */
  secure?: boolean | null;
}

export interface PlayerSnapshot {
  deviceId: string;
  online: boolean;
  phase: PlayerPhase;
  epoch: number;
  currentAudioId: string | null;
  queue: QueueItem[];
  currentIndex: number;
  loopMode: LoopMode;
  volume: number;
  positionMs: number;
  durationMs: number;
  positionUpdatedAt: number;
  activeControl: boolean;
  alert: string | null;
  currentQuality: Quality | null;
  currentSourceName: string | null;
  telemetry?: DeviceTelemetry;
}

export interface DeviceWithPlayer extends DeviceConfig {
  player: PlayerSnapshot;
}

export type SourceType = 'lx' | 'alix';
export type SourceHealth = 'initializing' | 'healthy' | 'unhealthy' | 'disabled';

export interface SourcePlatformCapability {
  actions: string[];
  qualitys: Quality[];
}

export interface SourceUpdateAlert {
  log: string;
  updateUrl?: string;
  receivedAt: number;
}

export interface SourcePlatformTestResult {
  platform: string;
  ok: boolean;
  latencyMs: number;
  quality?: Quality;
  trackTitle?: string;
  httpStatus?: number;
  contentType?: string;
  error?: string;
}

export interface SourceTestReport {
  sourceId: string;
  sourceName: string;
  ok: boolean;
  passedPlatforms: number;
  totalPlatforms: number;
  testedAt: number;
  platforms: SourcePlatformTestResult[];
}

export interface SourceSummary {
  id: string;
  type: SourceType;
  name: string;
  version: string;
  author: string;
  description: string;
  homepage: string;
  enabled: boolean;
  priority: number;
  sourceUrl: string | null;
  signed: boolean;
  pubkeyFingerprint: string | null;
  declaredSources: Record<string, SourcePlatformCapability>;
  health: SourceHealth;
  circuitOpenUntil: number | null;
  lastError: string | null;
  updateAlert: SourceUpdateAlert | null;
  stats: {
    requests: number;
    failures: number;
    failureRate: number;
  };
  createdAt: number;
  updatedAt: number;
}

export interface PlaylistSummary {
  id: string;
  name: string;
  isFavorites: boolean;
  trackCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface PlaylistDetail extends PlaylistSummary {
  tracks: Array<{
    itemId: string;
    position: number;
    track: TrackCandidate;
    addedAt: number;
  }>;
}

export type VoiceIntentType =
  | 'play_playlist'
  | 'play_favorites'
  | 'play_artist'
  | 'play_song'
  | 'next'
  | 'prev'
  | 'pause'
  | 'resume'
  | 'stop'
  | 'loop_mode'
  | 'favorite'
  | 'ai_chat';

export interface VoiceRuleRecord {
  id: string;
  intent: VoiceIntentType;
  pattern: string;
  enabled: boolean;
  priority: number;
  isDefault?: boolean;
}

export interface VoiceLogRecord {
  id: string;
  deviceId: string;
  deviceName: string;
  rawText: string;
  normalized: string;
  matchedIntent: VoiceIntentType | null;
  arg: string | null;
  handled: boolean;
  createdAt: number;
}

export interface AppSettings {
  builtinPlatforms: Record<BuiltinPlatform, boolean>;
  defaultQualityPref: Quality[];
  allowPrivateNetwork: boolean;
  maxSources: number;
  cacheMaxMb: number;
  looseModeBlacklist: string[];
}

export interface AuthStatus {
  authenticated: boolean;
  mustChangePassword: boolean;
}

export interface PlayHistoryRecord {
  id: string;
  deviceId: string;
  deviceName: string;
  track: TrackCandidate;
  playedAt: number;
}

export interface DiscoveredSpeaker {
  ip: string;
  model: string;
  snTail: string;
  agent: string;
  rom: string;
}

export type WebWsEvent =
  | { type: 'snapshot'; devices: DeviceWithPlayer[]; sources: SourceSummary[] }
  | { type: 'player_update'; deviceId: string; player: PlayerSnapshot }
  | { type: 'device_update'; device: DeviceWithPlayer }
  | { type: 'source_update'; source: SourceSummary }
  | { type: 'voice_log'; log: VoiceLogRecord };
