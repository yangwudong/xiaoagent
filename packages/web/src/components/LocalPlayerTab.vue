<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  AlarmClock,
  BookHeadphones,
  CirclePlay,
  Headphones,
  Heart,
  ListMusic,
  LoaderCircle,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  SkipBack,
  SkipForward,
  Square,
  Volume2,
  VolumeX,
  X,
} from '@lucide/vue';
import type { AudioAlbum, AudioEpisode, TrackCandidate } from '@xiaoagent/shared';
import { api, formatMs } from '../api';
import {
  closePlayer,
  isNativeApp,
  next,
  playAlbumInBrowser,
  playQueueIndex,
  prev,
  removeFromQueue,
  seekTo,
  setRate,
  setSleep,
  setVolume,
  skip,
  togglePlay,
  webPlayer,
} from '../webPlayer';
import { AUDIO_CATEGORY_LABELS, formatAgo, rangePct } from '../ui';
import CoverArt from './ui/CoverArt.vue';
import PlatformBadge from './ui/PlatformBadge.vue';

const emit = defineEmits<{ notify: [msg: string, isError?: boolean]; goto: [tab: string] }>();

const RATES = [0.8, 1, 1.25, 1.5, 2];
const SLEEP = [15, 30, 45, 60, 90];

const dragging = ref<number | null>(null);
const pos = computed(() => dragging.value ?? webPlayer.positionMs);
const recent = ref<AudioAlbum[]>([]);
const episodes = ref<AudioEpisode[]>([]);
const episodesFor = ref<string | null>(null);
const startingId = ref<string | null>(null);
const episodeList = ref<HTMLElement | null>(null);

