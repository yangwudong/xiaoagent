import crypto from 'node:crypto';
import type {
  DeviceWithPlayer,
  LoopMode,
  PlayerSnapshot,
  QueueItem,
  TrackCandidate,
  VoiceLogRecord,
} from '@xiaoagent/shared';
import type { AppDatabase, DeviceRow } from '../db/index.js';
import type { DeviceAdapter } from '../device/adapter.js';
import type { MusicResolver } from '../resolver/index.js';
import { isHighConfidenceMatch } from '../resolver/matcher.js';
import type { StreamProxy } from '../stream/proxy.js';
import { AiConversation } from '../ai/conversation.js';
import type { AiConfig } from '../ai/huajuan.js';
import {
  parseVoiceUtterance,
  parseXiaoaiInstruction,
  shouldPreMuteOnPartial,
} from '../voice/parser.js';
import {
  createInitialPlayerState,
  reducePlayer,
  toPlayerSnapshot,
  type PlayerEffect,
  type PlayerEvent,
  type PlayerState,
} from './reducer.js';

const LOADING_TIMEOUT_MS = 8000;
const WATCHDOG_INTERVAL_MS = 30_000;
const LIVE_PROGRESS_SYNC_MS = 5_000;
const PREEMPTED_TIMEOUT_MS = 10_000;
const PROTECTION_MAX_MS = 15_000;

export interface SessionDeps {
  db: AppDatabase;
  adapter: DeviceAdapter;
  resolver: MusicResolver;
  streamProxy: StreamProxy;
  publicBaseUrl: string;
  hasWebSubscribers?: () => boolean;
  /** ADR-007/008: current AI chat config (null = feature off; 「请…」 passes through to XiaoAi). Read live. */
  ai?: () => AiConfig | null;
  log?: (m: string) => void;
  onPlayerUpdate: (deviceId: string, snapshot: PlayerSnapshot) => void;
  onVoiceLog: (log: VoiceLogRecord) => void;
}

/**
 * Independent per-speaker controller (ADR-004 §1).
 * Serializes all commands (voice, Web UI, watchdog, reconnect) through one promise chain
 * and drives state exclusively through the pure `reducePlayer` function.
 */
export class SpeakerSession {
  private state: PlayerState;
  private commandChain: Promise<void> = Promise.resolve();
  private loadingTimer: NodeJS.Timeout | null = null;
  private confirmPlayTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private progressSyncTimer: NodeJS.Timeout | null = null;
  private initialPingTimer: NodeJS.Timeout | null = null;
  private preemptedTimer: NodeJS.Timeout | null = null;
  private protectionTimer: NodeJS.Timeout | null = null;
  private prefetchTimer: NodeJS.Timeout | null = null;
  private tier2ReadyPromise: Promise<void> | null = null;
  private lastSearchCandidates = new Map<string, TrackCandidate[]>();
  private lastPushedStreamUrl: string | null = null;
  private lastResolvedForItem = new Map<
    string,
    { sourceId: string; platform: string; trackId: string; quality: import('@xiaoagent/shared').Quality }
  >();
  private failedSourcesForItem = new Map<string, Set<string>>();
  private preMutedDialogId: string | null = null;
  private lastResolveMs: number | null = null;
  private unsubscribers: Array<() => void> = [];
  private ai: AiConversation | null = null;
  /** XiaoAi dialog id currently answered by 花卷 (its own Speak/Play for this dialog is suppressed). */
  private aiDialogId: string | null = null;
  /** True while 花卷 is talking: play_status events are TTS playback, not music (ADR-007). */
  private aiSpeaking = false;

  constructor(
    private device: DeviceRow,
    private readonly deps: SessionDeps
  ) {
    this.state = createInitialPlayerState({
      deviceId: device.id,
      queue: device.queue,
      currentIndex: device.queueIndex,
      loopMode: device.loopMode,
      volume: device.volume,
    });
    this.state.online = deps.adapter.isOnline();
    this.attachAdapterListeners();
    if (deps.ai) {
      const getCfg = deps.ai;
      this.ai = new AiConversation(getCfg, deps.adapter, {
        // Music was suspended (phase=preempted) right before 花卷 started; resume re-pushes + seeks.
        isOurMusicPlaying: () => this.state.phase === 'preempted' && this.state.activeControl,
        setSpeaking: (on) => {
          this.aiSpeaking = on;
        },
        pauseMusic: async () => {},
        resumeMusic: () =>
          this.enqueue(() => this.dispatch({ type: 'PREEMPTED_TIMEOUT', now: Date.now() })),
        log: (m) => deps.log?.(`[ai:${device.id}] ${m}`),
      });
    }
  }

