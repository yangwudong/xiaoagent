<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue';
import type { PlayerSnapshot } from '@xiaoagent/shared';

/**
 * Winamp-style spectrum bars. Band energies are precomputed server-side
 * (GET /api/devices/:id/spectrum) and replayed against the speaker's playback position,
 * so nothing is decoded in the browser and the speaker is not touched.
 */
const props = defineProps<{
  /** Speaker mode: device id + its player snapshot. */
  deviceId?: string;
  player?: PlayerSnapshot;
  /** Local mode (browser / Mac app): stream audio id + live position / playing state. */
  local?: { audioId: string | null; positionMs: () => number; playing: boolean };
  /** Extra latency compensation in ms (speaker output buffer). */
  offsetMs?: number;
  /** Number of bands drawn (the 16 analysed bands are interpolated). */
  displayBands?: number;
}>();

const currentAudioId = () => (props.local ? props.local.audioId : props.player?.currentAudioId ?? null);
const isPlaying = () => (props.local ? props.local.playing : props.player?.phase === 'playing');
const spectrumUrl = (audioId: string) =>
  props.local
    ? `/api/web-player/spectrum/${encodeURIComponent(audioId)}`
    : `/api/devices/${encodeURIComponent(props.deviceId ?? '')}/spectrum?audioId=${encodeURIComponent(audioId)}`;

interface SpectrumData {
  audioId: string;
  bands: number;
  fps: number;
  frames: number;
  data: Uint8Array;
}

const canvas = ref<HTMLCanvasElement | null>(null);
const status = ref<'idle' | 'loading' | 'ready' | 'error'>('idle');
let spectrum: SpectrumData | null = null;
let raf = 0;
let loadSeq = 0;
let bars = new Float32Array(16);
let peaks = new Float32Array(16);
let peakHold = new Float32Array(16);
let lastTs = 0;

const reducedMotion =
  typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

async function load(audioId: string | null) {
  const seq = ++loadSeq;
  spectrum = null;
  if (!audioId) {
    status.value = 'idle';
    return;
  }
  status.value = 'loading';
  // The server needs a moment after TRACK_PUSHED; retry a few times on 404.
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(spectrumUrl(audioId), { credentials: 'same-origin' });
      if (seq !== loadSeq) return;
      if (res.status === 404 && attempt < 3) {
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      if (!res.ok) break;
      const buf = new Uint8Array(await res.arrayBuffer());
      if (seq !== loadSeq) return;
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      if (buf.length < 8 || dv.getUint8(0) !== 1) break;
      const bands = dv.getUint8(1);
      const fps = dv.getUint8(2);
      const frames = dv.getUint32(4, true);
      spectrum = { audioId, bands, fps, frames, data: buf.subarray(8, 8 + frames * bands) };
      const shown = props.displayBands ?? bands;
      if (bars.length !== shown) {
        bars = new Float32Array(shown);
        peaks = new Float32Array(shown);
        peakHold = new Float32Array(shown);
      }
      status.value = 'ready';
      return;
    } catch {
      if (seq !== loadSeq) return;
    }
  }
  if (seq === loadSeq) status.value = 'error';
}

function positionMs(now: number): number {
  if (props.local) return props.local.positionMs();
  const p = props.player!;
  const base = p.positionMs || 0;
  if (p.phase !== 'playing' || !p.positionUpdatedAt) return base;
  const pos = base + Math.max(0, now - p.positionUpdatedAt);
  return p.durationMs > 0 ? Math.min(p.durationMs, pos) : pos;
}

