/**
 * In-browser player: plays albums / podcasts / songs on this device instead of a speaker.
 * One <audio> element for the whole app; streams come from the same /s/:token proxy as the speakers.
 * Album episodes save progress to the server (shared with 「继续听」 on the speakers).
 */
import { reactive } from 'vue';
import type { TrackCandidate } from '@xiaoagent/shared';
import { api } from './api';
import { loadPref, savePref } from './ui';

export const WEB_TARGET = '__web__';

/**
 * ADR-012: inside the Mac app (WKWebView) "本机" playback is handed to the native player, which
 * owns media keys / Now Playing / AirPlay. The page then hides its own player bar.
 */
type NativeBridge = { postMessage: (msg: unknown) => void };
const nativeBridge = (): NativeBridge | null =>
  (typeof window !== 'undefined' && (window as unknown as { webkit?: { messageHandlers?: { xiaoagent?: NativeBridge } } }).webkit?.messageHandlers?.xiaoagent) || null;
export const isNativeApp = () => nativeBridge() !== null;

/** Page → native player command (Mac app only). */
function nativeCommand(cmd: string, args: Record<string, unknown> = {}): boolean {
  const b = nativeBridge();
  if (!b) return false;
  b.postMessage({ type: 'command', cmd, ...args });
  return true;
}

interface NativeState {
  track: TrackCandidate | null;
  album: { albumId: string; title: string; episodeCount: number; index: number } | null;
  queue: TrackCandidate[];
  queueIndex: number;
  playing: boolean;
  loading: boolean;
  positionMs: number;
  durationMs: number;
  rate: number;
  volume: number;
  audioId: string | null;
  sleepAt: number | null;
  error: string | null;
}

// Native → page: the Mac app pushes its player state (window.__xaNativeState(json)).
if (typeof window !== 'undefined') {
  (window as unknown as { __xaNativeState?: (s: NativeState) => void }).__xaNativeState = (s) => {
    Object.assign(webPlayer, {
      visible: Boolean(s.track),
      track: s.track,
      album: s.album,
      queue: s.queue,
      queueIndex: s.queueIndex,
      playing: s.playing,
      loading: s.loading,
      positionMs: s.positionMs,
      positionAt: Date.now(),
      durationMs: s.durationMs,
      rate: s.rate,
      volume: s.volume,
      audioId: s.audioId,
      sleepAt: s.sleepAt,
      error: s.error,
    });
  };
}

interface AlbumCtx {
  albumId: string;
  title: string;
  episodeCount: number;
  index: number;
}

export const webPlayer = reactive({
  visible: false,
  loading: false,
  playing: false,
  track: null as TrackCandidate | null,
  album: null as AlbumCtx | null,
  /** song queue (search / playlists); albums advance through `album.index` instead */
  queue: [] as TrackCandidate[],
  queueIndex: -1,
  positionMs: 0,
  durationMs: 0,
  rate: loadPref<number>('web.rate', 1),
  volume: loadPref<number>('web.volume', 1),
  error: null as string | null,
  sleepAt: null as number | null,
  /** id of the current stream token (spectrum lookup) */
  audioId: null as string | null,
  /** when positionMs was last measured (smooth spectrum between native updates) */
  positionAt: 0,
});

/** Live position estimate for animations (exact for <audio>, interpolated for native updates). */
export function livePositionMs(): number {
  if (!isNativeApp() && audio) return Math.round((audio.currentTime || 0) * 1000);
  if (!webPlayer.playing || !webPlayer.positionAt) return webPlayer.positionMs;
  const pos = webPlayer.positionMs + (Date.now() - webPlayer.positionAt) * webPlayer.rate;
  return webPlayer.durationMs > 0 ? Math.min(webPlayer.durationMs, pos) : pos;
}

let audio: HTMLAudioElement | null = null;
let saveTimer: ReturnType<typeof setInterval> | null = null;
let sleepTimer: ReturnType<typeof setTimeout> | null = null;
let lastUrlAt = 0;
let retried = false;

function el(): HTMLAudioElement {
  if (audio) return audio;
  audio = new Audio();
  audio.preload = 'auto';
  audio.volume = webPlayer.volume;
  audio.addEventListener('timeupdate', () => {
    webPlayer.positionMs = Math.round((audio!.currentTime || 0) * 1000);
    if (Number.isFinite(audio!.duration)) webPlayer.durationMs = Math.round(audio!.duration * 1000);
  });
  audio.addEventListener('playing', () => {
    webPlayer.playing = true;
    webPlayer.loading = false;
    retried = false;
    audio!.playbackRate = webPlayer.rate;
    startSaving();
  });
  audio.addEventListener('pause', () => {
    webPlayer.playing = false;
    stopSaving();
    void saveProgress();
  });
  audio.addEventListener('waiting', () => (webPlayer.loading = true));
  audio.addEventListener('ended', () => void onEnded());
  audio.addEventListener('error', () => void onError());
  setupMediaSession();
  return audio;
}

// ---- progress (album episodes) ----

