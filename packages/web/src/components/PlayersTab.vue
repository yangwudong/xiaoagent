<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import type { DeviceWithPlayer, LoopMode } from '@xiaoagent/shared';
import {
  api,
  formatMs,
  formatRelativeSec,
  formatUptime,
  platformStyle,
} from '../api';

defineProps<{
  devices: DeviceWithPlayer[];
}>();

const emit = defineEmits<{
  notify: [msg: string, isError?: boolean];
  refresh: [];
}>();

const quickKeyword = ref<Record<string, string>>({});
const expandedQueue = ref<Record<string, boolean>>({});
const busy = ref<Record<string, boolean>>({});
const pinging = ref<Record<string, boolean>>({});
const draggingPos = ref<Record<string, number | undefined>>({});
const nowMs = ref(Date.now());

let tickTimer: ReturnType<typeof setInterval> | null = null;
onMounted(() => {
  tickTimer = setInterval(() => {
    nowMs.value = Date.now();
  }, 1000);
});
onUnmounted(() => {
  if (tickTimer) clearInterval(tickTimer);
});

function displayPositionMs(dev: DeviceWithPlayer): number {
  const drag = draggingPos.value[dev.id];
  if (drag !== undefined) return drag;
  const base = dev.player.positionMs || 0;
  const dur = dev.player.durationMs || 0;
  if (dev.player.phase !== 'playing' || !dev.player.positionUpdatedAt) {
    return base;
  }
  const delta = Math.max(0, nowMs.value - dev.player.positionUpdatedAt);
  const pos = base + delta;
  return dur > 0 ? Math.min(dur, pos) : pos;
}

const LOOP_LABELS: Record<LoopMode, string> = {
  list: '列表循环',
  single: '单曲循环',
  random: '随机播放',
  order: '顺序播完',
};

