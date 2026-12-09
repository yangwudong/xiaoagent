<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import {
  Check,
  ChevronRight,
  Pencil,
  ShieldCheck,
  ShieldOff,
  Copy,
  KeyRound,
  ListFilter,
  MessageSquareText,
  Mic,
  Plus,
  Regex,
  Speaker,
  Trash,
  TriangleExclamationPoint,
  WandSparkles,
  X,
} from '@lucide/vue';
import type {
  DeviceWithPlayer,
  InterruptLevel,
  Quality,
  VoiceIntentType,
  VoiceLogRecord,
  VoiceRuleRecord,
} from '@xiaoagent/shared';
import { api } from '../api';
import { confirmDialog } from '../confirm';
import { copyText, formatAgo, INTENT_LABELS } from '../ui';
import PairingWizard from './PairingWizard.vue';
import ToggleSwitch from './ui/ToggleSwitch.vue';

defineProps<{
  devices: DeviceWithPlayer[];
  voiceLogs: VoiceLogRecord[];
}>();

const emit = defineEmits<{
  notify: [msg: string, isError?: boolean];
  refresh: [];
}>();

const RULE_INTENTS: VoiceIntentType[] = ['play_song', 'play_artist', 'play_playlist', 'stop', 'next'];

const newDeviceName = ref('');
const createdProvision = ref<{ token: string; agentConfig: Record<string, unknown>; title: string } | null>(null);
const copied = ref(false);
const rules = ref<VoiceRuleRecord[]>([]);
const newRuleIntent = ref<VoiceIntentType>('play_song');
const newRulePattern = ref('');
const ruleInput = ref<HTMLInputElement | null>(null);
const logFilter = ref<'all' | 'handled' | 'passed'>('all');

