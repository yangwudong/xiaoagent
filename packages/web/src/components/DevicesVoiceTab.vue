<script setup lang="ts">
import { onMounted, ref } from 'vue';
import type {
  DeviceWithPlayer,
  InterruptLevel,
  Quality,
  VoiceIntentType,
  VoiceLogRecord,
  VoiceRuleRecord,
} from '@xiaomusic-listen/shared';
import { api } from '../api';

defineProps<{
  devices: DeviceWithPlayer[];
  voiceLogs: VoiceLogRecord[];
}>();

const emit = defineEmits<{
  notify: [msg: string, isError?: boolean];
  refresh: [];
}>();

const newDeviceName = ref('');
const createdProvision = ref<{ token: string; agentConfig: Record<string, unknown> } | null>(null);
const rules = ref<VoiceRuleRecord[]>([]);
const newRuleIntent = ref<VoiceIntentType>('play_song');
const newRulePattern = ref('');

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
  if (!newDeviceName.value.trim()) return;
  try {
    const res = await api<{ token: string; agentConfig: Record<string, unknown> }>('/api/devices', {
      method: 'POST',
      body: JSON.stringify({ name: newDeviceName.value.trim() }),
    });
    createdProvision.value = res;
    newDeviceName.value = '';
    emit('notify', '设备已添加，请立即复制下方一次性 Token（关闭后不可再看）');
    emit('refresh');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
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

async function rotateToken(id: string) {
  if (!confirm('轮换 Token 后旧音箱连接将失效，需要更新音箱 config.json，确定？')) return;
  try {
    const res = await api<{ token: string; agentConfig: Record<string, unknown> }>(
      `/api/devices/${id}/rotate-token`,
      { method: 'POST' }
    );
    createdProvision.value = res;
    emit('notify', '新 Token 已生成');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function removeDevice(id: string) {
  if (!confirm('确定删除该音箱设备？')) return;
  try {
    await api(`/api/devices/${id}`, { method: 'DELETE' });
    emit('notify', '设备已删除');
    emit('refresh');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function addRule() {
  if (!newRulePattern.value.trim()) return;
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

async function deleteRule(id: string) {
  try {
    await api(`/api/voice/rules/${id}`, { method: 'DELETE' });
    await loadRules();
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

function prefillFromLog(text: string) {
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  newRuleIntent.value = 'play_song';
  newRulePattern.value = `^${escaped.slice(0, 4)}\\s*(.+)$`;
}
</script>

<template>
  <div class="space-y-6">
    <!-- Add device -->
    <div class="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-3">
      <h3 class="font-medium text-white">添加小爱音箱（独立 Token，首次 hello 自动绑定 SN）</h3>
      <form class="flex gap-2" @submit.prevent="addDevice">
        <input
          v-model="newDeviceName"
          type="text"
          placeholder="设备名称（如：次卧、客厅）"
          class="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
        />
        <button class="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500">
          添加设备
        </button>
      </form>

      <div
        v-if="createdProvision"
        class="rounded-lg border border-emerald-500/40 bg-emerald-950/30 p-3 text-xs space-y-2"
      >
        <div class="flex items-center justify-between text-emerald-300 font-medium">
          <span>一次性设备配置（/data/xiaomusic-listen/config.json）</span>
          <button class="text-slate-400 hover:text-white" @click="createdProvision = null">关闭</button>
        </div>
        <pre class="overflow-x-auto rounded bg-slate-950 p-2.5 text-emerald-200">{{ JSON.stringify(createdProvision.agentConfig, null, 2) }}</pre>
      </div>
    </div>

    <!-- Per-device settings -->
    <div class="grid gap-4 md:grid-cols-2">
      <div
        v-for="d in devices"
        :key="d.id"
        class="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-3 text-xs"
      >
        <div class="flex items-center justify-between">
          <div>
            <div class="text-sm font-semibold text-white">{{ d.name }}</div>
            <div class="text-slate-500">ID: {{ d.id }} · SN: {{ d.sn || '未绑定' }}</div>
          </div>
          <div class="space-x-1.5">
            <button class="rounded bg-slate-800 px-2.5 py-1 hover:bg-slate-700" @click="rotateToken(d.id)">
              轮换 Token
            </button>
            <button class="rounded bg-rose-900/50 px-2.5 py-1 text-rose-200" @click="removeDevice(d.id)">
              删除
            </button>
          </div>
        </div>

        <div class="grid grid-cols-2 gap-3">
          <label class="space-y-1">
            <span class="text-slate-400">音质偏好</span>
            <select
              :value="d.qualityPref[0]"
              class="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-200"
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

          <label class="space-y-1">
            <span class="text-slate-400">防抢答打断级别</span>
            <select
              :value="d.interruptLevel"
              class="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-200"
              @change="
                updateDevice(d.id, {
                  interruptLevel: ($event.target as HTMLSelectElement).value as InterruptLevel,
                })
              "
            >
              <option value="tier1">一级：静音窗口 + stop（无重启）</option>
              <option value="tier2">二级：restart_aivs（需音箱本地开启）</option>
            </select>
          </label>
        </div>

        <div class="flex flex-wrap gap-4 pt-1">
          <label class="flex items-center gap-2 text-slate-300">
            <input
              type="checkbox"
              :checked="d.looseMode"
              @change="updateDevice(d.id, { looseMode: ($event.target as HTMLInputElement).checked })"
            />
            宽松模式（拦截「播放+任意词」但排除黑名单）
          </label>
          <label class="flex items-center gap-2 text-slate-300">
            <input
              type="checkbox"
              :checked="d.autoAppendArtist"
              @change="updateDevice(d.id, { autoAppendArtist: ($event.target as HTMLInputElement).checked })"
            />
            点歌后后台追加同歌手热门曲
          </label>
        </div>
      </div>
    </div>

    <!-- Custom Voice Rules + Logs -->
    <div class="grid gap-4 lg:grid-cols-2">
      <div class="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-3">
        <h3 class="text-sm font-medium text-white">自定义语音口令正则</h3>
        <form class="flex gap-2" @submit.prevent="addRule">
          <select
            v-model="newRuleIntent"
            class="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-200"
          >
            <option value="play_song">点歌</option>
            <option value="play_artist">播歌手</option>
            <option value="play_playlist">播歌单</option>
            <option value="stop">停止</option>
            <option value="next">下一首</option>
          </select>
          <input
            v-model="newRulePattern"
            type="text"
            placeholder="正则表达式（如 ^给我放(.+)$）"
            class="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
          />
          <button class="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs text-white">添加</button>
        </form>
        <ul class="divide-y divide-slate-800 text-xs">
          <li v-for="r in rules" :key="r.id" class="flex items-center justify-between py-2">
            <span>
              <span class="rounded bg-slate-800 px-1.5 py-0.5 text-indigo-300">{{ r.intent }}</span>
              <code class="ml-2 text-slate-300">{{ r.pattern }}</code>
            </span>
            <button class="text-rose-400 hover:underline" @click="deleteRule(r.id)">删除</button>
          </li>
        </ul>
      </div>

      <div class="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-2">
        <h3 class="text-sm font-medium text-white">实时语音识别日志</h3>
        <ul class="max-h-72 divide-y divide-slate-800/70 overflow-y-auto text-xs">
          <li v-for="l in voiceLogs" :key="l.id" class="flex items-center justify-between gap-2 py-2">
            <div class="min-w-0">
              <span class="text-slate-500">[{{ l.deviceName }}]</span>
              <span class="ml-1 text-white">{{ l.rawText }}</span>
              <span
                class="ml-2 rounded px-1.5 py-0.5 text-[10px]"
                :class="l.handled ? 'bg-emerald-500/20 text-emerald-300' : 'bg-slate-800 text-slate-400'"
              >
                {{ l.matchedIntent ? `${l.matchedIntent}${l.arg ? ': ' + l.arg : ''}` : '放行' }}
              </span>
            </div>
            <button
              v-if="!l.handled"
              class="shrink-0 text-indigo-400 hover:underline"
              @click="prefillFromLog(l.rawText)"
            >
              建规则
            </button>
          </li>
        </ul>
      </div>
    </div>
  </div>
</template>