async function control(
  deviceId: string,
  action: 'pause' | 'resume' | 'stop' | 'next' | 'prev' | 'seek' | 'volume' | 'loop_mode' | 'ping',
  extra: Record<string, unknown> = {}
) {
  try {
    await api(`/api/devices/${deviceId}/control`, {
      method: 'POST',
      body: JSON.stringify({ action, ...extra }),
    });
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function pingDevice(deviceId: string) {
  pinging.value[deviceId] = true;
  try {
    await control(deviceId, 'ping');
  } finally {
    pinging.value[deviceId] = false;
  }
}

function rttClass(rtt: number | null | undefined): string {
  if (rtt === null || rtt === undefined) return 'text-slate-500';
  if (rtt < 50) return 'text-emerald-400';
  if (rtt < 150) return 'text-amber-300';
  return 'text-rose-400';
}

async function commitSeek(deviceId: string, value: number) {
  draggingPos.value[deviceId] = undefined;
  await control(deviceId, 'seek', { positionMs: value });
}

async function quickPlay(deviceId: string) {
  const kw = (quickKeyword.value[deviceId] ?? '').trim();
  if (!kw) return;
  busy.value[deviceId] = true;
  try {
    const res = await api<{ track?: { title: string; artist: string } }>(
      `/api/devices/${deviceId}/play`,
      { method: 'POST', body: JSON.stringify({ keyword: kw }) }
    );
    quickKeyword.value[deviceId] = '';
    emit('notify', `已点播：${res.track?.title ?? kw}`);
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    busy.value[deviceId] = false;
  }
}

async function queueOp(deviceId: string, body: Record<string, unknown>) {
  try {
    await api(`/api/devices/${deviceId}/queue`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function favoriteCurrent(dev: DeviceWithPlayer) {
  const item = dev.player.queue[dev.player.currentIndex];
  if (!item) return;
  try {
    await api('/api/playlists/favorites/tracks', {
      method: 'POST',
      body: JSON.stringify({ track: item.track }),
    });
    emit('notify', `已收藏：${item.track.title}`);
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}
</script>

<template>
  <div class="space-y-4">
    <div v-if="devices.length === 0" class="rounded-xl border border-slate-800 bg-slate-900/60 p-8 text-center text-slate-400">
      尚未添加音箱设备，请前往「设备与语音」页添加次卧 / 客厅音箱并获取部署 Token。
    </div>

    <div class="grid gap-4 md:grid-cols-2">
      <div
        v-for="dev in devices"
        :key="dev.id"
        class="rounded-xl border border-slate-800 bg-slate-900/80 p-5 shadow-lg space-y-4"
      >
        <!-- Header -->
        <div class="flex items-start justify-between gap-2">
          <div>
            <div class="flex flex-wrap items-center gap-2">
              <h2 class="text-lg font-semibold text-white">{{ dev.name }}</h2>

              <!-- Compact Status + RTT Pill with Hover Diagnostic Popover -->
              <div class="group/diag relative inline-flex">
                <button
                  type="button"
                  class="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium transition"
                  :class="
                    dev.player.online
                      ? 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300 hover:border-emerald-400/50'
                      : 'border-slate-700 bg-slate-800 text-slate-400'
                  "
                  :title="dev.player.online ? '悬停查看连接诊断，点击测延迟' : '设备离线'"
                  @click="dev.player.online && pingDevice(dev.id)"
                >
                  <span
                    class="h-1.5 w-1.5 rounded-full"
                    :class="dev.player.online ? 'bg-emerald-400' : 'bg-slate-500'"
                  />
                  <span>{{ dev.player.online ? '在线' : '离线' }}</span>
                  <span
                    v-if="
                      dev.player.online &&
                      dev.player.telemetry?.lastRttMs !== null &&
                      dev.player.telemetry?.lastRttMs !== undefined
                    "
                    class="border-l border-emerald-500/30 pl-1.5 font-mono text-[11px] tabular-nums"
                    :class="rttClass(dev.player.telemetry?.lastRttMs)"
                  >
                    {{ pinging[dev.id] ? '...' : `${dev.player.telemetry.lastRttMs}ms` }}
                  </span>
                </button>

                <!-- Floating Diagnostic Popover -->
                <div
                  class="pointer-events-none invisible absolute left-0 top-full z-30 mt-2 w-72 rounded-xl border border-slate-700/90 bg-slate-950/95 p-3.5 text-xs shadow-2xl backdrop-blur opacity-0 transition-all duration-150 group-hover/diag:pointer-events-auto group-hover/diag:visible group-hover/diag:opacity-100"
                >
                  <div class="mb-2 flex items-center justify-between border-b border-slate-800 pb-1.5">
                    <span class="font-medium text-slate-200">连接与运行诊断</span>
                    <button
                      v-if="dev.player.online"
                      type="button"
                      :disabled="pinging[dev.id]"
                      class="rounded bg-slate-800 px-2 py-0.5 text-[11px] text-indigo-300 hover:bg-slate-700 disabled:opacity-50"
                      @click.stop="pingDevice(dev.id)"
                    >
                      {{ pinging[dev.id] ? '探测中...' : '测延迟' }}
                    </button>
                  </div>
                  <div class="grid grid-cols-2 gap-x-3 gap-y-1.5 font-mono text-[11px]">
                    <div class="text-slate-500">RPC 延迟</div>
                    <div class="text-right tabular-nums font-semibold" :class="rttClass(dev.player.telemetry?.lastRttMs)">
                      {{
                        dev.player.telemetry?.lastRttMs !== null && dev.player.telemetry?.lastRttMs !== undefined
                          ? `${dev.player.telemetry.lastRttMs} ms`
                          : '—'
                      }}
                    </div>
                    <div class="text-slate-500">持续在线</div>
                    <div class="text-right tabular-nums text-slate-200">
                      {{ dev.player.online ? formatUptime(dev.player.telemetry?.connectedAt, nowMs) : '离线' }}
                    </div>
                    <div class="text-slate-500">最近取链</div>
                    <div class="text-right tabular-nums text-slate-200">
                      {{
                        dev.player.telemetry?.lastResolveMs !== null && dev.player.telemetry?.lastResolveMs !== undefined
                          ? `${dev.player.telemetry.lastResolveMs} ms`
                          : '—'
                      }}
                    </div>
                    <div class="text-slate-500">连接来源</div>
                    <div class="text-right truncate text-slate-300">
                      {{ dev.player.telemetry?.remoteIp || '—' }}
                    </div>
                    <div class="text-slate-500">Agent / Proto</div>
                    <div class="text-right text-slate-300">
                      v{{ dev.agentVersion || '-' }} / v{{ dev.player.telemetry?.proto ?? '-' }}
                    </div>
                    <div class="text-slate-500">事件 / 丢序</div>
                    <div class="text-right tabular-nums text-slate-300">
                      #{{ dev.player.telemetry?.eventSeq ?? 0 }} /
                      <span :class="(dev.player.telemetry?.seqGaps ?? 0) > 0 ? 'text-amber-400' : ''">
                        {{ dev.player.telemetry?.seqGaps ?? 0 }}
                      </span>
                    </div>
                    <div class="text-slate-500">重连 / Epoch</div>
                    <div class="text-right tabular-nums text-slate-300">
                      {{ dev.player.telemetry?.reconnectCount ?? 0 }} / #{{ dev.player.epoch }}
                    </div>
                    <div class="text-slate-500">最近活跃</div>
                    <div class="text-right text-slate-300">
                      {{ formatRelativeSec(dev.player.telemetry?.lastEventAt, nowMs) }}
                    </div>
                    <div class="text-slate-500">语音控制态</div>
                    <div class="text-right" :class="dev.player.activeControl ? 'text-emerald-400' : 'text-slate-400'">
                      {{ dev.player.activeControl ? '接管中' : '放行' }}
                    </div>
                  </div>
                </div>
              </div>

              <span class="rounded bg-slate-800 px-2 py-0.5 text-xs text-slate-400">
                {{ dev.player.phase }}
              </span>
            </div>
            <p class="mt-0.5 text-xs text-slate-500">
              {{ dev.model || '未绑定' }} · SN: {{ dev.sn || '待首次连接绑定' }} · ROM: {{ dev.rom || '-' }}
            </p>
          </div>
          <button
            v-if="dev.player.queue[dev.player.currentIndex]"
            class="rounded-lg border border-slate-700 px-2.5 py-1 text-xs text-pink-300 hover:bg-pink-500/10"
            @click="favoriteCurrent(dev)"
          >
            收藏当前
          </button>
        </div>

        <!-- Alert -->
        <div
          v-if="dev.player.alert"
          class="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
        >
          {{ dev.player.alert }}
        </div>

        <!-- Now playing -->
        <div class="rounded-lg bg-slate-950/70 p-3.5">
          <template v-if="dev.player.queue[dev.player.currentIndex]">
            <div class="flex items-center justify-between gap-2">
              <div class="min-w-0">
                <div class="truncate font-medium text-white">
                  {{ dev.player.queue[dev.player.currentIndex].track.title }}
                </div>
                <div class="truncate text-xs text-slate-400">
                  {{ dev.player.queue[dev.player.currentIndex].track.artist || '未知歌手' }}
                  <span v-if="dev.player.queue[dev.player.currentIndex].track.album">
                    · {{ dev.player.queue[dev.player.currentIndex].track.album }}
                  </span>
                </div>
              </div>
              <div class="flex shrink-0 flex-col items-end gap-1 text-xs text-slate-400">
                <div class="flex items-center gap-1.5">
                  <span
                    class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                    :class="platformStyle(dev.player.queue[dev.player.currentIndex].track.platform).badgeClass"
                  >
                    <span
                      class="h-1.5 w-1.5 rounded-full"
                      :style="{ backgroundColor: platformStyle(dev.player.queue[dev.player.currentIndex].track.platform).dot }"
                    />
                    {{ platformStyle(dev.player.queue[dev.player.currentIndex].track.platform).name }}
                  </span>
                  <span class="rounded bg-indigo-500/20 px-1.5 py-0.5 font-mono text-[11px] text-indigo-300">
                    {{ dev.player.currentQuality || dev.qualityPref[0] }}
                  </span>
                </div>
                <span v-if="dev.player.currentSourceName" class="text-[11px] text-slate-500">
                  音源：{{ dev.player.currentSourceName }}
                </span>
              </div>
            </div>
            <div class="mt-3 space-y-1">
              <input
                type="range"
                min="0"
                :max="Math.max(1000, dev.player.durationMs || 0)"
                step="1000"
                :value="displayPositionMs(dev)"
                :disabled="!dev.player.durationMs || !dev.player.activeControl"
                class="h-1.5 w-full cursor-pointer accent-indigo-500 disabled:cursor-default disabled:opacity-40"
                @input="draggingPos[dev.id] = Number(($event.target as HTMLInputElement).value)"
                @change="commitSeek(dev.id, Number(($event.target as HTMLInputElement).value))"
              />
              <div class="flex items-center justify-between text-xs text-slate-400 tabular-nums">
                <span>{{ formatMs(displayPositionMs(dev)) }}</span>
                <span>{{ formatMs(dev.player.durationMs) }}</span>
              </div>
            </div>
          </template>
          <div v-else class="py-2 text-center text-sm text-slate-500">当前空闲，输入歌名或对小爱说「播放歌曲 ...」</div>
        </div>

        <!-- Controls -->
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-1.5">
            <button
              class="rounded-lg bg-slate-800 px-3 py-1.5 text-sm hover:bg-slate-700"
              @click="control(dev.id, 'prev')"
            >
              上一首
            </button>
            <button
              v-if="dev.player.phase === 'playing'"
              class="rounded-lg bg-indigo-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-indigo-500"
              @click="control(dev.id, 'pause')"
            >
              暂停
            </button>
            <button
              v-else
              class="rounded-lg bg-indigo-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-indigo-500"
              @click="control(dev.id, 'resume')"
            >
              播放
            </button>
            <button
              class="rounded-lg bg-slate-800 px-3 py-1.5 text-sm hover:bg-slate-700"
              @click="control(dev.id, 'next')"
            >
              下一首
            </button>
            <button
              class="rounded-lg bg-rose-900/50 px-3 py-1.5 text-sm text-rose-200 hover:bg-rose-800/60"
              @click="control(dev.id, 'stop')"
            >
              停止
            </button>
          </div>

          <select
            :value="dev.player.loopMode"
            class="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs text-slate-200"
            @change="control(dev.id, 'loop_mode', { loopMode: ($event.target as HTMLSelectElement).value })"
          >
            <option v-for="(label, mode) in LOOP_LABELS" :key="mode" :value="mode">{{ label }}</option>
          </select>
        </div>

        <!-- Volume -->
        <div class="flex items-center gap-3 text-xs text-slate-400">
          <span class="w-12 shrink-0">音量 {{ dev.player.volume }}</span>
          <input
            type="range"
            min="0"
            max="100"
            :value="dev.player.volume"
            class="w-full accent-indigo-500"
            @change="control(dev.id, 'volume', { volume: Number(($event.target as HTMLInputElement).value) })"
          />
        </div>

        <!-- Quick play -->
        <form class="flex gap-2" @submit.prevent="quickPlay(dev.id)">
          <input
            v-model="quickKeyword[dev.id]"
            type="text"
            placeholder="快速点歌（如：周杰伦 晴天）"
            class="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
          />
          <button
            type="submit"
            :disabled="busy[dev.id]"
            class="rounded-lg bg-emerald-600 px-3.5 py-1.5 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            {{ busy[dev.id] ? '解析中...' : '点播' }}
          </button>
        </form>

        <!-- Queue drawer -->
        <div class="border-t border-slate-800 pt-2">
          <div class="flex items-center justify-between text-xs text-slate-400">
            <button
              class="hover:text-white"
              @click="expandedQueue[dev.id] = !expandedQueue[dev.id]"
            >
              播放队列（{{ dev.player.queue.length }} 首）{{ expandedQueue[dev.id] ? '▲' : '▼' }}
            </button>
            <button
              v-if="dev.player.queue.length > 0"
              class="text-slate-500 hover:text-rose-400"
              @click="queueOp(dev.id, { op: 'clear' })"
            >
              清空队列
            </button>
          </div>
          <ul
            v-if="expandedQueue[dev.id] && dev.player.queue.length > 0"
            class="mt-2 max-h-56 divide-y divide-slate-800/80 overflow-y-auto rounded-lg bg-slate-950/60 text-xs"
          >
            <li
              v-for="(item, idx) in dev.player.queue"
              :key="item.queueId"
              class="flex items-center justify-between gap-2 px-3 py-2"
              :class="idx === dev.player.currentIndex ? 'bg-indigo-500/15 text-indigo-200' : 'text-slate-300'"
            >
              <button
                class="min-w-0 flex-1 truncate text-left hover:text-white"
                @click="queueOp(dev.id, { op: 'select', index: idx })"
              >
                <span class="mr-1.5 text-slate-500">{{ idx + 1 }}.</span>
                {{ item.track.title }}
                <span class="text-slate-500"> - {{ item.track.artist }}</span>
              </button>
              <button
                class="shrink-0 text-slate-500 hover:text-rose-400"
                @click="queueOp(dev.id, { op: 'remove', queueId: item.queueId })"
              >
                移除
              </button>
            </li>
          </ul>
        </div>
      </div>
    </div>
  </div>
</template>
