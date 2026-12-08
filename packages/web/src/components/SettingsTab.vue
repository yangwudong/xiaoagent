<script setup lang="ts">
import { onMounted, ref } from 'vue';
import type { AppSettings, BuiltinPlatform } from '@xiaomusic-listen/shared';
import { api } from '../api';

const emit = defineEmits<{
  notify: [msg: string, isError?: boolean];
}>();

const settings = ref<AppSettings | null>(null);
const cacheStats = ref({ files: 0, totalBytes: 0 });
const publicBaseUrl = ref('');

const oldPassword = ref('');
const newPassword = ref('');

const PLATFORMS: Array<{ id: BuiltinPlatform; label: string }> = [
  { id: 'kw', label: '酷我 (kw)' },
  { id: 'tx', label: 'QQ音乐 (tx)' },
  { id: 'wy', label: '网易云 (wy)' },
  { id: 'kg', label: '酷狗 (kg)' },
  { id: 'mg', label: '咪咕 (mg)' },
];

async function load() {
  try {
    const res = await api<{
      settings: AppSettings;
      cache: { files: number; totalBytes: number };
      publicBaseUrl: string;
    }>('/api/settings');
    settings.value = res.settings;
    cacheStats.value = res.cache;
    publicBaseUrl.value = res.publicBaseUrl;
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

onMounted(() => void load());

async function saveSettings(patch: Partial<AppSettings>) {
  try {
    const res = await api<{ settings: AppSettings }>('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    settings.value = res.settings;
    emit('notify', '设置已更新');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function clearCache() {
  try {
    const res = await api<{ cache: { files: number; totalBytes: number } }>('/api/cache/clear', {
      method: 'POST',
    });
    cacheStats.value = res.cache;
    emit('notify', '缓存已清空');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function changePassword() {
  try {
    await api('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ oldPassword: oldPassword.value, newPassword: newPassword.value }),
    });
    oldPassword.value = '';
    newPassword.value = '';
    emit('notify', '管理员密码已修改');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}
</script>

<template>
  <div v-if="settings" class="grid gap-6 md:grid-cols-2">
    <div class="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-4 text-sm">
      <h3 class="font-medium text-white">内置元数据搜索平台（仅元数据，不含音源）</h3>
      <div class="flex flex-wrap gap-3">
        <label v-for="p in PLATFORMS" :key="p.id" class="flex items-center gap-2 text-slate-300">
          <input
            type="checkbox"
            :checked="settings.builtinPlatforms[p.id]"
            @change="
              saveSettings({
                builtinPlatforms: {
                  ...settings.builtinPlatforms,
                  [p.id]: ($event.target as HTMLInputElement).checked,
                },
              })
            "
          />
          {{ p.label }}
        </label>
      </div>

      <div class="border-t border-slate-800 pt-3 space-y-2 text-xs">
        <div class="text-slate-400">
          PUBLIC_BASE_URL：<code class="text-indigo-300">{{ publicBaseUrl }}</code>
        </div>
        <label class="flex items-center gap-2 text-slate-300">
          <input
            type="checkbox"
            :checked="settings.allowPrivateNetwork"
            @change="saveSettings({ allowPrivateNetwork: ($event.target as HTMLInputElement).checked })"
          />
          允许音源脚本访问内网 / 私有地址（关闭 SSRF 拦截，仅在自建内网解析服务时开启）
        </label>
      </div>

      <div class="border-t border-slate-800 pt-3 flex items-center justify-between text-xs">
        <span class="text-slate-400">
          转码/兜底缓存：{{ cacheStats.files }} 文件（{{ (cacheStats.totalBytes / 1024 / 1024).toFixed(1) }} MB / 上限 {{ settings.cacheMaxMb }} MB）
        </span>
        <button class="rounded bg-slate-800 px-3 py-1.5 text-slate-200 hover:bg-slate-700" @click="clearCache">
          清空缓存
        </button>
      </div>
    </div>

    <div class="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-3 text-sm">
      <h3 class="font-medium text-white">修改管理员密码</h3>
      <form class="space-y-3" @submit.prevent="changePassword">
        <input
          v-model="oldPassword"
          type="password"
          placeholder="当前密码"
          class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
        />
        <input
          v-model="newPassword"
          type="password"
          placeholder="新密码（至少 8 位）"
          class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
        />
        <button class="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500">
          更新密码
        </button>
      </form>
    </div>
  </div>
</template>