function sampleFrame(posMs: number, out: Float32Array) {
  if (!spectrum) {
    out.fill(0);
    return;
  }
  const { bands, fps, frames, data } = spectrum;
  const t = ((posMs - (props.offsetMs ?? 0)) / 1000) * fps;
  const f0 = Math.max(0, Math.min(frames - 1, Math.floor(t)));
  const f1 = Math.min(frames - 1, f0 + 1);
  const frac = Math.min(1, Math.max(0, t - f0));
  const n = out.length;
  for (let i = 0; i < n; i++) {
    // map display band i onto the analysed bands (linear interpolation when n != bands)
    const pos = n === bands ? i : (i * (bands - 1)) / Math.max(1, n - 1);
    const b0 = Math.floor(pos);
    const b1 = Math.min(bands - 1, b0 + 1);
    const bf = pos - b0;
    const at = (f: number, b: number) => data[f * bands + b];
    const v0 = at(f0, b0) + (at(f0, b1) - at(f0, b0)) * bf;
    const v1 = at(f1, b0) + (at(f1, b1) - at(f1, b0)) * bf;
    out[i] = (v0 + (v1 - v0) * frac) / 255;
  }
}

const target = new Float32Array(128);

function draw(ts: number) {
  raf = requestAnimationFrame(draw);
  const el = canvas.value;
  if (!el) return;
  const dt = lastTs ? Math.min(0.1, (ts - lastTs) / 1000) : 0.016;
  lastTs = ts;

  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(el.clientWidth * dpr);
  const h = Math.round(el.clientHeight * dpr);
  if (el.width !== w || el.height !== h) {
    el.width = w;
    el.height = h;
  }
  const ctx = el.getContext('2d');
  if (!ctx) return;

  const n = bars.length;
  const playing = isPlaying() && status.value === 'ready';
  const tgt = target.subarray(0, n);
  if (playing) sampleFrame(positionMs(Date.now()), tgt);
  else tgt.fill(0);

  // Winamp feel: instant attack, smooth release; caps hold briefly then fall with gravity.
  for (let i = 0; i < n; i++) {
    const v = tgt[i];
    bars[i] = v > bars[i] ? v : Math.max(v, bars[i] - dt * 2.2);
    if (bars[i] >= peaks[i]) {
      peaks[i] = bars[i];
      peakHold[i] = 0.35;
    } else if (peakHold[i] > 0) {
      peakHold[i] -= dt;
    } else {
      peaks[i] = Math.max(bars[i], peaks[i] - dt * 0.9);
    }
  }

  ctx.clearRect(0, 0, w, h);
  const gap = Math.max(2 * dpr, Math.round(w / n / 6));
  const barW = (w - gap * (n - 1)) / n;
  const segH = 3 * dpr;
  const segGap = 1.5 * dpr;
  const segs = Math.max(4, Math.floor((h + segGap) / (segH + segGap)));
  const grad = ctx.createLinearGradient(0, h, 0, 0);
  grad.addColorStop(0, '#6366f1');
  grad.addColorStop(0.55, '#a855f7');
  grad.addColorStop(0.85, '#e879f9');
  grad.addColorStop(1, '#fb7185');

  for (let i = 0; i < n; i++) {
    const x = i * (barW + gap);
    const lit = Math.round(bars[i] * segs);
    // dim "unlit" LED track
    ctx.fillStyle = 'rgba(148,163,184,0.07)';
    for (let s = lit; s < segs; s++) {
      ctx.fillRect(x, h - (s + 1) * (segH + segGap) + segGap, barW, segH);
    }
    ctx.fillStyle = grad;
    for (let s = 0; s < lit; s++) {
      ctx.fillRect(x, h - (s + 1) * (segH + segGap) + segGap, barW, segH);
    }
    if (peaks[i] > 0.02) {
      const ps = Math.min(segs - 1, Math.round(peaks[i] * segs));
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      ctx.fillRect(x, h - (ps + 1) * (segH + segGap) + segGap, barW, segH * 0.8);
    }
  }
}

watch(
  currentAudioId,
  (id) => {
    if (id !== spectrum?.audioId) void load(id);
  },
  { immediate: true }
);

onMounted(() => {
  if (!reducedMotion) raf = requestAnimationFrame(draw);
});
onUnmounted(() => {
  loadSeq++;
  cancelAnimationFrame(raf);
});
</script>

<template>
  <div class="relative">
    <canvas ref="canvas" class="block h-full w-full" aria-hidden="true" />
    <span
      v-if="status === 'loading' && isPlaying()"
      class="absolute inset-0 flex items-center justify-center text-[10px] text-slate-500"
    >
      频谱分析中…
    </span>
  </div>
</template>