  getDeviceId(): string {
    return this.device.id;
  }

  refreshDeviceConfig(row: DeviceRow): void {
    this.device = row;
  }

  getSnapshot(): PlayerSnapshot {
    const snap = toPlayerSnapshot(this.state);
    const tel = this.deps.adapter.getTelemetry();
    return {
      ...snap,
      telemetry: {
        ...tel,
        lastResolveMs: this.lastResolveMs,
      },
    };
  }

  getDeviceWithPlayer(): DeviceWithPlayer {
    const latest = this.deps.db.getDevice(this.device.id) ?? this.device;
    this.device = latest;
    return {
      id: latest.id,
      name: latest.name,
      sn: latest.sn,
      model: latest.model,
      rom: latest.rom,
      agentVersion: latest.agentVersion,
      qualityPref: latest.qualityPref,
      interruptLevel: latest.interruptLevel,
      looseMode: latest.looseMode,
      autoAppendArtist: latest.autoAppendArtist,
      volume: this.state.volume,
      loopMode: this.state.loopMode,
      createdAt: latest.createdAt,
      lastSeenAt: latest.lastSeenAt,
      player: this.getSnapshot(),
    };
  }

  dispose(): void {
    for (const unsub of this.unsubscribers) unsub();
    this.unsubscribers = [];
    this.clearTimers();
  }

  private clearTimers(): void {
    if (this.loadingTimer) clearTimeout(this.loadingTimer);
    if (this.confirmPlayTimer) clearTimeout(this.confirmPlayTimer);
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    if (this.progressSyncTimer) clearInterval(this.progressSyncTimer);
    if (this.initialPingTimer) clearTimeout(this.initialPingTimer);
    if (this.preemptedTimer) clearTimeout(this.preemptedTimer);
    if (this.protectionTimer) clearTimeout(this.protectionTimer);
    if (this.prefetchTimer) clearTimeout(this.prefetchTimer);
    this.loadingTimer = null;
    this.confirmPlayTimer = null;
    this.watchdogTimer = null;
    this.progressSyncTimer = null;
    this.initialPingTimer = null;
    this.preemptedTimer = null;
    this.protectionTimer = null;
    this.prefetchTimer = null;
  }

  private attachAdapterListeners(): void {
    const { adapter } = this.deps;

    this.unsubscribers.push(
      adapter.onConnection((connState, snapshot) => {
        if (connState === 'online' && snapshot) {
          void this.enqueue(() => this.dispatch({ type: 'AGENT_ONLINE', snapshot, now: Date.now() }));
          // Measure initial RTT right after hello so the home UI shows real latency immediately
          if (this.initialPingTimer) clearTimeout(this.initialPingTimer);
          this.initialPingTimer = setTimeout(() => {
            this.initialPingTimer = null;
            if (this.deps.adapter.isOnline()) {
              void this.ping().catch(() => {});
            }
          }, 500);
        } else if (connState === 'offline') {
          void this.enqueue(() => this.dispatch({ type: 'AGENT_OFFLINE', now: Date.now() }));
        }
      })
    );

    this.unsubscribers.push(
      adapter.onPlayStatus((status) => {
        if (this.aiSpeaking) return;
        void this.enqueue(() => this.dispatch({ type: 'PLAY_STATUS_EVENT', status, now: Date.now() }));
      })
    );

    this.unsubscribers.push(
      adapter.onInstruction((rawObj) => {
        void this.handleRawInstruction(rawObj);
      })
    );
  }

  onStreamReadToEnd(audioId: string): void {
    void this.enqueue(() => this.dispatch({ type: 'STREAM_READ_TO_END', audioId }));
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    this.commandChain = this.commandChain.then(task).catch(() => {});
    return this.commandChain;
  }

  private async dispatch(event: PlayerEvent): Promise<void> {
    const prevPhase = this.state.phase;
    const { state: next, effects } = reducePlayer(this.state, event);
    this.state = next;

    this.syncTimers(prevPhase, next);
    this.deps.onPlayerUpdate(this.device.id, this.getSnapshot());

    for (const eff of effects) {
      await this.runEffect(eff);
    }
  }

