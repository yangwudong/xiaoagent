import type { DeviceStatus } from '@xiaoagent/protocol';
import type {
  LoopMode,
  PlayerPhase,
  PlayerSnapshot,
  Quality,
  QueueItem,
} from '@xiaoagent/shared';

export interface ExpectedChange {
  status: 0 | 1 | 2;
  untilMs: number;
}

export interface ProtectionWindow {
  dialogId: string;
  openedAtMs: number;
  rePushCount: number;
  trackPushed: boolean;
}

export interface PlayerState {
  deviceId: string;
  online: boolean;
  phase: PlayerPhase;
  epoch: number;
  audioSeq: number;
  currentAudioId: string | null;
  currentToken: string | null;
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
  expectedChange: ExpectedChange | null;
  lastXiaoaiActivityMs: number;
  preemptedPositionMs: number;
  consecutiveFailures: number;
  midPlayRetried: boolean;
  watchdogMismatches: number;
  restartingAivs: boolean;
  protectionWindow: ProtectionWindow | null;
  streamReadToEnd: boolean;
  playStartedAtMs: number;
  /** ADR-010: seek here once the freshly pushed track starts playing (resume an audio episode). */
  pendingSeekMs: number;
  /** ADR-010: sleep timer deadline (epoch ms). */
  sleepAt: number | null;
}

export type PlayerEvent =
  | { type: 'AGENT_ONLINE'; snapshot: DeviceStatus; now: number }
  | { type: 'AGENT_OFFLINE'; now: number }
  | { type: 'LOAD_QUEUE'; queue: QueueItem[]; startIndex: number; now: number; startPositionMs?: number }
  | { type: 'APPEND_QUEUE'; items: QueueItem[] }
  | { type: 'REMOVE_QUEUE_ITEM'; queueId: string; now: number }
  | { type: 'CLEAR_QUEUE'; now: number }
  | { type: 'SELECT_INDEX'; index: number; now: number }
  | { type: 'TRACK_PUSHED'; audioId: string; token: string; durationMs: number; quality: Quality; sourceName: string; now: number }
  | { type: 'TRACK_RESOLVE_FAILED'; reason: string; now: number }
  | { type: 'PLAY_STATUS_EVENT'; status: DeviceStatus; now: number }
  | { type: 'STREAM_READ_TO_END'; audioId: string }
  | { type: 'USER_PAUSE'; now: number }
  | { type: 'USER_RESUME'; now: number }
  | { type: 'USER_STOP'; now: number }
  | { type: 'USER_NEXT'; now: number }
  | { type: 'USER_PREV'; now: number }
  | { type: 'USER_SEEK'; positionMs: number; now: number }
  | { type: 'USER_SET_VOLUME'; volume: number }
  | { type: 'USER_SET_LOOP_MODE'; loopMode: LoopMode }
  | { type: 'LOADING_TIMEOUT'; audioId: string; now: number }
  | { type: 'WATCHDOG_STATUS'; status: DeviceStatus; now: number }
  | { type: 'XIAOAI_DIALOG_ACTIVITY'; dialogId: string; isFinish: boolean; now: number }
  | { type: 'OPEN_PROTECTION_WINDOW'; dialogId: string; now: number }
  | { type: 'CLOUD_SPEAK_OR_PLAY_IN_DIALOG'; dialogId: string; isCloudPlay: boolean; now: number }
  | { type: 'CLOSE_PROTECTION_WINDOW'; restoreMute: boolean }
  | { type: 'SET_RESTARTING_AIVS'; active: boolean }
  | { type: 'PREEMPTED_TIMEOUT'; now: number }
  | { type: 'AI_SUSPEND'; now: number }
  | { type: 'SET_SLEEP'; at: number | null }
  | { type: 'SLEEP_FIRE'; now: number };

export type PlayerEffect =
  | { type: 'RESOLVE_AND_PUSH_CURRENT'; epoch: number; audioId: string; isFallback?: boolean }
  | { type: 'REPUSH_CURRENT_URL' }
  | { type: 'SEND_PAUSE' }
  | { type: 'SEND_RESUME' }
  | { type: 'SEND_STOP' }
  | { type: 'SEND_SEEK'; positionMs: number }
  | { type: 'SEND_VOLUME'; volume: number }
  | { type: 'SEND_TTS'; text: string }
  | { type: 'MUTE_GUARD'; on: boolean; maxMs?: number }
  | { type: 'RETRY_SAME_TOKEN_FROM'; positionMs: number }
  | { type: 'PREFETCH_NEXT'; index: number }
  | { type: 'PERSIST_STATE' };

