<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import {
  Activity,
  AlarmClock,
  AudioWaveform,
  ChevronDown,
  CircleExclamationPoint,
  Heart,
  ListMusic,
  ListX,
  LoaderCircle,
  Pause,
  Play,
  Plus,
  Radar,
  Search,
  SkipBack,
  SkipForward,
  Speaker,
  Square,
  Trash,
  Volume1,
  Volume2,
  VolumeX,
  WifiOff,
} from '@lucide/vue';
import type { DeviceWithPlayer } from '@xiaoagent/shared';
import {
  api,
  formatMs,
  formatRelativeSec,
  formatUptime,
} from '../api';
import { confirmDialog } from '../confirm';
import { loadPref, LOOP_META, LOOP_ORDER, PHASE_META, rangePct, savePref } from '../ui';
import CoverArt from './ui/CoverArt.vue';
import EqBars from './ui/EqBars.vue';
import SpectrumBars from './ui/SpectrumBars.vue';
import PlatformBadge from './ui/PlatformBadge.vue';

defineProps<{
  devices: DeviceWithPlayer[];
}>();

const emit = defineEmits<{
  notify: [msg: string, isError?: boolean];
  refresh: [];
  goto: [tab: 'devices' | 'search'];
}>();

type ControlAction =
  | 'pause'
  | 'resume'
  | 'stop'
  | 'next'
  | 'prev'
  | 'seek'
  | 'volume'
  | 'loop_mode'
  | 'ping';

const quickKeyword = ref<Record<string, string>>({});
const expandedQueue = ref<Record<string, boolean>>({});
const busy = ref<Record<string, boolean>>({});
const pending = ref<Record<string, ControlAction | null>>({});
const draggingPos = ref<Record<string, number | undefined>>({});
const draggingVol = ref<Record<string, number | undefined>>({});
const premuteVol = ref<Record<string, number>>({});
const nowMs = ref(Date.now());
const showSpectrum = ref(loadPref<boolean>('players.spectrum', true));

function toggleSpectrum() {
  showSpectrum.value = !showSpectrum.value;
  savePref('players.spectrum', showSpectrum.value);
}

let tickTimer: ReturnType<typeof setInterval> | null = null;
onMounted(() => {
  tickTimer = setInterval(() => {
    nowMs.value = Date.now();
  }, 1000);
});
onUnmounted(() => {
  if (tickTimer) clearInterval(tickTimer);
});

function current(dev: DeviceWithPlayer) {
  return dev.player.queue[dev.player.currentIndex];
}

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

function displayVolume(dev: DeviceWithPlayer): number {
  return draggingVol.value[dev.id] ?? dev.player.volume;
}

async function control(deviceId: string, action: ControlAction, extra: Record<string, unknown> = {}) {
  pending.value[deviceId] = action;
  try {
    await api(`/api/devices/${deviceId}/control`, {
      method: 'POST',
      body: JSON.stringify({ action, ...extra }),
    });
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    if (pending.value[deviceId] === action) pending.value[deviceId] = null;
  }
}

function cycleLoop(dev: DeviceWithPlayer) {
  const idx = LOOP_ORDER.indexOf(dev.player.loopMode);
  const next = LOOP_ORDER[(idx + 1) % LOOP_ORDER.length];
  void control(dev.id, 'loop_mode', { loopMode: next });
  emit('notify', `${dev.name}：${LOOP_META[next].label}`);
}

async function commitSeek(deviceId: string, value: number) {
  await control(deviceId, 'seek', { positionMs: value });
  draggingPos.value[deviceId] = undefined;
}

async function commitVolume(deviceId: string, value: number) {
  await control(deviceId, 'volume', { volume: value });
  draggingVol.value[deviceId] = undefined;
}

function toggleMute(dev: DeviceWithPlayer) {
  if (dev.player.volume > 0) {
    premuteVol.value[dev.id] = dev.player.volume;
    void commitVolume(dev.id, 0);
  } else {
    void commitVolume(dev.id, premuteVol.value[dev.id] || 30);
  }
}

function nudgeVolume(dev: DeviceWithPlayer, delta: number) {
  const v = Math.max(0, Math.min(100, dev.player.volume + delta));
  if (v !== dev.player.volume) void commitVolume(dev.id, v);
}