  private syncTimers(prevPhase: string, next: PlayerState): void {
    // Loading confirmation (1.5s after push) + 8s timeout (ADR-004 §4.4).
    // LX06 mediaplayer does NOT emit play_status_broadcast_event when REPLACE_ALL replaces
    // an already-playing track (status 1 -> 1), so we proactively confirm via getStatus().
    if (next.phase === 'loading' && next.currentAudioId) {
      const audioId = next.currentAudioId;
      const token = next.currentToken;

      if (token && !this.confirmPlayTimer) {
        this.confirmPlayTimer = setTimeout(() => {
          this.confirmPlayTimer = null;
          if (this.state.phase !== 'loading' || this.state.currentAudioId !== audioId) return;
          if (!this.deps.adapter.isOnline()) return;
          void this.deps.adapter
            .getStatus()
            .then((status) => {
              if (status.status === 1) {
                return this.enqueue(() =>
                  this.dispatch({ type: 'PLAY_STATUS_EVENT', status, now: Date.now() })
                );
              }
            })
            .catch(() => {});
        }, 1500);
      }

      if (this.loadingTimer) clearTimeout(this.loadingTimer);
      this.loadingTimer = setTimeout(() => {
        this.loadingTimer = null;
        void (async () => {
          // Before declaring timeout, double-check live device status so a running track is never killed!
          if (this.deps.adapter.isOnline()) {
            try {
              const status = await this.deps.adapter.getStatus();
              const isForeign =
                Boolean(status.audioId && audioId && status.audioId !== audioId);
              if (status.status === 1 && !isForeign) {
                await this.enqueue(() =>
                  this.dispatch({ type: 'PLAY_STATUS_EVENT', status, now: Date.now() })
                );
                return;
              }
            } catch {
              // fall through to LOADING_TIMEOUT
            }
          }
          await this.enqueue(() => this.dispatch({ type: 'LOADING_TIMEOUT', audioId, now: Date.now() }));
        })();
      }, LOADING_TIMEOUT_MS);
    } else {
      if (this.loadingTimer) {
        clearTimeout(this.loadingTimer);
        this.loadingTimer = null;
      }
      if (this.confirmPlayTimer) {
        clearTimeout(this.confirmPlayTimer);
        this.confirmPlayTimer = null;
      }
    }

    // 30s Watchdog while playing (ADR-004 §4.3) + 5s live progress sync while any Web UI WS is open
    if (next.phase === 'playing') {
      if (!this.watchdogTimer) {
        this.watchdogTimer = setInterval(() => {
          if (!this.deps.adapter.isOnline()) return;
          void this.deps.adapter
            .getStatus()
            .then((status) =>
              this.enqueue(() => this.dispatch({ type: 'WATCHDOG_STATUS', status, now: Date.now() }))
            )
            .catch(() => {});
        }, WATCHDOG_INTERVAL_MS);
      }
      if (!this.progressSyncTimer) {
        this.progressSyncTimer = setInterval(() => {
          if (!this.deps.adapter.isOnline()) return;
          if (!this.deps.hasWebSubscribers?.()) return;
          void this.deps.adapter
            .getStatus()
            .then((status) =>
              this.enqueue(() => this.dispatch({ type: 'WATCHDOG_STATUS', status, now: Date.now() }))
            )
            .catch(() => {});
        }, LIVE_PROGRESS_SYNC_MS);
      }
    } else {
      if (this.watchdogTimer) {
        clearInterval(this.watchdogTimer);
        this.watchdogTimer = null;
      }
      if (this.progressSyncTimer) {
        clearInterval(this.progressSyncTimer);
        this.progressSyncTimer = null;
      }
    }

    // Preempted 10s fallback resume timer (ADR-004 §4.2)
    if (next.phase === 'preempted' && prevPhase !== 'preempted') {
      if (this.preemptedTimer) clearTimeout(this.preemptedTimer);
      const fire = () => {
        // While 花卷 is talking, keep the music suspended; it resumes when the answer ends.
        if (this.aiSpeaking) {
          this.preemptedTimer = setTimeout(fire, 1000);
          return;
        }
        void this.enqueue(() => this.dispatch({ type: 'PREEMPTED_TIMEOUT', now: Date.now() }));
      };
      this.preemptedTimer = setTimeout(fire, PREEMPTED_TIMEOUT_MS);
    } else if (next.phase !== 'preempted' && this.preemptedTimer) {
      clearTimeout(this.preemptedTimer);
      this.preemptedTimer = null;
    }

    // Protection window max 15s safety timer (ADR-004 §3.1)
    if (next.protectionWindow && !this.protectionTimer) {
      this.protectionTimer = setTimeout(() => {
        void this.enqueue(() =>
          this.dispatch({ type: 'CLOSE_PROTECTION_WINDOW', restoreMute: true })
        );
      }, PROTECTION_MAX_MS);
    } else if (!next.protectionWindow && this.protectionTimer) {
      clearTimeout(this.protectionTimer);
      this.protectionTimer = null;
    }
  }

