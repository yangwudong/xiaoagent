<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  BookHeadphones,
  ChevronLeft,
  CircleCheck,
  EyeOff,
  LoaderCircle,
  Play,
  Plus,
  Podcast,
  RefreshCw,
  RotateCcw,
  Search,
  Speaker,
  Trash,
  X,
} from '@lucide/vue';
import type {
  PodcastSearchResult,
  AudioAlbum,
  AudioCategory,
  AudioEpisode,
  DeviceWithPlayer,
  PodcastSubscription,
} from '@xiaoagent/shared';
import { api, formatMs } from '../api';
import { confirmDialog } from '../confirm';
import { AUDIO_CATEGORY_LABELS, formatAgo, formatHours, loadPref, savePref } from '../ui';
import CoverArt from './ui/CoverArt.vue';
import { playAlbumInBrowser, WEB_TARGET, webPlayer, isNativeApp } from '../webPlayer';

const props = defineProps<{ devices: DeviceWithPlayer[] }>();
const emit = defineEmits<{ notify: [msg: string, isError?: boolean] }>();

type CatFilter = 'all' | 'recent' | AudioCategory;
const CATS: Array<{ key: CatFilter; label: string }> = [
  { key: 'recent', label: '在听' },
  { key: 'all', label: '全部' },
  { key: 'pingshu', label: '评书' },
  { key: 'xiangsheng', label: '相声' },
  { key: 'novel', label: '小说' },
  { key: 'show', label: '节目' },
  { key: 'podcast', label: '播客' },
];

const albums = ref<AudioAlbum[] | null>(null);
const stats = ref<{ albums: number; episodes: number; podcasts: number } | null>(null);
const scope = ref<'home' | 'device'>('home');
const cat = ref<CatFilter>(loadPref<CatFilter>('audio.cat', 'all'));
const q = ref('');
const showHidden = ref(false);
const targetDeviceId = ref(loadPref<string>('audio.device', '') || (isNativeApp() ? WEB_TARGET : ''));
const playing = ref<string | null>(null);

const openAlbum = ref<AudioAlbum | null>(null);
const episodes = ref<AudioEpisode[]>([]);
const loadingEpisodes = ref(false);
const epFilter = ref('');

const podcasts = ref<PodcastSubscription[]>([]);
const showAddPodcast = ref(false);
const podQuery = ref('');
const podResults = ref<PodcastSearchResult[]>([]);
const podSearchNote = ref<string | null>(null);
const podSearching = ref(false);
const rssUrl = ref('');
const subscribing = ref<string | null>(null);

watch(
  () => props.devices,
  (list) => {
    if (targetDeviceId.value === WEB_TARGET) return;
    if (list.length === 0) {
      targetDeviceId.value = WEB_TARGET; // no speakers: listen here
      return;
    }
    if (!list.some((d) => d.id === targetDeviceId.value)) {
      targetDeviceId.value = (list.find((d) => d.player.online) ?? list[0]).id;
    }
  },
  { immediate: true }
);
watch(targetDeviceId, (v) => {
  savePref('audio.device', v);
  void load();
});
watch(cat, (v) => savePref('audio.cat', v));
watch(showHidden, () => void load());

