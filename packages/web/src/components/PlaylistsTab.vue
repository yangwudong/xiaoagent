<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import {
  Download,
  FileUp,
  History,
  ListMusic,
  LoaderCircle,
  Play,
  Plus,
  RefreshCw,
  Search,
  Speaker,
  Star,
  Trash,
} from '@lucide/vue';
import type {
  DeviceWithPlayer,
  PlayHistoryRecord,
  PlaylistDetail,
  PlaylistSummary,
  TrackCandidate,
} from '@xiaoagent/shared';
import { api, formatMs } from '../api';
import { confirmDialog } from '../confirm';
import { formatAgo, loadPref, savePref } from '../ui';
import CoverArt from './ui/CoverArt.vue';
import { playTracksInBrowser, WEB_TARGET, isNativeApp } from '../webPlayer';
import PlatformBadge from './ui/PlatformBadge.vue';

const props = defineProps<{
  devices: DeviceWithPlayer[];
  playlists: PlaylistSummary[];
}>();

const emit = defineEmits<{
  notify: [msg: string, isError?: boolean];
  refresh: [];
  goto: [tab: 'search'];
}>();

const selectedId = ref('favorites');
const detail = ref<PlaylistDetail | null>(null);
const loadingDetail = ref(false);
const history = ref<PlayHistoryRecord[]>([]);
const loadingHistory = ref(false);
const newName = ref('');
const targetDeviceId = ref(loadPref<string>('playlists.device', '') || (isNativeApp() ? WEB_TARGET : ''));
const playingAll = ref(false);
const playingKey = ref<string | null>(null);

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
watch(targetDeviceId, (v) => savePref('playlists.device', v));

const targetDevice = computed(() => props.devices.find((d) => d.id === targetDeviceId.value));
const totalDurationMs = computed(
  () => (detail.value?.tracks ?? []).reduce((acc, t) => acc + (t.track.durationSec ?? 0), 0) * 1000
);

async function loadDetail(id: string) {
  selectedId.value = id;
  loadingDetail.value = true;
  try {
    const res = await api<{ playlist: PlaylistDetail }>(`/api/playlists/${id}`);
    detail.value = res.playlist;
  } catch {
    detail.value = null;
  } finally {
    loadingDetail.value = false;
  }
}

async function loadHistory() {
  loadingHistory.value = true;
  try {
    const res = await api<{ history: PlayHistoryRecord[] }>('/api/history');
    history.value = res.history;
  } catch {
    // ignore
  } finally {
    loadingHistory.value = false;
  }
}

onMounted(() => {
  void loadDetail(selectedId.value);
  void loadHistory();
});

function requireDevice(): boolean {
  if (targetDeviceId.value === WEB_TARGET) return true;
  if (!targetDeviceId.value) {
    emit('notify', '请先添加音箱', true);
    return false;
  }
  if (targetDevice.value && !targetDevice.value.player.online) {
    emit('notify', `音箱「${targetDevice.value.name}」当前离线`, true);
    return false;
  }
  return true;
}