  private async runEffect(eff: PlayerEffect): Promise<void> {
    const { adapter, resolver, streamProxy, db } = this.deps;

    switch (eff.type) {
      case 'PERSIST_STATE':
        db.persistDevicePlayback(this.device.id, {
          queue: this.state.queue,
          queueIndex: this.state.currentIndex,
          loopMode: this.state.loopMode,
          volume: this.state.volume,
        });
        break;

      case 'SEND_PAUSE':
        await adapter.pause().catch(() => {});
        break;
      case 'SEND_RESUME':
        await adapter.resume().catch(() => {});
        break;
      case 'SEND_STOP':
        await adapter.stop().catch(() => {});
        break;
      case 'SEND_SEEK':
        await adapter.seek(eff.positionMs).catch(() => {});
        break;
      case 'SEND_VOLUME':
        await adapter.setVolume(eff.volume).catch(() => {});
        break;
      case 'SEND_TTS':
        await adapter.tts(eff.text).catch(() => {});
        break;
      case 'MUTE_GUARD':
        await adapter.muteGuard(eff.on, eff.maxMs).catch(() => {});
        break;

      case 'REPUSH_CURRENT_URL': {
        if (this.lastPushedStreamUrl && this.state.currentAudioId) {
          await adapter
            .playTrack({ audioId: this.state.currentAudioId, url: this.lastPushedStreamUrl }, 'REPLACE_ALL')
            .catch(() => {});
        }
        break;
      }

      case 'RETRY_SAME_TOKEN_FROM': {
        if (this.lastPushedStreamUrl && this.state.currentAudioId) {
          try {
            await adapter.playTrack(
              { audioId: this.state.currentAudioId, url: this.lastPushedStreamUrl },
              'REPLACE_ALL'
            );
            if (eff.positionMs > 1000) {
              await adapter.seek(eff.positionMs).catch(() => {});
            }
          } catch {
            // handled by loading timeout
          }
        }
        break;
      }

      case 'PREFETCH_NEXT': {
        if (this.prefetchTimer) {
          clearTimeout(this.prefetchTimer);
          this.prefetchTimer = null;
        }
        const nextItem = this.state.queue[eff.index];
        if (!nextItem) break;
        // ADR-003 §4.3: prefetch next track at 50% progress or <60s remaining
        const dur = this.state.durationMs;
        const delayMs =
          dur > 10_000
            ? Math.max(5000, Math.min(Math.floor(dur * 0.5), Math.max(5000, dur - 60_000)))
            : 5000;
        const expectedEpoch = this.state.epoch;
        this.prefetchTimer = setTimeout(() => {
          this.prefetchTimer = null;
          if (this.state.epoch !== expectedEpoch || this.state.phase !== 'playing') return;
          void resolver
            .resolveTrack(nextItem.track, { qualityPref: this.device.qualityPref })
            .catch(() => {});
        }, delayMs);
        break;
      }

      case 'RESOLVE_AND_PUSH_CURRENT': {
        if (this.prefetchTimer) {
          clearTimeout(this.prefetchTimer);
          this.prefetchTimer = null;
        }
        const currentItem = this.state.queue[this.state.currentIndex];
        if (!currentItem) break;
        if (this.state.epoch !== eff.epoch) break;

        // When retrying via fallback (e.g. 8s loading timeout or mid-play 502),
        // invalidate the broken cached URL and exclude the source that just failed!
        let excludeSourceIds: Set<string> | undefined;
        if (eff.isFallback) {
          const prev = this.lastResolvedForItem.get(currentItem.queueId);
          if (prev) {
            resolver.invalidateCachedUrl(prev.sourceId, prev.platform, prev.trackId, prev.quality);
            let set = this.failedSourcesForItem.get(currentItem.queueId);
            if (!set) {
              set = new Set();
              this.failedSourcesForItem.set(currentItem.queueId, set);
            }
            set.add(prev.sourceId);
            excludeSourceIds = set;
          }
        } else {
          this.failedSourcesForItem.delete(currentItem.queueId);
        }

        try {
          // ADR-003 §4.3: ALWAYS complete resolution BEFORE pushing to speaker!
          const resolveT0 = Date.now();
          const extraCandidates = this.lastSearchCandidates.get(currentItem.queueId) ?? [];
          const { track, stream } = await resolver.resolveWithCrossPlatformFallback(
            currentItem.track,
            extraCandidates,
            {
              qualityPref: this.device.qualityPref,
              isVoice: Boolean(this.state.protectionWindow),
              excludeSourceIds,
              bypassCache: Boolean(eff.isFallback),
            }
          );
          this.lastResolveMs = Date.now() - resolveT0;

          // ADR-004 §3.2: if Tier 2 restart_aivs is running in parallel, wait for mediaplayer readiness before pushing
          if (this.tier2ReadyPromise) {
            await this.tier2ReadyPromise;
          }

          // Ensure epoch hasn't changed while resolving/waiting
          if (this.state.epoch !== eff.epoch) break;

          this.lastResolvedForItem.set(currentItem.queueId, {
            sourceId: stream.sourceId,
            platform: track.platform,
            trackId: track.id,
            quality: stream.quality,
          });

          const tokenRec = streamProxy.createStreamToken({
            deviceId: this.device.id,
            audioId: eff.audioId,
            track,
            stream,
          });
          const streamUrl = `${this.deps.publicBaseUrl}/s/${tokenRec.token}`;
          this.lastPushedStreamUrl = streamUrl;

          // Ensure speaker is in non-loop mode so natural end emits status: 0
          await adapter.setLoop(0).catch(() => {});
          await adapter.playTrack({ audioId: eff.audioId, url: streamUrl }, 'REPLACE_ALL');

          const sourceMeta = db.getSource(stream.sourceId);
          db.addPlayHistory(this.device.id, this.device.name, track);

          await this.dispatch({
            type: 'TRACK_PUSHED',
            audioId: eff.audioId,
            token: tokenRec.token,
            durationMs: (track.durationSec ?? 0) * 1000,
            quality: stream.quality,
            sourceName: sourceMeta?.name ?? stream.sourceId,
            now: Date.now(),
          });
        } catch (e) {
          if (this.state.epoch !== eff.epoch) break;
          await this.dispatch({
            type: 'TRACK_RESOLVE_FAILED',
            reason: (e as Error).message,
            now: Date.now(),
          });
        }
        break;
      }
    }
  }

