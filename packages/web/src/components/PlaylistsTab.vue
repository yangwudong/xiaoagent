<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import type {
  DeviceWithPlayer,
  PlayHistoryRecord,
  PlaylistDetail,
  PlaylistSummary,
} from '@xiaoagent/shared';
import { api, platformStyle } from '../api';

const props = defineProps<{
  devices: DeviceWithPlayer[];
  playlists: PlaylistSummary[];
}>();

const emit = defineEmits<{
  notify: [msg: string, isError?: boolean];
  refresh: [];
}>();

const selectedId = ref('favorites');
const detail = ref<PlaylistDetail | null>(null);
const history = ref<PlayHistoryRecord[]>([]);
const newName = ref('');
const targetDeviceId = ref('');

watch(
  () => props.devices,
  (list) => {
    if (!targetDeviceId.value && list.length > 0) targetDeviceId.value = list[0].id;
  },
  { immediate: true }
);

async function loadDetail(id: string) {
  selectedId.value = id;
  try {
    const res = await api<{ playlist: PlaylistDetail }>(`/api/playlists/${id}`);
    detail.value = res.playlist;
  } catch {
    detail.value = null;
  }
}

async function loadHistory() {
  try {
    const res = await api<{ history: PlayHistoryRecord[] }>('/api/history');
    history.value = res.history;
  } catch {
    // ignore
  }
}

onMounted(() => {
  void loadDetail(selectedId.value);
  void loadHistory();
});