async function saveProgress(completed = false) {
  const a = webPlayer.album;
  if (!a || !webPlayer.track) return;
  await api('/api/web-player/progress', {
    method: 'POST',
    body: JSON.stringify({ albumId: a.albumId, episodeIndex: a.index, positionMs: completed ? webPlayer.durationMs : webPlayer.positionMs, completed }),
  }).catch(() => {});
}

function startSaving() {
  stopSaving();
  if (webPlayer.album) saveTimer = setInterval(() => void saveProgress(), 15_000);
}

function stopSaving() {
  if (saveTimer) clearInterval(saveTimer);
  saveTimer = null;
}

// ---- loading ----

async function load(body: Record<string, unknown>, startMs = 0, autoplay = true) {
  const a = el();
  webPlayer.visible = true;
  webPlayer.loading = true;
  webPlayer.error = null;
  try {
    const r = await api<{ url: string; track: TrackCandidate; audioId: string }>('/api/web-player/stream', { method: 'POST', body: JSON.stringify(body) });
    webPlayer.track = r.track;
    webPlayer.audioId = r.audioId;
    webPlayer.positionMs = startMs;
    webPlayer.durationMs = (r.track.durationSec ?? 0) * 1000;
    lastUrlAt = Date.now();
    a.src = r.url;
    if (startMs > 0) {
      const seek = () => {
        a.currentTime = startMs / 1000;
        a.removeEventListener('loadedmetadata', seek);
      };
      a.addEventListener('loadedmetadata', seek);
    }
    updateMediaSession();
    if (autoplay) await a.play();
    else webPlayer.loading = false;
  } catch (e) {
    webPlayer.loading = false;
    webPlayer.playing = false;
    webPlayer.error = (e as Error).message;
    throw e;
  }
}

function loadCurrent(startMs = 0, autoplay = true) {
  const al = webPlayer.album;
  if (al) return load({ albumId: al.albumId, episodeIndex: al.index }, startMs, autoplay);
  const t = webPlayer.queue[webPlayer.queueIndex];
  return t ? load({ track: t }, startMs, autoplay) : Promise.resolve();
}

async function onEnded() {
  const al = webPlayer.album;
  if (al) {
    if (al.index + 1 < al.episodeCount) {
      al.index += 1;
      webPlayer.positionMs = 0;
      await saveProgress(); // progress moves to the next episode
      await loadCurrent().catch(() => {});
    } else {
      await saveProgress(true);
      webPlayer.playing = false;
    }
    return;
  }
  if (webPlayer.queueIndex + 1 < webPlayer.queue.length) {
    webPlayer.queueIndex += 1;
    await loadCurrent().catch(() => {});
  } else webPlayer.playing = false;
}

/** Expired stream token (long pause) or a network hiccup: fetch a fresh URL once and continue. */
async function onError() {
  if (!webPlayer.track || retried) {
    webPlayer.playing = false;
    webPlayer.loading = false;
    webPlayer.error = webPlayer.error ?? '播放出错';
    return;
  }
  retried = true;
  const at = webPlayer.positionMs;
  await loadCurrent(at, true).catch(() => {});
}

// ---- public API ----

/** Play an album from its saved progress (or a given episode). */
export async function playAlbumInBrowser(album: { id: string; title: string; episodeCount: number }, episodeIndex?: number) {
  const bridge = nativeBridge();
  if (bridge) return bridge.postMessage({ type: 'playAlbum', albumId: album.id, title: album.title, episodeCount: album.episodeCount, episodeIndex: episodeIndex ?? null });
  let index = episodeIndex ?? 0;
  let positionMs = 0;
  if (episodeIndex === undefined) {
    const sp = await api<{ index: number; positionMs: number }>(`/api/web-player/start/${album.id}`);
    index = sp.index;
    positionMs = sp.positionMs;
  }
  if (webPlayer.album && webPlayer.playing) await saveProgress();
  webPlayer.album = { albumId: album.id, title: album.title, episodeCount: album.episodeCount, index };
  webPlayer.queue = [];
  webPlayer.queueIndex = -1;
  await loadCurrent(positionMs);
}

/** Play songs (search results / playlist) in the browser. */
/** Jump to an entry of the current song queue. */
export async function playQueueIndex(i: number) {
  if (nativeCommand('queueIndex', { index: i })) return;
  if (i < 0 || i >= webPlayer.queue.length) return;
  if (webPlayer.album) return;
  webPlayer.queueIndex = i;
  await loadCurrent();
}

export function removeFromQueue(i: number) {
  if (nativeCommand('queueRemove', { index: i })) return;
  if (i === webPlayer.queueIndex || i < 0 || i >= webPlayer.queue.length) return;
  webPlayer.queue.splice(i, 1);
  if (i < webPlayer.queueIndex) webPlayer.queueIndex -= 1;
}

export async function playTracksInBrowser(tracks: TrackCandidate[], start = 0) {
  const bridge = nativeBridge();
  if (bridge) return bridge.postMessage({ type: 'playTracks', tracks: JSON.parse(JSON.stringify(tracks)), start });
  if (webPlayer.album && webPlayer.playing) await saveProgress();
  webPlayer.album = null;
  webPlayer.queue = tracks;
  webPlayer.queueIndex = Math.max(0, Math.min(start, tracks.length - 1));
  await loadCurrent();
}

