<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue';
import {
  CircleCheck,
  Ear,
  LoaderCircle,
  LockKeyhole,
  Radar,
  RefreshCw,
  ShieldCheck,
  Speaker,
  Wifi,
  X,
} from '@lucide/vue';
import type { DiscoveredSpeaker } from '@xiaoagent/shared';
import { api } from '../api';

const emit = defineEmits<{
  notify: [msg: string, isError?: boolean];
  paired: [];
}>();

type Step = 'scan' | 'code' | 'done';

const step = ref<Step>('scan');
const subnet = ref('');
const certSha256 = ref('');
const wssUrl = ref<string | null>(null);
const scanning = ref(false);
const scanned = ref(false);
const scanMs = ref<number | null>(null);
const speakers = ref<DiscoveredSpeaker[]>([]);
const manualIp = ref('');
const starting = ref<string | null>(null);
const pairingId = ref<string | null>(null);
const target = ref<DiscoveredSpeaker | null>(null);
const deviceName = ref('');
const digits = ref<string[]>(['', '', '', '', '', '']);
const digitInputs = ref<HTMLInputElement[]>([]);
const nameInput = ref<HTMLInputElement | null>(null);
const confirming = ref(false);
const codeError = ref<string | null>(null);
const remaining = ref(90);
let countdown: ReturnType<typeof setInterval> | null = null;

const code = computed(() => digits.value.join(''));
const fingerprintShort = computed(() =>
  certSha256.value ? certSha256.value.slice(0, 16).replace(/(.{4})/g, '$1 ').trim() : ''
);

onMounted(async () => {
  try {
    const info = await api<{ defaultSubnet: string | null; certSha256: string; wssUrl: string | null }>('/api/pairing/info');
    subnet.value = info.defaultSubnet ?? '';
    certSha256.value = info.certSha256;
    wssUrl.value = info.wssUrl;
  } catch {
    // older server
  }
});
onUnmounted(() => stopCountdown());

function stopCountdown() {
  if (countdown) clearInterval(countdown);
  countdown = null;
}

async function scan() {
  scanning.value = true;
  try {
    const res = await api<{ speakers: DiscoveredSpeaker[]; elapsedMs: number }>('/api/pairing/scan', {
      method: 'POST',
      body: JSON.stringify({ subnet: subnet.value.trim() || undefined }),
    });
    speakers.value = res.speakers;
    scanMs.value = res.elapsedMs;
    scanned.value = true;
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    scanning.value = false;
  }
}

async function start(ip: string) {
  starting.value = ip;
  codeError.value = null;
  try {
    const res = await api<{ pairingId: string; speaker: DiscoveredSpeaker }>('/api/pairing/start', {
      method: 'POST',
      body: JSON.stringify({ ip }),
    });
    pairingId.value = res.pairingId;
    target.value = res.speaker;
    deviceName.value = deviceName.value || '';
    digits.value = ['', '', '', '', '', ''];
    step.value = 'code';
    remaining.value = 90;
    stopCountdown();
    countdown = setInterval(() => {
      remaining.value -= 1;
      if (remaining.value <= 0) {
        stopCountdown();
        codeError.value = '配对码已过期，请重新开始';
      }
    }, 1000);
    await nextTick();
    nameInput.value?.focus();
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    starting.value = null;
  }
}

function onDigit(i: number, ev: Event) {
  const el = ev.target as HTMLInputElement;
  const v = el.value.replace(/\D/g, '');
  if (v.length > 1) {
    // pasted the whole code
    v.slice(0, 6)
      .split('')
      .forEach((d, k) => (digits.value[k] = d));
    digitInputs.value[Math.min(5, v.length - 1)]?.focus();
  } else {
    digits.value[i] = v;
    if (v && i < 5) digitInputs.value[i + 1]?.focus();
  }
  codeError.value = null;
  if (code.value.length === 6) void confirm();
}

function onKey(i: number, ev: KeyboardEvent) {
  if (ev.key === 'Backspace' && !digits.value[i] && i > 0) {
    digitInputs.value[i - 1]?.focus();
    digits.value[i - 1] = '';
  }
}

/** Empty name -> distinguishable default instead of N identical 「小爱音箱」. */
function finalName(): string {
  return deviceName.value.trim() || `小爱音箱 ${target.value?.snTail ?? ''}`.trim();
}