async function loadRecent() {
  try {
    const r = await api<{ albums: AudioAlbum[] }>('/api/audio/albums?deviceId=web');
    recent.value = r.albums
      .filter((a) => a.progress && !(a.progress.completed && a.progress.episodeIndex >= a.episodeCount - 1))
      .sort((a, b) => (b.progress?.updatedAt ?? 0) - (a.progress?.updatedAt ?? 0))
      .slice(0, 8);
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}
onMounted(() => void loadRecent());
// refresh "继续听" after pauses / episode changes (progress was just saved)
watch(
  () => [webPlayer.playing, webPlayer.album?.index],
  () => setTimeout(() => void loadRecent(), 800)
);

async function loadEpisodes(albumId: string | null) {
  if (!albumId || albumId === episodesFor.value) return;
  episodesFor.value = albumId;
  try {
    const r = await api<{ episodes: AudioEpisode[] }>(`/api/audio/albums/${albumId}`);
    if (episodesFor.value === albumId) episodes.value = r.episodes;
    scrollToCurrent();
  } catch {
    episodes.value = [];
  }
}
watch(() => webPlayer.album?.albumId ?? null, (id) => void loadEpisodes(id), { immediate: true });
watch(() => webPlayer.album?.index, () => scrollToCurrent());

function scrollToCurrent() {
  setTimeout(() => {
    episodeList.value?.querySelector('[data-current="1"]')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, 50);
}

async function resume(a: AudioAlbum) {
  startingId.value = a.id;
  try {
    await playAlbumInBrowser(a);
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    startingId.value = null;
  }
}

async function jumpEpisode(i: number) {
  const al = webPlayer.album;
  if (!al) return;
  try {
    await playAlbumInBrowser({ id: al.albumId, title: al.title, episodeCount: al.episodeCount }, i);
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

function commitSeek(v: number) {
  dragging.value = null;
  seekTo(v);
}

const subtitle = computed(() => {
  const al = webPlayer.album;
  if (al) return `${al.title} · 第 ${al.index + 1} / ${al.episodeCount} 集`;
  const t = webPlayer.track;
  return [t?.artist, t?.album].filter(Boolean).join(' · ');
});

// ---- 收藏 (我喜欢的音乐) ----
const favItems = ref(new Map<string, string>()); // `${platform}:${id}` → itemId
const favBusy = ref(false);
const trackKey = (t: TrackCandidate) => `${t.platform}:${t.id}`;
const canFavorite = computed(() => Boolean(webPlayer.track) && !webPlayer.album);
const isFav = computed(() => (webPlayer.track ? favItems.value.has(trackKey(webPlayer.track)) : false));

async function loadFavorites() {
  try {
    const r = await api<{ playlist: { tracks: Array<{ itemId: string; track: TrackCandidate }> } }>('/api/playlists/favorites');
    favItems.value = new Map(r.playlist.tracks.map((t) => [trackKey(t.track), t.itemId]));
  } catch {
    /* ignore */
  }
}
onMounted(() => void loadFavorites());
watch(() => webPlayer.track && trackKey(webPlayer.track), () => void loadFavorites());

async function toggleFavorite() {
  const t = webPlayer.track;
  if (!t || favBusy.value) return;
  favBusy.value = true;
  try {
    const itemId = favItems.value.get(trackKey(t));
    if (itemId) {
      await api(`/api/playlists/favorites/tracks/${itemId}`, { method: 'DELETE' });
      emit('notify', `已取消收藏：${t.title}`);
    } else {
      await api('/api/playlists/favorites/tracks', { method: 'POST', body: JSON.stringify({ track: t }) });
      emit('notify', `已收藏到「我喜欢的音乐」：${t.title}`);
    }
    await loadFavorites();
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    favBusy.value = false;
  }
}

// ---- 歌词 (ADR-014) ----
interface LyricLine {
  ms: number;
  text: string;
  trans?: string;
}
const lyricLines = ref<LyricLine[]>([]);
const lyricState = ref<'idle' | 'loading' | 'none' | 'ok'>('idle');
const lyricSource = ref<string | null>(null);
const lyricBox = ref<HTMLElement | null>(null);
let lyricFor = '';

function parseLrc(text: string): Map<number, string> {
  const out = new Map<number, string>();
  let offset = 0;
  for (const raw of text.split(/\r?\n/)) {
    const off = /^\s*\[offset:\s*([+-]?\d+)\s*\]/i.exec(raw);
    if (off) offset = Number(off[1]);
    const tags = [...raw.matchAll(/\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g)];
    if (!tags.length) continue;
    const body = raw.replace(/^(\s*\[[^\]]*\])+/, '').trim();
    for (const m of tags) {
      const frac = m[3] ? Number(m[3].padEnd(3, '0').slice(0, 3)) : 0;
      out.set(Math.max(0, Number(m[1]) * 60_000 + Number(m[2]) * 1000 + frac - offset), body);
    }
  }
  return out;
}

async function loadLyrics(t: TrackCandidate | null) {
  const key = t && !webPlayer.album ? `${trackKey(t)}:${t.title}` : '';
  if (key === lyricFor) return;
  lyricFor = key;
  lyricLines.value = [];
  lyricSource.value = null;
  if (!t || !key) {
    lyricState.value = 'idle';
    return;
  }
  lyricState.value = 'loading';
  try {
    const r = await api<{ lyric: { lrc: string; tlrc: string | null; source: string } | null }>('/api/lyrics', {
      method: 'POST',
      body: JSON.stringify({ track: t }),
    });
    if (lyricFor !== key) return;
    if (!r.lyric) {
      lyricState.value = 'none';
      return;
    }
    const main = parseLrc(r.lyric.lrc);
    const trans = r.lyric.tlrc ? parseLrc(r.lyric.tlrc) : new Map<number, string>();
    lyricLines.value = [...main.entries()]
      .filter(([, text]) => text)
      .sort((a, b) => a[0] - b[0])
      .map(([ms, text]) => ({ ms, text, trans: trans.get(ms) || undefined }));
    lyricSource.value = { local: '本地 LRC', wy: '网易云', tx: 'QQ音乐' }[r.lyric.source] ?? r.lyric.source;
    lyricState.value = lyricLines.value.length ? 'ok' : 'none';
  } catch {
    if (lyricFor === key) lyricState.value = 'none';
  }
}
watch(() => webPlayer.track, (t) => void loadLyrics(t), { immediate: true });

// Smooth clock between position updates (the Mac app pushes about once a second).
const now = ref(Date.now());
let lastPos = { ms: 0, at: Date.now() };
watch(() => webPlayer.positionMs, (ms) => (lastPos = { ms, at: Date.now() }));
const timer = setInterval(() => (now.value = Date.now()), 200);
onUnmounted(() => clearInterval(timer));
const lyricPos = computed(() => {
  if (dragging.value !== null) return dragging.value;
  if (!webPlayer.playing) return webPlayer.positionMs;
  return lastPos.ms + Math.min(2000, (now.value - lastPos.at) * webPlayer.rate);
});
const activeLine = computed(() => {
  const lines = lyricLines.value;
  const p = lyricPos.value + 150;
  let lo = 0;
  let hi = lines.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid]!.ms <= p) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
});
const lyricFollow = ref(true);
let followTimer: ReturnType<typeof setTimeout> | null = null;
function pauseFollow() {
  lyricFollow.value = false;
  if (followTimer) clearTimeout(followTimer);
  followTimer = setTimeout(() => (lyricFollow.value = true), 4000);
}
watch(activeLine, (i) => {
  if (!lyricFollow.value || i < 0) return;
  void nextTick(() => {
    const box = lyricBox.value;
    const el = box?.querySelector<HTMLElement>(`[data-line="${i}"]`);
    if (box && el) box.scrollTo({ top: el.offsetTop - box.clientHeight / 2 + el.clientHeight / 2, behavior: 'smooth' });
  });
});

const sleepLeft = computed(() => (webPlayer.sleepAt ? Math.max(1, Math.ceil((webPlayer.sleepAt - Date.now()) / 60_000)) : 0));
const hasQueue = computed(() => !webPlayer.album && webPlayer.queue.length > 1);
</script>

<template>
  <div class="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_340px]">
    <!-- Now playing -->
    <section class="card overflow-hidden">
      <template v-if="webPlayer.track">
        <div class="flex flex-col gap-5 p-5 sm:flex-row sm:items-center">
          <CoverArt
            :src="webPlayer.track.picUrl"
            :lookup="webPlayer.track"
            size="size-36 sm:size-40"
            rounded="rounded-2xl"
            :spinning="webPlayer.playing"
          />
          <div class="min-w-0 flex-1 space-y-2">
            <div class="flex flex-wrap items-center gap-2">
              <span class="chip chip-brand text-[11px]"><Headphones class="size-3" /> {{ isNativeApp() ? '本机（Mac）' : '本机（浏览器）' }}</span>
              <PlatformBadge :platform="webPlayer.track.platform" size="xs" />
              <span v-if="webPlayer.sleepAt" class="chip chip-warn text-[11px]"><AlarmClock class="size-3" /> {{ sleepLeft }} 分钟后停止</span>
            </div>
            <div class="flex items-center gap-2">
              <h2 class="min-w-0 truncate text-2xl font-semibold text-white" :title="webPlayer.track.title">{{ webPlayer.track.title }}</h2>
              <button
                v-if="canFavorite"
                class="btn-icon shrink-0"
                :class="isFav ? 'text-pink-400' : 'text-slate-400 hover:text-pink-400'"
                :data-tip="isFav ? '取消收藏' : '收藏到「我喜欢的音乐」'"
                :aria-label="isFav ? '取消收藏' : '收藏当前歌曲'"
                :aria-pressed="isFav"
                :disabled="favBusy"
                @click="toggleFavorite()"
              >
                <Heart :class="isFav ? 'fill-current' : ''" />
              </button>
            </div>
            <p class="truncate text-sm text-slate-400">{{ subtitle }}</p>
            <p v-if="webPlayer.error" class="text-xs text-rose-300">{{ webPlayer.error }}</p>
          </div>
        </div>

        <div class="space-y-1 px-5 pt-2">
          <input
            type="range"
            class="range"
            min="0"
            :max="Math.max(1000, webPlayer.durationMs)"
            step="1000"
            :value="pos"
            :style="{ '--pct': rangePct(pos, webPlayer.durationMs) }"
            :disabled="!webPlayer.durationMs"
            aria-label="播放进度"
            @input="dragging = Number(($event.target as HTMLInputElement).value)"
            @change="commitSeek(Number(($event.target as HTMLInputElement).value))"
          />
          <div class="flex justify-between font-mono text-[11px] tabular-nums text-slate-500">
            <span>{{ formatMs(pos) }}</span>
            <span>{{ formatMs(webPlayer.durationMs) }}</span>
          </div>
        </div>

        <!-- Transport: always centered on its own row -->
        <div class="flex items-center justify-center gap-2 px-5 pt-3">
          <button class="btn-icon" aria-label="后退 15 秒" data-tip="后退 15 秒" @click="skip(-15)"><RotateCcw /></button>
          <button class="btn-icon size-10" aria-label="上一集" data-tip="上一集 / 上一首" @click="prev()"><SkipBack /></button>
          <button
            class="mx-2 flex size-14 shrink-0 items-center justify-center rounded-full bg-linear-to-br from-brand-500 to-accent-500 text-white shadow-lg shadow-brand-500/30 transition hover:scale-105"
            :aria-label="webPlayer.playing ? '暂停' : '播放'"
            @click="togglePlay()"
          >
            <LoaderCircle v-if="webPlayer.loading" class="size-6 animate-spin" />
            <Pause v-else-if="webPlayer.playing" class="size-6" />
            <Play v-else class="size-6 translate-x-0.5" />
          </button>
          <button class="btn-icon size-10" aria-label="下一集" data-tip="下一集 / 下一首" @click="next()"><SkipForward /></button>
          <button class="btn-icon" aria-label="快进 30 秒" data-tip="快进 30 秒" @click="skip(30)"><RotateCw /></button>
        </div>

        <!-- Secondary: speed left, sleep / volume / stop right (stack on narrow widths) -->
        <div class="mt-4 flex flex-col gap-3 border-t border-white/[0.05] px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div class="flex items-center gap-1">
            <span class="mr-1 text-[11px] text-slate-500">倍速</span>
            <button
              v-for="r in RATES"
              :key="r"
              class="btn btn-sm px-2 font-mono"
              :class="r === webPlayer.rate ? 'btn-secondary text-brand-200' : 'btn-ghost text-slate-500'"
              @click="setRate(r)"
            >{{ r }}×</button>
          </div>

          <div class="flex items-center gap-2">
            <select
              class="select py-1 text-xs"
              :value="webPlayer.sleepAt ? 'on' : ''"
              aria-label="定时关闭"
              @change="
                (e) => {
                  const v = (e.target as HTMLSelectElement).value;
                  setSleep(v === '' ? null : v === 'on' ? null : Number(v));
                }
              "
            >
              <option value="">{{ webPlayer.sleepAt ? '取消定时' : '定时关闭' }}</option>
              <option v-if="webPlayer.sleepAt" value="on" disabled>⏰ {{ sleepLeft }} 分钟后</option>
              <option v-for="m in SLEEP" :key="m" :value="m">{{ m }} 分钟</option>
            </select>
            <button class="btn-icon" :aria-label="webPlayer.volume ? '静音' : '取消静音'" @click="setVolume(webPlayer.volume ? 0 : 1)">
              <VolumeX v-if="!webPlayer.volume" /><Volume2 v-else />
            </button>
            <input
              type="range"
              class="range w-24"
              min="0"
              max="100"
              :value="Math.round(webPlayer.volume * 100)"
              :style="{ '--pct': `${webPlayer.volume * 100}%` }"
              aria-label="音量"
              @input="setVolume(Number(($event.target as HTMLInputElement).value) / 100)"
            />
            <button class="btn-icon text-slate-500" aria-label="停止" data-tip="停止并关闭" @click="closePlayer()"><Square /></button>
          </div>
        </div>

        <!-- Lyrics (songs only) -->
        <div v-if="!webPlayer.album" class="border-t border-white/[0.05]">
          <div
            v-if="lyricState === 'ok'"
            ref="lyricBox"
            class="lyrics relative h-[38vh] min-h-56 overflow-y-auto px-5 py-[16vh] text-center"
            @wheel.passive="pauseFollow"
            @touchmove.passive="pauseFollow"
          >
            <p
              v-for="(l, i) in lyricLines"
              :key="i"
              :data-line="i"
              class="cursor-pointer py-1.5 transition-all duration-300"
              :class="i === activeLine ? 'scale-105 text-white' : 'text-slate-500 hover:text-slate-300'"
              @dblclick="seekTo(l.ms)"
            >
              <span class="block text-[15px] leading-snug" :class="i === activeLine ? 'font-semibold' : ''">{{ l.text }}</span>
              <span v-if="l.trans" class="block text-xs leading-snug" :class="i === activeLine ? 'text-brand-200' : 'text-slate-600'">{{ l.trans }}</span>
            </p>
          </div>
          <div v-else class="px-5 py-6 text-center text-xs text-slate-500">
            <LoaderCircle v-if="lyricState === 'loading'" class="mr-1 inline size-3.5 animate-spin" />
            {{ lyricState === 'loading' ? '正在找歌词…' : lyricState === 'none' ? '没有找到这首歌的歌词' : '' }}
          </div>
          <p v-if="lyricState === 'ok'" class="px-5 pb-3 text-right text-[10px] text-slate-600">歌词来自 {{ lyricSource }} · 双击某行跳到这里</p>
        </div>
      </template>

      <div v-else class="empty-state py-16">
        <Headphones class="size-10 text-slate-600" />
        <p class="text-sm text-slate-300">本机没有在播放</p>
        <p class="max-w-sm text-center text-xs text-slate-500">
          在右侧「继续听」里点一部，或去「有声与播客」「搜歌点播」，把「播放到」选成「本机」。
        </p>
        <div class="mt-2 flex gap-2">
          <button class="btn btn-secondary btn-sm" @click="emit('goto', 'audio')"><BookHeadphones /> 有声与播客</button>
          <button class="btn btn-secondary btn-sm" @click="emit('goto', 'search')"><ListMusic /> 搜歌点播</button>
        </div>
      </div>
    </section>

    <!-- Side: episodes / queue + continue -->
    <div class="space-y-5">
      <section v-if="webPlayer.album && episodes.length" class="card overflow-hidden">
        <h3 class="card-title border-b border-white/[0.05] px-4 py-3"><BookHeadphones /> {{ webPlayer.album.title }} · 选集</h3>
        <ol ref="episodeList" class="max-h-[46vh] divide-y divide-white/[0.03] overflow-y-auto text-sm">
          <li
            v-for="e in episodes"
            :key="e.id"
            :data-current="e.index === webPlayer.album.index ? '1' : '0'"
            class="flex cursor-pointer items-center gap-2 px-4 py-1.5 hover:bg-white/[0.03]"
            :class="e.index === webPlayer.album.index ? 'bg-brand-500/[0.08] text-brand-200' : 'text-slate-300'"
            @dblclick="jumpEpisode(e.index)"
          >
            <span class="w-10 shrink-0 text-right font-mono text-[11px] tabular-nums text-slate-500">{{ e.num ?? e.index + 1 }}</span>
            <span class="min-w-0 flex-1 truncate">{{ e.title }}</span>
            <span class="shrink-0 font-mono text-[11px] tabular-nums text-slate-500">{{ e.durationSec ? formatMs(e.durationSec * 1000) : '' }}</span>
            <button v-if="e.index !== webPlayer.album.index" class="btn-icon size-7 opacity-60 hover:opacity-100" :aria-label="`播放 ${e.title}`" @click.stop="jumpEpisode(e.index)">
              <Play class="size-3.5" />
            </button>
          </li>
        </ol>
      </section>

      <section v-else-if="hasQueue" class="card overflow-hidden">
        <h3 class="card-title border-b border-white/[0.05] px-4 py-3"><ListMusic /> 播放队列 · {{ webPlayer.queue.length }}</h3>
        <ol class="max-h-[46vh] divide-y divide-white/[0.03] overflow-y-auto text-sm">
          <li
            v-for="(t, i) in webPlayer.queue"
            :key="`${t.platform}-${t.id}-${i}`"
            class="group flex cursor-pointer items-center gap-2 px-4 py-1.5 hover:bg-white/[0.03]"
            :class="i === webPlayer.queueIndex ? 'bg-brand-500/[0.08] text-brand-200' : 'text-slate-300'"
            @dblclick="playQueueIndex(i)"
          >
            <span class="w-6 shrink-0 text-right font-mono text-[11px] text-slate-500">{{ i + 1 }}</span>
            <span class="min-w-0 flex-1 truncate">{{ t.title }}<span class="text-slate-500"> · {{ t.artist }}</span></span>
            <button v-if="i !== webPlayer.queueIndex" class="btn-icon size-7 opacity-0 group-hover:opacity-100" aria-label="移出队列" @click.stop="removeFromQueue(i)">
              <X class="size-3.5" />
            </button>
          </li>
        </ol>
      </section>

      <section class="card overflow-hidden">
        <h3 class="card-title border-b border-white/[0.05] px-4 py-3"><CirclePlay /> 继续听</h3>
        <div v-if="!recent.length" class="px-4 py-6 text-center text-xs text-slate-500">还没有听到一半的有声书或播客</div>
        <div v-else class="divide-y divide-white/[0.03]">
          <button
            v-for="a in recent"
            :key="a.id"
            class="flex w-full items-center gap-3 px-4 py-2.5 text-left hover:bg-white/[0.03]"
            :disabled="startingId !== null"
            @click="resume(a)"
          >
            <CoverArt :src="a.picUrl ?? undefined" size="size-10" />
            <div class="min-w-0 flex-1">
              <div class="truncate text-sm text-slate-100">{{ a.title }}</div>
              <div class="truncate text-[11px] text-slate-500">
                {{ AUDIO_CATEGORY_LABELS[a.category] }} · {{ a.progress?.episodeTitle ?? `第 ${(a.progress?.episodeIndex ?? 0) + 1} 集` }}
                {{ a.progress && a.progress.positionMs > 5000 ? `· ${formatMs(a.progress.positionMs)}` : '' }}
                · {{ formatAgo(a.progress!.updatedAt) }}
              </div>
            </div>
            <LoaderCircle v-if="startingId === a.id" class="size-4 animate-spin text-brand-300" />
            <Play v-else class="size-4 text-brand-300" />
          </button>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.lyrics {
  mask-image: linear-gradient(to bottom, transparent, #000 18%, #000 82%, transparent);
  scrollbar-width: none;
}
.lyrics::-webkit-scrollbar {
  display: none;
}
</style>
