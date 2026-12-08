import { describe, expect, it } from 'vitest';
import type { QueueItem } from '@xiaoagent/shared';
import {
  createInitialPlayerState,
  PAUSE_RELEASE_MS,
  reducePlayer,
  type PlayerState,
} from '../player/reducer.js';

function makeItem(id: string, title: string, durationSec = 240): QueueItem {
  return {
    queueId: `q-${id}`,
    addedAt: 1000,
    track: {
      id,
      platform: 'kw',
      title,
      artist: '周杰伦',
      durationSec,
      qualities: ['320k', '128k'],
      rawMeta: { songmid: id },
    },
  };
}

function loadAndPlay(state: PlayerState, items: QueueItem[], now = 10_000): PlayerState {
  let r = reducePlayer(state, { type: 'LOAD_QUEUE', queue: items, startIndex: 0, now });
  const audioId = r.state.currentAudioId!;
  r = reducePlayer(r.state, {
    type: 'TRACK_PUSHED',
    audioId,
    token: 'tok-1',
    durationMs: 240_000,
    quality: '320k',
    sourceName: 'mock',
    now: now + 500,
  });
  r = reducePlayer(r.state, {
    type: 'PLAY_STATUS_EVENT',
    status: { status: 1, audioId, positionMs: 0, durationMs: 240_000 },
    now: now + 1000,
  });
  return r.state;
}