async function confirm() {
  if (!pairingId.value || code.value.length !== 6 || confirming.value) return;
  confirming.value = true;
  try {
    await api('/api/pairing/confirm', {
      method: 'POST',
      body: JSON.stringify({ pairingId: pairingId.value, code: code.value, name: finalName() }),
    });
    stopCountdown();
    step.value = 'done';
    emit('notify', `「${finalName()}」配对成功，已通过加密通道连接`);
    emit('paired');
  } catch (e) {
    codeError.value = (e as Error).message;
    pairingId.value = null; // server burns the session after one attempt
    stopCountdown();
  } finally {
    confirming.value = false;
  }
}

async function cancel() {
  if (pairingId.value) {
    await api('/api/pairing/cancel', { method: 'POST', body: JSON.stringify({ pairingId: pairingId.value }) }).catch(() => {});
  }
  stopCountdown();
  pairingId.value = null;
  target.value = null;
  step.value = 'scan';
}

function reset() {
  step.value = 'scan';
  target.value = null;
  pairingId.value = null;
  deviceName.value = '';
  speakers.value = [];
  scanned.value = false;
}
</script>

<template>
  <section class="card overflow-hidden">
    <!-- Header -->
    <div class="flex flex-wrap items-start justify-between gap-3 border-b border-white/[0.05] bg-linear-to-br from-brand-500/10 via-transparent to-transparent p-4">
      <div>
        <h3 class="card-title"><Radar /> 添加小爱音箱</h3>
        <p class="section-hint mt-0.5">
          音箱刷好固件、装好 Agent 后会进入配对模式。扫描局域网找到它，听音箱念出的 6 位配对码并输入即可，Token 全程不经过你的手。
        </p>
      </div>
      <span v-if="certSha256" class="chip chip-ok shrink-0" :title="`服务端证书 SHA-256：${certSha256}`">
        <ShieldCheck /> wss · {{ fingerprintShort }}…
      </span>
    </div>

    <!-- Step 1: scan -->
    <div v-if="step === 'scan'" class="space-y-3 p-4">
      <form class="flex flex-wrap gap-2" @submit.prevent="scan">
        <div class="input-icon-wrap min-w-48 flex-1">
          <Wifi />
          <input v-model="subnet" type="text" placeholder="局域网网段，如 192.168.1.0/24" class="input font-mono text-xs" />
        </div>
        <button class="btn btn-primary" :disabled="scanning">
          <LoaderCircle v-if="scanning" class="animate-spin" />
          <Radar v-else />
          {{ scanning ? '扫描中…' : scanned ? '重新扫描' : '扫描局域网' }}
        </button>
      </form>

      <div v-if="scanning" class="space-y-2">
        <div v-for="i in 2" :key="i" class="skeleton h-14 rounded-xl" />
      </div>

      <template v-else-if="scanned">
        <p class="text-[11px] text-slate-500">
          找到 {{ speakers.length }} 台待配对音箱<span v-if="scanMs !== null"> · 用时 {{ (scanMs / 1000).toFixed(1) }}s</span>。已配对的音箱不会出现在这里。
        </p>
        <ul v-if="speakers.length" class="space-y-2">
          <li
            v-for="s in speakers"
            :key="s.ip"
            class="flex items-center gap-3 rounded-xl border border-white/[0.06] bg-slate-950/40 px-3 py-2.5"
          >
            <div class="flex size-9 shrink-0 items-center justify-center rounded-lg bg-brand-500/15 text-brand-300"><Speaker class="size-4.5" /></div>
            <div class="min-w-0 flex-1">
              <div class="text-sm font-medium text-white">小爱音箱 {{ s.model }} <span class="font-mono text-xs text-slate-400">· SN …{{ s.snTail }}</span></div>
              <div class="font-mono text-[11px] text-slate-500">{{ s.ip }} · Agent v{{ s.agent }} · ROM {{ s.rom }}</div>
            </div>
            <button class="btn btn-primary btn-sm" :disabled="!!starting" @click="start(s.ip)">
              <LoaderCircle v-if="starting === s.ip" class="animate-spin" />
              配对
            </button>
          </li>
        </ul>
        <div v-else class="rounded-xl border border-dashed border-white/10 p-4 text-center text-xs text-slate-500">
          没有发现处于配对模式的音箱。请确认音箱已通电、已部署 Agent v0.3+ 且尚未配对，或在下方直接输入 IP。
        </div>
      </template>

      <form class="flex items-center gap-2 border-t border-white/[0.05] pt-3" @submit.prevent="start(manualIp.trim())">
        <span class="text-[11px] text-slate-500">知道 IP？</span>
        <input v-model="manualIp" type="text" inputmode="decimal" placeholder="10.20.30.207" class="input w-40 py-1.5 font-mono text-xs" />
        <button class="btn btn-secondary btn-sm" :disabled="!manualIp.trim() || !!starting">
          <LoaderCircle v-if="starting === manualIp.trim()" class="animate-spin" />
          直接配对
        </button>
      </form>
    </div>

    <!-- Step 2: code -->
    <div v-else-if="step === 'code' && target" class="space-y-4 p-4">
      <div class="flex items-center justify-between gap-3">
        <div class="flex items-center gap-3">
          <div class="relative flex size-11 items-center justify-center rounded-xl bg-linear-to-br from-brand-500 to-accent-500 text-white shadow-lg shadow-brand-500/30">
            <Ear class="size-5" />
            <span class="absolute -right-1 -top-1 size-3 animate-ping rounded-full bg-accent-400" />
          </div>
          <div>
            <div class="text-sm font-semibold text-white">请听 {{ target.ip }} 的音箱播报配对码</div>
            <div class="text-[11px] text-slate-400">小爱音箱 {{ target.model }} · SN …{{ target.snTail }} · 剩余 {{ Math.max(0, remaining) }} 秒</div>
          </div>
        </div>
        <button class="btn-icon" aria-label="取消" @click="cancel"><X /></button>
      </div>

      <div class="mx-auto max-w-sm">
        <label class="field-label text-center">先给它起个名字</label>
        <input
          ref="nameInput"
          v-model="deviceName"
          type="text"
          maxlength="32"
          placeholder="如：客厅、次卧"
          class="input text-center"
          :disabled="confirming"
          @keydown.enter.prevent="digitInputs[0]?.focus()"
        />
      </div>

      <label class="field-label -mb-2 text-center">再输入音箱念出的 6 位配对码</label>
      <div class="flex justify-center gap-2" @paste.prevent="onDigit(0, { target: { value: ($event.clipboardData?.getData('text') ?? '') } } as unknown as Event)">
        <template v-for="(d, i) in digits" :key="i">
          <input
            :ref="(el) => (digitInputs[i] = el as HTMLInputElement)"
            :value="d"
            inputmode="numeric"
            autocomplete="one-time-code"
            maxlength="6"
            class="h-14 w-11 rounded-xl border bg-slate-950/70 text-center font-mono text-2xl font-semibold text-white transition focus:outline-none focus:ring-4"
            :class="codeError ? 'border-rose-500/60 focus:ring-rose-500/15' : 'border-white/10 focus:border-brand-500/70 focus:ring-brand-500/15'"
            :disabled="confirming || !pairingId"
            @input="onDigit(i, $event)"
            @keydown="onKey(i, $event)"
          />
          <span v-if="i === 2" class="self-center text-slate-600">–</span>
        </template>
      </div>

      <div class="mx-auto max-w-sm space-y-2">
        <p v-if="codeError" class="text-center text-xs text-rose-400">{{ codeError }}</p>
        <p v-else-if="confirming" class="flex items-center justify-center gap-1.5 text-xs text-brand-300">
          <LoaderCircle class="size-3.5 animate-spin" /> 正在建立加密通道并下发配置…
        </p>
        <p v-else class="flex items-center justify-center gap-1.5 text-[11px] text-slate-500">
          <LockKeyhole class="size-3" /> 配对码不经网络传输，只用于证明你听到的是这台音箱（CPace PAKE）
        </p>
        <button v-if="codeError" class="btn btn-secondary w-full" @click="start(target.ip)">
          <RefreshCw /> 让音箱重新播报新的配对码
        </button>
      </div>
    </div>

    <!-- Step 3: done -->
    <div v-else-if="step === 'done'" class="flex flex-col items-center gap-3 p-6 text-center">
      <div class="flex size-14 items-center justify-center rounded-2xl bg-emerald-500/15 text-emerald-400"><CircleCheck class="size-7" /></div>
      <div>
        <div class="font-semibold text-white">配对成功</div>
        <p class="section-hint mt-1">音箱已保存配置，并通过证书钉扎的 wss 连接到 XiaoAgent。</p>
      </div>
      <button class="btn btn-secondary btn-sm" @click="reset"><Radar /> 继续添加</button>
    </div>
  </section>
</template>