export const EXPECTED_WINDOW_MS = 2000;
export const XIAOAI_ACTIVITY_WINDOW_MS = 10_000;
export const MAX_CONSECUTIVE_FAILURES = 3;
export const MAX_CLOUD_PLAY_REPUSH = 2;

export function createInitialPlayerState(init: {
  deviceId: string;
  queue?: QueueItem[];
  currentIndex?: number;
  loopMode?: LoopMode;
  volume?: number;
}): PlayerState {
  const queue = init.queue ?? [];
  const currentIndex = init.currentIndex ?? -1;
  // ADR-004 §1: On server restart, always restore as paused (or idle), NEVER auto-resume.
  const hasRestoredTrack = queue.length > 0 && currentIndex >= 0 && currentIndex < queue.length;
  return {
    deviceId: init.deviceId,
    online: false,
    phase: hasRestoredTrack ? 'paused' : 'idle',
    epoch: 0,
    audioSeq: 0,
    currentAudioId: null,
    currentToken: null,
    queue,
    currentIndex: hasRestoredTrack ? currentIndex : -1,
    loopMode: init.loopMode ?? 'list',
    volume: init.volume ?? 25,
    positionMs: 0,
    durationMs: 0,
    positionUpdatedAt: 0,
    activeControl: false,
    alert: null,
    currentQuality: null,
    currentSourceName: null,
    expectedChange: null,
    lastXiaoaiActivityMs: 0,
    preemptedPositionMs: 0,
    consecutiveFailures: 0,
    midPlayRetried: false,
    watchdogMismatches: 0,
    restartingAivs: false,
    protectionWindow: null,
    streamReadToEnd: false,
    playStartedAtMs: 0,
    pendingSeekMs: 0,
    sleepAt: null,
  };
}

/** ADR-010: 有声 / podcast episodes play in album order and stop at the end (no loop / shuffle). */
export function isAudioItem(item: QueueItem | undefined): boolean {
  const p = item?.track.platform;
  return p === 'audio' || p === 'podcast';
}

function nextIndexFor(
  state: PlayerState,
  direction: 'next' | 'prev' | 'natural',
  randomFn?: () => number
): number | null {
  if (isAudioItem(state.queue[state.currentIndex])) {
    if (state.queue.length === 0) return null;
    if (direction === 'prev') return Math.max(0, state.currentIndex - 1);
    const n = state.currentIndex + 1;
    return n < state.queue.length ? n : null;
  }
  return computeNextIndex(state.queue.length, state.currentIndex, state.loopMode, direction, randomFn);
}

/** Within this window around the sleep deadline a stop is the timer (ours or XiaoAi's), not an interruption. */
const SLEEP_STOP_WINDOW_MS = 120_000;

export function toPlayerSnapshot(st: PlayerState): PlayerSnapshot {
  return {
    deviceId: st.deviceId,
    online: st.online,
    phase: st.phase,
    epoch: st.epoch,
    currentAudioId: st.currentAudioId,
    queue: st.queue,
    currentIndex: st.currentIndex,
    loopMode: st.loopMode,
    volume: st.volume,
    positionMs: st.positionMs,
    durationMs: st.durationMs,
    positionUpdatedAt: st.positionUpdatedAt,
    activeControl: st.activeControl,
    alert: st.alert,
    currentQuality: st.currentQuality,
    currentSourceName: st.currentSourceName,
    sleepAt: st.sleepAt,
  };
}

export function computeNextIndex(
  queueLen: number,
  currentIndex: number,
  loopMode: LoopMode,
  direction: 'next' | 'prev' | 'natural',
  randomFn: () => number = Math.random
): number | null {
  if (queueLen <= 0) return null;
  if (direction === 'natural' && loopMode === 'single') {
    return currentIndex >= 0 && currentIndex < queueLen ? currentIndex : 0;
  }
  if (loopMode === 'random' && queueLen > 1) {
    let pick = Math.floor(randomFn() * queueLen);
    if (pick === currentIndex) pick = (pick + 1) % queueLen;
    return pick;
  }
  if (direction === 'prev') {
    if (currentIndex <= 0) return loopMode === 'order' ? 0 : queueLen - 1;
    return currentIndex - 1;
  }
  // next / natural
  const next = currentIndex + 1;
  if (next >= queueLen) {
    if (direction === 'natural' && loopMode === 'order') return null;
    return 0;
  }
  return next;
}

function nextEpochAudio(state: PlayerState): { epoch: number; audioSeq: number; audioId: string } {
  const epoch = state.epoch + 1;
  const audioSeq = state.audioSeq + 1;
  // Pure 16-digit numeric audioId (safe for both string and int64 firmware parsers on LX06)
  const audioId = `800000${String(epoch % 100000).padStart(5, '0')}${String(audioSeq % 100000).padStart(5, '0')}`;
  return { epoch, audioSeq, audioId };
}