  // ---- Voice Instruction Pipeline (ADR-004 §2 & §3) ----

  private async handleRawInstruction(rawObj: unknown): Promise<void> {
    const parsed = parseXiaoaiInstruction(rawObj);
    if (!parsed) return;
    const now = Date.now();

    // ADR-007: XiaoAi's own cloud reply for a dialog we handed to 花卷 must not talk over us.
    // Once our own TTS has started, a `stop` would cancel it (firmware cancel_tts), and the late
    // SpeakStream chunks of the cancelled cloud reply do not restart playback (measured), so ignore.
    if ((parsed.isSpeak || parsed.isCloudPlay) && this.aiDialogId && parsed.dialogId === this.aiDialogId) {
      if (!this.ai?.speaking) void this.deps.adapter.stop().catch(() => {});
      return;
    }

    // Track Speak / Cloud Play inside active protection window
    if (parsed.isSpeak || parsed.isCloudPlay) {
      await this.enqueue(() =>
        this.dispatch({
          type: 'CLOUD_SPEAK_OR_PLAY_IN_DIALOG',
          dialogId: parsed.dialogId,
          isCloudPlay: Boolean(parsed.isCloudPlay),
          now,
        })
      );
      return;
    }

    if (parsed.isDialogFinish && this.aiSpeaking) return;

    if (parsed.isDialogFinish) {
      if (this.preMutedDialogId && this.preMutedDialogId === parsed.dialogId) {
        this.preMutedDialogId = null;
        if (!this.state.protectionWindow) {
          void this.deps.adapter.muteGuard(false).catch(() => {});
        }
      }
      await this.enqueue(() =>
        this.dispatch({
          type: 'XIAOAI_DIALOG_ACTIVITY',
          dialogId: parsed.dialogId,
          isFinish: true,
          now,
        })
      );
      return;
    }

    // Fast streaming pre-mute: arm mute_guard as soon as partial ASR starts with "播放..."
    // so XiaoAi cloud TTS is already silenced before is_final even finishes.
    if (parsed.partialAsrText && parsed.dialogId) {
      const latestDev = this.deps.db.getDevice(this.device.id) ?? this.device;
      const settings = this.deps.db.getSettings();
      if (
        latestDev.interruptLevel === 'tier1' &&
        this.preMutedDialogId !== parsed.dialogId &&
        shouldPreMuteOnPartial(parsed.partialAsrText, {
          looseMode: latestDev.looseMode,
          looseBlacklist: settings.looseModeBlacklist,
          aiPrefix: this.deps.ai?.()?.triggerPrefix,
        })
      ) {
        this.preMutedDialogId = parsed.dialogId;
        void this.deps.adapter.muteGuard(true, 4000).catch(() => {});
      }
      return;
    }

    if (!parsed.finalAsrText) return;

    const latestDevice = this.deps.db.getDevice(this.device.id) ?? this.device;
    this.device = latestDevice;
    const settings = this.deps.db.getSettings();
    const customRules = this.deps.db.listVoiceRules();

    // A new final utterance means the user spoke again: stop any AI answer still talking.
    this.ai?.interrupt();

    const matched = parseVoiceUtterance(parsed.finalAsrText, {
      activeControl: this.state.activeControl,
      looseMode: latestDevice.looseMode,
      looseBlacklist: settings.looseModeBlacklist,
      customRules,
      aiPrefix: this.deps.ai?.()?.triggerPrefix,
    });

    const logRec = this.deps.db.addVoiceLog({
      deviceId: this.device.id,
      deviceName: this.device.name,
      rawText: parsed.finalAsrText,
      normalized: matched?.normalized ?? parsed.finalAsrText,
      matchedIntent: matched?.intent ?? null,
      arg: matched?.arg ?? null,
      handled: Boolean(matched),
    });
    this.deps.onVoiceLog(logRec);

    if (!matched) {
      // If we pre-muted on partial ASR (e.g. user said "播放新闻"), immediately unmute!
      if (this.preMutedDialogId && this.preMutedDialogId === parsed.dialogId) {
        this.preMutedDialogId = null;
        await this.deps.adapter.muteGuard(false).catch(() => {});
      }
      // Non-music dialog activity (used for preempted attribution if music gets interrupted)
      await this.enqueue(() =>
        this.dispatch({
          type: 'XIAOAI_DIALOG_ACTIVITY',
          dialogId: parsed.dialogId,
          isFinish: false,
          now,
        })
      );
      return;
    }

    if (this.preMutedDialogId === parsed.dialogId) {
      this.preMutedDialogId = null;
    }

    // ADR-007: 「小爱同学，请…」 -> 花卷. Keep XiaoAi silent (its own answer/TTS) while we talk.
    if (matched.intent === 'ai_chat' && this.ai && this.deps.ai?.()) {
      const ai = this.ai;
      const dialogId = parsed.dialogId || null;
      this.aiDialogId = dialogId;
      if (this.preMutedDialogId === parsed.dialogId) this.preMutedDialogId = null;
      // Freeze the music state machine first: the stop below would otherwise read as an
      // interruption. Our track (if any) is remembered as preempted and resumed after the answer.
      this.aiSpeaking = true;
      await this.enqueue(() => this.dispatch({ type: 'AI_SUSPEND', now: Date.now() }));
      // Mute + stop XiaoAi's own reply, then restore volume before 花卷 speaks.
      await this.deps.adapter.muteGuard(true, 2500).catch(() => {});
      await this.deps.adapter.stop().catch(() => {});
      await this.deps.adapter.muteGuard(false).catch(() => {});
      void ai.ask(matched.arg).finally(() => {
        if (this.aiDialogId === dialogId) this.aiDialogId = null;
      });
      return;
    }

    // Handle control intents (active gate already checked)
    if (matched.requiresActive) {
      await this.deps.adapter.muteGuard(true, 3000).catch(() => {});
      try {
        switch (matched.intent) {
          case 'next':
            await this.next();
            break;
          case 'prev':
            await this.prev();
            break;
          case 'pause':
            await this.pause();
            break;
          case 'resume':
            await this.resume();
            break;
          case 'stop':
            await this.stop();
            break;
          case 'loop_mode':
            if (matched.loopMode) await this.setLoopMode(matched.loopMode);
            break;
          case 'favorite': {
            const cur = this.state.queue[this.state.currentIndex];
            if (cur) this.deps.db.addTrackToPlaylist('favorites', cur.track);
            break;
          }
        }
      } finally {
        const wasStop = matched.intent === 'stop';
        setTimeout(() => {
          void (async () => {
            // Re-send stop after XiaoAi's "好的" TTS finishes so mediaplayer doesn't restore the stashed track
            if (wasStop) {
              await this.deps.adapter.stop().catch(() => {});
            }
            await this.deps.adapter.muteGuard(false).catch(() => {});
          })();
        }, 1200);
      }
      return;
    }

    // Handle content intents with Tier 1 (default mute window) or Tier 2 (restart_aivs)
    if (matched.intent === 'play_favorites') {
      await this.executeVoiceContent(parsed.dialogId, () => this.playPlaylistById('favorites'));
      return;
    }

    if (matched.intent === 'play_playlist') {
      await this.executeVoiceContent(parsed.dialogId, async () => {
        const playlists = this.deps.db.listPlaylists();
        const target = playlists.find(
          (p) => p.name.includes(matched.arg) || matched.arg.includes(p.name)
        );
        if (!target) {
          throw new Error(`没找到歌单 ${matched.arg}`);
        }
        await this.playPlaylistById(target.id);
      });
      return;
    }

    if (matched.intent === 'play_artist') {
      await this.executeVoiceContent(parsed.dialogId, async () => {
        const tracks = await this.deps.resolver.fetchArtistQueueTracks(matched.arg, '', 15);
        if (tracks.length === 0) throw new Error(`没找到 ${matched.arg} 的歌曲`);
        await this.playTracks(tracks, 0);
      });
      return;
    }

    if (matched.intent === 'play_song') {
      await this.executeVoiceContent(parsed.dialogId, async () => {
        const ranked = await this.deps.resolver.search(matched.arg, {
          mode: 'song',
          budgetMs: 1500,
          earlyReturnOnHighConfidence: true,
        });
        if (ranked.length === 0 || (matched.isLoose && !isHighConfidenceMatch(ranked[0]))) {
          if (matched.isLoose) {
            // Loose mode low confidence -> pass through, restore volume silently
            await this.enqueue(() =>
              this.dispatch({ type: 'CLOSE_PROTECTION_WINDOW', restoreMute: true })
            );
            return;
          }
          throw new Error(`没找到 ${matched.arg}`);
        }

        const top = ranked[0].track;
        const queueItem: QueueItem = {
          queueId: `qi_${crypto.randomBytes(6).toString('hex')}`,
          track: top,
          addedAt: Date.now(),
        };
        this.lastSearchCandidates.set(
          queueItem.queueId,
          ranked.slice(1, 8).map((r) => r.track)
        );

        await this.enqueue(() =>
          this.dispatch({ type: 'LOAD_QUEUE', queue: [queueItem], startIndex: 0, now: Date.now() })
        );

        // ADR-003 Consequences #2: Background Top-10 artist queue enrichment (non-blocking!)
        if (latestDevice.autoAppendArtist && top.artist) {
          const primaryArtist = top.artist.split(/[、,\/&]/)[0]?.trim() ?? '';
          if (primaryArtist) {
            void this.deps.resolver
              .fetchArtistQueueTracks(primaryArtist, top.title, 10)
              .then((more) => {
                if (more.length === 0) return;
                const items: QueueItem[] = more.map((t) => ({
                  queueId: `qi_${crypto.randomBytes(6).toString('hex')}`,
                  track: t,
                  addedAt: Date.now(),
                }));
                return this.enqueue(() => this.dispatch({ type: 'APPEND_QUEUE', items }));
              })
              .catch(() => {});
          }
        }
      });
    }
  }