async function load() {
  try {
    const qs = new URLSearchParams({ deviceId: targetDeviceId.value, hidden: showHidden.value ? '1' : '0' });
    const r = await api<{ albums: AudioAlbum[]; stats: typeof stats.value; scope: 'home' | 'device' }>(`/api/audio/albums?${qs}`);
    albums.value = r.albums;
    stats.value = r.stats;
    scope.value = r.scope;
    podcasts.value = (await api<{ podcasts: PodcastSubscription[] }>('/api/podcasts')).podcasts;
    if (openAlbum.value) openAlbum.value = r.albums.find((a) => a.id === openAlbum.value!.id) ?? openAlbum.value;
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}
onMounted(() => void load());

const filtered = computed(() => {
  let list = albums.value ?? [];
  if (cat.value === 'recent') list = list.filter((a) => a.progress);
  else if (cat.value !== 'all') list = list.filter((a) => a.category === cat.value);
  const k = q.value.trim().toLowerCase();
  if (k) list = list.filter((a) => `${a.title} ${a.author ?? ''} ${a.reader ?? ''}`.toLowerCase().includes(k));
  return list;
});

const catCount = (c: CatFilter) =>
  (albums.value ?? []).filter((a) => (c === 'all' ? true : c === 'recent' ? Boolean(a.progress) : a.category === c)).length;

function progressPct(a: AudioAlbum): number {
  if (!a.progress || a.episodeCount === 0) return 0;
  if (a.progress.completed && a.progress.episodeIndex >= a.episodeCount - 1) return 100;
  return Math.min(100, ((a.progress.episodeIndex + 1) / a.episodeCount) * 100);
}

function progressText(a: AudioAlbum): string {
  const p = a.progress;
  if (!p) return '';
  const where = p.episodeTitle ?? `第 ${p.episodeIndex + 1} 集`;
  if (p.completed && p.episodeIndex >= a.episodeCount - 1) return '已听完';
  return `${where}${p.positionMs > 5000 ? ` · ${formatMs(p.positionMs)}` : ''}`;
}

async function playAlbum(a: AudioAlbum, episodeIndex?: number) {
  if (!targetDeviceId.value) {
    emit('notify', '请先选择音箱', true);
    return;
  }
  playing.value = `${a.id}:${episodeIndex ?? 'resume'}`;
  if (targetDeviceId.value === WEB_TARGET) {
    try {
      await playAlbumInBrowser(a, episodeIndex);
    } catch (e) {
      emit('notify', (e as Error).message, true);
    } finally {
      playing.value = null;
    }
    return;
  }
  try {
    await api(`/api/audio/albums/${a.id}/play`, {
      method: 'POST',
      body: JSON.stringify({ deviceId: targetDeviceId.value, ...(episodeIndex !== undefined ? { episodeIndex } : {}) }),
    });
    const dev = props.devices.find((d) => d.id === targetDeviceId.value);
    emit('notify', `已在「${dev?.name ?? '音箱'}」播放：${a.title}`);
    setTimeout(() => void load(), 1500);
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    playing.value = null;
  }
}

async function open(a: AudioAlbum) {
  openAlbum.value = a;
  episodes.value = [];
  epFilter.value = '';
  loadingEpisodes.value = true;
  try {
    const r = await api<{ album: AudioAlbum; episodes: AudioEpisode[] }>(`/api/audio/albums/${a.id}?deviceId=${encodeURIComponent(targetDeviceId.value)}`);
    openAlbum.value = r.album;
    episodes.value = r.episodes;
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    loadingEpisodes.value = false;
  }
}

const shownEpisodes = computed(() => {
  const k = epFilter.value.trim();
  if (!k) return episodes.value;
  return episodes.value.filter((e) => e.title.includes(k) || String(e.num ?? '') === k);
});

async function patchAlbum(a: AudioAlbum, patch: { category?: AudioCategory; kind?: 'serial' | 'collection'; hidden?: boolean }) {
  try {
    const r = await api<{ album: AudioAlbum }>(`/api/audio/albums/${a.id}`, { method: 'PATCH', body: JSON.stringify(patch) });
    openAlbum.value = { ...r.album, progress: openAlbum.value?.progress ?? null };
    if (patch.kind) await open(r.album);
    await load();
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function resetProgress(a: AudioAlbum) {
  const ok = await confirmDialog({ title: `清除「${a.title}」的进度？`, message: '下次将从第一集开始。', confirmText: '清除', danger: true });
  if (!ok) return;
  await api(`/api/audio/albums/${a.id}/progress`, { method: 'DELETE' });
  await load();
  if (openAlbum.value?.id === a.id) openAlbum.value = { ...openAlbum.value, progress: null };
}

// ---- podcasts ----
async function searchPodcasts() {
  const k = podQuery.value.trim();
  if (!k) return;
  podSearching.value = true;
  try {
    const r = await api<{ results: PodcastSearchResult[]; xyzError: string | null; appleError: string | null; xyzLoggedIn: boolean }>(
      `/api/podcasts/search?q=${encodeURIComponent(k)}`
    );
    podResults.value = r.results;
    podSearchNote.value = r.xyzError
      ? `小宇宙搜索失败：${r.xyzError}（只显示 Apple 的结果）`
      : r.appleError
        ? `Apple 搜索失败：${r.appleError}（只显示小宇宙的结果）`
        : r.xyzLoggedIn
          ? null
          : '只搜了 Apple 播客；登录下方小宇宙账号后会一起搜小宇宙';
    if (r.results.length === 0) emit('notify', '没有找到这档节目', true);
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    podSearching.value = false;
  }
}

const subscribeError = ref<string | null>(null);

async function subscribe(body: { feedUrl?: string; appleId?: string; title?: string }, key: string) {
  subscribing.value = key;
  subscribeError.value = null;
  try {
    const r = await api<{ podcast: PodcastSubscription }>('/api/podcasts', { method: 'POST', body: JSON.stringify(body) });
    const already = podcasts.value.some((p) => p.id === r.podcast.id);
    emit('notify', `${already ? '已在订阅中' : '已订阅'}：${r.podcast.title}（${r.podcast.episodeCount} 期）`);
    rssUrl.value = '';
    await load();
  } catch (e) {
    subscribeError.value = (e as Error).message;
    emit('notify', (e as Error).message, true);
  } finally {
    subscribing.value = null;
  }
}

async function subscribeSearchHit(r: PodcastSearchResult) {
  subscribing.value = r.key;
  subscribeError.value = null;
  try {
    const res = await api<{ podcast: PodcastSubscription }>('/api/podcasts/subscribe-hit', {
      method: 'POST',
      body: JSON.stringify({ xyzPid: r.xyzPid, feedUrl: r.feedUrl, appleId: r.appleId, title: r.title }),
    });
    r.subscribedId = res.podcast.id;
    emit('notify', `已订阅：${res.podcast.title}（${res.podcast.episodeCount} 期）`);
    await load();
  } catch (e) {
    subscribeError.value = (e as Error).message;
    emit('notify', (e as Error).message, true);
  } finally {
    subscribing.value = null;
  }
}

const SOURCE_BADGE: Record<string, { label: string; cls: string }> = {
  apple: { label: 'Apple', cls: 'border-slate-500/40 bg-slate-500/10 text-slate-300' },
  xiaoyuzhou: { label: '小宇宙', cls: 'border-orange-400/40 bg-orange-500/10 text-orange-300' },
};

async function refreshPodcast(id: string) {
  subscribing.value = `refresh:${id}`;
  try {
    await api(`/api/podcasts/${id}/refresh`, { method: 'POST' });
    await load();
    if (openAlbum.value?.id === id) await open(openAlbum.value);
    emit('notify', '已更新');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    subscribing.value = null;
  }
}

async function unsubscribe(a: AudioAlbum) {
  const ok = await confirmDialog({ title: `取消订阅「${a.title}」？`, confirmText: '取消订阅', danger: true });
  if (!ok) return;
  await api(`/api/podcasts/${a.id}`, { method: 'DELETE' });
  openAlbum.value = null;
  await load();
}

// ---- 小宇宙 account (ADR-011) ----
interface XyzAccount {
  loggedIn: boolean;
  expired: boolean;
  phone: string | null;
  nickname: string | null;
}
interface XyzPodcast {
  pid: string;
  title: string;
  author: string | null;
  imageUrl: string | null;
  episodeCount: number | null;
  subscribed?: boolean;
}
const xyzAccount = ref<XyzAccount | null>(null);
const xyzBusy = ref<string | null>(null);
const xyzError = ref<string | null>(null);
const xyzResults = ref<XyzPodcast[]>([]);
const xyzMode = ref<'search' | 'mine'>('mine');
const qr = ref<{ sessionId: string; svg: string; status: string; expiresAt: number } | null>(null);
let qrTimer: ReturnType<typeof setTimeout> | null = null;

async function loadXyz() {
  try {
    xyzAccount.value = (await api<{ account: XyzAccount }>('/api/xiaoyuzhou/account')).account;
  } catch {
    xyzAccount.value = null;
  }
}
onMounted(() => void loadXyz());
onBeforeUnmount(() => stopQr());

async function xyzCall<T>(key: string, fn: () => Promise<T>): Promise<T | null> {
  xyzBusy.value = key;
  xyzError.value = null;
  try {
    return await fn();
  } catch (e) {
    xyzError.value = (e as Error).message;
    if (/过期|未登录/.test(xyzError.value)) void loadXyz();
    return null;
  } finally {
    xyzBusy.value = null;
  }
}

function stopQr() {
  if (qrTimer) clearTimeout(qrTimer);
  qrTimer = null;
}

async function startQr() {
  stopQr();
  const r = await xyzCall('qr', () =>
    api<{ sessionId: string; qrSvg: string; expiresAt: number }>('/api/xiaoyuzhou/qr/start', { method: 'POST', body: '{}' })
  );
  if (!r) return;
  qr.value = { sessionId: r.sessionId, svg: r.qrSvg, status: 'WAITTING', expiresAt: r.expiresAt };
  pollQr();
}

function pollQr() {
  qrTimer = setTimeout(async () => {
    const cur = qr.value;
    if (!cur) return;
    try {
      const r = await api<{ status: string; account?: XyzAccount; apiOk?: boolean; apiError?: string | null }>('/api/xiaoyuzhou/qr/poll', {
        method: 'POST',
        body: JSON.stringify({ sessionId: cur.sessionId }),
      });
      if (qr.value?.sessionId !== cur.sessionId) return;
      qr.value = { ...cur, status: r.status };
      if (r.status === 'CONFIRMED' && r.account) {
        xyzAccount.value = r.account;
        qr.value = null;
        if (r.apiOk === false) xyzError.value = `已登录，但小宇宙接口暂不可用：${r.apiError ?? ''}`;
        else {
          emit('notify', `已登录小宇宙${r.account.nickname ? `：${r.account.nickname}` : ''}`);
          void xyzLoadMine();
        }
        return;
      }
      if (r.status === 'EXPIRED') return;
      pollQr();
    } catch (e) {
      xyzError.value = (e as Error).message;
      qr.value = null;
    }
  }, 1000);
}

const QR_STATUS: Record<string, string> = {
  WAITTING: '用小宇宙 App 扫一扫（我的 → 右上角扫码）',
  SCANNED: '已扫码，请在手机上点「确认登录」',
  EXPIRED: '二维码已过期',
};

async function xyzLogout() {
  const ok = await confirmDialog({ title: '退出小宇宙账号？', message: '已订阅的节目不受影响；之后小宇宙节目改回用 Apple 目录更新。', confirmText: '退出' });
  if (!ok) return;
  xyzAccount.value = (await api<{ account: XyzAccount }>('/api/xiaoyuzhou/logout', { method: 'POST' })).account;
  xyzResults.value = [];
}

async function xyzLoadMine() {
  xyzMode.value = 'mine';
  const r = await xyzCall('mine', () => api<{ results: XyzPodcast[] }>('/api/xiaoyuzhou/subscriptions'));
  if (r) xyzResults.value = r.results;
}

async function xyzSubscribe(p: XyzPodcast) {
  const r = await xyzCall(`sub:${p.pid}`, () =>
    api<{ podcast: PodcastSubscription }>('/api/xiaoyuzhou/subscribe', { method: 'POST', body: JSON.stringify({ pid: p.pid }) })
  );
  if (!r) return;
  p.subscribed = true;
  emit('notify', `已订阅：${r.podcast.title}（${r.podcast.episodeCount} 期）`);
  await load();
}

async function xyzImportAll() {
  const todo = xyzResults.value.filter((p) => !p.subscribed);
  if (!todo.length) return;
  const ok = await confirmDialog({ title: `导入 ${todo.length} 个小宇宙订阅？`, message: '会逐个拉取完整单集列表，可能需要一两分钟。', confirmText: '全部导入' });
  if (!ok) return;
  for (const p of todo) await xyzSubscribe(p);
}

const podcastOf = (id: string) => podcasts.value.find((p) => p.id === id);
const isCurrentEpisode = (e: AudioEpisode) =>
  webPlayer.album?.albumId === openAlbum.value?.id ? webPlayer.album?.index === e.index : openAlbum.value?.progress?.episodeIndex === e.index;
// refresh progress shown in the list when the browser player moves on / pauses
watch(
  () => [webPlayer.album?.index, webPlayer.playing],
  () => {
    if (webPlayer.album) setTimeout(() => void load(), 800);
  }
);
</script>

<template>
  <div class="space-y-4">
    <!-- Header -->
    <div class="card space-y-3 p-4">
      <div class="flex flex-col gap-2.5 md:flex-row md:items-center">
        <div class="input-icon-wrap min-w-0 flex-1">
          <Search />
          <input v-model="q" type="search" placeholder="书名、说书人、主播…" class="input py-2.5 pr-9" />
          <button v-if="q" type="button" class="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-slate-500 hover:text-slate-200" aria-label="清空" @click="q = ''">
            <X class="size-4" />
          </button>
        </div>
        <label class="flex items-center gap-1.5 text-xs text-slate-500">
          <Speaker class="size-3.5" /> 播放到
          <select v-model="targetDeviceId" class="select py-1 text-xs">
            <option :value="WEB_TARGET">🎧 {{ isNativeApp() ? '本机（Mac）' : '本机（浏览器）' }}</option>
            <option v-for="d in devices" :key="d.id" :value="d.id">{{ d.player.online ? '●' : '○' }} {{ d.name }}</option>
          </select>
        </label>
        <button class="btn btn-secondary" @click="showAddPodcast = !showAddPodcast">
          <Podcast /> 添加播客
        </button>
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap gap-1.5">
          <button
            v-for="c in CATS"
            :key="c.key"
            class="chip px-3 py-1 text-xs transition"
            :class="cat === c.key ? 'chip-brand text-white' : 'chip-muted hover:text-slate-200'"
            @click="cat = c.key"
          >
            {{ c.label }} <span class="opacity-60">{{ catCount(c.key) }}</span>
          </button>
        </div>
        <div class="flex items-center gap-3 text-[11px] text-slate-500">
          <span v-if="stats">{{ stats.albums }} 部 · {{ stats.episodes.toLocaleString() }} 集</span>
          <span>进度：{{ scope === 'home' ? '全家共享' : '每台音箱各自记录' }}</span>
          <label class="flex cursor-pointer items-center gap-1"><input v-model="showHidden" type="checkbox" class="accent-brand-500" /> 显示隐藏</label>
        </div>
      </div>

      <!-- Add podcast -->
      <div v-if="showAddPodcast" class="space-y-3 rounded-xl border border-purple-500/20 bg-purple-500/[0.04] p-3">
        <form class="flex gap-2" @submit.prevent="searchPodcasts">
          <input v-model="podQuery" class="input" placeholder="搜索节目名（Apple 播客 + 小宇宙），如：忽左忽右、随机波动" />
          <button class="btn btn-primary shrink-0" :disabled="podSearching || !podQuery.trim()">
            <LoaderCircle v-if="podSearching" class="animate-spin" /><Search v-else /> 搜索
          </button>
        </form>
        <p v-if="podSearchNote" class="text-[11px] text-amber-300/80">{{ podSearchNote }}</p>
        <div v-if="podResults.length" class="max-h-96 divide-y divide-white/[0.04] overflow-y-auto rounded-lg border border-white/[0.05]">
          <div v-for="r in podResults" :key="r.key" class="flex items-center gap-3 px-3 py-2">
            <CoverArt :src="r.artworkUrl ?? undefined" size="size-10" />
            <div class="min-w-0 flex-1 text-xs">
              <div class="flex items-center gap-1.5">
                <span class="truncate font-medium text-slate-100">{{ r.title }}</span>
                <span
                  v-for="src in r.sources"
                  :key="src"
                  class="shrink-0 rounded-full border px-1.5 py-px text-[10px]"
                  :class="SOURCE_BADGE[src].cls"
                >{{ SOURCE_BADGE[src].label }}</span>
              </div>
              <div class="truncate text-slate-500">
                {{ r.author || '—' }}{{ r.episodeCount ? ` · ${r.episodeCount} 期` : '' }}{{ r.genre ? ` · ${r.genre}` : '' }}
              </div>
            </div>
            <span v-if="r.subscribedId" class="chip chip-ok text-[11px]"><CircleCheck /> 已订阅</span>
            <button
              v-else
              class="btn btn-secondary btn-sm shrink-0"
              :disabled="subscribing !== null || (!r.feedUrl && !r.appleId && !(r.xyzPid && xyzAccount?.loggedIn))"
              :title="r.xyzPid && xyzAccount?.loggedIn ? '通过小宇宙获取完整单集' : r.feedUrl ?? ''"
              @click="subscribeSearchHit(r)"
            >
              <LoaderCircle v-if="subscribing === r.key" class="animate-spin" /><Plus v-else /> 订阅
            </button>
          </div>
        </div>
        <form class="flex gap-2" @submit.prevent="subscribe({ feedUrl: rssUrl }, 'rss')">
          <input v-model="rssUrl" class="input font-mono text-xs" placeholder="或直接粘贴 RSS 地址 / Apple 播客链接 / 小宇宙节目链接" spellcheck="false" />
          <button class="btn btn-secondary shrink-0" :disabled="!rssUrl.trim() || subscribing !== null">
            <LoaderCircle v-if="subscribing === 'rss'" class="animate-spin" /><Plus v-else /> 订阅
          </button>
        </form>
        <!-- 小宇宙 account (ADR-011) -->
        <div class="space-y-2.5 rounded-xl border border-white/[0.06] bg-slate-950/40 p-3">
          <div class="flex items-center justify-between gap-2">
            <div class="text-xs text-slate-200">
              小宇宙账号
              <span v-if="xyzAccount?.loggedIn" class="ml-1 text-emerald-300">已登录 {{ xyzAccount.nickname || '' }} {{ xyzAccount.phone || '' }}</span>
              <span v-else-if="xyzAccount?.expired" class="ml-1 text-amber-300">登录已过期，请重新登录</span>
              <span v-else class="ml-1 text-slate-500">未登录 · 登录后可完整获取小宇宙节目、导入你的订阅</span>
            </div>
            <button v-if="xyzAccount?.loggedIn" class="btn btn-ghost btn-sm" @click="xyzLogout">退出</button>
          </div>

          <div v-if="!xyzAccount?.loggedIn" class="space-y-2">
            <button v-if="!qr" class="btn btn-primary btn-sm" :disabled="xyzBusy !== null" @click="startQr">
              <LoaderCircle v-if="xyzBusy === 'qr'" class="animate-spin" /> 扫码登录
            </button>
            <div v-else class="flex items-center gap-4">
              <div class="relative rounded-lg bg-white p-2" :class="qr.status === 'EXPIRED' ? 'opacity-30' : ''">
                <!-- eslint-disable-next-line vue/no-v-html -- SVG generated server-side from the 小宇宙 QR URL -->
                <div class="size-40 [&>svg]:size-full" v-html="qr.svg" />
                <div v-if="qr.status === 'SCANNED'" class="absolute inset-0 flex items-center justify-center rounded-lg bg-white/85 text-xs font-medium text-slate-800">
                  <CircleCheck class="mr-1 size-4 text-emerald-600" /> 已扫码
                </div>
              </div>
              <div class="space-y-2 text-xs">
                <p class="text-slate-200">{{ QR_STATUS[qr.status] ?? qr.status }}</p>
                <div class="flex gap-2">
                  <button v-if="qr.status === 'EXPIRED'" class="btn btn-secondary btn-sm" @click="qr = null">重新获取</button>
                  <button class="btn btn-ghost btn-sm" @click="stopQr(); qr = null">取消</button>
                </div>
              </div>
            </div>
          </div>

          <template v-else>
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-[11px] text-slate-500">上方搜索会同时搜小宇宙</span>
              <button class="btn btn-secondary btn-sm" :disabled="xyzBusy !== null" @click="xyzLoadMine">
                <LoaderCircle v-if="xyzBusy === 'mine'" class="animate-spin" /> 我的小宇宙订阅
              </button>
            </div>
            <div v-if="xyzResults.length" class="max-h-72 divide-y divide-white/[0.04] overflow-y-auto rounded-lg border border-white/[0.05]">
              <div v-if="xyzMode === 'mine'" class="flex items-center justify-between px-3 py-1.5 text-[11px] text-slate-500">
                <span>共 {{ xyzResults.length }} 个，未导入 {{ xyzResults.filter((p) => !p.subscribed).length }} 个</span>
                <button class="btn btn-ghost btn-sm" :disabled="xyzBusy !== null || !xyzResults.some((p) => !p.subscribed)" @click="xyzImportAll">全部导入</button>
              </div>
              <div v-for="p in xyzResults" :key="p.pid" class="flex items-center gap-3 px-3 py-2">
                <CoverArt :src="p.imageUrl ?? undefined" size="size-9" />
                <div class="min-w-0 flex-1 text-xs">
                  <div class="truncate font-medium text-slate-100">{{ p.title }}</div>
                  <div class="truncate text-slate-500">{{ p.author || '—' }}{{ p.episodeCount ? ` · ${p.episodeCount} 期` : '' }}</div>
                </div>
                <span v-if="p.subscribed" class="chip chip-ok text-[11px]"><CircleCheck /> 已订阅</span>
                <button v-else class="btn btn-secondary btn-sm shrink-0" :disabled="xyzBusy !== null" @click="xyzSubscribe(p)">
                  <LoaderCircle v-if="xyzBusy === `sub:${p.pid}`" class="animate-spin" /><Plus v-else /> 订阅
                </button>
              </div>
            </div>
          </template>
          <p v-if="xyzError" class="rounded-lg bg-rose-500/10 px-3 py-2 text-xs text-rose-300">{{ xyzError }}</p>
          <p class="text-[11px] leading-relaxed text-slate-500">
            使用小宇宙 App 的非公开接口（参考 xiaoyuzhou-desktop），接口可能随 App 升级失效，账号存在被限制的风险。扫码登录不经过短信；登录凭证加密保存在服务器。
          </p>
        </div>

        <p v-if="subscribeError" class="rounded-lg bg-rose-500/10 px-3 py-2 text-xs text-rose-300">{{ subscribeError }}</p>
        <p class="text-[11px] text-slate-500">小宇宙托管的 RSS 不允许服务器抓取：会先找同名节目的其他公开 RSS，没有就用 Apple 播客目录里的单集（最多最近 200 期）。</p>
      </div>
    </div>

    <!-- Album detail -->
    <div v-if="openAlbum" class="card overflow-hidden">
      <div class="flex flex-col gap-4 border-b border-white/[0.05] p-4 sm:flex-row sm:items-start">
        <button class="btn-icon -ml-1 self-start" aria-label="返回" @click="openAlbum = null"><ChevronLeft /></button>
        <CoverArt :src="openAlbum.picUrl ?? undefined" size="size-24" rounded="rounded-xl" />
        <div class="min-w-0 flex-1 space-y-1.5">
          <div class="flex flex-wrap items-center gap-2">
            <h2 class="text-lg font-semibold text-white">{{ openAlbum.title }}</h2>
            <span class="chip chip-muted text-[11px]">{{ AUDIO_CATEGORY_LABELS[openAlbum.category] }}</span>
            <span v-if="openAlbum.hidden" class="chip chip-warn text-[11px]"><EyeOff /> 已隐藏</span>
          </div>
          <p class="text-xs text-slate-400">
            {{ [openAlbum.author, openAlbum.reader].filter(Boolean).join(' · ') || '—' }} · {{ openAlbum.episodeCount }} 集
            <template v-if="openAlbum.totalSec"> · 约 {{ formatHours(openAlbum.totalSec) }}</template>
          </p>
          <p v-if="openAlbum.progress" class="text-xs text-amber-300">上次听到：{{ progressText(openAlbum) }} · {{ formatAgo(openAlbum.progress.updatedAt) }}</p>
          <div class="flex flex-wrap items-center gap-2 pt-1">
            <button class="btn btn-primary" :disabled="playing !== null" @click="playAlbum(openAlbum)">
              <LoaderCircle v-if="playing === `${openAlbum.id}:resume`" class="animate-spin" /><Play v-else />
              {{ openAlbum.progress && !(openAlbum.progress.completed && openAlbum.progress.episodeIndex >= openAlbum.episodeCount - 1) ? '继续播放' : '从头播放' }}
            </button>
            <button v-if="openAlbum.progress" class="btn btn-ghost btn-sm" @click="resetProgress(openAlbum)"><RotateCcw /> 清除进度</button>
            <template v-if="openAlbum.source === 'local'">
              <select
                class="select py-1 text-xs"
                :value="openAlbum.category"
                @change="patchAlbum(openAlbum, { category: ($event.target as HTMLSelectElement).value as AudioCategory })"
              >
                <option v-for="(label, key) in AUDIO_CATEGORY_LABELS" v-show="key !== 'podcast'" :key="key" :value="key">{{ label }}</option>
              </select>
              <select
                class="select py-1 text-xs"
                :value="openAlbum.kind"
                title="连载：按集号顺序续播；合集：按文件名排序"
                @change="patchAlbum(openAlbum, { kind: ($event.target as HTMLSelectElement).value as 'serial' | 'collection' })"
              >
                <option value="serial">连载（按集号）</option>
                <option value="collection">合集（按文件名）</option>
              </select>
              <button class="btn btn-ghost btn-sm" @click="patchAlbum(openAlbum, { hidden: !openAlbum.hidden })">
                <EyeOff /> {{ openAlbum.hidden ? '取消隐藏' : '隐藏' }}
              </button>
            </template>
            <template v-else>
              <button class="btn btn-ghost btn-sm" :disabled="subscribing !== null" @click="refreshPodcast(openAlbum.id)">
                <LoaderCircle v-if="subscribing === `refresh:${openAlbum.id}`" class="animate-spin" /><RefreshCw v-else /> 更新
              </button>
              <button class="btn btn-ghost btn-sm text-rose-300" @click="unsubscribe(openAlbum)"><Trash /> 取消订阅</button>
              <span v-if="podcastOf(openAlbum.id)?.lastError" class="text-[11px] text-amber-300">{{ podcastOf(openAlbum.id)?.lastError }}</span>
            </template>
          </div>
        </div>
      </div>
      <div class="flex items-center gap-2 border-b border-white/[0.05] px-4 py-2">
        <input v-model="epFilter" class="input max-w-xs py-1 text-xs" placeholder="筛选单集 / 输入集号" />
        <span class="text-[11px] text-slate-500">双击播放该集</span>
      </div>
      <div v-if="loadingEpisodes" class="space-y-2 p-4"><div v-for="i in 6" :key="i" class="skeleton h-8" /></div>
      <ol v-else class="max-h-[60vh] divide-y divide-white/[0.03] overflow-y-auto text-sm">
        <li
          v-for="e in shownEpisodes"
          :key="e.id"
          class="group flex cursor-pointer items-center gap-3 px-4 py-2 hover:bg-white/[0.03]"
          :class="isCurrentEpisode(e) ? 'bg-amber-500/[0.06]' : ''"
          @dblclick="playAlbum(openAlbum!, e.index)"
        >
          <span class="w-12 shrink-0 text-right font-mono text-[11px] tabular-nums text-slate-500">{{ e.num ?? e.index + 1 }}</span>
          <span class="min-w-0 flex-1 truncate" :class="isCurrentEpisode(e) ? 'text-amber-200' : 'text-slate-200'">{{ e.title }}</span>
          <span v-if="e.pubTs" class="hidden shrink-0 text-[11px] text-slate-500 sm:inline">{{ new Date(e.pubTs).toLocaleDateString('zh-CN') }}</span>
          <span class="w-14 shrink-0 text-right font-mono text-[11px] tabular-nums text-slate-500">{{ e.durationSec ? formatMs(e.durationSec * 1000) : '' }}</span>
          <button class="btn-icon shrink-0 opacity-60 group-hover:opacity-100" :aria-label="`播放 ${e.title}`" :disabled="playing !== null" @click.stop="playAlbum(openAlbum!, e.index)">
            <LoaderCircle v-if="playing === `${openAlbum!.id}:${e.index}`" class="animate-spin" /><Play v-else />
          </button>
        </li>
      </ol>
    </div>

    <!-- Album grid -->
    <template v-else>
      <div v-if="!albums" class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <div v-for="i in 6" :key="i" class="skeleton h-24 rounded-2xl" />
      </div>
      <div v-else-if="filtered.length === 0" class="card empty-state">
        <BookHeadphones class="size-8 text-slate-600" />
        <p class="text-sm text-slate-400">{{ cat === 'recent' ? '还没有在听的内容' : '没有找到' }}</p>
        <p class="text-xs text-slate-500">对小爱说「播放单田芳的三侠剑」「继续听三侠剑」，或在上方添加播客。</p>
      </div>
      <div v-else class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <div
          v-for="a in filtered"
          :key="a.id"
          class="card group flex cursor-pointer items-center gap-3 p-3 transition hover:border-white/10"
          :class="a.hidden ? 'opacity-50' : ''"
          @click="open(a)"
        >
          <CoverArt :src="a.picUrl ?? undefined" size="size-16" rounded="rounded-xl" />
          <div class="min-w-0 flex-1 space-y-1">
            <div class="truncate font-medium text-white" :title="a.title">{{ a.title }}</div>
            <div class="truncate text-[11px] text-slate-500">
              {{ AUDIO_CATEGORY_LABELS[a.category] }} · {{ [a.author, a.reader].filter(Boolean).join(' · ') || '—' }} · {{ a.episodeCount }} 集
            </div>
            <template v-if="a.progress">
              <div class="h-1 overflow-hidden rounded-full bg-slate-800">
                <div class="h-full rounded-full bg-amber-400/80" :style="{ width: `${Math.max(2, progressPct(a))}%` }" />
              </div>
              <div class="truncate text-[11px] text-amber-300/90">{{ progressText(a) }}</div>
            </template>
          </div>
          <button
            class="btn-icon shrink-0 text-brand-300 opacity-70 group-hover:opacity-100"
            :aria-label="`播放 ${a.title}`"
            :disabled="playing !== null"
            @click.stop="playAlbum(a)"
          >
            <LoaderCircle v-if="playing === `${a.id}:resume`" class="animate-spin" /><Play v-else />
          </button>
        </div>
      </div>
    </template>
  </div>
</template>
