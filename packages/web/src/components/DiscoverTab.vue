<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { ChevronLeft, Compass, Headphones, HeartPlus, ListMusic, ListPlus, LoaderCircle, Play, Speaker, Trophy } from '@lucide/vue';
import type { DeviceWithPlayer, TrackCandidate } from '@xiaoagent/shared';
import { api, formatMs } from '../api';
import { loadPref, savePref } from '../ui';
import { appendTracksInBrowser, isNativeApp, playTracksInBrowser, WEB_TARGET } from '../webPlayer';
import CoverArt from './ui/CoverArt.vue';

type Platform = 'wy' | 'tx';
interface ChartInfo { id: string; name: string; group: string; picUrl: string | null; updated: string | null }
interface PlaylistTag { id: string; name: string; group: string }
interface PlaylistInfo { id: string; name: string; picUrl: string | null; playCount: number | null; trackCount: number | null; author: string | null }
interface Detail { id: string; name: string; picUrl: string | null; description: string | null; author: string | null; tracks: TrackCandidate[] }

const props = defineProps<{ devices: DeviceWithPlayer[] }>();
const emit = defineEmits<{ notify: [msg: string, isError?: boolean]; refresh: [] }>();

const PLATFORMS: Array<{ key: Platform; label: string }> = [
  { key: 'wy', label: '网易云音乐' },
  { key: 'tx', label: 'QQ音乐' },
];

const platform = ref<Platform>(loadPref<Platform>('discover.platform', 'wy'));
const mode = ref<'charts' | 'playlists'>(loadPref<'charts' | 'playlists'>('discover.mode', 'charts'));
const targetDeviceId = ref(loadPref<string>('discover.device', '') || (isNativeApp() ? WEB_TARGET : ''));

const charts = ref<ChartInfo[] | null>(null);
const tags = ref<PlaylistTag[] | null>(null);
const tag = ref<string>('');
const playlists = ref<PlaylistInfo[]>([]);
const plPage = ref(1);
const plTotal = ref(0);
const loading = ref(false);
const loadingMore = ref(false);
const error = ref<string | null>(null);

const detail = ref<Detail | null>(null);
const detailKind = ref<'chart' | 'playlist'>('chart');
const loadingDetail = ref<string | null>(null);
const busy = ref<string | null>(null);

watch(platform, (v) => savePref('discover.platform', v));
watch(mode, (v) => savePref('discover.mode', v));
watch(targetDeviceId, (v) => savePref('discover.device', v));
watch(
  () => props.devices,
  (list) => {
    if (targetDeviceId.value === WEB_TARGET) return;
    if (list.length === 0) {
      targetDeviceId.value = WEB_TARGET;
      return;
    }
    if (!list.some((d) => d.id === targetDeviceId.value)) targetDeviceId.value = (list.find((d) => d.player.online) ?? list[0]).id;
  },
  { immediate: true }
);

async function loadCharts() {
  charts.value = null;
  error.value = null;
  try {
    charts.value = (await api<{ charts: ChartInfo[] }>(`/api/discover/${platform.value}/charts`)).charts;
  } catch (e) {
    error.value = (e as Error).message;
    charts.value = [];
  }
}

async function loadTags() {
  tags.value = null;
  error.value = null;
  try {
    tags.value = (await api<{ tags: PlaylistTag[] }>(`/api/discover/${platform.value}/tags`)).tags;
    suppressTagWatch = true; // refresh() loads the first page itself
    tag.value = tags.value[0]?.id ?? '';
  } catch (e) {
    error.value = (e as Error).message;
    tags.value = [];
  }
}

let plSeq = 0;
let suppressTagWatch = false;

async function loadPlaylists(append = false) {
  const seq = ++plSeq;
  if (!append) {
    plPage.value = 1;
    playlists.value = [];
    loading.value = true;
  } else loadingMore.value = true;
  error.value = null;
  try {
    const r = await api<{ list: PlaylistInfo[]; total: number }>(
      `/api/discover/${platform.value}/playlists?tag=${encodeURIComponent(tag.value)}&page=${plPage.value}`
    );
    if (seq !== plSeq) return; // a newer request (other tag / platform) won
    playlists.value = append ? [...playlists.value, ...r.list] : r.list;
    plTotal.value = r.total;
  } catch (e) {
    if (seq === plSeq) error.value = (e as Error).message;
  } finally {
    if (seq === plSeq) {
      loading.value = false;
      loadingMore.value = false;
    }
  }
}

