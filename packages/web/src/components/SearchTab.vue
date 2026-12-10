<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import {
  Check,
  Clock,
  Disc3,
  HeartPlus,
  ListMusic,
  ListPlus,
  LoaderCircle,
  Play,
  Search,
  SearchX,
  Speaker,
  Timer,
  X,
} from '@lucide/vue';
import type { DeviceWithPlayer, PlaylistSummary, TrackCandidate } from '@xiaoagent/shared';
import { api, formatMs, platformStyle, qualityBadge } from '../api';
import { loadPref, savePref } from '../ui';
import CoverArt from './ui/CoverArt.vue';
import { appendTracksInBrowser, playTracksInBrowser, WEB_TARGET, isNativeApp } from '../webPlayer';
import PlatformBadge from './ui/PlatformBadge.vue';

const props = defineProps<{
  devices: DeviceWithPlayer[];
  playlists: PlaylistSummary[];
  focusNonce?: number;
}>();

const emit = defineEmits<{
  notify: [msg: string, isError?: boolean];
  refresh: [];
}>();

const HISTORY_MAX = 10;

const searchInput = ref<HTMLInputElement | null>(null);
const query = ref('');
const lastQuery = ref('');
const targetDeviceId = ref(loadPref<string>('search.device', '') || (isNativeApp() ? WEB_TARGET : ''));
const targetPlaylistId = ref(loadPref<string>('search.playlist', 'favorites'));
const searching = ref(false);
const searchLatencyMs = ref<number | null>(null);
const selectedPlatform = ref<string>('all');
const playingKey = ref<string | null>(null);
const doneKeys = ref<Record<string, 'queue' | 'playlist' | undefined>>({});
const results = ref<Array<{ track: TrackCandidate; score: number }>>([]);
const history = ref<string[]>(loadPref<string[]>('search.history', []));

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
watch(
  () => props.playlists,
  (list) => {
    if (list.length > 0 && !list.some((p) => p.id === targetPlaylistId.value)) {
      targetPlaylistId.value = list[0].id;
    }
  },
  { immediate: true }
);
watch(targetDeviceId, (v) => savePref('search.device', v));
watch(targetPlaylistId, (v) => savePref('search.playlist', v));
watch(
  () => props.focusNonce,
  async () => {
    await nextTick();
    searchInput.value?.focus();
    searchInput.value?.select();
  }
);
onMounted(() => searchInput.value?.focus());

const targetDevice = computed(() => props.devices.find((d) => d.id === targetDeviceId.value));
const targetPlaylistName = computed(
  () => props.playlists.find((p) => p.id === targetPlaylistId.value)?.name ?? '歌单'
);

const platformCounts = computed(() => {
  const counts = new Map<string, number>();
  for (const r of results.value) {
    counts.set(r.track.platform, (counts.get(r.track.platform) ?? 0) + 1);
  }
  return Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
});

const filteredResults = computed(() => {
  if (selectedPlatform.value === 'all') return results.value;
  return results.value.filter((r) => r.track.platform === selectedPlatform.value);
});

function trackKey(t: TrackCandidate): string {
  return `${t.platform}-${t.id}`;
}

function pushHistory(q: string) {
  history.value = [q, ...history.value.filter((h) => h !== q)].slice(0, HISTORY_MAX);
  savePref('search.history', history.value);
}

function removeHistory(q: string) {
  history.value = history.value.filter((h) => h !== q);
  savePref('search.history', history.value);
}

function clearHistory() {
  history.value = [];
  savePref('search.history', []);
}

async function doSearch(q = query.value.trim()) {
  if (!q) return;
  query.value = q;
  searching.value = true;
  selectedPlatform.value = 'all';
  const t0 = performance.now();
  try {
    const res = await api<{ results: Array<{ track: TrackCandidate; score: number }> }>(
      `/api/search?q=${encodeURIComponent(q)}`
    );
    results.value = res.results;
    lastQuery.value = q;
    searchLatencyMs.value = Math.round(performance.now() - t0);
    pushHistory(q);
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    searching.value = false;
  }
}

function clearQuery() {
  query.value = '';
  searchInput.value?.focus();
}

function requireDevice(): boolean {
  if (targetDeviceId.value === WEB_TARGET) return true;
  if (!targetDeviceId.value) {
    emit('notify', '请先在「设备与语音」中添加音箱', true);
    return false;
  }
  if (targetDevice.value && !targetDevice.value.player.online) {
    emit('notify', `音箱「${targetDevice.value.name}」当前离线`, true);
    return false;
  }
  return true;
}

