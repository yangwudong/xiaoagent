<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { AlarmClock, Headphones, LoaderCircle, Pause, Play, RotateCcw, RotateCw, SkipBack, SkipForward, Volume2, VolumeX, X } from '@lucide/vue';
import { formatMs } from '../api';
import { closePlayer, isNativeApp, next, prev, seekTo, setRate, setSleep, setVolume, skip, togglePlay, webPlayer } from '../webPlayer';
import { rangePct } from '../ui';
import CoverArt from './ui/CoverArt.vue';

const RATES = [0.8, 1, 1.25, 1.5, 2];
const SLEEP = [15, 30, 45, 60];
const dragging = ref<number | null>(null);
const menu = ref<'rate' | 'sleep' | null>(null);
const now = ref(Date.now());
let tick: ReturnType<typeof setInterval> | null = null;
onMounted(() => (tick = setInterval(() => (now.value = Date.now()), 15_000)));
onUnmounted(() => tick && clearInterval(tick));

const pos = computed(() => dragging.value ?? webPlayer.positionMs);
const subtitle = computed(() => {
  const al = webPlayer.album;
  if (al) return `${al.title} · ${al.index + 1}/${al.episodeCount}`;
  return webPlayer.track?.artist ?? '';
});
const sleepLeft = computed(() => (webPlayer.sleepAt ? Math.max(1, Math.ceil((webPlayer.sleepAt - now.value) / 60_000)) : 0));

function commitSeek(v: number) {
  dragging.value = null;
  seekTo(v);
}
</script>

<template>
  <div
    v-if="webPlayer.visible && !isNativeApp()"
    class="fixed inset-x-0 bottom-[calc(3.5rem+env(safe-area-inset-bottom))] z-40 border-t border-white/[0.06] bg-slate-950/90 backdrop-blur-xl md:bottom-0"
  >
    <input
      type="range"
      class="range absolute inset-x-0 -top-1.5 h-3 w-full cursor-pointer"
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
    <div class="mx-auto flex max-w-6xl items-center gap-3 px-4 py-2.5">
      <CoverArt :src="webPlayer.track?.picUrl" :lookup="webPlayer.track ?? undefined" size="size-11" :spinning="webPlayer.playing" />
      <div class="min-w-0 flex-1">
        <div class="flex items-center gap-1.5">
          <span class="chip chip-brand shrink-0 px-1.5 py-px text-[10px]"><Headphones class="size-3" /> 本机</span>
          <span class="truncate text-sm font-medium text-white" :title="webPlayer.track?.title">{{ webPlayer.track?.title ?? '加载中…' }}</span>
        </div>
        <div class="truncate text-[11px] text-slate-500">
          <span class="font-mono tabular-nums">{{ formatMs(pos) }} / {{ formatMs(webPlayer.durationMs) }}</span>
          · {{ subtitle }}
          <span v-if="webPlayer.error" class="text-rose-300"> · {{ webPlayer.error }}</span>
        </div>
      </div>

      <div class="flex items-center gap-0.5">
        <button class="btn-icon hidden sm:inline-flex" aria-label="后退 15 秒" data-tip="后退 15 秒" @click="skip(-15)"><RotateCcw /></button>
        <button class="btn-icon" aria-label="上一集" @click="prev()"><SkipBack /></button>
        <button class="btn-icon size-10 bg-brand-500/20 text-brand-200 hover:bg-brand-500/30" :aria-label="webPlayer.playing ? '暂停' : '播放'" @click="togglePlay()">
          <LoaderCircle v-if="webPlayer.loading" class="animate-spin" />
          <Pause v-else-if="webPlayer.playing" />
          <Play v-else />
        </button>
        <button class="btn-icon" aria-label="下一集" @click="next()"><SkipForward /></button>
        <button class="btn-icon hidden sm:inline-flex" aria-label="快进 30 秒" data-tip="快进 30 秒" @click="skip(30)"><RotateCw /></button>
      </div>

      <div class="relative hidden items-center gap-1 md:flex">
        <button class="btn btn-ghost btn-sm w-12 font-mono" aria-label="倍速" @click="menu = menu === 'rate' ? null : 'rate'">{{ webPlayer.rate }}×</button>
        <button class="btn-icon" :class="webPlayer.sleepAt ? 'w-auto gap-1 px-2 text-amber-300' : ''" aria-label="定时关闭" @click="menu = menu === 'sleep' ? null : 'sleep'">
          <AlarmClock /><span v-if="webPlayer.sleepAt" class="font-mono text-[11px]">{{ sleepLeft }}分</span>
        </button>
        <button class="btn-icon" :aria-label="webPlayer.volume ? '静音' : '取消静音'" @click="setVolume(webPlayer.volume ? 0 : 1)">
          <VolumeX v-if="!webPlayer.volume" /><Volume2 v-else />
        </button>
        <input
          type="range"
          class="range w-20"
          min="0"
          max="100"
          :value="Math.round(webPlayer.volume * 100)"
          :style="{ '--pct': `${webPlayer.volume * 100}%` }"
          aria-label="音量"
          @input="setVolume(Number(($event.target as HTMLInputElement).value) / 100)"
        />
        <div v-if="menu" class="absolute bottom-full right-0 mb-2 w-36 rounded-xl border border-white/10 bg-slate-950/95 p-1 text-xs shadow-2xl">
          <template v-if="menu === 'rate'">
            <button
              v-for="r in RATES"
              :key="r"
              class="block w-full rounded-lg px-3 py-1.5 text-left hover:bg-white/[0.06]"
              :class="r === webPlayer.rate ? 'text-brand-300' : 'text-slate-200'"
              @click="setRate(r); menu = null"
            >{{ r }}×</button>
          </template>
          <template v-else>
            <button v-for="m in SLEEP" :key="m" class="block w-full rounded-lg px-3 py-1.5 text-left text-slate-200 hover:bg-white/[0.06]" @click="setSleep(m); menu = null">
              {{ m }} 分钟后停止
            </button>
            <button v-if="webPlayer.sleepAt" class="block w-full rounded-lg px-3 py-1.5 text-left text-rose-300 hover:bg-white/[0.06]" @click="setSleep(null); menu = null">取消定时</button>
          </template>
        </div>
      </div>

      <button class="btn-icon text-slate-500" aria-label="关闭本机播放" data-tip="关闭本机播放" @click="closePlayer()"><X /></button>
    </div>
  </div>
</template>