export function appendTracksInBrowser(tracks: TrackCandidate[]) {
  const bridge = nativeBridge();
  if (bridge) return bridge.postMessage({ type: 'appendTracks', tracks: JSON.parse(JSON.stringify(tracks)) });
  if (webPlayer.album || !webPlayer.track) return playTracksInBrowser(tracks);
  webPlayer.queue = [...webPlayer.queue, ...tracks];
}

export function togglePlay() {
  if (nativeCommand('togglePlay')) return;
  const a = el();
  if (!webPlayer.track) return;
  // a token issued long ago may have expired: refresh the URL before resuming
  if (a.paused && Date.now() - lastUrlAt > 50 * 60_000) return void loadCurrent(webPlayer.positionMs);
  if (a.paused) void a.play().catch((e) => (webPlayer.error = (e as Error).message));
  else a.pause();
}

export function seekTo(ms: number) {
  if (nativeCommand('seek', { ms })) return;
  const a = el();
  a.currentTime = Math.max(0, ms / 1000);
  webPlayer.positionMs = Math.round(a.currentTime * 1000);
}

export function skip(deltaSec: number) {
  if (nativeCommand('skip', { seconds: deltaSec })) return;
  seekTo(webPlayer.positionMs + deltaSec * 1000);
}

export async function next() {
  if (nativeCommand('next')) return;
  const al = webPlayer.album;
  if (al) {
    if (al.index + 1 >= al.episodeCount) return;
    await saveProgress();
    al.index += 1;
    return loadCurrent();
  }
  if (webPlayer.queueIndex + 1 < webPlayer.queue.length) {
    webPlayer.queueIndex += 1;
    return loadCurrent();
  }
}

export async function prev() {
  if (nativeCommand('prev')) return;
  if (webPlayer.positionMs > 5000) return seekTo(0);
  const al = webPlayer.album;
  if (al) {
    if (al.index <= 0) return seekTo(0);
    await saveProgress();
    al.index -= 1;
    return loadCurrent();
  }
  if (webPlayer.queueIndex > 0) {
    webPlayer.queueIndex -= 1;
    return loadCurrent();
  }
}

export function setRate(rate: number) {
  if (nativeCommand('rate', { rate })) return;
  webPlayer.rate = rate;
  savePref('web.rate', rate);
  el().playbackRate = rate;
}

export function setVolume(v: number) {
  if (nativeCommand('volume', { volume: v })) return;
  webPlayer.volume = Math.max(0, Math.min(1, v));
  savePref('web.volume', webPlayer.volume);
  el().volume = webPlayer.volume;
}

export function setSleep(minutes: number | null) {
  if (nativeCommand('sleep', { minutes })) return;
  if (sleepTimer) clearTimeout(sleepTimer);
  sleepTimer = null;
  webPlayer.sleepAt = minutes ? Date.now() + minutes * 60_000 : null;
  if (minutes) {
    sleepTimer = setTimeout(() => {
      webPlayer.sleepAt = null;
      el().pause();
    }, minutes * 60_000);
  }
}

export async function closePlayer() {
  if (nativeCommand('stop')) return;
  const a = el();
  if (!a.paused) a.pause();
  await saveProgress();
  a.removeAttribute('src');
  a.load();
  setSleep(null);
  Object.assign(webPlayer, { visible: false, track: null, album: null, queue: [], queueIndex: -1, playing: false, positionMs: 0, durationMs: 0, error: null });
}

// save on tab close (best effort)
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    const a = webPlayer.album;
    if (!a || !webPlayer.track) return;
    navigator.sendBeacon?.(
      '/api/web-player/progress',
      new Blob([JSON.stringify({ albumId: a.albumId, episodeIndex: a.index, positionMs: webPlayer.positionMs })], { type: 'application/json' })
    );
  });
}

// ---- lock screen / headset controls ----

function setupMediaSession() {
  const ms = typeof navigator !== 'undefined' ? navigator.mediaSession : undefined;
  if (!ms) return;
  const set = (a: MediaSessionAction, h: MediaSessionActionHandler) => {
    try {
      ms.setActionHandler(a, h);
    } catch {
      /* unsupported action */
    }
  };
  set('play', () => togglePlay());
  set('pause', () => togglePlay());
  set('seekbackward', () => skip(-15));
  set('seekforward', () => skip(30));
  set('previoustrack', () => void prev());
  set('nexttrack', () => void next());
  set('seekto', (d) => d.seekTime !== undefined && seekTo(d.seekTime * 1000));
}

function updateMediaSession() {
  const ms = typeof navigator !== 'undefined' ? navigator.mediaSession : undefined;
  const t = webPlayer.track;
  if (!ms || !t || typeof MediaMetadata === 'undefined') return;
  const art = t.picUrl ? [{ src: new URL(t.picUrl, location.origin).toString() }] : [];
  ms.metadata = new MediaMetadata({ title: t.title, artist: t.artist, album: t.album ?? webPlayer.album?.title ?? '', artwork: art });
}