  private async executeVoiceContent(
    dialogId: string,
    action: () => Promise<void>
  ): Promise<void> {
    if (this.device.interruptLevel === 'tier2') {
      // ADR-004 §3.2: Tier 2 restarts mico_aivs_lab IN PARALLEL with search,
      // and gates only the final playTrack push until mediaplayer responds to getStatus.
      await this.enqueue(() => this.dispatch({ type: 'SET_RESTARTING_AIVS', active: true }));
      const readyPromise = this.deps.adapter
        .interrupt('restart')
        .then(async () => {
          const deadline = Date.now() + 4000;
          while (Date.now() < deadline) {
            try {
              await this.deps.adapter.getStatus();
              return;
            } catch {
              await new Promise((r) => setTimeout(r, 250));
            }
          }
        })
        .catch(() => {})
        .finally(() => {
          if (this.tier2ReadyPromise === readyPromise) {
            this.tier2ReadyPromise = null;
          }
        });
      this.tier2ReadyPromise = readyPromise;

      try {
        await action();
        await readyPromise;
        await this.enqueue(() => this.dispatch({ type: 'SET_RESTARTING_AIVS', active: false }));
      } catch (e) {
        await readyPromise;
        await this.enqueue(() => this.dispatch({ type: 'SET_RESTARTING_AIVS', active: false }));
        await this.deps.adapter.tts((e as Error).message).catch(() => {});
      }
      return;
    }

    // Tier 1 (default): mute guard + protection window
    await this.enqueue(() =>
      this.dispatch({ type: 'OPEN_PROTECTION_WINDOW', dialogId, now: Date.now() })
    );
    try {
      await action();
    } catch (e) {
      await this.enqueue(() =>
        this.dispatch({ type: 'CLOSE_PROTECTION_WINDOW', restoreMute: true })
      );
      await this.deps.adapter.tts((e as Error).message).catch(() => {});
    }
  }