function flashDone(key: string, kind: 'queue' | 'playlist') {
  doneKeys.value[key] = kind;
  setTimeout(() => {
    if (doneKeys.value[key] === kind) doneKeys.value[key] = undefined;
  }, 1800);
}

async function playTrack(track: TrackCandidate) {
  if (!requireDevice()) return;
  const key = trackKey(track);
  playingKey.value = key;
  if (targetDeviceId.value === WEB_TARGET) {
    try {
      await playTracksInBrowser([track]);
    } catch (e) {
      emit('notify', (e as Error).message, true);
    } finally {
      if (playingKey.value === key) playingKey.value = null;
    }
    return;
  }
  try {
    await api(`/api/devices/${targetDeviceId.value}/play`, {
      method: 'POST',
      body: JSON.stringify({ track }),
    });
    emit('notify', `「${targetDevice.value?.name ?? '音箱'}」开始播放：${track.title} - ${track.artist}`);
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    if (playingKey.value === key) playingKey.value = null;
  }
}

async function appendTrack(track: TrackCandidate) {
  if (!requireDevice()) return;
  if (targetDeviceId.value === WEB_TARGET) {
    void appendTracksInBrowser([track]);
    flashDone(trackKey(track), 'queue');
    emit('notify', `已加入本机播放队列：${track.title}`);
    return;
  }
  try {
    await api(`/api/devices/${targetDeviceId.value}/queue`, {
      method: 'POST',
      body: JSON.stringify({ op: 'append', tracks: [track] }),
    });
    flashDone(trackKey(track), 'queue');
    emit('notify', `已加入「${targetDevice.value?.name ?? '音箱'}」队列：${track.title}`);
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function addToPlaylist(track: TrackCandidate) {
  try {
    await api(`/api/playlists/${targetPlaylistId.value}/tracks`, {
      method: 'POST',
      body: JSON.stringify({ track }),
    });
    flashDone(trackKey(track), 'playlist');
    emit('notify', `已加入「${targetPlaylistName.value}」：${track.title}`);
    emit('refresh');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}
</script>

<template>
  <div class="space-y-4">
    <!-- Search header -->
    <div class="card p-4">
      <form class="flex flex-col gap-2.5 md:flex-row md:items-center" @submit.prevent="doSearch()">
        <div class="input-icon-wrap min-w-0 flex-1">
          <Search />
          <input
            ref="searchInput"
            v-model="query"
            type="search"
            enterkeyhint="search"
            placeholder="歌名、歌手或专辑（跨已启用平台并发搜索）"
            class="input py-2.5 pr-9 text-[15px]"
            @keydown.esc="clearQuery"
          />
          <button
            v-if="query"
            type="button"
            class="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-slate-500 hover:text-slate-200"
            aria-label="清空"
            @click="clearQuery"
          >
            <X class="size-4" />
          </button>
        </div>
        <button type="submit" :disabled="searching || !query.trim()" class="btn btn-primary btn-lg">
          <LoaderCircle v-if="searching" class="animate-spin" />
          <Search v-else />
          搜索
        </button>
      </form>

      <!-- Targets -->
      <div class="mt-3 flex flex-wrap items-center gap-2 text-xs">
        <label class="flex items-center gap-1.5 text-slate-500">
          <Speaker class="size-3.5" /> 播放到
          <select v-model="targetDeviceId" class="select py-1 text-xs">
            <option :value="WEB_TARGET">🎧 {{ isNativeApp() ? '本机（Mac）' : '本机（浏览器）' }}</option>
            <option v-for="d in devices" :key="d.id" :value="d.id">
              {{ d.player.online ? '●' : '○' }} {{ d.name }}{{ d.player.online ? '' : '（离线）' }}
            </option>
          </select>
        </label>
        <label class="flex items-center gap-1.5 text-slate-500">
          <ListMusic class="size-3.5" /> 收藏到
          <select v-model="targetPlaylistId" class="select py-1 text-xs">
            <option v-for="p in playlists" :key="p.id" :value="p.id">{{ p.isFavorites ? '★ ' : '' }}{{ p.name }}</option>
          </select>
        </label>
      </div>

      <!-- History -->
      <div v-if="history.length > 0 && results.length === 0 && !searching" class="mt-3 flex flex-wrap items-center gap-1.5 border-t border-white/[0.05] pt-3">
        <span class="mr-1 flex items-center gap-1 text-[11px] text-slate-500"><Clock class="size-3" /> 最近搜索</span>
        <span
          v-for="h in history"
          :key="h"
          class="group inline-flex items-center overflow-hidden rounded-full border border-white/[0.07] bg-slate-800/50 text-xs text-slate-300 transition hover:border-brand-500/40"
        >
          <button class="py-1 pl-2.5 pr-1 hover:text-white" @click="doSearch(h)">{{ h }}</button>
          <button class="py-1 pl-0.5 pr-2 text-slate-500 hover:text-rose-400" :aria-label="`删除 ${h}`" @click="removeHistory(h)">
            <X class="size-3" />
          </button>
        </span>
        <button class="ml-1 text-[11px] text-slate-500 hover:text-slate-300" @click="clearHistory">清除</button>
      </div>

      <!-- Filter pills -->
      <div
        v-if="results.length > 0"
        class="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.05] pt-3"
      >
        <div class="flex flex-wrap items-center gap-1.5">
          <button
            class="chip px-3 py-1 text-xs transition"
            :class="selectedPlatform === 'all' ? 'chip-brand text-white' : 'chip-muted hover:text-slate-200'"
            @click="selectedPlatform = 'all'"
          >
            全部 <span class="opacity-60">{{ results.length }}</span>
          </button>
          <button
            v-for="[plat, count] in platformCounts"
            :key="plat"
            class="chip gap-1.5 px-3 py-1 text-xs transition"
            :class="selectedPlatform === plat ? platformStyle(plat).activePillClass : 'chip-muted hover:text-slate-200'"
            @click="selectedPlatform = plat"
          >
            <span class="size-2 rounded-full" :style="{ backgroundColor: platformStyle(plat).dot }" />
            {{ platformStyle(plat).name }}
            <span class="opacity-60">{{ count }}</span>
          </button>
        </div>
        <div class="flex items-center gap-3 text-[11px] text-slate-500">
          <span v-if="searchLatencyMs !== null" class="flex items-center gap-1 tabular-nums"><Timer class="size-3" />{{ searchLatencyMs }}ms</span>
          <span class="hidden sm:inline">双击行直接播放</span>
        </div>
      </div>
    </div>

    <!-- Skeleton -->
    <div v-if="searching" class="card divide-y divide-white/[0.04] overflow-hidden">
      <div v-for="i in 6" :key="i" class="flex items-center gap-3 px-4 py-3">
        <div class="skeleton size-10 shrink-0 rounded-lg" />
        <div class="flex-1 space-y-1.5">
          <div class="skeleton h-3.5 w-1/3" />
          <div class="skeleton h-3 w-1/5" />
        </div>
        <div class="skeleton hidden h-5 w-20 rounded-full sm:block" />
        <div class="skeleton h-7 w-24 rounded-lg" />
      </div>
    </div>

    <!-- Results -->
    <div v-else-if="filteredResults.length > 0" class="card overflow-hidden">
      <table class="w-full table-fixed border-collapse text-left text-sm">
        <thead class="hidden sm:table-header-group">
          <tr class="border-b border-white/[0.05] text-[11px] font-medium uppercase tracking-wider text-slate-500">
            <th class="w-12 py-2.5 pl-4 pr-2 text-center">#</th>
            <th class="py-2.5 pr-4">歌曲</th>
            <th class="hidden py-2.5 pr-4 lg:table-cell">专辑</th>
            <th class="hidden w-28 py-2.5 pr-3 md:table-cell">平台</th>
            <th class="hidden w-32 py-2.5 pr-3 md:table-cell">音质</th>
            <th class="hidden w-16 py-2.5 pr-3 text-right sm:table-cell">时长</th>
            <th class="w-28 py-2.5 pl-2 pr-4 text-right sm:w-40">操作</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-white/[0.04]">
          <tr
            v-for="(item, idx) in filteredResults"
            :key="trackKey(item.track)"
            class="group cursor-pointer select-none transition-colors hover:bg-brand-500/[0.07]"
            :class="playingKey === trackKey(item.track) ? 'bg-brand-500/12' : ''"
            @dblclick="playTrack(item.track)"
          >
            <td class="hidden py-2.5 pl-4 pr-2 text-center font-mono text-xs text-slate-500 sm:table-cell">
              <LoaderCircle v-if="playingKey === trackKey(item.track)" class="mx-auto size-4 animate-spin text-brand-300" />
              <template v-else>
                <span class="group-hover:hidden">{{ idx + 1 }}</span>
                <button
                  class="mx-auto hidden size-7 items-center justify-center rounded-full bg-brand-500 text-white shadow-md shadow-brand-500/40 group-hover:flex"
                  aria-label="播放"
                  @click.stop="playTrack(item.track)"
                >
                  <Play class="ml-px size-3.5 fill-current" />
                </button>
              </template>
            </td>

            <td class="max-w-0 py-2.5 pl-4 pr-4 sm:pl-0">
              <div class="flex items-center gap-3">
                <CoverArt :src="item.track.picUrl" :lookup="item.track" />
                <div class="min-w-0">
                  <div class="truncate font-medium text-slate-100 group-hover:text-white" :title="item.track.title">
                    {{ item.track.title }}
                  </div>
                  <div class="mt-0.5 flex items-center gap-1.5 truncate text-xs text-slate-400">
                    <PlatformBadge :platform="item.track.platform" size="xs" class="md:hidden" />
                    <span class="truncate">{{ item.track.artist || '未知歌手' }}</span>
                    <span v-if="item.track.album" class="hidden truncate text-slate-500 sm:inline lg:hidden"> · {{ item.track.album }}</span>
                  </div>
                </div>
              </div>
            </td>

            <td class="hidden max-w-0 py-2.5 pr-4 text-xs text-slate-400 lg:table-cell">
              <div class="flex items-center gap-1.5 truncate" :title="item.track.album">
                <Disc3 v-if="item.track.album" class="size-3 shrink-0 text-slate-600" />
                <span class="truncate">{{ item.track.album || '—' }}</span>
              </div>
            </td>

            <td class="hidden py-2.5 pr-3 md:table-cell">
              <PlatformBadge :platform="item.track.platform" />
            </td>

            <td class="hidden py-2.5 pr-3 md:table-cell">
              <div class="flex flex-wrap items-center gap-1">
                <span
                  v-for="q in item.track.qualities"
                  :key="q"
                  class="rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none"
                  :class="qualityBadge(q).cls"
                >
                  {{ qualityBadge(q).label }}
                </span>
              </div>
            </td>

            <td class="hidden py-2.5 pr-3 text-right font-mono text-xs tabular-nums text-slate-500 sm:table-cell">
              {{ formatMs((item.track.durationSec ?? 0) * 1000) }}
            </td>

            <td class="w-28 whitespace-nowrap py-2.5 pl-2 pr-3 text-right sm:w-40" @dblclick.stop>
              <div class="inline-flex items-center gap-0.5">
                <button
                  class="btn-icon text-brand-300 hover:bg-brand-500/15 sm:hidden"
                  aria-label="播放"
                  @click="playTrack(item.track)"
                >
                  <Play class="fill-current" />
                </button>
                <button
                  class="btn-icon"
                  :class="doneKeys[trackKey(item.track)] === 'queue' ? 'text-emerald-400' : ''"
                  :data-tip="`加入「${targetDevice?.name ?? '音箱'}」队列`"
                  aria-label="加入播放队列"
                  @click="appendTrack(item.track)"
                >
                  <Check v-if="doneKeys[trackKey(item.track)] === 'queue'" />
                  <ListPlus v-else />
                </button>
                <button
                  class="btn-icon hover:text-pink-400"
                  :class="doneKeys[trackKey(item.track)] === 'playlist' ? 'text-emerald-400' : ''"
                  :data-tip="`加入「${targetPlaylistName}」`"
                  aria-label="加入歌单"
                  @click="addToPlaylist(item.track)"
                >
                  <Check v-if="doneKeys[trackKey(item.track)] === 'playlist'" />
                  <HeartPlus v-else />
                </button>
                <button
                  class="btn btn-primary btn-sm ml-1 hidden sm:inline-flex"
                  :disabled="playingKey === trackKey(item.track)"
                  @click="playTrack(item.track)"
                >
                  <Play class="fill-current" /> 播放
                </button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- No results -->
    <div v-else-if="lastQuery" class="card empty-state">
      <div class="empty-state-icon"><SearchX /></div>
      <div>
        <div class="font-medium text-white">没有找到「{{ lastQuery }}」</div>
        <p class="section-hint mt-1">试试更换关键词，或在「系统设置」检查搜索平台是否启用。</p>
      </div>
    </div>

    <!-- Initial -->
    <div v-else class="card empty-state">
      <div class="empty-state-icon"><Search /></div>
      <div>
        <div class="font-medium text-white">搜索想听的歌</div>
        <p class="section-hint mt-1">
          支持 网易云 / QQ / 酷狗 / 酷我 / 咪咕 并发搜索 · 按 <span class="kbd">/</span> 随时聚焦搜索框
        </p>
      </div>
    </div>
  </div>
</template>