function rttClass(rtt: number | null | undefined): string {
  if (rtt === null || rtt === undefined) return 'text-slate-500';
  if (rtt < 50) return 'text-emerald-400';
  if (rtt < 150) return 'text-amber-300';
  return 'text-rose-400';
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
    emit('notify', `已点播：${res.track?.title ?? kw}${res.track?.artist ? ` - ${res.track.artist}` : ''}`);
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

const SLEEP_CHOICES = [15, 30, 45, 60, 90];
const sleepMenuFor = ref<string | null>(null);

async function setSleep(dev: DeviceWithPlayer, minutes: number | null) {
  sleepMenuFor.value = null;
  try {
    await api(`/api/devices/${dev.id}/sleep`, { method: 'POST', body: JSON.stringify({ minutes }) });
    emit('notify', minutes ? `${minutes} 分钟后停止播放` : '已取消定时');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

function sleepLeft(dev: DeviceWithPlayer): string {
  const at = dev.player.sleepAt;
  if (!at) return '';
  const min = Math.max(0, Math.ceil((at - nowMs.value) / 60_000));
  return min >= 60 ? `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}` : `${min} 分`;
}

async function clearQueue(dev: DeviceWithPlayer) {
  const ok = await confirmDialog({
    title: `清空「${dev.name}」的播放队列？`,
    message: `将移除队列中全部 ${dev.player.queue.length} 首歌曲，正在播放的歌曲也会停止。`,
    confirmText: '清空',
    danger: true,
  });
  if (ok) await queueOp(dev.id, { op: 'clear' });
}

async function favoriteCurrent(dev: DeviceWithPlayer) {
  const item = current(dev);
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
    <!-- Empty -->
    <div v-if="devices.length === 0" class="card empty-state">
      <div class="empty-state-icon"><Speaker /></div>
      <div>
        <div class="font-medium text-white">还没有接入音箱</div>
        <p class="section-hint mt-1">添加音箱生成部署 Token，在小爱音箱上运行 xiaoagent-speaker 即可接入。</p>
      </div>
      <button class="btn btn-primary" @click="emit('goto', 'devices')">
        <Plus /> 添加第一台音箱
      </button>
    </div>

    <div class="grid gap-4 lg:grid-cols-2">
      <article
        v-for="dev in devices"
        :key="dev.id"
        class="card relative flex flex-col gap-4 p-5 transition"
        :class="dev.player.online ? '' : 'opacity-80'"
      >
        <!-- Header -->
        <header class="flex items-start justify-between gap-3">
          <div class="flex min-w-0 items-center gap-3">
            <div
              class="flex size-10 shrink-0 items-center justify-center rounded-xl border"
              :class="
                dev.player.online
                  ? 'border-brand-500/30 bg-brand-500/15 text-brand-300'
                  : 'border-white/[0.06] bg-slate-800/60 text-slate-500'
              "
            >
              <Speaker class="size-5" />
            </div>
            <div class="min-w-0">
              <div class="flex flex-wrap items-center gap-1.5">
                <h2 class="truncate text-base font-semibold text-white">{{ dev.name }}</h2>

                <!-- Status + RTT pill with hover diagnostics popover -->
                <div class="group/diag relative inline-flex">
                  <button
                    type="button"
                    class="chip transition"
                    :class="dev.player.online ? 'chip-ok hover:border-emerald-400/50' : 'chip-muted'"
                    :aria-label="dev.player.online ? '连接诊断（点击测延迟）' : '设备离线'"
                    @click="dev.player.online && control(dev.id, 'ping')"
                  >
                    <span class="status-dot size-1.5" :class="dev.player.online ? 'is-live bg-emerald-400' : 'bg-slate-500'" />
                    {{ dev.player.online ? '在线' : '离线' }}
                    <span
                      v-if="dev.player.online && dev.player.telemetry?.lastRttMs != null"
                      class="border-l border-emerald-500/30 pl-1 font-mono tabular-nums"
                      :class="rttClass(dev.player.telemetry?.lastRttMs)"
                    >
                      <LoaderCircle v-if="pending[dev.id] === 'ping'" class="inline size-3 animate-spin" />
                      <template v-else>{{ dev.player.telemetry.lastRttMs }}ms</template>
                    </span>
                  </button>

                  <div
                    class="pointer-events-none invisible absolute left-0 top-full z-30 w-72 pt-2 opacity-0 transition-all duration-150 group-hover/diag:pointer-events-auto group-hover/diag:visible group-hover/diag:opacity-100"
                  >
                    <div class="rounded-xl border border-white/10 bg-slate-950/95 p-3.5 text-xs shadow-2xl backdrop-blur">
                      <div class="mb-2 flex items-center justify-between border-b border-white/[0.06] pb-2">
                        <span class="flex items-center gap-1.5 font-medium text-slate-200">
                          <Activity class="size-3.5 text-brand-400" /> 连接与运行诊断
                        </span>
                        <button
                          v-if="dev.player.online"
                          type="button"
                          :disabled="pending[dev.id] === 'ping'"
                          class="btn btn-secondary btn-sm"
                          @click.stop="control(dev.id, 'ping')"
                        >
                          <LoaderCircle v-if="pending[dev.id] === 'ping'" class="animate-spin" />
                          <Radar v-else />
                          测延迟
                        </button>
                      </div>
                      <dl class="grid grid-cols-2 gap-x-3 gap-y-1.5 font-mono text-[11px]">
                        <dt class="text-slate-500">RPC 延迟</dt>
                        <dd class="text-right font-semibold tabular-nums" :class="rttClass(dev.player.telemetry?.lastRttMs)">
                          {{ dev.player.telemetry?.lastRttMs != null ? `${dev.player.telemetry.lastRttMs} ms` : '—' }}
                        </dd>
                        <dt class="text-slate-500">持续在线</dt>
                        <dd class="text-right tabular-nums text-slate-200">
                          {{ dev.player.online ? formatUptime(dev.player.telemetry?.connectedAt, nowMs) : '离线' }}
                        </dd>
                        <dt class="text-slate-500">最近取链</dt>
                        <dd class="text-right tabular-nums text-slate-200">
                          {{ dev.player.telemetry?.lastResolveMs != null ? `${dev.player.telemetry.lastResolveMs} ms` : '—' }}
                        </dd>
                        <dt class="text-slate-500">通道加密</dt>
                        <dd class="text-right" :class="dev.player.telemetry?.secure ? 'text-emerald-400' : 'text-amber-300'">
                          {{ dev.player.telemetry?.secure == null ? '—' : dev.player.telemetry.secure ? 'wss · 证书钉扎' : 'ws 明文' }}
                        </dd>
                        <dt class="text-slate-500">连接来源</dt>
                        <dd class="truncate text-right text-slate-300">{{ dev.player.telemetry?.remoteIp || '—' }}</dd>
                        <dt class="text-slate-500">Agent / Proto</dt>
                        <dd class="text-right text-slate-300">
                          v{{ dev.agentVersion || '-' }} / v{{ dev.player.telemetry?.proto ?? '-' }}
                        </dd>
                        <dt class="text-slate-500">事件 / 丢序</dt>
                        <dd class="text-right tabular-nums text-slate-300">
                          #{{ dev.player.telemetry?.eventSeq ?? 0 }} /
                          <span :class="(dev.player.telemetry?.seqGaps ?? 0) > 0 ? 'text-amber-400' : ''">
                            {{ dev.player.telemetry?.seqGaps ?? 0 }}
                          </span>
                        </dd>
                        <dt class="text-slate-500">重连 / Epoch</dt>
                        <dd class="text-right tabular-nums text-slate-300">
                          {{ dev.player.telemetry?.reconnectCount ?? 0 }} / #{{ dev.player.epoch }}
                        </dd>
                        <dt class="text-slate-500">最近活跃</dt>
                        <dd class="text-right text-slate-300">
                          {{ formatRelativeSec(dev.player.telemetry?.lastEventAt, nowMs) }}
                        </dd>
                        <dt class="text-slate-500">语音控制态</dt>
                        <dd class="text-right" :class="dev.player.activeControl ? 'text-emerald-400' : 'text-slate-400'">
                          {{ dev.player.activeControl ? '接管中' : '放行' }}
                        </dd>
                      </dl>
                    </div>
                  </div>
                </div>

                <span v-if="dev.player.online" class="chip" :class="PHASE_META[dev.player.phase].cls">
                  <component
                    :is="PHASE_META[dev.player.phase].icon"
                    :class="dev.player.phase === 'loading' ? 'animate-spin' : ''"
                  />
                  {{ PHASE_META[dev.player.phase].label }}
                </span>
              </div>
              <p class="mt-0.5 truncate text-[11px] text-slate-500">
                {{ dev.model || '未绑定' }} · SN {{ dev.sn || '待首次连接绑定' }} · ROM {{ dev.rom || '-' }}
              </p>
            </div>
          </div>
        </header>

        <!-- Alert -->
        <div
          v-if="dev.player.alert"
          class="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
        >
          <CircleExclamationPoint class="mt-px size-3.5 shrink-0" />
          {{ dev.player.alert }}
        </div>

        <!-- Now playing -->
        <section class="card-inset p-3.5">
          <template v-if="current(dev)">
            <div class="flex items-center gap-3.5">
              <CoverArt
                :src="current(dev)!.track.picUrl"
                :lookup="current(dev)!.track"
                size="size-16"
                rounded="rounded-xl"
                :spinning="dev.player.phase === 'playing'"
              />
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-2">
                  <EqBars :playing="dev.player.phase === 'playing'" />
                  <div class="truncate font-semibold text-white" :title="current(dev)!.track.title">
                    {{ current(dev)!.track.title }}
                  </div>
                </div>
                <div class="mt-0.5 truncate text-xs text-slate-400">
                  {{ current(dev)!.track.artist || '未知歌手' }}
                  <span v-if="current(dev)!.track.album" class="text-slate-500"> · {{ current(dev)!.track.album }}</span>
                </div>
                <div class="mt-1.5 flex flex-wrap items-center gap-1.5">
                  <PlatformBadge :platform="current(dev)!.track.platform" size="xs" />
                  <span class="chip chip-brand px-1.5 py-px font-mono text-[10px]">
                    {{ dev.player.currentQuality || dev.qualityPref[0] }}
                  </span>
                  <span v-if="dev.player.currentSourceName" class="truncate text-[10px] text-slate-500">
                    via {{ dev.player.currentSourceName }}
                  </span>
                </div>
              </div>
              <div class="relative shrink-0">
                <button
                  class="btn-icon"
                  :class="dev.player.sleepAt ? 'w-auto gap-1 px-2 text-amber-300' : 'text-slate-500'"
                  :data-tip="dev.player.sleepAt ? '定时关闭（点击修改）' : '定时关闭'"
                  aria-label="定时关闭"
                  @click="sleepMenuFor = sleepMenuFor === dev.id ? null : dev.id"
                >
                  <AlarmClock />
                  <span v-if="dev.player.sleepAt" class="font-mono text-[11px] tabular-nums">{{ sleepLeft(dev) }}</span>
                </button>
                <div
                  v-if="sleepMenuFor === dev.id"
                  class="absolute right-0 top-full z-30 mt-1 w-36 rounded-xl border border-white/10 bg-slate-950/95 p-1 text-xs shadow-2xl backdrop-blur"
                >
                  <button
                    v-for="m in SLEEP_CHOICES"
                    :key="m"
                    class="block w-full rounded-lg px-3 py-1.5 text-left text-slate-200 hover:bg-white/[0.06]"
                    @click="setSleep(dev, m)"
                  >
                    {{ m }} 分钟后停止
                  </button>
                  <button
                    v-if="dev.player.sleepAt"
                    class="block w-full rounded-lg px-3 py-1.5 text-left text-rose-300 hover:bg-white/[0.06]"
                    @click="setSleep(dev, null)"
                  >
                    取消定时
                  </button>
                </div>
              </div>
              <button
                class="btn-icon shrink-0"
                :class="showSpectrum ? 'text-brand-300' : 'text-slate-500'"
                :data-tip="showSpectrum ? '隐藏频谱' : '显示频谱'"
                :aria-label="showSpectrum ? '隐藏频谱' : '显示频谱'"
                :aria-pressed="showSpectrum"
                @click="toggleSpectrum"
              >
                <AudioWaveform />
              </button>
              <button
                class="btn-icon -ml-2 shrink-0 text-slate-400 hover:text-pink-400"
                data-tip="收藏当前歌曲"
                aria-label="收藏当前歌曲"
                @click="favoriteCurrent(dev)"
              >
                <Heart />
              </button>
            </div>

            <SpectrumBars
              v-if="showSpectrum"
              :device-id="dev.id"
              :player="dev.player"
              class="mt-3 h-14"
            />

            <div class="mt-3">
              <input
                type="range"
                class="range"
                min="0"
                :max="Math.max(1000, dev.player.durationMs || 0)"
                step="1000"
                :value="displayPositionMs(dev)"
                :style="{ '--pct': rangePct(displayPositionMs(dev), dev.player.durationMs) }"
                :disabled="!dev.player.durationMs || !dev.player.activeControl"
                :title="dev.player.activeControl ? '拖动跳转' : '当前非 XiaoAgent 接管播放，无法跳转'"
                @input="draggingPos[dev.id] = Number(($event.target as HTMLInputElement).value)"
                @change="commitSeek(dev.id, Number(($event.target as HTMLInputElement).value))"
              />
              <div class="mt-1 flex items-center justify-between font-mono text-[11px] tabular-nums text-slate-500">
                <span :class="draggingPos[dev.id] !== undefined ? 'text-brand-300' : ''">
                  {{ formatMs(displayPositionMs(dev)) }}
                </span>
                <span>{{ formatMs(dev.player.durationMs) }}</span>
              </div>
            </div>
          </template>
          <div v-else-if="!dev.player.online" class="flex flex-col items-center gap-1.5 py-4 text-center text-sm text-slate-500">
            <WifiOff class="size-5" />
            音箱离线，请检查音箱电源与 xiaoagent-speaker 进程
          </div>
          <div v-else class="flex flex-col items-center gap-1.5 py-4 text-center text-sm text-slate-500">
            <ListMusic class="size-5 text-slate-600" />
            <span>当前空闲 · 在下方点歌，或对小爱说「播放歌曲 …」</span>
          </div>
        </section>

        <!-- Transport controls -->
        <div class="flex items-center justify-between gap-2">
          <button
            class="btn-icon"
            :class="dev.player.loopMode !== 'list' ? 'text-brand-300' : ''"
            :data-tip="`${LOOP_META[dev.player.loopMode].label}（点击切换）`"
            :aria-label="LOOP_META[dev.player.loopMode].label"
            :disabled="!dev.player.online"
            @click="cycleLoop(dev)"
          >
            <component :is="LOOP_META[dev.player.loopMode].icon" />
          </button>

          <div class="flex items-center gap-1.5">
            <button
              class="btn-icon size-10"
              data-tip="上一首"
              aria-label="上一首"
              :disabled="!dev.player.online || dev.player.queue.length === 0"
              @click="control(dev.id, 'prev')"
            >
              <SkipBack class="size-5 fill-current" />
            </button>
            <button
              class="flex size-12 items-center justify-center rounded-full bg-linear-to-br from-brand-500 to-accent-500 text-white shadow-lg shadow-brand-500/30 transition hover:scale-105 hover:shadow-brand-500/50 active:scale-95 disabled:pointer-events-none disabled:opacity-40"
              :aria-label="dev.player.phase === 'playing' ? '暂停' : '播放'"
              :disabled="!dev.player.online || pending[dev.id] === 'pause' || pending[dev.id] === 'resume'"
              @click="control(dev.id, dev.player.phase === 'playing' ? 'pause' : 'resume')"
            >
              <LoaderCircle
                v-if="dev.player.phase === 'loading' || pending[dev.id] === 'pause' || pending[dev.id] === 'resume'"
                class="size-5 animate-spin"
              />
              <Pause v-else-if="dev.player.phase === 'playing'" class="size-5 fill-current" />
              <Play v-else class="ml-0.5 size-5 fill-current" />
            </button>
            <button
              class="btn-icon size-10"
              data-tip="下一首"
              aria-label="下一首"
              :disabled="!dev.player.online || dev.player.queue.length === 0"
              @click="control(dev.id, 'next')"
            >
              <SkipForward class="size-5 fill-current" />
            </button>
          </div>

          <button
            class="btn-icon hover:bg-rose-500/10 hover:text-rose-400"
            data-tip="停止播放"
            aria-label="停止播放"
            :disabled="!dev.player.online || dev.player.phase === 'idle'"
            @click="control(dev.id, 'stop')"
          >
            <Square class="fill-current" />
          </button>
        </div>

        <!-- Volume -->
        <div class="flex items-center gap-2.5">
          <button
            class="btn-icon btn-icon-sm"
            :data-tip="dev.player.volume === 0 ? '取消静音' : '静音'"
            :aria-label="dev.player.volume === 0 ? '取消静音' : '静音'"
            :disabled="!dev.player.online"
            @click="toggleMute(dev)"
          >
            <VolumeX v-if="displayVolume(dev) === 0" class="text-rose-400" />
            <Volume1 v-else-if="displayVolume(dev) < 50" />
            <Volume2 v-else />
          </button>
          <input
            type="range"
            class="range"
            min="0"
            max="100"
            :value="displayVolume(dev)"
            :style="{ '--pct': `${displayVolume(dev)}%` }"
            :disabled="!dev.player.online"
            aria-label="音量"
            @input="draggingVol[dev.id] = Number(($event.target as HTMLInputElement).value)"
            @change="commitVolume(dev.id, Number(($event.target as HTMLInputElement).value))"
            @keydown.up.prevent="nudgeVolume(dev, 5)"
            @keydown.down.prevent="nudgeVolume(dev, -5)"
          />
          <span class="w-8 shrink-0 text-right font-mono text-xs tabular-nums text-slate-400">{{ displayVolume(dev) }}</span>
        </div>

        <!-- Quick play -->
        <form class="flex gap-2" @submit.prevent="quickPlay(dev.id)">
          <div class="input-icon-wrap flex-1">
            <Search />
            <input
              v-model="quickKeyword[dev.id]"
              type="text"
              enterkeyhint="go"
              placeholder="快速点歌，如：周杰伦 晴天"
              class="input"
              :disabled="!dev.player.online"
            />
          </div>
          <button
            type="submit"
            :disabled="busy[dev.id] || !dev.player.online || !(quickKeyword[dev.id] ?? '').trim()"
            class="btn btn-primary"
          >
            <LoaderCircle v-if="busy[dev.id]" class="animate-spin" />
            <Play v-else class="fill-current" />
            {{ busy[dev.id] ? '解析中' : '点播' }}
          </button>
        </form>

        <!-- Queue drawer -->
        <section class="-mx-5 -mb-5 border-t border-white/[0.05]">
          <div class="flex items-center justify-between px-5 py-2.5">
            <button
              class="flex items-center gap-1.5 text-xs font-medium text-slate-400 transition hover:text-white"
              :aria-expanded="!!expandedQueue[dev.id]"
              @click="expandedQueue[dev.id] = !expandedQueue[dev.id]"
            >
              <ListMusic class="size-3.5" />
              播放队列
              <span class="chip chip-muted px-1.5 py-0 tabular-nums">{{ dev.player.queue.length }}</span>
              <ChevronDown class="size-3.5 transition-transform" :class="expandedQueue[dev.id] ? 'rotate-180' : ''" />
            </button>
            <button
              v-if="dev.player.queue.length > 0"
              class="btn btn-ghost btn-sm hover:text-rose-400"
              @click="clearQueue(dev)"
            >
              <ListX /> 清空
            </button>
          </div>
          <div
            class="grid transition-[grid-template-rows] duration-200"
            :class="expandedQueue[dev.id] ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'"
          >
            <div class="overflow-hidden">
              <p v-if="dev.player.queue.length === 0" class="px-5 pb-4 text-center text-xs text-slate-500">
                队列为空，可在「搜歌点播」中将歌曲加入队列
              </p>
              <ul v-else class="max-h-64 overflow-y-auto px-2 pb-2">
                <li
                  v-for="(item, idx) in dev.player.queue"
                  :key="item.queueId"
                  class="group flex items-center gap-2.5 rounded-lg px-3 py-1.5 text-xs transition"
                  :class="idx === dev.player.currentIndex ? 'bg-brand-500/12 text-white' : 'text-slate-300 hover:bg-white/[0.04]'"
                  @dblclick="queueOp(dev.id, { op: 'select', index: idx })"
                >
                  <span class="flex w-5 shrink-0 justify-center font-mono text-[10px] text-slate-500">
                    <EqBars v-if="idx === dev.player.currentIndex" :playing="dev.player.phase === 'playing'" :bars="3" />
                    <template v-else>
                      <span class="group-hover:hidden">{{ idx + 1 }}</span>
                      <button
                        class="hidden text-brand-300 group-hover:inline"
                        aria-label="播放此曲"
                        @click="queueOp(dev.id, { op: 'select', index: idx })"
                      >
                        <Play class="size-3 fill-current" />
                      </button>
                    </template>
                  </span>
                  <button
                    class="min-w-0 flex-1 truncate text-left"
                    title="点击播放此曲"
                    @click="queueOp(dev.id, { op: 'select', index: idx })"
                  >
                    <span :class="idx === dev.player.currentIndex ? 'font-medium text-brand-200' : ''">{{ item.track.title }}</span>
                    <span class="text-slate-500"> · {{ item.track.artist || '未知歌手' }}</span>
                  </button>
                  <PlatformBadge :platform="item.track.platform" size="xs" class="hidden sm:inline-flex" />
                  <button
                    class="btn-icon btn-icon-sm opacity-0 hover:text-rose-400 group-hover:opacity-100 focus:opacity-100"
                    aria-label="从队列移除"
                    @click="queueOp(dev.id, { op: 'remove', queueId: item.queueId })"
                  >
                    <Trash />
                  </button>
                </li>
              </ul>
            </div>
          </div>
        </section>
      </article>
    </div>
  </div>
</template>