describe('Pure Player State Machine Reducer (ADR-004 §4 & §5)', () => {
  it('restores persisted queue as paused on boot (never auto-plays)', () => {
    const st = createInitialPlayerState({
      deviceId: 'd1',
      queue: [makeItem('1', '晴天')],
      currentIndex: 0,
    });
    expect(st.phase).toBe('paused');
    expect(st.activeControl).toBe(false);
  });

  it('drops control when foreign audioId appears while playing, but ignores cloud抢答 during loading/protectionWindow', () => {
    const playing = loadAndPlay(createInitialPlayerState({ deviceId: 'd1' }), [
      makeItem('1', '晴天'),
      makeItem('2', '七里香'),
    ]);
    const res = reducePlayer(playing, {
      type: 'PLAY_STATUS_EVENT',
      status: { status: 1, audioId: 'cloud-foreign-999' },
      now: 20_000,
    });
    expect(res.state.activeControl).toBe(false);
    expect(res.state.phase).toBe('idle');
    expect(res.effects).toHaveLength(0);

    // During loading/protectionWindow (e.g. XiaoAi cloud plays trial version while we resolve),
    // must NOT drop activeControl or flip to idle!
    let loading = reducePlayer(createInitialPlayerState({ deviceId: 'd1' }), {
      type: 'OPEN_PROTECTION_WINDOW',
      dialogId: 'dlg-xpg',
      now: 1000,
    }).state;
    loading = reducePlayer(loading, {
      type: 'LOAD_QUEUE',
      queue: [makeItem('1', '小苹果')],
      startIndex: 0,
      now: 1200,
    }).state;
    const cloudEvent = reducePlayer(loading, {
      type: 'PLAY_STATUS_EVENT',
      status: { status: 1, audioId: '608141617723281' },
      now: 1500,
    });
    expect(cloudEvent.state.activeControl).toBe(true);
    expect(cloudEvent.state.phase).toBe('loading');
  });

  it('never auto-advances on user pause (status: 2)', () => {
    const playing = loadAndPlay(createInitialPlayerState({ deviceId: 'd1' }), [
      makeItem('1', '晴天'),
      makeItem('2', '七里香'),
    ]);
    const res = reducePlayer(playing, {
      type: 'PLAY_STATUS_EVENT',
      status: { status: 2, audioId: playing.currentAudioId, positionMs: 50_000 },
      now: 60_000,
    });
    expect(res.state.phase).toBe('paused');
    expect(res.state.currentIndex).toBe(0);
    expect(res.effects).toHaveLength(0);
  });

  it('advances to next track on natural end (position near duration OR streamReadToEnd)', () => {
    const playing = loadAndPlay(createInitialPlayerState({ deviceId: 'd1' }), [
      makeItem('1', '晴天'),
      makeItem('2', '七里香'),
    ]);
    // Case A: streamReadToEnd flag set near end of track -> natural advance
    const r1 = reducePlayer(playing, { type: 'STREAM_READ_TO_END', audioId: playing.currentAudioId! });
    const r2 = reducePlayer(r1.state, {
      type: 'PLAY_STATUS_EVENT',
      status: { status: 0, audioId: playing.currentAudioId },
      now: 250_000,
    });
    expect(r2.state.phase).toBe('loading');
    expect(r2.state.currentIndex).toBe(1);
    expect(r2.effects.some((e) => e.type === 'RESOLVE_AND_PUSH_CURRENT')).toBe(true);

    // Case B: libvlc buffered the whole 240s track in 10s (streamReadToEnd=true early),
    // then user asks XiaoAi weather at t=30s -> must enter preempted, NOT skip to next track!
    const earlyBuf = reducePlayer(playing, { type: 'STREAM_READ_TO_END', audioId: playing.currentAudioId! }).state;
    const withDialog = reducePlayer(earlyBuf, {
      type: 'XIAOAI_DIALOG_ACTIVITY',
      dialogId: 'dlg-weather-2',
      isFinish: false,
      now: 30_000,
    }).state;
    const interrupted = reducePlayer(withDialog, {
      type: 'PLAY_STATUS_EVENT',
      status: { status: 0, audioId: playing.currentAudioId, positionMs: 20_000, durationMs: 240_000 },
      now: 31_000,
    });
    expect(interrupted.state.phase).toBe('preempted');
    expect(interrupted.state.currentIndex).toBe(0);
  });

  it('enters preempted when interrupted within 10s of XiaoAi dialog and resumes on Dialog/Finish', () => {
    let st = loadAndPlay(createInitialPlayerState({ deviceId: 'd1' }), [makeItem('1', '晴天')]);
    st = reducePlayer(st, {
      type: 'XIAOAI_DIALOG_ACTIVITY',
      dialogId: 'dlg-weather',
      isFinish: false,
      now: 50_000,
    }).state;

    const preempted = reducePlayer(st, {
      type: 'PLAY_STATUS_EVENT',
      status: { status: 0, audioId: st.currentAudioId, positionMs: 42_000, durationMs: 240_000 },
      now: 52_000,
    });
    expect(preempted.state.phase).toBe('preempted');
    expect(preempted.state.preemptedPositionMs).toBe(42_000);

    const resumed = reducePlayer(preempted.state, {
      type: 'XIAOAI_DIALOG_ACTIVITY',
      dialogId: 'dlg-weather',
      isFinish: true,
      now: 56_000,
    });
    expect(resumed.state.phase).toBe('playing');
    expect(resumed.effects).toContainEqual({ type: 'RETRY_SAME_TOKEN_FROM', positionMs: 42_000 });
  });

  it('handles Tier 1 protection window: mute_guard on, stop cloud Speak, re-push late cloud Play max 2x, unmute on start', () => {
    let st = createInitialPlayerState({ deviceId: 'd1' });
    let r = reducePlayer(st, { type: 'OPEN_PROTECTION_WINDOW', dialogId: 'd100', now: 1000 });
    expect(r.effects).toContainEqual({ type: 'MUTE_GUARD', on: true, maxMs: 8000 });

    // Cloud Speak arrives before our track is pushed -> stop
    r = reducePlayer(r.state, {
      type: 'CLOUD_SPEAK_OR_PLAY_IN_DIALOG',
      dialogId: 'd100',
      isCloudPlay: false,
      now: 1300,
    });
    expect(r.effects).toContainEqual({ type: 'SEND_STOP' });

    // We load & push our track
    r = reducePlayer(r.state, { type: 'LOAD_QUEUE', queue: [makeItem('1', '晴天')], startIndex: 0, now: 1500 });
    const audioId = r.state.currentAudioId!;
    r = reducePlayer(r.state, {
      type: 'TRACK_PUSHED',
      audioId,
      token: 'tok',
      durationMs: 240_000,
      quality: '320k',
      sourceName: 'mock',
      now: 1600,
    });

    // Late cloud Play arrives -> re-push #1 and #2, #3 falls back to stop
    for (let i = 0; i < 2; i++) {
      r = reducePlayer(r.state, {
        type: 'CLOUD_SPEAK_OR_PLAY_IN_DIALOG',
        dialogId: 'd100',
        isCloudPlay: true,
        now: 1700 + i * 100,
      });
      expect(r.effects).toContainEqual({ type: 'REPUSH_CURRENT_URL' });
    }
    r = reducePlayer(r.state, {
      type: 'CLOUD_SPEAK_OR_PLAY_IN_DIALOG',
      dialogId: 'd100',
      isCloudPlay: true,
      now: 2000,
    });
    expect(r.effects).toContainEqual({ type: 'SEND_STOP' });

    // Our track starts playing -> unmute & close window
    r = reducePlayer(r.state, {
      type: 'PLAY_STATUS_EVENT',
      status: { status: 1, audioId },
      now: 2200,
    });
    expect(r.state.phase).toBe('playing');
    expect(r.state.protectionWindow).toBeNull();
    expect(r.effects).toContainEqual({ type: 'MUTE_GUARD', on: false });
  });

  it('circuit-breaks after 3 consecutive failures, but ignores failures during Tier 2 restart', () => {
    let st = createInitialPlayerState({ deviceId: 'd1' });
    st = reducePlayer(st, {
      type: 'LOAD_QUEUE',
      queue: [makeItem('1', 'A'), makeItem('2', 'B'), makeItem('3', 'C')],
      startIndex: 0,
      now: 1000,
    }).state;

    // During Tier 2 restart -> ignored
    st = reducePlayer(st, { type: 'SET_RESTARTING_AIVS', active: true }).state;
    let r = reducePlayer(st, { type: 'TRACK_RESOLVE_FAILED', reason: 'restart', now: 1100 });
    expect(r.state.consecutiveFailures).toBe(0);

    st = reducePlayer(r.state, { type: 'SET_RESTARTING_AIVS', active: false }).state;
    r = reducePlayer(st, { type: 'TRACK_RESOLVE_FAILED', reason: 'e1', now: 2000 });
    expect(r.state.consecutiveFailures).toBe(1);
    r = reducePlayer(r.state, { type: 'TRACK_RESOLVE_FAILED', reason: 'e2', now: 3000 });
    expect(r.state.consecutiveFailures).toBe(2);
    r = reducePlayer(r.state, { type: 'TRACK_RESOLVE_FAILED', reason: 'e3', now: 4000 });
    expect(r.state.phase).toBe('idle');
    expect(r.state.activeControl).toBe(false);
    expect(r.effects).toContainEqual({ type: 'SEND_TTS', text: '音源暂时不可用' });
  });

  it('reconciles on reconnect: pauses with alert if interrupted, advances if near end', () => {
    const playing = loadAndPlay(createInitialPlayerState({ deviceId: 'd1' }), [
      makeItem('1', '晴天'),
      makeItem('2', '七里香'),
    ]);
    const offline = reducePlayer(playing, { type: 'AGENT_OFFLINE', now: 50_000 }).state;

    // Mid-track interruption while offline -> paused + alert, NO auto-resume
    const midReconnect = reducePlayer(offline, {
      type: 'AGENT_ONLINE',
      snapshot: { status: 0, audioId: playing.currentAudioId, positionMs: 60_000, durationMs: 240_000 },
      now: 60_000,
    });
    expect(midReconnect.state.phase).toBe('paused');
    expect(midReconnect.state.alert).toContain('断线重连');
    expect(midReconnect.effects).toHaveLength(0);

    // Near-end finish while offline -> advance to track 2
    const endReconnect = reducePlayer(offline, {
      type: 'AGENT_ONLINE',
      snapshot: { status: 0, audioId: playing.currentAudioId, positionMs: 239_000, durationMs: 240_000 },
      now: 250_000,
    });
    expect(endReconnect.state.phase).toBe('loading');
    expect(endReconnect.state.currentIndex).toBe(1);
  });

  it('reconciles after 2 consecutive watchdog mismatches', () => {
    const playing = loadAndPlay(createInitialPlayerState({ deviceId: 'd1' }), [makeItem('1', '晴天')]);
    const r1 = reducePlayer(playing, { type: 'WATCHDOG_STATUS', status: { status: 2 }, now: 40_000 });
    expect(r1.state.phase).toBe('playing');
    expect(r1.state.watchdogMismatches).toBe(1);

    const r2 = reducePlayer(r1.state, { type: 'WATCHDOG_STATUS', status: { status: 2 }, now: 70_000 });
    expect(r2.state.phase).toBe('paused');
    expect(r2.state.watchdogMismatches).toBe(0);
  });

  it('releases the firmware player after a long pause and resumes by re-pushing + seeking back', () => {
    expect(PAUSE_RELEASE_MS).toBe(15 * 60 * 1000);
    const playing = loadAndPlay(createInitialPlayerState({ deviceId: 'd1' }), [
      makeItem('1', '晴天'),
      makeItem('2', '七里香'),
    ]);
    const audioId = playing.currentAudioId!;
    // device reports paused at 22.3s
    let r = reducePlayer(playing, {
      type: 'PLAY_STATUS_EVENT',
      status: { status: 2, audioId, positionMs: 22_286, durationMs: 240_000 },
      now: 20_000,
    });
    expect(r.state.phase).toBe('paused');

    // 15 min later: release -> stop sent, still "paused" for the user with position kept
    r = reducePlayer(r.state, { type: 'PAUSE_IDLE_RELEASE', now: 20_000 + PAUSE_RELEASE_MS });
    expect(r.effects).toEqual([{ type: 'SEND_STOP' }]);
    expect(r.state.phase).toBe('paused');
    expect(r.state.releasedResumeMs).toBe(22_286);
    expect(r.state.queue).toHaveLength(2);
    expect(r.state.alert).toContain('00:22');

    // our own stop echo (status 0) must not be treated as an interruption
    const afterEcho = reducePlayer(r.state, {
      type: 'PLAY_STATUS_EVENT',
      status: { status: 0, audioId },
      now: 20_500 + PAUSE_RELEASE_MS,
    });
    expect(afterEcho.state.phase).toBe('paused');
    expect(afterEcho.state.releasedResumeMs).toBe(22_286);
    expect(afterEcho.effects).toEqual([]);

    // a second release is a no-op
    expect(reducePlayer(afterEcho.state, { type: 'PAUSE_IDLE_RELEASE', now: 99e9 }).effects).toEqual([]);

    // resume: fresh resolve+push carrying the seek target, marker + notice cleared
    const resumed = reducePlayer(afterEcho.state, { type: 'USER_RESUME', now: 30_000 + PAUSE_RELEASE_MS });
    expect(resumed.state.phase).toBe('loading');
    expect(resumed.state.currentAudioId).not.toBe(audioId);
    expect(resumed.state.releasedResumeMs).toBe(0);
    expect(resumed.state.alert).toBeNull();
    expect(resumed.effects).toEqual([
      expect.objectContaining({ type: 'RESOLVE_AND_PUSH_CURRENT', resumeAtMs: 22_286 }),
    ]);
  });

  it('does not release unless paused on our own track, and clears the marker on other transitions', () => {
    const playing = loadAndPlay(createInitialPlayerState({ deviceId: 'd1' }), [
      makeItem('1', '晴天'),
      makeItem('2', '七里香'),
    ]);
    // playing -> no release
    expect(reducePlayer(playing, { type: 'PAUSE_IDLE_RELEASE', now: 1 }).effects).toEqual([]);
    // restored-from-disk paused (no control) -> no release
    const restored = createInitialPlayerState({ deviceId: 'd1', queue: [makeItem('1', '晴天')], currentIndex: 0 });
    expect(reducePlayer(restored, { type: 'PAUSE_IDLE_RELEASE', now: 1 }).effects).toEqual([]);

    // released, then user picks another song -> marker cleared
    const paused = reducePlayer(playing, {
      type: 'PLAY_STATUS_EVENT',
      status: { status: 2, audioId: playing.currentAudioId!, positionMs: 5000 },
      now: 20_000,
    }).state;
    const released = reducePlayer(paused, { type: 'PAUSE_IDLE_RELEASE', now: 30_000 }).state;
    const selected = reducePlayer(released, { type: 'SELECT_INDEX', index: 1, now: 40_000 });
    expect(selected.state.releasedResumeMs).toBe(0);
    expect(selected.effects[0]).toEqual(expect.objectContaining({ type: 'RESOLVE_AND_PUSH_CURRENT' }));
    expect((selected.effects[0] as { resumeAtMs?: number }).resumeAtMs).toBeUndefined();
  });
});
