<script setup lang="ts">
import { ref, watch } from 'vue';
import type { DeviceWithPlayer, PlaylistSummary, TrackCandidate } from '@xiaoagent/shared';
import { api, formatMs, platformLabel } from '../api';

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

async function doSearch() {
  const q = query.value.trim();
  if (!q) return;
  searching.value = true;
  try {
    const res = await api<{ results: Array<{ track: TrackCandidate; score: number }> }>(
      `/api/search?q=${encodeURIComponent(q)}`
    );
    results.value = res.results;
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
  try {
    await api(`/api/devices/${targetDeviceId.value}/play`, {
      method: 'POST',
      body: JSON.stringify({ track }),
    });
    emit('notify', `开始播放：${track.title}`);
  } catch (e) {
    emit('notify', (e as Error).message, true);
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
    <form class="flex flex-wrap gap-2" @submit.prevent="doSearch">
      <input
        v-model="query"
        type="text"
        placeholder="输入歌名或歌手（跨已启用平台与 .alix 扩展并发搜索）"
        class="min-w-60 flex-1 rounded-lg border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
      />
      <select
        v-model="targetDeviceId"
        class="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-200"
      >
        <option v-for="d in devices" :key="d.id" :value="d.id">音箱：{{ d.name }}</option>
      </select>
      <select
        v-model="targetPlaylistId"
        class="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-200"
      >
        <option v-for="p in playlists" :key="p.id" :value="p.id">歌单：{{ p.name }}</option>
      </select>
      <button
        type="submit"
        :disabled="searching"
        class="rounded-lg bg-indigo-600 px-5 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
      >
        {{ searching ? '搜索中...' : '搜索' }}
      </button>
    </form>

    <div v-if="results.length > 0" class="overflow-hidden rounded-xl border border-slate-800 bg-slate-900/70">
      <table class="w-full text-left text-sm">
        <thead class="border-b border-slate-800 bg-slate-950/60 text-xs text-slate-400">
          <tr>
            <th class="px-4 py-2.5">曲目</th>
            <th class="px-3 py-2.5">平台</th>
            <th class="px-3 py-2.5">时长</th>
            <th class="px-3 py-2.5">音质</th>
            <th class="px-4 py-2.5 text-right">操作</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-slate-800/70">
          <tr
            v-for="item in results"
            :key="`${item.track.platform}-${item.track.id}`"
            title="双击直接播放"
            class="cursor-pointer select-none hover:bg-slate-800/50"
            @dblclick="playTrack(item.track)"
          >
            <td class="px-4 py-2.5">
              <div class="font-medium text-white">{{ item.track.title }}</div>
              <div class="text-xs text-slate-400">
                {{ item.track.artist }}
                <span v-if="item.track.album"> · {{ item.track.album }}</span>
              </div>
            </td>
            <td class="px-3 py-2.5 whitespace-nowrap">
              <span class="rounded bg-slate-800 px-2 py-0.5 text-xs text-indigo-300">
                {{ platformLabel(item.track.platform) }}
              </span>
            </td>
            <td class="px-3 py-2.5 text-xs text-slate-400">
              {{ formatMs((item.track.durationSec ?? 0) * 1000) }}
            </td>
            <td class="px-3 py-2.5 text-xs text-slate-400">
              {{ item.track.qualities.join(', ') }}
            </td>
            <td class="px-4 py-2.5 text-right space-x-1.5 whitespace-nowrap" @dblclick.stop>
              <button
                class="rounded bg-indigo-600 px-2.5 py-1 text-xs text-white hover:bg-indigo-500"
                @click="playTrack(item.track)"
              >
                播放
              </button>
              <button
                class="rounded bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-700"
                @click="appendTrack(item.track)"
              >
                +队列
              </button>
              <button
                class="rounded bg-slate-800 px-2.5 py-1 text-xs text-pink-300 hover:bg-slate-700"
                @click="addToPlaylist(item.track)"
              >
                +歌单
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