async function refresh() {
  detail.value = null;
  if (mode.value === 'charts') await loadCharts();
  else {
    await loadTags();
    await loadPlaylists();
  }
}
onMounted(() => void refresh());
watch([platform, mode], () => void refresh());
watch(tag, (v, old) => {
  if (suppressTagWatch) {
    suppressTagWatch = false;
    return;
  }
  if (v !== old && mode.value === 'playlists' && tags.value) void loadPlaylists();
});

const chartGroups = computed(() => {
  const m = new Map<string, ChartInfo[]>();
  for (const c of charts.value ?? []) (m.get(c.group) ?? m.set(c.group, []).get(c.group)!).push(c);
  return [...m.entries()];
});
const tagGroups = computed(() => {
  const m = new Map<string, PlaylistTag[]>();
  for (const t of tags.value ?? []) (m.get(t.group) ?? m.set(t.group, []).get(t.group)!).push(t);
  return [...m.entries()];
});
const canLoadMore = computed(() => playlists.value.length < plTotal.value && playlists.value.length < 1500);

async function openDetail(kind: 'chart' | 'playlist', id: string) {
  loadingDetail.value = id;
  try {
    const path = kind === 'chart' ? 'charts' : 'playlists';
    detail.value = (await api<{ detail: Detail }>(`/api/discover/${platform.value}/${path}/${id}`)).detail;
    detailKind.value = kind;
    window.scrollTo({ top: 0 });
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    loadingDetail.value = null;
  }
}

const targetName = computed(() =>
  targetDeviceId.value === WEB_TARGET ? '本机' : props.devices.find((d) => d.id === targetDeviceId.value)?.name ?? '音箱'
);

function requireTarget(): boolean {
  if (targetDeviceId.value === WEB_TARGET) return true;
  const d = props.devices.find((x) => x.id === targetDeviceId.value);
  if (!d) {
    emit('notify', '请先选择播放到哪里', true);
    return false;
  }
  if (!d.player.online) {
    emit('notify', `音箱「${d.name}」当前离线`, true);
    return false;
  }
  return true;
}

async function playList(tracks: TrackCandidate[], start = 0, key = 'all') {
  if (!tracks.length || !requireTarget()) return;
  busy.value = key;
  try {
    if (targetDeviceId.value === WEB_TARGET) await playTracksInBrowser(tracks, start);
    else
      await api(`/api/devices/${targetDeviceId.value}/play`, {
        method: 'POST',
        body: JSON.stringify({ tracks, startIndex: start }),
      });
    emit('notify', `「${targetName.value}」开始播放：${tracks[start]?.title ?? ''}${tracks.length > 1 ? `（共 ${tracks.length} 首）` : ''}`);
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    busy.value = null;
  }
}

