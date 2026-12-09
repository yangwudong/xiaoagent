import type { Component } from 'vue';
import {
  CircleCheck,
  CircleDashed,
  CircleExclamationPoint,
  CirclePause,
  CirclePlay,
  CircleSlash,
  CircleX,
  ListOrdered,
  LoaderCircle,
  Repeat,
  Repeat1,
  Shuffle,
  Zap,
} from '@lucide/vue';
import type {
  LoopMode,
  PlayerPhase,
  SourceHealth,
  VoiceIntentType,
} from '@xiaoagent/shared';

export const PHASE_META: Record<PlayerPhase, { label: string; icon: Component; cls: string }> = {
  playing: { label: '播放中', icon: CirclePlay, cls: 'chip-brand' },
  paused: { label: '已暂停', icon: CirclePause, cls: 'chip-warn' },
  loading: { label: '缓冲中', icon: LoaderCircle, cls: 'chip-brand' },
  idle: { label: '空闲', icon: CircleDashed, cls: 'chip-muted' },
  preempted: { label: '被小爱打断', icon: Zap, cls: 'chip-warn' },
};

export const LOOP_META: Record<LoopMode, { label: string; icon: Component }> = {
  list: { label: '列表循环', icon: Repeat },
  single: { label: '单曲循环', icon: Repeat1 },
  random: { label: '随机播放', icon: Shuffle },
  order: { label: '顺序播放（播完即停）', icon: ListOrdered },
};
export const LOOP_ORDER: LoopMode[] = ['list', 'single', 'random', 'order'];

export const HEALTH_META: Record<SourceHealth, { label: string; icon: Component; cls: string }> = {
  healthy: { label: '运行正常', icon: CircleCheck, cls: 'chip-ok' },
  initializing: { label: '初始化中', icon: LoaderCircle, cls: 'chip-warn' },
  unhealthy: { label: '异常', icon: CircleX, cls: 'chip-err' },
  disabled: { label: '已停用', icon: CircleSlash, cls: 'chip-muted' },
};

export const INTENT_LABELS: Record<VoiceIntentType, string> = {
  play_song: '点歌',
  play_artist: '播歌手',
  play_playlist: '播歌单',
  play_favorites: '播收藏',
  next: '下一首',
  prev: '上一首',
  pause: '暂停',
  resume: '继续',
  stop: '停止',
  loop_mode: '切换模式',
  favorite: '收藏',
  ai_chat: 'AI 对话',
  play_audio: '有声',
  audio_which: '第几集',
  sleep_timer: '定时关闭',
  cancel_sleep: '取消定时',
};

export const AUDIO_CATEGORY_LABELS: Record<string, string> = {
  pingshu: '评书',
  xiangsheng: '相声',
  novel: '小说',
  show: '节目',
  podcast: '播客',
};

export function formatHours(sec: number): string {
  if (!sec) return '';
  const h = sec / 3600;
  return h >= 1 ? `${h >= 10 ? Math.round(h) : h.toFixed(1)} 小时` : `${Math.max(1, Math.round(sec / 60))} 分钟`;
}

export const ALERT_ICON = CircleExclamationPoint;

/** Works on plain-http LAN origins where navigator.clipboard is unavailable. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to legacy path
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}

export function rangePct(value: number, max: number): string {
  if (!max || max <= 0) return '0%';
  return `${Math.min(100, Math.max(0, (value / max) * 100))}%`;
}

export function formatAgo(ts: number, nowMs = Date.now()): string {
  const sec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (sec < 10) return '刚刚';
  if (sec < 60) return `${sec} 秒前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const coverCache = new Map<string, Promise<string | null>>();

/** Cross-platform cover lookup (server caches in SQLite; this dedupes per page session). */
export function lookupCover(t: { title: string; artist: string; album?: string }): Promise<string | null> {
  const key = `${t.title}\u0000${t.artist}`;
  let p = coverCache.get(key);
  if (!p) {
    const qs = new URLSearchParams({ title: t.title, artist: t.artist, album: t.album ?? '' });
    p = fetch(`/api/cover?${qs}`, { credentials: 'same-origin' })
      .then((r) => (r.ok ? (r.json() as Promise<{ picUrl: string | null }>) : { picUrl: null }))
      .then((d) => d.picUrl)
      .catch(() => null);
    coverCache.set(key, p);
  }
  return p;
}

export function loadPref<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(`xiaoagent:${key}`);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function savePref(key: string, value: unknown): void {
  try {
    localStorage.setItem(`xiaoagent:${key}`, JSON.stringify(value));
  } catch {
    // ignore quota / private mode
  }
}