function advanceOrStop(
  state: PlayerState,
  direction: 'next' | 'prev' | 'natural',
  now: number,
  effects: PlayerEffect[],
  randomFn?: () => number
): PlayerState {
  const nextIdx = nextIndexFor(state, direction, randomFn);
  if (nextIdx === null) {
    return {
      ...state,
      phase: 'idle',
      activeControl: false,
      currentAudioId: null,
      currentToken: null,
      positionMs: 0,
      streamReadToEnd: false,
      playStartedAtMs: 0,
      pendingSeekMs: 0,
    };
  }
  const { epoch, audioSeq, audioId } = nextEpochAudio(state);
  effects.push({ type: 'RESOLVE_AND_PUSH_CURRENT', epoch, audioId });
  effects.push({ type: 'PERSIST_STATE' });
  return {
    ...state,
    phase: 'loading',
    epoch,
    audioSeq,
    currentAudioId: audioId,
    currentToken: null,
    currentIndex: nextIdx,
    activeControl: true,
    positionMs: 0,
    durationMs: (state.queue[nextIdx]?.track.durationSec ?? 0) * 1000,
    expectedChange: { status: 1, untilMs: now + EXPECTED_WINDOW_MS },
    midPlayRetried: false,
    streamReadToEnd: false,
    playStartedAtMs: 0,
    watchdogMismatches: 0,
    pendingSeekMs: 0,
  };
}

/**
 * Pure deterministic reducer for a single speaker's playback state machine (ADR-001 §6, ADR-004 §4 & §5).
 */