async function appendOne(t: TrackCandidate) {
  if (!requireTarget()) return;
  try {
    if (targetDeviceId.value === WEB_TARGET) await appendTracksInBrowser([t]);
    else await api(`/api/devices/${targetDeviceId.value}/queue`, { method: 'POST', body: JSON.stringify({ op: 'append', tracks: [t] }) });
    emit('notify', `已加入「${targetName.value}」队列：${t.title}`);
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function saveAsPlaylist() {
  const d = detail.value;
  if (!d) return;
  busy.value = 'save';
  try {
    const { playlist } = await api<{ playlist: { id: string } }>('/api/playlists', { method: 'POST', body: JSON.stringify({ name: d.name }) });
    for (const t of d.tracks) {
      await api(`/api/playlists/${playlist.id}/tracks`, { method: 'POST', body: JSON.stringify({ track: t }) });
    }
    emit('notify', `已收藏为歌单「${d.name}」（${d.tracks.length} 首），可在「歌单」里播放或对小爱说「播放歌单${d.name}」`);
    emit('refresh');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    busy.value = null;
  }
}

const fmtCount = (n: number | null) => (n == null ? '' : n >= 1e8 ? `${(n / 1e8).toFixed(1)}亿` : n >= 1e4 ? `${Math.round(n / 1e4)}万` : String(n));
</script>

<template>
  <div class="space-y-4">
    <!-- Toolbar -->
    <div class="card flex flex-wrap items-center gap-3 p-3">
      <div class="flex rounded-lg border border-white/[0.06] bg-slate-950/40 p-0.5">
        <button
          v-for="p in PLATFORMS"
          :key="p.key"
          class="rounded-md px-3 py-1 text-xs transition"
          :class="platform === p.key ? 'bg-white/[0.08] text-white' : 'text-slate-400 hover:text-slate-200'"
          @click="platform = p.key"
        >{{ p.label }}</button>
      </div>
      <div class="flex rounded-lg border border-white/[0.06] bg-slate-950/40 p-0.5">
        <button
          class="inline-flex items-center gap-1 rounded-md px-3 py-1 text-xs transition"
          :class="mode === 'charts' ? 'bg-white/[0.08] text-white' : 'text-slate-400 hover:text-slate-200'"
          @click="mode = 'charts'"
        ><Trophy class="size-3.5" /> 排行榜</button>
        <button
          class="inline-flex items-center gap-1 rounded-md px-3 py-1 text-xs transition"
          :class="mode === 'playlists' ? 'bg-white/[0.08] text-white' : 'text-slate-400 hover:text-slate-200'"
          @click="mode = 'playlists'"
        ><ListMusic class="size-3.5" /> 歌单广场</button>
      </div>
      <label class="ml-auto flex items-center gap-1.5 text-xs text-slate-500">
        <Speaker class="size-3.5" /> 播放到
        <select v-model="targetDeviceId" class="select py-1 text-xs">
          <option :value="WEB_TARGET">🎧 {{ isNativeApp() ? '本机（Mac）' : '本机（浏览器）' }}</option>
          <option v-for="d in devices" :key="d.id" :value="d.id">{{ d.player.online ? '●' : '○' }} {{ d.name }}</option>
        </select>
      </label>
    </div>

    <p v-if="error" class="rounded-lg bg-rose-500/10 px-3 py-2 text-xs text-rose-300">{{ error }}</p>

    <!-- Detail -->
    <div v-if="detail" class="card overflow-hidden">
      <div class="flex flex-col gap-4 border-b border-white/[0.05] p-4 sm:flex-row sm:items-start">
        <button class="btn-icon -ml-1 self-start" aria-label="返回" @click="detail = null"><ChevronLeft /></button>
        <CoverArt :src="detail.picUrl ?? undefined" size="size-28" rounded="rounded-xl" />
        <div class="min-w-0 flex-1 space-y-1.5">
          <h2 class="text-lg font-semibold text-white">{{ detail.name }}</h2>
          <p class="text-xs text-slate-400">
            {{ PLATFORMS.find((p) => p.key === platform)?.label }} · {{ detailKind === 'chart' ? '排行榜' : '歌单' }}
            {{ detail.author ? `· ${detail.author}` : '' }} · {{ detail.tracks.length }} 首
          </p>
          <p v-if="detail.description" class="line-clamp-2 text-xs text-slate-500">{{ detail.description }}</p>
          <div class="flex flex-wrap gap-2 pt-1">
            <button class="btn btn-primary" :disabled="busy !== null || !detail.tracks.length" @click="playList(detail.tracks)">
              <LoaderCircle v-if="busy === 'all'" class="animate-spin" /><Play v-else /> 全部播放到{{ targetName }}
            </button>
            <button class="btn btn-ghost btn-sm" :disabled="busy !== null || !detail.tracks.length" @click="saveAsPlaylist">
              <LoaderCircle v-if="busy === 'save'" class="animate-spin" /><HeartPlus v-else /> 收藏为我的歌单
            </button>
          </div>
        </div>
      </div>
      <ol class="divide-y divide-white/[0.03] text-sm">
        <li
          v-for="(t, i) in detail.tracks"
          :key="`${t.platform}-${t.id}`"
          class="group flex cursor-pointer items-center gap-3 px-4 py-1.5 hover:bg-white/[0.03]"
          @dblclick="playList(detail.tracks, i, `t${i}`)"
        >
          <span class="w-8 shrink-0 text-right font-mono text-[11px] tabular-nums" :class="i < 3 && detailKind === 'chart' ? 'text-amber-300' : 'text-slate-500'">{{ i + 1 }}</span>
          <CoverArt :src="t.picUrl" size="size-8" />
          <div class="min-w-0 flex-1">
            <div class="truncate text-slate-100">{{ t.title }}</div>
            <div class="truncate text-[11px] text-slate-500">{{ t.artist }}{{ t.album ? ` · ${t.album}` : '' }}</div>
          </div>
          <span class="hidden w-12 shrink-0 text-right font-mono text-[11px] tabular-nums text-slate-500 sm:inline">{{ t.durationSec ? formatMs(t.durationSec * 1000) : '' }}</span>
          <button class="btn-icon size-7 opacity-0 group-hover:opacity-100" :aria-label="`加入队列 ${t.title}`" data-tip="加入队列" @click.stop="appendOne(t)"><ListPlus class="size-4" /></button>
          <button class="btn-icon size-7 text-brand-300" :aria-label="`播放 ${t.title}`" :disabled="busy !== null" @click.stop="playList(detail.tracks, i, `t${i}`)">
            <LoaderCircle v-if="busy === `t${i}`" class="size-4 animate-spin" /><Play v-else class="size-4" />
          </button>
        </li>
      </ol>
      <p class="px-4 py-3 text-[11px] text-slate-500">双击一首从这里开始播放；播放地址由你导入的音源逐首解析。</p>
    </div>

    <!-- Charts -->
    <template v-else-if="mode === 'charts'">
      <div v-if="!charts" class="grid grid-cols-3 gap-3 sm:grid-cols-4 lg:grid-cols-6 xl:grid-cols-7"><div v-for="i in 10" :key="i" class="skeleton h-40 rounded-2xl" /></div>
      <section v-for="[group, list] in chartGroups" :key="group" class="space-y-2">
        <h3 class="text-xs font-medium text-slate-400">{{ group }}</h3>
        <div class="grid grid-cols-3 gap-3 sm:grid-cols-4 lg:grid-cols-6 xl:grid-cols-7">
          <button
            v-for="c in list"
            :key="c.id"
            class="card group space-y-2 p-2.5 text-left transition hover:border-white/10"
            :disabled="loadingDetail !== null"
            @click="openDetail('chart', c.id)"
          >
            <div class="relative">
              <CoverArt :src="c.picUrl ?? undefined" size="aspect-square w-full" rounded="rounded-xl" />
              <div v-if="loadingDetail === c.id" class="absolute inset-0 flex items-center justify-center rounded-xl bg-slate-950/60"><LoaderCircle class="size-6 animate-spin text-white" /></div>
            </div>
            <div class="truncate text-sm text-slate-100">{{ c.name }}</div>
            <div class="truncate text-[11px] text-slate-500">{{ c.updated || '&nbsp;' }}</div>
          </button>
        </div>
      </section>
    </template>

    <!-- Playlist square -->
    <template v-else>
      <div v-if="tags" class="card space-y-2 p-3">
        <div v-for="[group, list] in tagGroups" :key="group" class="flex flex-wrap items-baseline gap-1.5">
          <span class="w-10 shrink-0 text-[11px] text-slate-500">{{ group }}</span>
          <button
            v-for="t in list"
            :key="t.id"
            class="chip px-2.5 py-0.5 text-[11px] transition"
            :class="tag === t.id ? 'chip-brand text-white' : 'chip-muted hover:text-slate-200'"
            @click="tag = t.id"
          >{{ t.name }}</button>
        </div>
      </div>
      <div v-if="loading" class="grid grid-cols-3 gap-3 sm:grid-cols-4 lg:grid-cols-6 xl:grid-cols-7"><div v-for="i in 10" :key="i" class="skeleton h-48 rounded-2xl" /></div>
      <div v-else-if="!playlists.length && !error" class="card empty-state"><Compass class="size-8 text-slate-600" /><p class="text-sm text-slate-400">这个分类下没有歌单</p></div>
      <div v-else class="grid grid-cols-3 gap-3 sm:grid-cols-4 lg:grid-cols-6 xl:grid-cols-7">
        <button
          v-for="p in playlists"
          :key="p.id"
          class="card group space-y-2 p-2.5 text-left transition hover:border-white/10"
          :disabled="loadingDetail !== null"
          @click="openDetail('playlist', p.id)"
        >
          <div class="relative">
            <CoverArt :src="p.picUrl ?? undefined" size="aspect-square w-full" rounded="rounded-xl" />
            <span v-if="p.playCount" class="absolute right-1.5 top-1.5 rounded-full bg-black/55 px-1.5 py-px text-[10px] text-white"><Headphones class="inline size-2.5" /> {{ fmtCount(p.playCount) }}</span>
            <div v-if="loadingDetail === p.id" class="absolute inset-0 flex items-center justify-center rounded-xl bg-slate-950/60"><LoaderCircle class="size-6 animate-spin text-white" /></div>
          </div>
          <div class="line-clamp-2 text-sm leading-snug text-slate-100">{{ p.name }}</div>
          <div class="truncate text-[11px] text-slate-500">{{ p.trackCount ? `${p.trackCount} 首` : '' }}{{ p.author ? ` · ${p.author}` : '' }}</div>
        </button>
      </div>
      <div v-if="canLoadMore && !loading" class="flex justify-center">
        <button class="btn btn-secondary" :disabled="loadingMore" @click="plPage++; loadPlaylists(true)">
          <LoaderCircle v-if="loadingMore" class="animate-spin" /> 加载更多
        </button>
      </div>
    </template>
  </div>
</template>