  // ---- Public API Actions (Web UI & REST) ----

  async playKeyword(keyword: string): Promise<TrackCandidate> {
    const ranked = await this.deps.resolver.search(keyword, {
      mode: 'song',
      budgetMs: 3000,
      earlyReturnOnHighConfidence: false,
    });
    if (ranked.length === 0) {
      throw new Error(`未找到歌曲：${keyword}`);
    }
    const top = ranked[0].track;
    const queueItem: QueueItem = {
      queueId: `qi_${crypto.randomBytes(6).toString('hex')}`,
      track: top,
      addedAt: Date.now(),
    };
    this.lastSearchCandidates.set(
      queueItem.queueId,
      ranked.slice(1, 8).map((r) => r.track)
    );
    await this.enqueue(() =>
      this.dispatch({ type: 'LOAD_QUEUE', queue: [queueItem], startIndex: 0, now: Date.now() })
    );
    return top;
  }

  async playTracks(tracks: TrackCandidate[], startIndex = 0): Promise<void> {
    if (tracks.length === 0) throw new Error('曲目列表为空');
    const items: QueueItem[] = tracks.map((track) => ({
      queueId: `qi_${crypto.randomBytes(6).toString('hex')}`,
      track,
      addedAt: Date.now(),
    }));
    await this.enqueue(() =>
      this.dispatch({ type: 'LOAD_QUEUE', queue: items, startIndex, now: Date.now() })
    );
  }