export function reducePlayer(
  state: PlayerState,
  event: PlayerEvent,
  randomFn: () => number = Math.random
): { state: PlayerState; effects: PlayerEffect[] } {
  const effects: PlayerEffect[] = [];

  switch (event.type) {
    case 'AGENT_OFFLINE': {
      return {
        state: {
          ...state,
          online: false,
          protectionWindow: null,
        },
        effects,
      };
    }

    case 'AGENT_ONLINE': {
      // ADR-002 §2.3: Reconnection state reconciliation using hello.status snapshot
      const snap = event.snapshot;
      let next: PlayerState = {
        ...state,
        online: true,
        volume: snap.volume ?? state.volume,
        watchdogMismatches: 0,
      };

      if (state.activeControl && (state.phase === 'playing' || state.phase === 'loading')) {
        // Foreign track took over while offline
        if (snap.audioId && state.currentAudioId && snap.audioId !== state.currentAudioId) {
          next = {
            ...next,
            phase: 'idle',
            activeControl: false,
            currentAudioId: null,
            alert: null,
          };
          return { state: next, effects };
        }

        if (snap.status === 0) {
          const nearEnd =
            snap.audioId === state.currentAudioId &&
            typeof snap.positionMs === 'number' &&
            typeof snap.durationMs === 'number' &&
            snap.durationMs > 0 &&
            snap.positionMs >= snap.durationMs - 3000;

          if (nearEnd || state.streamReadToEnd) {
            next = advanceOrStop(next, 'natural', event.now, effects, randomFn);
            return { state: next, effects };
          }
          // Interrupted while offline -> paused + UI notice, NEVER auto-resume!
          next = {
            ...next,
            phase: 'paused',
            alert: '音箱断线重连后播放已中断，请手动恢复播放',
          };
          return { state: next, effects };
        }

        if (snap.status === 2) {
          next = {
            ...next,
            phase: 'paused',
            positionMs: snap.positionMs ?? next.positionMs,
          };
          return { state: next, effects };
        }

        // Still playing our track
        next = {
          ...next,
          phase: 'playing',
          positionMs: snap.positionMs ?? next.positionMs,
          durationMs: snap.durationMs ?? next.durationMs,
        };
      }
      return { state: next, effects };
    }

    case 'LOAD_QUEUE': {
      if (event.queue.length === 0) {
        return { state, effects };
      }
      const idx = Math.max(0, Math.min(event.startIndex, event.queue.length - 1));
      const { epoch, audioSeq, audioId } = nextEpochAudio(state);
      effects.push({ type: 'RESOLVE_AND_PUSH_CURRENT', epoch, audioId });
      effects.push({ type: 'PERSIST_STATE' });
      return {
        state: {
          ...state,
          queue: event.queue,
          currentIndex: idx,
          phase: 'loading',
          epoch,
          audioSeq,
          currentAudioId: audioId,
          currentToken: null,
          activeControl: true,
          alert: null,
          positionMs: 0,
          durationMs: (event.queue[idx]?.track.durationSec ?? 0) * 1000,
          expectedChange: { status: 1, untilMs: event.now + EXPECTED_WINDOW_MS },
          consecutiveFailures: 0,
          midPlayRetried: false,
          streamReadToEnd: false,
          playStartedAtMs: 0,
          watchdogMismatches: 0,
          pendingSeekMs: Math.max(0, Math.round(event.startPositionMs ?? 0)),
          positionUpdatedAt: 0,
        },
        effects,
      };
    }

    case 'APPEND_QUEUE': {
      if (event.items.length === 0) return { state, effects };
      effects.push({ type: 'PERSIST_STATE' });
      return {
        state: {
          ...state,
          queue: [...state.queue, ...event.items],
        },
        effects,
      };
    }

    case 'REMOVE_QUEUE_ITEM': {
      const idx = state.queue.findIndex((q) => q.queueId === event.queueId);
      if (idx === -1) return { state, effects };
      const nextQueue = state.queue.filter((_, i) => i !== idx);
      effects.push({ type: 'PERSIST_STATE' });

      if (nextQueue.length === 0) {
        effects.push({ type: 'SEND_STOP' });
        return {
          state: {
            ...state,
            queue: [],
            currentIndex: -1,
            phase: 'idle',
            activeControl: false,
            currentAudioId: null,
            currentToken: null,
          },
          effects,
        };
      }

      if (idx < state.currentIndex) {
        return { state: { ...state, queue: nextQueue, currentIndex: state.currentIndex - 1 }, effects };
      }
      if (idx === state.currentIndex && state.activeControl) {
        const nextIdx = Math.min(idx, nextQueue.length - 1);
        const { epoch, audioSeq, audioId } = nextEpochAudio(state);
        effects.push({ type: 'RESOLVE_AND_PUSH_CURRENT', epoch, audioId });
        return {
          state: {
            ...state,
            queue: nextQueue,
            currentIndex: nextIdx,
            phase: 'loading',
            epoch,
            audioSeq,
            currentAudioId: audioId,
            expectedChange: { status: 1, untilMs: event.now + EXPECTED_WINDOW_MS },
            streamReadToEnd: false,
          },
          effects,
        };
      }
      return { state: { ...state, queue: nextQueue }, effects };
    }

    case 'CLEAR_QUEUE': {
      effects.push({ type: 'SEND_STOP' });
      effects.push({ type: 'PERSIST_STATE' });
      return {
        state: {
          ...state,
          queue: [],
          currentIndex: -1,
          phase: 'idle',
          epoch: state.epoch + 1,
          currentAudioId: null,
          currentToken: null,
          activeControl: false,
          expectedChange: { status: 0, untilMs: event.now + EXPECTED_WINDOW_MS },
        },
        effects,
      };
    }

    case 'SELECT_INDEX': {
      if (event.index < 0 || event.index >= state.queue.length) return { state, effects };
      const { epoch, audioSeq, audioId } = nextEpochAudio(state);
      effects.push({ type: 'RESOLVE_AND_PUSH_CURRENT', epoch, audioId });
      effects.push({ type: 'PERSIST_STATE' });
      return {
        state: {
          ...state,
          currentIndex: event.index,
          phase: 'loading',
          epoch,
          audioSeq,
          currentAudioId: audioId,
          currentToken: null,
          activeControl: true,
          alert: null,
          positionMs: 0,
          durationMs: (state.queue[event.index]?.track.durationSec ?? 0) * 1000,
          expectedChange: { status: 1, untilMs: event.now + EXPECTED_WINDOW_MS },
          consecutiveFailures: 0,
          midPlayRetried: false,
          streamReadToEnd: false,
          pendingSeekMs: 0,
        },
        effects,
      };
    }

    case 'TRACK_PUSHED': {
      if (event.audioId !== state.currentAudioId) return { state, effects };
      const pw = state.protectionWindow
        ? { ...state.protectionWindow, trackPushed: true }
        : null;
      return {
        state: {
          ...state,
          currentToken: event.token,
          durationMs: event.durationMs || state.durationMs,
          currentQuality: event.quality,
          currentSourceName: event.sourceName,
          expectedChange: { status: 1, untilMs: event.now + EXPECTED_WINDOW_MS },
          protectionWindow: pw,
          streamReadToEnd: false,
        },
        effects,
      };
    }

    case 'TRACK_RESOLVE_FAILED': {
      // ADR-004 §3.2: failures during Tier-2 restart window do NOT count toward skip/breaker
      if (state.restartingAivs) {
        return { state, effects };
      }
      const nextFail = state.consecutiveFailures + 1;
      if (state.protectionWindow) {
        effects.push({ type: 'MUTE_GUARD', on: false });
      }
      if (nextFail >= MAX_CONSECUTIVE_FAILURES || state.queue.length <= 1) {
        effects.push({ type: 'SEND_STOP' });
        effects.push({ type: 'SEND_TTS', text: '音源暂时不可用' });
        return {
          state: {
            ...state,
            phase: 'idle',
            activeControl: false,
            consecutiveFailures: nextFail,
            alert: `连续播放失败（${event.reason}），已熔断停止`,
            protectionWindow: null,
          },
          effects,
        };
      }
      const advanced = advanceOrStop(
        { ...state, consecutiveFailures: nextFail, protectionWindow: null },
        'next',
        event.now,
        effects,
        randomFn
      );
      return { state: advanced, effects };
    }

    case 'STREAM_READ_TO_END': {
      if (event.audioId !== state.currentAudioId) return { state, effects };
      return { state: { ...state, streamReadToEnd: true }, effects };
    }

    case 'PLAY_STATUS_EVENT': {
      const s = event.status;
      const volume = s.volume ?? state.volume;
      const positionMs = s.positionMs ?? state.positionMs;
      const durationMs = s.durationMs ?? state.durationMs;

      if (!state.activeControl) {
        return { state: { ...state, volume }, effects };
      }

      // ADR-004 §4.2 Attribution Rule 1: foreign audioId -> drop control immediately
      // EXCEPT while loading or inside an active protectionWindow (that's XiaoAi's cloud抢答 we are replacing!).
      if (
        s.audioId &&
        state.currentAudioId &&
        s.audioId !== state.currentAudioId &&
        state.phase !== 'loading' &&
        !state.protectionWindow
      ) {
        return {
          state: {
            ...state,
            phase: 'idle',
            activeControl: false,
            currentAudioId: null,
            volume,
            protectionWindow: null,
          },
          effects,
        };
      }

      // Transition loading -> playing when status=1 arrives for our track (ignore foreign cloud audioId during loading)
      const isForeignDuringLoading = Boolean(
        s.audioId && state.currentAudioId && s.audioId !== state.currentAudioId
      );
      if (state.phase === 'loading' && s.status === 1 && !isForeignDuringLoading) {
        if (state.protectionWindow) {
          effects.push({ type: 'MUTE_GUARD', on: false });
        }
        // Schedule prefetch if queue has more items
        const nextIdx = nextIndexFor(state, 'natural', randomFn);
        if (nextIdx !== null && nextIdx !== state.currentIndex) {
          effects.push({ type: 'PREFETCH_NEXT', index: nextIdx });
        }
        // ADR-010: resume an episode where it was left
        const seekTo = state.pendingSeekMs > 1000 ? state.pendingSeekMs : 0;
        if (seekTo) effects.push({ type: 'SEND_SEEK', positionMs: seekTo });
        // natural-end plausibility counts the skipped part as already played
        return {
          state: {
            ...state,
            phase: 'playing',
            volume,
            positionMs: seekTo || positionMs,
            pendingSeekMs: 0,
            durationMs,
            positionUpdatedAt: event.now,
            consecutiveFailures: 0,
            midPlayRetried: false,
            alert: null,
            expectedChange: null,
            protectionWindow: null,
            watchdogMismatches: 0,
            playStartedAtMs: event.now - seekTo,
          },
          effects,
        };
      }

      // ADR-004 §4.2 Attribution Rule 2: expected-change window (2s) matching our own command -> ignore
      if (
        state.expectedChange &&
        event.now <= state.expectedChange.untilMs &&
        s.status === state.expectedChange.status
      ) {
        return {
          state: { ...state, volume, positionMs, durationMs, expectedChange: null },
          effects,
        };
      }

      // ADR-004 §4.2 Attribution Rule 3: status=2 (user physical button or native pause) -> paused, NEVER auto-advance!
      if (s.status === 2) {
        return {
          state: {
            ...state,
            phase: 'paused',
            volume,
            positionMs,
            durationMs,
            positionUpdatedAt: event.now,
          },
          effects,
        };
      }

      if (s.status === 1 && (state.phase === 'paused' || state.phase === 'preempted')) {
        return {
          state: {
            ...state,
            phase: 'playing',
            volume,
            positionMs,
            durationMs,
            positionUpdatedAt: event.now,
          },
          effects,
        };
      }

      // Handle status=0 while playing
      if (s.status === 0 && state.phase === 'playing') {
        // Rule 4: Natural track end.
        // Note: libvlc buffers an entire ~3min MP3 in ~10s, setting streamReadToEnd=true early.
        // Only treat streamReadToEnd as natural end when elapsed playback time plausibly matches duration!
        const nearEndByPosition =
          durationMs > 0 && positionMs > 0 && positionMs >= durationMs - 3000;
        const elapsedMs = state.playStartedAtMs > 0 ? Math.max(0, event.now - state.playStartedAtMs) : 0;
        const plausibleElapsed =
          durationMs <= 0 ||
          elapsedMs >= Math.min(Math.floor(durationMs * 0.85), Math.max(0, durationMs - 10_000));
        if (nearEndByPosition || (state.streamReadToEnd && plausibleElapsed)) {
          const advanced = advanceOrStop(
            { ...state, volume, positionMs, durationMs },
            'natural',
            event.now,
            effects,
            randomFn
          );
          return { state: advanced, effects };
        }

        // ADR-010: a stop around the sleep deadline (our timer or XiaoAi's own 「N 分钟后停止」) is final.
        if (state.sleepAt !== null && Math.abs(event.now - state.sleepAt) <= SLEEP_STOP_WINDOW_MS) {
          return {
            state: { ...state, phase: 'paused', volume, positionMs, durationMs, sleepAt: null, positionUpdatedAt: event.now },
            effects,
          };
        }

        // Rule 5: Recent XiaoAi dialog activity (<= 10s) -> preempted
        if (event.now - state.lastXiaoaiActivityMs <= XIAOAI_ACTIVITY_WINDOW_MS) {
          return {
            state: {
              ...state,
              phase: 'preempted',
              preemptedPositionMs: positionMs,
              volume,
              positionMs,
              durationMs,
            },
            effects,
          };
        }

        // Rule 6: Mid-playback interruption -> retry same token from positionMs once, else fallback from start
        if (!state.midPlayRetried && state.currentToken) {
          effects.push({ type: 'RETRY_SAME_TOKEN_FROM', positionMs });
          return {
            state: {
              ...state,
              phase: 'loading',
              midPlayRetried: true,
              expectedChange: { status: 1, untilMs: event.now + EXPECTED_WINDOW_MS },
              volume,
            },
            effects,
          };
        }

        const { epoch, audioSeq, audioId } = nextEpochAudio(state);
        effects.push({ type: 'RESOLVE_AND_PUSH_CURRENT', epoch, audioId, isFallback: true });
        return {
          state: {
            ...state,
            phase: 'loading',
            epoch,
            audioSeq,
            currentAudioId: audioId,
            currentToken: null,
            midPlayRetried: false,
            streamReadToEnd: false,
            expectedChange: { status: 1, untilMs: event.now + EXPECTED_WINDOW_MS },
            volume,
            // ADR-010: an episode re-pushed after a failure continues where it broke off
            pendingSeekMs: isAudioItem(state.queue[state.currentIndex]) ? positionMs : 0,
          },
          effects,
        };
      }

      return { state: { ...state, volume, positionMs, durationMs }, effects };
    }

    case 'LOADING_TIMEOUT': {
      if (state.phase !== 'loading' || event.audioId !== state.currentAudioId) {
        return { state, effects };
      }
      if (state.restartingAivs) return { state, effects };

      const nextFail = state.consecutiveFailures + 1;
      if (nextFail >= MAX_CONSECUTIVE_FAILURES) {
        if (state.protectionWindow) effects.push({ type: 'MUTE_GUARD', on: false });
        effects.push({ type: 'SEND_STOP' });
        effects.push({ type: 'SEND_TTS', text: '音源暂时不可用' });
        return {
          state: {
            ...state,
            phase: 'idle',
            activeControl: false,
            consecutiveFailures: nextFail,
            alert: '连续起播超时，已熔断停止',
            protectionWindow: null,
          },
          effects,
        };
      }

      // First try fallback source for current track; if already retried, advance to next
      if (!state.midPlayRetried) {
        const { epoch, audioSeq, audioId } = nextEpochAudio(state);
        effects.push({ type: 'RESOLVE_AND_PUSH_CURRENT', epoch, audioId, isFallback: true });
        return {
          state: {
            ...state,
            epoch,
            audioSeq,
            currentAudioId: audioId,
            currentToken: null,
            midPlayRetried: true,
            consecutiveFailures: nextFail,
            expectedChange: { status: 1, untilMs: event.now + EXPECTED_WINDOW_MS },
          },
          effects,
        };
      }

      const advanced = advanceOrStop(
        { ...state, consecutiveFailures: nextFail },
        'next',
        event.now,
        effects,
        randomFn
      );
      return { state: advanced, effects };
    }

    case 'USER_PAUSE': {
      if (!state.activeControl) return { state, effects };
      effects.push({ type: 'SEND_PAUSE' });
      return {
        state: {
          ...state,
          phase: 'paused',
          expectedChange: { status: 2, untilMs: event.now + EXPECTED_WINDOW_MS },
        },
        effects,
      };
    }

    case 'USER_RESUME': {
      if (state.queue.length === 0) return { state, effects };
      // If restored after server restart (no currentAudioId on device), push the track fresh
      if (!state.activeControl || !state.currentAudioId) {
        const idx = state.currentIndex >= 0 ? state.currentIndex : 0;
        const { epoch, audioSeq, audioId } = nextEpochAudio(state);
        effects.push({ type: 'RESOLVE_AND_PUSH_CURRENT', epoch, audioId });
        return {
          state: {
            ...state,
            currentIndex: idx,
            phase: 'loading',
            epoch,
            audioSeq,
            currentAudioId: audioId,
            activeControl: true,
            alert: null,
            expectedChange: { status: 1, untilMs: event.now + EXPECTED_WINDOW_MS },
          },
          effects,
        };
      }
      effects.push({ type: 'SEND_RESUME' });
      return {
        state: {
          ...state,
          phase: 'playing',
          alert: null,
          expectedChange: { status: 1, untilMs: event.now + EXPECTED_WINDOW_MS },
        },
        effects,
      };
    }

    case 'USER_STOP': {
      effects.push({ type: 'SEND_STOP' });
      if (state.protectionWindow) effects.push({ type: 'MUTE_GUARD', on: false });
      return {
        state: {
          ...state,
          sleepAt: null,
          phase: 'idle',
          epoch: state.epoch + 1,
          activeControl: false,
          currentAudioId: null,
          currentToken: null,
          protectionWindow: null,
          expectedChange: { status: 0, untilMs: event.now + EXPECTED_WINDOW_MS },
        },
        effects,
      };
    }

    case 'USER_NEXT': {
      if (state.queue.length === 0) return { state, effects };
      return { state: advanceOrStop(state, 'next', event.now, effects, randomFn), effects };
    }

    case 'USER_PREV': {
      if (state.queue.length === 0) return { state, effects };
      return { state: advanceOrStop(state, 'prev', event.now, effects, randomFn), effects };
    }

    case 'USER_SEEK': {
      if (!state.activeControl) return { state, effects };
      effects.push({ type: 'SEND_SEEK', positionMs: event.positionMs });
      return {
        state: {
          ...state,
          positionMs: event.positionMs,
          positionUpdatedAt: event.now,
          playStartedAtMs: state.playStartedAtMs > 0 ? event.now - event.positionMs : state.playStartedAtMs,
        },
        effects,
      };
    }

    case 'USER_SET_VOLUME': {
      const vol = Math.max(0, Math.min(100, Math.round(event.volume)));
      effects.push({ type: 'SEND_VOLUME', volume: vol });
      effects.push({ type: 'PERSIST_STATE' });
      return { state: { ...state, volume: vol }, effects };
    }

    case 'USER_SET_LOOP_MODE': {
      effects.push({ type: 'PERSIST_STATE' });
      return { state: { ...state, loopMode: event.loopMode }, effects };
    }

    case 'WATCHDOG_STATUS': {
      // ADR-004 §4.3: 30s reconciliation watchdog; 2 consecutive mismatches sync to device
      if (state.phase !== 'playing') {
        return { state: { ...state, watchdogMismatches: 0 }, effects };
      }
      const s = event.status;
      const matchesOurTrack =
        s.status === 1 && (!s.audioId || !state.currentAudioId || s.audioId === state.currentAudioId);
      if (matchesOurTrack) {
        return {
          state: {
            ...state,
            watchdogMismatches: 0,
            positionMs: s.positionMs ?? state.positionMs,
            durationMs: s.durationMs ?? state.durationMs,
            positionUpdatedAt: event.now,
            volume: s.volume ?? state.volume,
          },
          effects,
        };
      }
      const nextMismatch = state.watchdogMismatches + 1;
      if (nextMismatch < 2) {
        return { state: { ...state, watchdogMismatches: nextMismatch }, effects };
      }
      // 2 consecutive mismatches -> reconcile to device truth
      if (s.audioId && state.currentAudioId && s.audioId !== state.currentAudioId) {
        return {
          state: { ...state, phase: 'idle', activeControl: false, currentAudioId: null, watchdogMismatches: 0 },
          effects,
        };
      }
      if (s.status === 2) {
        return { state: { ...state, phase: 'paused', watchdogMismatches: 0 }, effects };
      }
      if (s.status === 0 && state.streamReadToEnd) {
        return {
          state: advanceOrStop({ ...state, watchdogMismatches: 0 }, 'natural', event.now, effects, randomFn),
          effects,
        };
      }
      return { state: { ...state, phase: 'paused', watchdogMismatches: 0 }, effects };
    }

    case 'XIAOAI_DIALOG_ACTIVITY': {
      const next = { ...state, lastXiaoaiActivityMs: event.now };
      if (event.isFinish && state.phase === 'preempted') {
        // Resume from preempted position once non-music XiaoAi dialog finishes
        if (state.currentToken) {
          effects.push({ type: 'RETRY_SAME_TOKEN_FROM', positionMs: state.preemptedPositionMs });
        } else {
          effects.push({ type: 'SEND_RESUME' });
        }
        return {
          state: {
            ...next,
            phase: 'playing',
            expectedChange: { status: 1, untilMs: event.now + EXPECTED_WINDOW_MS },
          },
          effects,
        };
      }
      return { state: next, effects };
    }

    case 'AI_SUSPEND': {
      // ADR-007: 花卷 is about to stop the player (to silence XiaoAi's own reply). Remember where
      // our track was so PREEMPTED_TIMEOUT can re-push the same stream and seek back afterwards.
      if (!state.activeControl || !state.currentAudioId || !state.queue[state.currentIndex]) {
        return { state, effects };
      }
      if (state.phase !== 'playing' && state.phase !== 'preempted') return { state, effects };
      const pos =
        state.phase === 'playing' && state.positionUpdatedAt > 0
          ? state.positionMs + Math.max(0, event.now - state.positionUpdatedAt)
          : state.phase === 'preempted'
            ? state.preemptedPositionMs
            : state.positionMs;
      return {
        state: { ...state, phase: 'preempted', preemptedPositionMs: Math.max(0, pos) },
        effects,
      };
    }

    case 'PREEMPTED_TIMEOUT': {
      if (state.phase !== 'preempted') return { state, effects };
      if (state.currentToken) {
        effects.push({ type: 'RETRY_SAME_TOKEN_FROM', positionMs: state.preemptedPositionMs });
      } else {
        effects.push({ type: 'SEND_RESUME' });
      }
      return {
        state: {
          ...state,
          phase: 'playing',
          expectedChange: { status: 1, untilMs: event.now + EXPECTED_WINDOW_MS },
        },
        effects,
      };
    }

    case 'OPEN_PROTECTION_WINDOW': {
      effects.push({ type: 'MUTE_GUARD', on: true, maxMs: 8000 });
      return {
        state: {
          ...state,
          protectionWindow: {
            dialogId: event.dialogId,
            openedAtMs: event.now,
            rePushCount: 0,
            trackPushed: false,
          },
        },
        effects,
      };
    }

    case 'CLOUD_SPEAK_OR_PLAY_IN_DIALOG': {
      const pw = state.protectionWindow;
      if (!pw || pw.dialogId !== event.dialogId) return { state, effects };
      if (event.now - pw.openedAtMs > 15_000) {
        effects.push({ type: 'MUTE_GUARD', on: false });
        return { state: { ...state, protectionWindow: null }, effects };
      }
      // ADR-004 §3.1 #4 & #5: stop cloud Speak/Play; if cloud Play arrived AFTER we pushed, re-push up to 2x
      if (event.isCloudPlay && pw.trackPushed && pw.rePushCount < MAX_CLOUD_PLAY_REPUSH) {
        effects.push({ type: 'REPUSH_CURRENT_URL' });
        return {
          state: {
            ...state,
            protectionWindow: { ...pw, rePushCount: pw.rePushCount + 1 },
          },
          effects,
        };
      }
      effects.push({ type: 'SEND_STOP' });
      return { state, effects };
    }

    case 'CLOSE_PROTECTION_WINDOW': {
      if (!state.protectionWindow) return { state, effects };
      if (event.restoreMute) effects.push({ type: 'MUTE_GUARD', on: false });
      return { state: { ...state, protectionWindow: null }, effects };
    }

    case 'SET_RESTARTING_AIVS': {
      return { state: { ...state, restartingAivs: event.active }, effects };
    }

    case 'SET_SLEEP': {
      return { state: { ...state, sleepAt: event.at }, effects };
    }

    case 'SLEEP_FIRE': {
      if (state.sleepAt === null) return { state, effects };
      if (state.activeControl && (state.phase === 'playing' || state.phase === 'loading' || state.phase === 'preempted')) {
        effects.push({ type: 'SEND_PAUSE' });
        const pos =
          state.phase === 'playing' && state.positionUpdatedAt > 0
            ? state.positionMs + Math.max(0, event.now - state.positionUpdatedAt)
            : state.positionMs;
        return {
          state: {
            ...state,
            phase: 'paused',
            sleepAt: null,
            positionMs: pos,
            positionUpdatedAt: event.now,
            expectedChange: { status: 2, untilMs: event.now + EXPECTED_WINDOW_MS },
          },
          effects,
        };
      }
      return { state: { ...state, sleepAt: null }, effects };
    }
  }
}