async function createPlaylist() {
  if (!newName.value.trim()) return;
  try {
    const res = await api<{ playlist: PlaylistDetail }>('/api/playlists', {
      method: 'POST',
      body: JSON.stringify({ name: newName.value.trim() }),
    });
    newName.value = '';
    emit('refresh');
    await loadDetail(res.playlist.id);
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function deletePlaylist(id: string) {
  if (!confirm('删除此歌单？')) return;
  try {
    await api(`/api/playlists/${id}`, { method: 'DELETE' });
    emit('refresh');
    await loadDetail('favorites');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function playPlaylist(id: string) {
  if (!targetDeviceId.value) {
    emit('notify', '请先选择音箱', true);
    return;
  }
  try {
    await api(`/api/playlists/${id}/play/${targetDeviceId.value}`, { method: 'POST' });
    emit('notify', '已开始播放歌单');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function removeTrack(itemId: string) {
  if (!detail.value) return;
  try {
    await api(`/api/playlists/${detail.value.id}/tracks/${itemId}`, { method: 'DELETE' });
    emit('refresh');
    await loadDetail(detail.value.id);
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function exportPlaylist() {
  if (!detail.value) return;
  try {
    const data = await api(`/api/playlists/${detail.value.id}/export`);
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${detail.value.name}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function importPlaylist(ev: Event) {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text()) as { name?: string; tracks?: unknown[] };
    const res = await api<{ playlist: PlaylistDetail }>('/api/playlists/import', {
      method: 'POST',
      body: JSON.stringify(parsed),
    });
    emit('notify', `已导入歌单：${res.playlist.name}`);
    emit('refresh');
    await loadDetail(res.playlist.id);
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    input.value = '';
  }
}
</script>

<template>
  <div class="grid gap-6 lg:grid-cols-3">
    <!-- Sidebar: Playlists -->
    <div class="space-y-4">
      <form class="flex gap-2" @submit.prevent="createPlaylist">
        <input
          v-model="newName"
          type="text"
          placeholder="新建歌单名称"
          class="flex-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm text-white"
        />
        <button class="rounded-lg bg-indigo-600 px-3 py-1.5 text-sm text-white hover:bg-indigo-500">
          创建
        </button>
      </form>

      <label class="block cursor-pointer rounded-lg border border-dashed border-slate-700 px-3 py-2 text-center text-xs text-slate-400 hover:border-indigo-500 hover:text-indigo-300">
        导入歌单 JSON
        <input type="file" accept=".json" class="hidden" @change="importPlaylist" />
      </label>

      <ul class="divide-y divide-slate-800 rounded-xl border border-slate-800 bg-slate-900/70">
        <li
          v-for="p in playlists"
          :key="p.id"
          class="flex items-center justify-between px-3.5 py-2.5 text-sm cursor-pointer"
          :class="selectedId === p.id ? 'bg-indigo-500/20 text-white' : 'text-slate-300 hover:bg-slate-800/50'"
          @click="loadDetail(p.id)"
        >
          <span class="truncate">{{ p.isFavorites ? '★ ' : '' }}{{ p.name }}</span>
          <span class="text-xs text-slate-500">{{ p.trackCount }} 首</span>
        </li>
      </ul>
    </div>

    <!-- Main: Selected Playlist + History -->
    <div class="lg:col-span-2 space-y-6">
      <div v-if="detail" class="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h3 class="text-lg font-semibold text-white">{{ detail.name }}（{{ detail.tracks.length }}）</h3>
          <div class="flex flex-wrap items-center gap-2 text-xs">
            <select
              v-model="targetDeviceId"
              class="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-200"
            >
              <option v-for="d in devices" :key="d.id" :value="d.id">{{ d.name }}</option>
            </select>
            <button
              class="rounded-lg bg-emerald-600 px-3 py-1.5 text-white hover:bg-emerald-500"
              @click="playPlaylist(detail.id)"
            >
              播放歌单
            </button>
            <button class="rounded-lg bg-slate-800 px-3 py-1.5 hover:bg-slate-700" @click="exportPlaylist">
              导出 JSON
            </button>
            <button
              v-if="!detail.isFavorites"
              class="rounded-lg bg-rose-900/50 px-3 py-1.5 text-rose-200 hover:bg-rose-800/60"
              @click="deletePlaylist(detail.id)"
            >
              删除
            </button>
          </div>
        </div>

        <ul v-if="detail.tracks.length > 0" class="divide-y divide-slate-800/70 text-sm">
          <li
            v-for="(t, i) in detail.tracks"
            :key="t.itemId"
            class="flex items-center justify-between gap-2 py-2"
          >
            <div class="min-w-0">
              <span class="mr-2 text-xs text-slate-500">{{ i + 1 }}.</span>
              <span class="text-white">{{ t.track.title }}</span>
              <span class="text-xs text-slate-400"> - {{ t.track.artist }}</span>
              <span
                class="ml-2 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium"
                :class="platformStyle(t.track.platform).badgeClass"
              >
                <span
                  class="h-1.5 w-1.5 rounded-full"
                  :style="{ backgroundColor: platformStyle(t.track.platform).dot }"
                />
                {{ platformStyle(t.track.platform).name }}
              </span>
            </div>
            <button class="text-xs text-slate-500 hover:text-rose-400" @click="removeTrack(t.itemId)">
              移除
            </button>
          </li>
        </ul>
        <p v-else class="py-4 text-center text-sm text-slate-500">歌单为空，可从搜索页或播放器添加歌曲。</p>
      </div>

      <!-- Play history -->
      <div class="rounded-xl border border-slate-800 bg-slate-900/60 p-4 space-y-2">
        <div class="flex items-center justify-between">
          <h3 class="text-sm font-medium text-slate-300">最近播放历史</h3>
          <button class="text-xs text-indigo-400 hover:underline" @click="loadHistory">刷新</button>
        </div>
        <ul class="max-h-56 divide-y divide-slate-800/60 overflow-y-auto text-xs">
          <li v-for="h in history" :key="h.id" class="flex items-center justify-between py-1.5 text-slate-300">
            <span class="truncate">
              <span class="text-slate-500">[{{ h.deviceName }}]</span>
              {{ h.track.title }} - {{ h.track.artist }}
            </span>
            <span class="shrink-0 text-slate-500">{{ new Date(h.playedAt).toLocaleTimeString() }}</span>
          </li>
        </ul>
      </div>
    </div>
  </div>
</template>