const patternError = computed(() => {
  if (!newRulePattern.value) return null;
  try {
    new RegExp(newRulePattern.value);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
});

const configJson = computed(() =>
  createdProvision.value ? JSON.stringify(createdProvision.value.agentConfig, null, 2) : ''
);

async function loadRules() {
  try {
    const res = await api<{ rules: VoiceRuleRecord[] }>('/api/voice/rules');
    rules.value = res.rules;
  } catch {
    // ignore
  }
}

onMounted(() => void loadRules());

async function addDevice() {
  const name = newDeviceName.value.trim();
  if (!name) return;
  try {
    const res = await api<{ token: string; agentConfig: Record<string, unknown> }>('/api/devices', {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
    createdProvision.value = { ...res, title: `「${name}」的部署配置` };
    copied.value = false;
    newDeviceName.value = '';
    emit('notify', '设备已添加，请立即复制下方一次性配置（关闭后不可再看）');
    emit('refresh');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function copyConfig() {
  const ok = await copyText(configJson.value);
  if (ok) {
    copied.value = true;
    setTimeout(() => (copied.value = false), 2000);
  } else {
    emit('notify', '复制失败，请手动选中复制', true);
  }
}

async function closeProvision() {
  if (!copied.value) {
    const ok = await confirmDialog({
      title: '确定关闭？',
      message: 'Token 只显示这一次，你还没有复制配置。关闭后只能通过「轮换 Token」重新生成。',
      confirmText: '仍然关闭',
      danger: true,
    });
    if (!ok) return;
  }
  createdProvision.value = null;
}

async function updateDevice(
  id: string,
  patch: Partial<{
    name: string;
    qualityPref: Quality[];
    interruptLevel: InterruptLevel;
    looseMode: boolean;
    autoAppendArtist: boolean;
  }>
) {
  try {
    await api(`/api/devices/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
    emit('notify', '设备设置已保存');
    emit('refresh');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

const renamingId = ref<string | null>(null);
const renameDraft = ref('');

function startRename(d: DeviceWithPlayer) {
  renamingId.value = d.id;
  renameDraft.value = d.name;
}

async function commitRename(d: DeviceWithPlayer) {
  if (renamingId.value !== d.id) return;
  const name = renameDraft.value.trim();
  renamingId.value = null;
  if (!name || name === d.name) return;
  await updateDevice(d.id, { name });
}

async function rotateToken(d: DeviceWithPlayer) {
  const ok = await confirmDialog({
    title: `轮换「${d.name}」的 Token？`,
    message: '旧 Token 会立即失效，音箱将断开，需要用新配置覆盖音箱上的 /data/xiaoagent/config.json。',
    confirmText: '轮换',
    danger: true,
  });
  if (!ok) return;
  try {
    const res = await api<{ token: string; agentConfig: Record<string, unknown> }>(
      `/api/devices/${d.id}/rotate-token`,
      { method: 'POST' }
    );
    createdProvision.value = { ...res, title: `「${d.name}」的新部署配置` };
    copied.value = false;
    emit('notify', '新 Token 已生成');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function removeDevice(d: DeviceWithPlayer) {
  const ok = await confirmDialog({
    title: `解除绑定「${d.name}」？`,
    message: d.player.online
      ? '音箱会删除配对信息并回到配对模式，可重新扫描配对；播放队列与设置会一并清除。'
      : '音箱当前离线，将只删除服务端记录；音箱上线后需手动删除其 config.json 才能重新配对。',
    confirmText: '解除绑定',
    danger: true,
  });
  if (!ok) return;
  try {
    const res = await api<{ unpaired?: boolean }>(`/api/devices/${d.id}`, { method: 'DELETE' });
    emit('notify', res.unpaired ? '已解除绑定，音箱已回到配对模式' : '设备已删除');
    emit('refresh');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function addRule() {
  if (!newRulePattern.value.trim() || patternError.value) return;
  try {
    await api('/api/voice/rules', {
      method: 'POST',
      body: JSON.stringify({ intent: newRuleIntent.value, pattern: newRulePattern.value.trim() }),
    });
    newRulePattern.value = '';
    emit('notify', '自定义口令规则已添加');
    await loadRules();
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function toggleRule(r: VoiceRuleRecord) {
  try {
    await api(`/api/voice/rules/${r.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: !r.enabled }),
    });
    await loadRules();
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function deleteRule(r: VoiceRuleRecord) {
  const ok = await confirmDialog({
    title: '删除这条口令规则？',
    message: r.pattern,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/voice/rules/${r.id}`, { method: 'DELETE' });
    await loadRules();
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

function prefillFromLog(text: string) {
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  newRuleIntent.value = 'play_song';
  newRulePattern.value = `^${escaped.slice(0, 4)}\\s*(.+)$`;
  ruleInput.value?.focus();
  ruleInput.value?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function filteredLogs(logs: VoiceLogRecord[]) {
  if (logFilter.value === 'handled') return logs.filter((l) => l.handled);
  if (logFilter.value === 'passed') return logs.filter((l) => !l.handled);
  return logs;
}
</script>

<template>
  <div class="space-y-5">
    <!-- Add device: zero-touch pairing (ADR-006) -->
    <PairingWizard @notify="(m: string, e?: boolean) => emit('notify', m, e)" @paired="emit('refresh')" />

    <!-- Manual deployment (advanced / fallback) -->
    <details class="card group p-4 [&_summary::-webkit-details-marker]:hidden">
      <summary class="flex cursor-pointer select-none items-center justify-between gap-2 text-xs text-slate-400 hover:text-slate-200">
        <span class="flex items-center gap-1.5"><KeyRound class="size-3.5" /> 手动部署（高级：无外网 / 旧版 Agent / 不支持配对时使用）</span>
        <ChevronRight class="size-4 transition group-open:rotate-90" />
      </summary>
      <div class="mt-3 space-y-3">
        <p class="section-hint">生成一次性 Token，手动写入音箱 <code class="text-slate-300">/data/xiaoagent/config.json</code>。此方式走明文 ws://，不建议长期使用。</p>
        <form class="flex gap-2" @submit.prevent="addDevice">
          <div class="input-icon-wrap flex-1">
            <Speaker />
            <input v-model="newDeviceName" type="text" placeholder="设备名称（如：次卧、客厅）" class="input" />
          </div>
          <button class="btn btn-secondary" :disabled="!newDeviceName.trim()"><Plus /> 生成配置</button>
        </form>
        <div v-if="createdProvision" class="animate-fade-in space-y-2.5 rounded-xl border border-emerald-500/30 bg-emerald-500/[0.06] p-3.5 text-xs">
          <div class="flex items-center justify-between gap-2">
            <span class="flex items-center gap-1.5 font-medium text-emerald-300">
              <KeyRound class="size-3.5" /> {{ createdProvision.title }}
            </span>
            <div class="flex items-center gap-1">
              <button class="btn btn-sm" :class="copied ? 'btn-success' : 'btn-secondary'" @click="copyConfig">
                <Check v-if="copied" />
                <Copy v-else />
                {{ copied ? '已复制' : '复制配置' }}
              </button>
              <button class="btn-icon btn-icon-sm" aria-label="关闭" @click="closeProvision"><X /></button>
            </div>
          </div>
          <p class="flex items-center gap-1.5 text-amber-300/90">
            <TriangleExclamationPoint class="size-3.5 shrink-0" />
            Token 仅显示一次。请写入音箱 <code class="rounded bg-slate-950/60 px-1">/data/xiaoagent/config.json</code>
          </p>
          <pre class="overflow-x-auto rounded-lg bg-slate-950/80 p-3 font-mono text-[11px] leading-relaxed text-emerald-200">{{ configJson }}</pre>
        </div>
      </div>
    </details>

    <!-- Per-device settings -->
    <div class="grid gap-4 md:grid-cols-2">
      <article v-for="d in devices" :key="d.id" class="card space-y-4 p-4 text-xs">
        <div class="flex items-start justify-between gap-2">
          <div class="flex min-w-0 items-center gap-2.5">
            <div
              class="flex size-9 shrink-0 items-center justify-center rounded-lg"
              :class="d.player.online ? 'bg-emerald-500/15 text-emerald-300' : 'bg-slate-800/70 text-slate-500'"
            >
              <Speaker class="size-4.5" />
            </div>
            <div class="min-w-0">
              <div class="flex items-center gap-1.5 text-sm font-semibold text-white">
                <input
                  v-if="renamingId === d.id"
                  :ref="(el) => el && (el as HTMLInputElement).focus()"
                  v-model="renameDraft"
                  maxlength="32"
                  class="input w-32 px-2 py-0.5 text-sm"
                  @keydown.enter.prevent="commitRename(d)"
                  @keydown.esc.prevent="renamingId = null"
                  @blur="commitRename(d)"
                />
                <button
                  v-else
                  class="group/name inline-flex items-center gap-1 rounded hover:text-brand-200"
                  title="点击修改名称"
                  @click="startRename(d)"
                >
                  {{ d.name }}
                  <Pencil class="size-3 text-slate-500 opacity-0 transition group-hover/name:opacity-100" />
                </button>
                <span class="status-dot size-1.5" :class="d.player.online ? 'bg-emerald-400' : 'bg-slate-600'" />
                <span
                  v-if="d.player.online && d.player.telemetry?.secure != null"
                  class="chip px-1.5 py-0 text-[10px]"
                  :class="d.player.telemetry.secure ? 'chip-ok' : 'chip-warn'"
                  :title="d.player.telemetry.secure ? '已通过证书钉扎的 wss 加密连接' : '明文 ws://（手动部署）。解除绑定后重新扫描配对即可升级为加密连接'"
                >
                  <ShieldCheck v-if="d.player.telemetry.secure" />
                  <ShieldOff v-else />
                  {{ d.player.telemetry.secure ? 'wss' : 'ws 明文' }}
                </span>
              </div>
              <div class="truncate font-mono text-[10px] text-slate-500">{{ d.id }} · SN {{ d.sn || '未绑定' }}</div>
            </div>
          </div>
          <div class="flex items-center gap-0.5">
            <button class="btn-icon" data-tip="轮换 Token" aria-label="轮换 Token" @click="rotateToken(d)"><KeyRound /></button>
            <button class="btn-icon hover:bg-rose-500/10 hover:text-rose-400" data-tip="解除绑定" aria-label="解除绑定" @click="removeDevice(d)">
              <Trash />
            </button>
          </div>
        </div>

        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label>
            <span class="field-label">音质偏好</span>
            <select
              :value="d.qualityPref[0]"
              class="select w-full text-xs"
              @change="
                updateDevice(d.id, {
                  qualityPref:
                    ($event.target as HTMLSelectElement).value === 'flac'
                      ? ['flac', '320k', '128k']
                      : ['320k', '128k'],
                })
              "
            >
              <option value="320k">320k → 128k（推荐）</option>
              <option value="flac">FLAC → 320k → 128k</option>
            </select>
          </label>
          <label>
            <span class="field-label">防抢答打断级别</span>
            <select
              :value="d.interruptLevel"
              class="select w-full text-xs"
              @change="updateDevice(d.id, { interruptLevel: ($event.target as HTMLSelectElement).value as InterruptLevel })"
            >
              <option value="tier1">一级：静音窗口 + stop</option>
              <option value="tier2">二级：restart_aivs</option>
            </select>
          </label>
        </div>

        <div class="divide-y divide-white/[0.04] rounded-xl border border-white/[0.05] bg-slate-950/40">
          <div class="flex items-center justify-between gap-3 px-3 py-2.5">
            <div>
              <div class="text-slate-200">宽松模式</div>
              <div class="text-[11px] text-slate-500">拦截「播放 + 任意词」，排除黑名单</div>
            </div>
            <ToggleSwitch
              :model-value="d.looseMode"
              size="sm"
              label="宽松模式"
              @update:model-value="(v: boolean) => updateDevice(d.id, { looseMode: v })"
            />
          </div>
          <div class="flex items-center justify-between gap-3 px-3 py-2.5">
            <div>
              <div class="text-slate-200">自动续歌</div>
              <div class="text-[11px] text-slate-500">点歌后后台追加同歌手热门曲</div>
            </div>
            <ToggleSwitch
              :model-value="d.autoAppendArtist"
              size="sm"
              label="自动续歌"
              @update:model-value="(v: boolean) => updateDevice(d.id, { autoAppendArtist: v })"
            />
          </div>
        </div>
      </article>
    </div>

    <!-- Voice rules + logs -->
    <div class="grid gap-4 lg:grid-cols-2">
      <section class="card space-y-3 p-4">
        <div>
          <h3 class="card-title"><Regex /> 自定义语音口令</h3>
          <p class="section-hint mt-0.5">正则第一个捕获组作为参数（如歌名），按优先级匹配。</p>
        </div>
        <form class="space-y-1.5" @submit.prevent="addRule">
          <div class="flex gap-2">
            <select v-model="newRuleIntent" class="select text-xs">
              <option v-for="i in RULE_INTENTS" :key="i" :value="i">{{ INTENT_LABELS[i] }}</option>
            </select>
            <input
              ref="ruleInput"
              v-model="newRulePattern"
              type="text"
              placeholder="如 ^给我放(.+)$"
              class="input flex-1 font-mono text-xs"
              :class="patternError ? 'border-rose-500/60 focus:border-rose-500 focus:ring-rose-500/15' : ''"
            />
            <button class="btn btn-primary btn-sm" :disabled="!newRulePattern.trim() || !!patternError"><Plus /> 添加</button>
          </div>
          <p v-if="patternError" class="text-[11px] text-rose-400">正则无效：{{ patternError }}</p>
        </form>
        <p v-if="rules.length === 0" class="py-4 text-center text-xs text-slate-500">暂无自定义规则</p>
        <ul v-else class="max-h-72 divide-y divide-white/[0.04] overflow-y-auto">
          <li v-for="r in rules" :key="r.id" class="group flex items-center gap-2.5 py-2 text-xs" :class="r.enabled ? '' : 'opacity-50'">
            <span class="chip chip-brand shrink-0">{{ INTENT_LABELS[r.intent] ?? r.intent }}</span>
            <code class="min-w-0 flex-1 truncate text-slate-300" :title="r.pattern">{{ r.pattern }}</code>
            <span v-if="r.isDefault" class="chip chip-muted shrink-0">内置</span>
            <ToggleSwitch :model-value="r.enabled" size="sm" label="启用规则" @update:model-value="toggleRule(r)" />
            <button
              v-if="!r.isDefault"
              class="btn-icon btn-icon-sm hover:text-rose-400"
              aria-label="删除规则"
              @click="deleteRule(r)"
            >
              <Trash />
            </button>
          </li>
        </ul>
      </section>

      <section class="card space-y-3 p-4">
        <div class="flex items-center justify-between gap-2">
          <h3 class="card-title"><MessageSquareText /> 实时语音识别日志</h3>
          <div class="flex items-center gap-0.5 rounded-lg border border-white/[0.06] bg-slate-950/50 p-0.5 text-[11px]">
            <ListFilter class="mx-1 size-3 text-slate-500" />
            <button
              v-for="f in [
                { k: 'all', l: '全部' },
                { k: 'handled', l: '已接管' },
                { k: 'passed', l: '放行' },
              ] as const"
              :key="f.k"
              class="rounded-md px-2 py-0.5 transition"
              :class="logFilter === f.k ? 'bg-white/[0.08] text-white' : 'text-slate-500 hover:text-slate-200'"
              @click="logFilter = f.k"
            >
              {{ f.l }}
            </button>
          </div>
        </div>
        <div v-if="filteredLogs(voiceLogs).length === 0" class="flex flex-col items-center gap-2 py-8 text-xs text-slate-500">
          <Mic class="size-5 text-slate-600" />
          对小爱说点什么，识别结果会实时出现在这里
        </div>
        <ul v-else class="max-h-80 divide-y divide-white/[0.04] overflow-y-auto">
          <li v-for="l in filteredLogs(voiceLogs)" :key="l.id" class="group flex items-center gap-2 py-2 text-xs">
            <span class="w-14 shrink-0 text-[10px] text-slate-500" :title="new Date(l.createdAt).toLocaleString()">{{ formatAgo(l.createdAt) }}</span>
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-1.5">
                <span class="shrink-0 text-slate-500">{{ l.deviceName }}</span>
                <span class="truncate text-slate-100">「{{ l.rawText }}」</span>
              </div>
            </div>
            <span
              class="chip shrink-0"
              :class="l.handled ? 'chip-ok' : 'chip-muted'"
              :title="l.arg ?? ''"
            >
              {{ l.matchedIntent ? `${INTENT_LABELS[l.matchedIntent] ?? l.matchedIntent}${l.arg ? '：' + l.arg : ''}` : '放行' }}
            </span>
            <button
              v-if="!l.handled"
              class="btn btn-ghost btn-sm shrink-0 text-brand-300 opacity-0 group-hover:opacity-100 focus:opacity-100"
              @click="prefillFromLog(l.rawText)"
            >
              <WandSparkles /> 建规则
            </button>
          </li>
        </ul>
      </section>
    </div>
  </div>
</template>
