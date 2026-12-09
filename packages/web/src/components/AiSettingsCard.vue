<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { CircleCheck, CircleX, LoaderCircle, Lock, PlugZap, Sparkles, Trash } from '@lucide/vue';
import { api, ApiError } from '../api';
import ToggleSwitch from './ui/ToggleSwitch.vue';

interface MaskedSecret {
  set: boolean;
  masked: string | null;
}
interface AiConfigView {
  enabled: boolean;
  baseUrl: string;
  model: string;
  fallbackModel: string | null;
  triggerPrefix: string;
  roleName: string;
  apiKey: MaskedSecret;
  tavilyKey: MaskedSecret;
  active: boolean;
  error: string | null;
  updatedAt: number | null;
}

const emit = defineEmits<{ notify: [msg: string, isError?: boolean] }>();

const cfg = ref<AiConfigView | null>(null);
const form = ref({ baseUrl: '', model: '', fallbackModel: '', triggerPrefix: '', roleName: '', apiKey: '', tavilyKey: '' });
const clearApiKey = ref(false);
const clearTavilyKey = ref(false);
const password = ref('');
const saving = ref(false);
const testing = ref(false);
const testResult = ref<{ ok: boolean; latencyMs?: number; error?: string } | null>(null);
const models = ref<string[]>([]);

function fill(v: AiConfigView) {
  cfg.value = v;
  form.value = {
    baseUrl: v.baseUrl,
    model: v.model,
    fallbackModel: v.fallbackModel ?? '',
    triggerPrefix: v.triggerPrefix,
    roleName: v.roleName,
    apiKey: '',
    tavilyKey: '',
  };
  clearApiKey.value = false;
  clearTavilyKey.value = false;
  password.value = '';
}