  async playLocalTestFile(filePath: string, title = 'Local Test Audio'): Promise<void> {
    const audioId = `xl-${this.state.epoch + 1}-local`;
    const rec = await this.deps.streamProxy.createLocalFileToken({
      deviceId: this.device.id,
      audioId,
      filePath,
      title,
    });
    const url = `${this.deps.publicBaseUrl}/s/${rec.token}`;
    this.lastPushedStreamUrl = url;
    await this.deps.adapter.setLoop(0).catch(() => {});
    await this.deps.adapter.playTrack({ audioId, url }, 'REPLACE_ALL');
  }

  async appendTracks(tracks: TrackCandidate[]): Promise<void> {
    const items: QueueItem[] = tracks.map((track) => ({
      queueId: `qi_${crypto.randomBytes(6).toString('hex')}`,
      track,
      addedAt: Date.now(),
    }));
    await this.enqueue(() => this.dispatch({ type: 'APPEND_QUEUE', items }));
  }

  async playPlaylistById(playlistId: string): Promise<void> {
    const pl = this.deps.db.getPlaylist(playlistId);
    if (!pl) throw new Error('歌单不存在');
    if (pl.tracks.length === 0) throw new Error(`歌单「${pl.name}」为空`);
    await this.playTracks(
      pl.tracks.map((t) => t.track),
      0
    );
  }

  selectIndex(index: number): Promise<void> {
    return this.enqueue(() => this.dispatch({ type: 'SELECT_INDEX', index, now: Date.now() }));
  }

  removeQueueItem(queueId: string): Promise<void> {
    return this.enqueue(() => this.dispatch({ type: 'REMOVE_QUEUE_ITEM', queueId, now: Date.now() }));
  }

  clearQueue(): Promise<void> {
    return this.enqueue(() => this.dispatch({ type: 'CLEAR_QUEUE', now: Date.now() }));
  }

  pause(): Promise<void> {
    return this.enqueue(() => this.dispatch({ type: 'USER_PAUSE', now: Date.now() }));
  }

  resume(): Promise<void> {
    return this.enqueue(() => this.dispatch({ type: 'USER_RESUME', now: Date.now() }));
  }

  stop(): Promise<void> {
    return this.enqueue(() => this.dispatch({ type: 'USER_STOP', now: Date.now() }));
  }

  next(): Promise<void> {
    return this.enqueue(() => this.dispatch({ type: 'USER_NEXT', now: Date.now() }));
  }

  prev(): Promise<void> {
    return this.enqueue(() => this.dispatch({ type: 'USER_PREV', now: Date.now() }));
  }

  seek(positionMs: number): Promise<void> {
    return this.enqueue(() => this.dispatch({ type: 'USER_SEEK', positionMs, now: Date.now() }));
  }

  setVolume(volume: number): Promise<void> {
    return this.enqueue(() => this.dispatch({ type: 'USER_SET_VOLUME', volume }));
  }

  setLoopMode(loopMode: LoopMode): Promise<void> {
    return this.enqueue(() => this.dispatch({ type: 'USER_SET_LOOP_MODE', loopMode }));
  }

  async ping(): Promise<PlayerSnapshot> {
    if (this.deps.adapter.isOnline()) {
      const status = await this.deps.adapter.getStatus();
      await this.enqueue(() => this.dispatch({ type: 'WATCHDOG_STATUS', status, now: Date.now() }));
    }
    const snap = this.getSnapshot();
    this.deps.onPlayerUpdate(this.device.id, snap);
    return snap;
  }
}
