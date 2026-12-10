<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { Check, Copy, KeyRound, LoaderCircle, Plus, Trash } from '@lucide/vue';
import { api } from '../api';
import { confirmDialog } from '../confirm';
import { copyText, formatAgo } from '../ui';

interface AppToken {
  id: string;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
}

const emit = defineEmits<{ notify: [msg: string, isError?: boolean] }>();
const tokens = ref<AppToken[] | null>(null);
const name = ref('MacBook');
const creating = ref(false);
const fresh = ref<string | null>(null);
const copied = ref(false);

async function load() {
  try {
    tokens.value = (await api<{ tokens: AppToken[] }>('/api/app-tokens')).tokens;
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}
onMounted(() => void load());

async function create() {
  creating.value = true;
  try {
    const r = await api<{ id: string; token: string }>('/api/app-tokens', { method: 'POST', body: JSON.stringify({ name: name.value }) });
    fresh.value = r.token;
    copied.value = false;
    await load();
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    creating.value = false;
  }
}

async function copy() {
  if (fresh.value && (await copyText(fresh.value))) {
    copied.value = true;
    setTimeout(() => (copied.value = false), 1500);
  }
}

async function revoke(t: AppToken) {
  const ok = await confirmDialog({ title: `吊销「${t.name}」？`, message: '用这个令牌登录的 App 会立即失效。', confirmText: '吊销', danger: true });
  if (!ok) return;
  await api(`/api/app-tokens/${t.id}`, { method: 'DELETE' });
  await load();
}
</script>

<template>
  <section class="card space-y-3 p-4">
    <div>
      <h3 class="card-title"><KeyRound /> 应用令牌</h3>
      <p class="section-hint mt-0.5">给 Mac App 等客户端登录用。可随时吊销；令牌只在生成时显示一次。</p>
    </div>
    <form class="flex gap-2" @submit.prevent="create">
      <input v-model="name" class="input" maxlength="40" placeholder="设备名，如 MacBook" />
      <button class="btn btn-secondary shrink-0" :disabled="creating || !name.trim()">
        <LoaderCircle v-if="creating" class="animate-spin" /><Plus v-else /> 生成
      </button>
    </form>
    <div v-if="fresh" class="space-y-1.5 rounded-xl border border-amber-500/25 bg-amber-500/[0.06] p-2.5">
      <p class="text-[11px] text-amber-200">复制到 Mac App 的登录页，离开本页后无法再查看：</p>
      <div class="flex gap-2">
        <code class="min-w-0 flex-1 truncate rounded-lg bg-slate-950/60 px-2 py-1.5 font-mono text-[11px] text-slate-200">{{ fresh }}</code>
        <button class="btn btn-ghost btn-sm shrink-0" @click="copy"><Check v-if="copied" /><Copy v-else /> {{ copied ? '已复制' : '复制' }}</button>
      </div>
    </div>
    <div v-if="tokens?.length" class="divide-y divide-white/[0.04] rounded-xl border border-white/[0.05] bg-slate-950/40">
      <div v-for="t in tokens" :key="t.id" class="flex items-center justify-between gap-2 px-3 py-2 text-xs">
        <div>
          <div class="text-slate-200">{{ t.name }}</div>
          <div class="text-[11px] text-slate-500">创建于 {{ formatAgo(t.createdAt) }} · {{ t.lastUsedAt ? `最近使用 ${formatAgo(t.lastUsedAt)}` : '尚未使用' }}</div>
        </div>
        <button class="btn btn-ghost btn-sm text-rose-300" @click="revoke(t)"><Trash /> 吊销</button>
      </div>
    </div>
  </section>
</template>