async function createPlaylist() {
  if (!newName.value.trim()) return;
  try {
    const res = await api<{ playlist: PlaylistDetail }>('/api/playlists', {
      method: 'POST',
      body: JSON.stringify({ name: newName.value.trim() }),
    });
    newName.value = '';
    emit('notify', `已创建歌单：${res.playlist.name}`);
    emit('refresh');
    await loadDetail(res.playlist.id);
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function deletePlaylist(p: PlaylistDetail) {
  const ok = await confirmDialog({
    title: `删除歌单「${p.name}」？`,
    message: `歌单内的 ${p.tracks.length} 首歌曲记录将一并删除，此操作不可撤销。`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/playlists/${p.id}`, { method: 'DELETE' });
    emit('notify', '歌单已删除');
    emit('refresh');
    await loadDetail('favorites');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function playPlaylist(id: string) {
  if (!requireDevice()) return;
  playingAll.value = true;
  if (targetDeviceId.value === WEB_TARGET) {
    try {
      const tracks = detail.value?.id === id ? detail.value.tracks.map((t) => t.track) : [];
      if (!tracks.length) throw new Error('歌单为空');
      await playTracksInBrowser(tracks);
    } catch (e) {
      emit('notify', (e as Error).message, true);
    } finally {
      playingAll.value = false;
    }
    return;
  }
  try {
    await api(`/api/playlists/${id}/play/${targetDeviceId.value}`, { method: 'POST' });
    emit('notify', `「${targetDevice.value?.name ?? '音箱'}」开始播放歌单`);
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    playingAll.value = false;
  }
}

async function playTrack(track: TrackCandidate, key: string) {
  if (!requireDevice()) return;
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
    emit('notify', `开始播放：${track.title} - ${track.artist}`);
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    if (playingKey.value === key) playingKey.value = null;
  }
}

async function removeTrack(itemId: string) {
  if (!detail.value) return;
  try {
    await api(`/api/playlists/${detail.value.id}/tracks/${itemId}`, { method: 'DELETE' });
    detail.value.tracks = detail.value.tracks.filter((t) => t.itemId !== itemId);
    emit('refresh');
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
  <div class="grid gap-5 lg:grid-cols-[17rem_1fr]">
    <!-- Sidebar -->
    <aside class="space-y-3">
      <form class="flex gap-2" @submit.prevent="createPlaylist">
        <input v-model="newName" type="text" placeholder="新建歌单名称" class="input" />
        <button class="btn btn-primary shrink-0 px-2.5" :disabled="!newName.trim()" aria-label="创建歌单">
          <Plus />
        </button>
      </form>

      <nav class="card overflow-hidden p-1.5">
        <button
          v-for="p in playlists"
          :key="p.id"
          class="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition"
          :class="selectedId === p.id ? 'bg-brand-500/15 text-white' : 'text-slate-300 hover:bg-white/[0.04]'"
          @click="loadDetail(p.id)"
        >
          <span
            class="flex size-7 shrink-0 items-center justify-center rounded-md"
            :class="p.isFavorites ? 'bg-pink-500/15 text-pink-400' : selectedId === p.id ? 'bg-brand-500/20 text-brand-300' : 'bg-slate-800/70 text-slate-500'"
          >
            <Star v-if="p.isFavorites" class="size-3.5 fill-current" />
            <ListMusic v-else class="size-3.5" />
          </span>
          <span class="min-w-0 flex-1 truncate">{{ p.name }}</span>
          <span class="font-mono text-[11px] tabular-nums text-slate-500">{{ p.trackCount }}</span>
        </button>
        <label class="mt-1 flex w-full cursor-pointer items-center gap-2.5 rounded-lg border-t border-white/[0.04] px-2.5 py-2 text-xs text-slate-500 transition hover:bg-white/[0.04] hover:text-slate-200">
          <span class="flex size-7 items-center justify-center"><FileUp class="size-3.5" /></span>
          导入歌单 JSON
          <input type="file" accept=".json" class="hidden" @change="importPlaylist" />
        </label>
      </nav>
    </aside>

    <!-- Main -->
    <div class="min-w-0 space-y-5">
      <section class="card overflow-hidden">
        <div v-if="loadingDetail && !detail" class="space-y-3 p-5">
          <div class="skeleton h-6 w-40" />
          <div v-for="i in 4" :key="i" class="skeleton h-10" />
        </div>

        <template v-else-if="detail">
          <!-- Playlist hero -->
          <div class="flex flex-wrap items-end justify-between gap-4 border-b border-white/[0.05] bg-linear-to-br from-brand-500/10 via-transparent to-accent-500/5 p-5">
            <div class="flex items-center gap-4">
              <div
                class="flex size-16 items-center justify-center rounded-2xl shadow-lg"
                :class="detail.isFavorites ? 'bg-linear-to-br from-pink-500 to-rose-600 shadow-pink-500/25' : 'bg-linear-to-br from-brand-500 to-accent-500 shadow-brand-500/25'"
              >
                <Star v-if="detail.isFavorites" class="size-7 fill-white text-white" />
                <ListMusic v-else class="size-7 text-white" />
              </div>
              <div>
                <div class="text-[11px] uppercase tracking-wider text-slate-500">{{ detail.isFavorites ? '我的收藏' : '歌单' }}</div>
                <h3 class="text-xl font-bold text-white">{{ detail.name }}</h3>
                <div class="mt-0.5 text-xs text-slate-400">
                  {{ detail.tracks.length }} 首<span v-if="totalDurationMs > 0"> · 约 {{ Math.round(totalDurationMs / 60000) }} 分钟</span>
                </div>
              </div>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <label class="flex items-center gap-1.5 text-xs text-slate-500">
                <Speaker class="size-3.5" />
                <select v-model="targetDeviceId" class="select py-1.5 text-xs">
                  <option :value="WEB_TARGET">🎧 {{ isNativeApp() ? '本机（Mac）' : '本机（浏览器）' }}</option>
                  <option v-for="d in devices" :key="d.id" :value="d.id">
                    {{ d.player.online ? '●' : '○' }} {{ d.name }}
                  </option>
                </select>
              </label>
              <button
                class="btn btn-primary"
                :disabled="detail.tracks.length === 0 || playingAll"
                @click="playPlaylist(detail.id)"
              >
                <LoaderCircle v-if="playingAll" class="animate-spin" />
                <Play v-else class="fill-current" />
                播放全部
              </button>
              <button class="btn-icon" data-tip="导出 JSON" aria-label="导出 JSON" @click="exportPlaylist">
                <Download />
              </button>
              <button
                v-if="!detail.isFavorites"
                class="btn-icon hover:bg-rose-500/10 hover:text-rose-400"
                data-tip="删除歌单"
                aria-label="删除歌单"
                @click="deletePlaylist(detail)"
              >
                <Trash />
              </button>
            </div>
          </div>

          <ul v-if="detail.tracks.length > 0" class="max-h-[32rem] divide-y divide-white/[0.04] overflow-y-auto">
            <li
              v-for="(t, i) in detail.tracks"
              :key="t.itemId"
              class="group flex cursor-pointer select-none items-center gap-3 px-4 py-2 transition hover:bg-brand-500/[0.06]"
              @dblclick="playTrack(t.track, t.itemId)"
            >
              <span class="flex w-6 shrink-0 justify-center font-mono text-xs text-slate-500">
                <LoaderCircle v-if="playingKey === t.itemId" class="size-4 animate-spin text-brand-300" />
                <template v-else>
                  <span class="group-hover:hidden">{{ i + 1 }}</span>
                  <button class="hidden text-brand-300 group-hover:inline" aria-label="播放" @click.stop="playTrack(t.track, t.itemId)">
                    <Play class="size-4 fill-current" />
                  </button>
                </template>
              </span>
              <CoverArt :src="t.track.picUrl" :lookup="t.track" size="size-9" />
              <div class="min-w-0 flex-1">
                <div class="truncate text-sm text-slate-100">{{ t.track.title }}</div>
                <div class="truncate text-xs text-slate-500">{{ t.track.artist || '未知歌手' }}<span v-if="t.track.album"> · {{ t.track.album }}</span></div>
              </div>
              <PlatformBadge :platform="t.track.platform" size="xs" class="hidden sm:inline-flex" />
              <span class="hidden w-10 text-right font-mono text-[11px] tabular-nums text-slate-500 sm:block">
                {{ formatMs((t.track.durationSec ?? 0) * 1000) }}
              </span>
              <button
                class="btn-icon btn-icon-sm opacity-0 hover:text-rose-400 group-hover:opacity-100 focus:opacity-100"
                aria-label="从歌单移除"
                @click.stop="removeTrack(t.itemId)"
              >
                <Trash />
              </button>
            </li>
          </ul>
          <div v-else class="empty-state">
            <div class="empty-state-icon"><ListMusic /></div>
            <p class="section-hint">歌单还是空的，去搜索页把喜欢的歌加进来吧</p>
            <button class="btn btn-secondary btn-sm" @click="emit('goto', 'search')"><Search /> 去搜歌</button>
          </div>
        </template>
      </section>

      <!-- Play history -->
      <section class="card p-4">
        <div class="mb-2 flex items-center justify-between">
          <h3 class="card-title"><History /> 最近播放</h3>
          <button class="btn-icon btn-icon-sm" data-tip="刷新" aria-label="刷新播放历史" :disabled="loadingHistory" @click="loadHistory">
            <RefreshCw :class="loadingHistory ? 'animate-spin' : ''" />
          </button>
        </div>
        <p v-if="history.length === 0" class="py-4 text-center text-xs text-slate-500">暂无播放记录</p>
        <ul v-else class="max-h-64 divide-y divide-white/[0.04] overflow-y-auto">
          <li
            v-for="h in history"
            :key="h.id"
            class="group flex items-center gap-3 py-1.5 text-xs"
          >
            <span class="chip chip-muted shrink-0"><Speaker />{{ h.deviceName }}</span>
            <span class="min-w-0 flex-1 truncate text-slate-300">
              {{ h.track.title }} <span class="text-slate-500">· {{ h.track.artist }}</span>
            </span>
            <button
              class="btn-icon btn-icon-sm opacity-0 group-hover:opacity-100 focus:opacity-100"
              aria-label="再次播放"
              @click="playTrack(h.track, h.id)"
            >
              <LoaderCircle v-if="playingKey === h.id" class="animate-spin" />
              <Play v-else class="fill-current" />
            </button>
            <span class="w-16 shrink-0 text-right text-[11px] text-slate-500" :title="new Date(h.playedAt).toLocaleString()">
              {{ formatAgo(h.playedAt) }}
            </span>
          </li>
        </ul>
      </section>
    </div>
  </div>
</template>