onMounted(async () => {
  try {
    fill((await api<{ config: AiConfigView }>('/api/ai/config')).config);
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
});

const touchesSecrets = computed(
  () =>
    Boolean(form.value.apiKey.trim() || form.value.tavilyKey.trim()) ||
    clearApiKey.value ||
    clearTavilyKey.value ||
    form.value.baseUrl.trim().replace(/\/+$/, '') !== (cfg.value?.baseUrl ?? '')
);

const dirty = computed(() => {
  const c = cfg.value;
  if (!c) return false;
  return (
    touchesSecrets.value ||
    form.value.model.trim() !== c.model ||
    (form.value.fallbackModel.trim() || null) !== c.fallbackModel ||
    form.value.triggerPrefix.trim() !== c.triggerPrefix ||
    form.value.roleName.trim() !== c.roleName
  );
});

async function put(patch: Record<string, unknown>) {
  saving.value = true;
  try {
    const res = await api<{ config: AiConfigView }>('/api/ai/config', { method: 'PUT', body: JSON.stringify(patch) });
    fill(res.config);
    return true;
  } catch (e) {
    emit('notify', (e as Error).message, true);
    if (e instanceof ApiError && e.status === 403) password.value = '';
    return false;
  } finally {
    saving.value = false;
  }
}

async function save() {
  const patch: Record<string, unknown> = {
    baseUrl: form.value.baseUrl,
    model: form.value.model,
    fallbackModel: form.value.fallbackModel.trim() || null,
    triggerPrefix: form.value.triggerPrefix,
    roleName: form.value.roleName,
  };
  if (form.value.apiKey.trim()) patch.apiKey = form.value.apiKey.trim();
  if (form.value.tavilyKey.trim()) patch.tavilyKey = form.value.tavilyKey.trim();
  if (clearApiKey.value) patch.clearApiKey = true;
  if (clearTavilyKey.value) patch.clearTavilyKey = true;
  if (touchesSecrets.value) patch.password = password.value;
  if (await put(patch)) emit('notify', 'AI 设置已保存，立即生效');
}

async function toggleEnabled(on: boolean) {
  if (await put({ enabled: on })) emit('notify', on ? 'AI 对话已开启' : 'AI 对话已关闭');
}

async function test() {
  testing.value = true;
  testResult.value = null;
  try {
    const body: Record<string, string> = { baseUrl: form.value.baseUrl, model: form.value.model };
    if (form.value.apiKey.trim()) body.apiKey = form.value.apiKey.trim();
    const r = await api<{ ok: boolean; latencyMs?: number; models?: string[]; error?: string }>('/api/ai/test', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    testResult.value = r;
    if (r.models?.length) models.value = r.models;
  } catch (e) {
    testResult.value = { ok: false, error: (e as Error).message };
  } finally {
    testing.value = false;
  }
}
</script>

<template>
  <section class="card space-y-3 p-4">
    <div class="flex items-start justify-between gap-3">
      <div>
        <h3 class="card-title"><Sparkles /> AI 设置</h3>
        <p class="section-hint mt-0.5">
          说「小爱同学，{{ cfg?.triggerPrefix || '请' }}…」由「{{ cfg?.roleName || '花卷' }}」回答；不带前缀仍由小爱处理。OpenAI 兼容接口。
        </p>
      </div>
      <ToggleSwitch
        v-if="cfg"
        :model-value="cfg.enabled"
        size="sm"
        label="启用 AI 对话"
        :disabled="saving"
        @update:model-value="toggleEnabled"
      />
    </div>

    <div v-if="!cfg" class="skeleton h-40" />
    <template v-else>
      <div
        class="flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs"
        :class="cfg.error ? 'bg-rose-500/10 text-rose-300' : cfg.active ? 'bg-emerald-500/10 text-emerald-300' : 'bg-slate-950/40 text-slate-400'"
      >
        <CircleX v-if="cfg.error" class="size-3.5" />
        <CircleCheck v-else-if="cfg.active" class="size-3.5" />
        {{ cfg.error ?? (cfg.active ? `运行中 · 「${cfg.roleName}」 · ${cfg.model}` : cfg.enabled ? '未生效：请填写 Base URL 和 Key' : '已关闭') }}
      </div>

      <form class="space-y-2.5" autocomplete="off" @submit.prevent="save">
        <div>
          <label class="field-label">Base URL（含 /v1）</label>
          <input v-model="form.baseUrl" class="input" placeholder="https://api.example.com/v1" spellcheck="false" />
        </div>

        <div>
          <label class="field-label">API Key</label>
          <div class="flex gap-2">
            <input
              v-model="form.apiKey"
              type="password"
              autocomplete="new-password"
              class="input font-mono"
              :placeholder="cfg.apiKey.set && !clearApiKey ? `${cfg.apiKey.masked}（留空不修改）` : '未设置'"
              :disabled="clearApiKey"
              spellcheck="false"
            />
            <button
              v-if="cfg.apiKey.set"
              type="button"
              class="btn btn-ghost btn-sm shrink-0"
              :class="clearApiKey ? 'text-rose-300' : ''"
              :title="clearApiKey ? '撤销清除' : '清除已保存的 Key'"
              @click="clearApiKey = !clearApiKey; form.apiKey = ''"
            >
              <Trash /> {{ clearApiKey ? '撤销' : '清除' }}
            </button>
          </div>
        </div>

        <div class="grid gap-2 sm:grid-cols-2">
          <div>
            <label class="field-label">主模型</label>
            <input v-model="form.model" class="input font-mono text-xs" list="ai-models" spellcheck="false" />
          </div>
          <div>
            <label class="field-label">备用模型（可空）</label>
            <input v-model="form.fallbackModel" class="input font-mono text-xs" list="ai-models" placeholder="主模型失败时使用" spellcheck="false" />
          </div>
        </div>
        <datalist id="ai-models">
          <option v-for="m in models" :key="m" :value="m" />
        </datalist>

        <div class="grid gap-2 sm:grid-cols-2">
          <div>
            <label class="field-label">角色名</label>
            <input v-model="form.roleName" class="input" maxlength="12" placeholder="花卷" />
          </div>
          <div>
            <label class="field-label">触发前缀</label>
            <input v-model="form.triggerPrefix" class="input" maxlength="4" placeholder="请" />
          </div>
        </div>

        <div>
          <div>
            <label class="field-label">Tavily Key（联网搜索，可空）</label>
            <div class="flex gap-2">
              <input
                v-model="form.tavilyKey"
                type="password"
                autocomplete="new-password"
                class="input font-mono"
                :placeholder="cfg.tavilyKey.set && !clearTavilyKey ? `${cfg.tavilyKey.masked}（留空不修改）` : '未设置（不联网）'"
                :disabled="clearTavilyKey"
                spellcheck="false"
              />
              <button
                v-if="cfg.tavilyKey.set"
                type="button"
                class="btn btn-ghost btn-sm shrink-0"
                :class="clearTavilyKey ? 'text-rose-300' : ''"
                @click="clearTavilyKey = !clearTavilyKey; form.tavilyKey = ''"
              >
                <Trash /> {{ clearTavilyKey ? '撤销' : '清除' }}
              </button>
            </div>
          </div>
        </div>

        <div v-if="touchesSecrets" class="rounded-xl border border-amber-500/25 bg-amber-500/[0.06] p-2.5">
          <label class="field-label flex items-center gap-1 text-amber-200"><Lock class="size-3" /> 修改 Key 或 Base URL 需要管理员密码</label>
          <input v-model="password" type="password" autocomplete="current-password" class="input" placeholder="管理员密码" />
        </div>

        <div
          v-if="testResult"
          class="rounded-lg px-3 py-2 text-xs"
          :class="testResult.ok ? 'bg-emerald-500/10 text-emerald-300' : 'bg-rose-500/10 text-rose-300'"
        >
          {{ testResult.ok ? `连接正常${testResult.latencyMs ? ` · ${form.model} 响应 ${testResult.latencyMs}ms` : ''}${models.length ? ` · 可选模型 ${models.length} 个` : ''}` : testResult.error }}
        </div>

        <div class="flex gap-2">
          <button type="button" class="btn btn-ghost" :disabled="testing || !form.baseUrl" @click="test">
            <LoaderCircle v-if="testing" class="animate-spin" />
            <PlugZap v-else />
            测试连接
          </button>
          <button class="btn btn-primary" :disabled="saving || !dirty || (touchesSecrets && !password)">
            <LoaderCircle v-if="saving" class="animate-spin" />
            保存
          </button>
        </div>
        <p class="text-[11px] leading-relaxed text-slate-500">
          Key 加密保存在服务器（<code>data/secret.key</code>），网页只显示首尾 4 位，任何接口都不会返回完整 Key。
        </p>
      </form>
    </template>
  </section>
</template>
