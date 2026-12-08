<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { DeviceWithPlayer, PlaylistSummary, TrackCandidate } from '@xiaoagent/shared';
import { api, formatMs, platformStyle, qualityBadge } from '../api';

const props = defineProps<{
  devices: DeviceWithPlayer[];
  playlists: PlaylistSummary[];
}>();

const emit = defineEmits<{
  notify: [msg: string, isError?: boolean];
}>();

const query = ref('');
const targetDeviceId = ref('');
const targetPlaylistId = ref('favorites');
const searching = ref(false);
const searchLatencyMs = ref<number | null>(null);
const selectedPlatform = ref<string>('all');
const playingKey = ref<string | null>(null);
const results = ref<Array<{ track: TrackCandidate; score: number }>>([]);

watch(
  () => props.devices,
  (list) => {
    if (!targetDeviceId.value && list.length > 0) {
      targetDeviceId.value = list[0].id;
    }
  },
  { immediate: true }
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

async function doSearch() {
  const q = query.value.trim();
  if (!q) return;
  searching.value = true;
  selectedPlatform.value = 'all';
  const t0 = performance.now();
  try {
    const res = await api<{ results: Array<{ track: TrackCandidate; score: number }> }>(
      `/api/search?q=${encodeURIComponent(q)}`
    );
    results.value = res.results;
    searchLatencyMs.value = Math.round(performance.now() - t0);
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    searching.value = false;
  }
}

async function playTrack(track: TrackCandidate) {
  if (!targetDeviceId.value) {
    emit('notify', '请先选择目标音箱', true);
    return;
  }
  const key = `${track.platform}-${track.id}`;
  playingKey.value = key;
  try {
    await api(`/api/devices/${targetDeviceId.value}/play`, {
      method: 'POST',
      body: JSON.stringify({ track }),
    });
    emit('notify', `开始播放：${track.title} - ${track.artist}`);
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    if (playingKey.value === key) playingKey.value = null;
  }
}

async function appendTrack(track: TrackCandidate) {
  if (!targetDeviceId.value) return;
  try {
    await api(`/api/devices/${targetDeviceId.value}/queue`, {
      method: 'POST',
      body: JSON.stringify({ op: 'append', tracks: [track] }),
    });
    emit('notify', `已加入队列：${track.title}`);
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
    emit('notify', `已加入歌单：${track.title}`);
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}
</script>

<template>
  <div class="space-y-4">
    <!-- Search Header Card -->
    <div class="rounded-xl border border-slate-800/90 bg-slate-900/75 p-4 shadow-lg">
      <form class="flex flex-wrap items-center gap-2.5" @submit.prevent="doSearch">
        <div class="relative min-w-64 flex-1">
          <input
            v-model="query"
            type="text"
            placeholder="输入歌名、歌手或专辑名（跨已启用平台并发搜索）"
            class="w-full rounded-lg border border-slate-700/80 bg-slate-950/90 px-4 py-2.5 text-sm text-white placeholder-slate-500 transition focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 focus:outline-none"
          />
        </div>
        <select
          v-model="targetDeviceId"
          class="rounded-lg border border-slate-700/80 bg-slate-950/90 px-3 py-2.5 text-sm text-slate-200 focus:border-indigo-500 focus:outline-none"
        >
          <option v-for="d in devices" :key="d.id" :value="d.id">音箱：{{ d.name }}</option>
        </select>
        <select
          v-model="targetPlaylistId"
          class="rounded-lg border border-slate-700/80 bg-slate-950/90 px-3 py-2.5 text-sm text-slate-200 focus:border-indigo-500 focus:outline-none"
        >
          <option v-for="p in playlists" :key="p.id" :value="p.id">歌单：{{ p.name }}</option>
        </select>
        <button
          type="submit"
          :disabled="searching"
          class="rounded-lg bg-indigo-600 px-5 py-2.5 text-sm font-medium text-white shadow-sm transition hover:bg-indigo-500 disabled:opacity-50"
        >
          {{ searching ? '搜索中...' : '搜索' }}
        </button>
      </form>

      <!-- Filter Pills & Summary Bar -->
      <div
        v-if="results.length > 0"
        class="mt-3.5 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-3"
      >
        <div class="flex flex-wrap items-center gap-1.5">
          <button
            class="rounded-full border px-3 py-1 text-xs font-medium transition"
            :class="
              selectedPlatform === 'all'
                ? 'border-indigo-500/60 bg-indigo-500/20 text-white'
                : 'border-slate-800 bg-slate-950/70 text-slate-400 hover:border-slate-700 hover:text-slate-200'
            "
            @click="selectedPlatform = 'all'"
          >
            全部 ({{ results.length }})
          </button>
          <button
            v-for="[plat, count] in platformCounts"
            :key="plat"
            class="inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition"
            :class="
              selectedPlatform === plat
                ? platformStyle(plat).activePillClass
                : 'border-slate-800 bg-slate-950/70 text-slate-400 hover:border-slate-700 hover:text-slate-200'
            "
            @click="selectedPlatform = plat"
          >
            <span
              class="h-2 w-2 rounded-full"
              :style="{ backgroundColor: platformStyle(plat).dot }"
            />
            {{ platformStyle(plat).name }}
            <span class="opacity-70">({{ count }})</span>
          </button>
        </div>

        <div class="flex items-center gap-3 text-xs text-slate-500">
          <span v-if="searchLatencyMs !== null" class="tabular-nums">耗时 {{ searchLatencyMs }}ms</span>
          <span>双击任意曲目行直接播放</span>
        </div>
      </div>
    </div>

    <!-- Results Table -->
    <div
      v-if="filteredResults.length > 0"
      class="overflow-x-auto rounded-xl border border-slate-800/90 bg-slate-900/75 shadow-xl"
    >
      <table class="w-full border-collapse text-left text-sm">
        <thead>
          <tr class="border-b border-slate-800 bg-slate-950/70 text-[11px] font-medium uppercase tracking-wider text-slate-400">
            <th class="w-11 py-3 pl-4 pr-2 text-center">#</th>
            <th class="py-3 pr-4">歌曲 / 歌手</th>
            <th class="hidden py-3 pr-4 md:table-cell">专辑</th>
            <th class="w-32 py-3 pr-3">平台</th>
            <th class="hidden w-36 py-3 pr-3 sm:table-cell">音质</th>
            <th class="w-16 py-3 pr-4 text-right">时长</th>
            <th class="w-44 py-3 pl-2 pr-4 text-right">操作</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-slate-800/60">
          <tr
            v-for="(item, idx) in filteredResults"
            :key="`${item.track.platform}-${item.track.id}`"
            title="双击直接播放"
            class="group cursor-pointer select-none transition-colors odd:bg-slate-900/20 hover:bg-indigo-500/[0.08]"
            :class="playingKey === `${item.track.platform}-${item.track.id}` ? 'bg-indigo-500/15' : ''"
            @dblclick="playTrack(item.track)"
          >
            <!-- Index / Play Icon -->
            <td class="py-3 pl-4 pr-2 text-center font-mono text-xs text-slate-500">
              <span class="group-hover:hidden">{{ idx + 1 }}</span>
              <button
                class="hidden text-indigo-400 hover:text-indigo-300 group-hover:inline-block"
                title="播放"
                @click.stop="playTrack(item.track)"
              >
                ▶
              </button>
            </td>

            <!-- Cover + Title + Artist -->
            <td class="max-w-xs py-3 pr-4">
              <div class="flex items-center gap-3">
                <img
                  v-if="item.track.picUrl"
                  :src="item.track.picUrl"
                  loading="lazy"
                  referrerpolicy="no-referrer"
                  class="h-10 w-10 shrink-0 rounded-lg border border-slate-800 object-cover bg-slate-950"
                  alt=""
                />
                <div
                  v-else
                  class="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-slate-800 bg-slate-950 text-sm text-slate-600"
                >
                  ♪
                </div>
                <div class="min-w-0">
                  <div class="truncate font-medium text-slate-100 group-hover:text-white">
                    {{ item.track.title }}
                  </div>
                  <div class="mt-0.5 truncate text-xs text-slate-400">
                    {{ item.track.artist || '未知歌手' }}
                    <span v-if="item.track.album" class="md:hidden text-slate-500"> · {{ item.track.album }}</span>
                  </div>
                </div>
              </div>
            </td>

            <!-- Album -->
            <td class="hidden max-w-[14rem] py-3 pr-4 text-xs text-slate-400 md:table-cell">
              <div class="truncate" :title="item.track.album">{{ item.track.album || '—' }}</div>
            </td>

            <!-- Brand-Colored Platform Badge -->
            <td class="py-3 pr-3 whitespace-nowrap">
              <span
                class="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium"
                :class="platformStyle(item.track.platform).badgeClass"
              >
                <span
                  class="h-1.5 w-1.5 rounded-full"
                  :style="{ backgroundColor: platformStyle(item.track.platform).dot }"
                />
                {{ platformStyle(item.track.platform).name }}
              </span>
            </td>

            <!-- Quality Badges -->
            <td class="hidden py-3 pr-3 sm:table-cell">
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

            <!-- Duration -->
            <td class="py-3 pr-4 text-right font-mono text-xs tabular-nums text-slate-400">
              {{ formatMs((item.track.durationSec ?? 0) * 1000) }}
            </td>

            <!-- Actions -->
            <td class="py-3 pl-2 pr-4 text-right whitespace-nowrap" @dblclick.stop>
              <div class="inline-flex items-center gap-1.5">
                <button
                  class="rounded-md bg-indigo-600/90 px-2.5 py-1 text-xs font-medium text-white transition hover:bg-indigo-500"
                  @click="playTrack(item.track)"
                >
                  播放
                </button>
                <button
                  class="rounded-md border border-slate-700/80 bg-slate-800/80 px-2 py-1 text-xs text-slate-200 transition hover:border-slate-600 hover:bg-slate-700"
                  @click="appendTrack(item.track)"
                >
                  +队列
                </button>
                <button
                  class="rounded-md border border-slate-700/80 bg-slate-800/80 px-2 py-1 text-xs text-pink-300 transition hover:border-pink-500/40 hover:bg-pink-500/15"
                  @click="addToPlaylist(item.track)"
                >
                  +歌单
                </button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div
      v-else-if="!searching && searchLatencyMs !== null"
      class="rounded-xl border border-slate-800 bg-slate-900/50 p-10 text-center text-sm text-slate-500"
    >
      未找到匹配曲目，请尝试更换关键词或在「系统设置」检查搜索平台开关。
    </div>
  </div>
</template>
