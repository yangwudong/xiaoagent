<script setup lang="ts">
import { onMounted, ref } from 'vue';
import {
  Eye,
  EyeOff,
  Globe,
  HardDrive,
  KeyRound,
  LoaderCircle,
  Search,
  ShieldExclamationPoint,
  Trash,
} from '@lucide/vue';
import type { AppSettings, BuiltinPlatform } from '@xiaoagent/shared';
import { api } from '../api';
import { confirmDialog } from '../confirm';
import AiSettingsCard from './AiSettingsCard.vue';
import MediaLibraryCard from './MediaLibraryCard.vue';
import AppTokensCard from './AppTokensCard.vue';
import PlatformBadge from './ui/PlatformBadge.vue';
import ToggleSwitch from './ui/ToggleSwitch.vue';

const emit = defineEmits<{
  notify: [msg: string, isError?: boolean];
}>();

const settings = ref<AppSettings | null>(null);
const cacheStats = ref({ files: 0, totalBytes: 0 });
const publicBaseUrl = ref('');
const clearing = ref(false);

const oldPassword = ref('');
const newPassword = ref('');
const confirmPassword = ref('');
const showPw = ref(false);
const changingPw = ref(false);

const PLATFORMS: BuiltinPlatform[] = ['wy', 'tx', 'kg', 'kw', 'mg'];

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

function togglePlatform(p: BuiltinPlatform, on: boolean) {
  if (!settings.value) return;
  if (!on && PLATFORMS.filter((x) => settings.value!.builtinPlatforms[x]).length <= 1) {
    emit('notify', '至少保留一个搜索平台', true);
    return;
  }
  void saveSettings({ builtinPlatforms: { ...settings.value.builtinPlatforms, [p]: on } });
}

async function togglePrivateNetwork(on: boolean) {
  if (on) {
    const ok = await confirmDialog({
      title: '允许音源访问内网？',
      message: '这将关闭 SSRF 拦截，音源脚本可访问你局域网内的任何服务。仅在你自建了内网解析服务时开启。',
      confirmText: '我了解风险，开启',
      danger: true,
    });
    if (!ok) return;
  }
  void saveSettings({ allowPrivateNetwork: on });
}

async function clearCache() {
  const ok = await confirmDialog({
    title: '清空音频缓存？',
    message: `将删除 ${cacheStats.value.files} 个缓存文件，下次播放会重新拉取。`,
    confirmText: '清空',
    danger: true,
  });
  if (!ok) return;
  clearing.value = true;
  try {
    const res = await api<{ cache: { files: number; totalBytes: number } }>('/api/cache/clear', {
      method: 'POST',
    });
    cacheStats.value = res.cache;
    emit('notify', '缓存已清空');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    clearing.value = false;
  }
}

async function changePassword() {
  if (newPassword.value.length < 8) {
    emit('notify', '新密码至少需要 8 位', true);
    return;
  }
  if (newPassword.value !== confirmPassword.value) {
    emit('notify', '两次输入的新密码不一致', true);
    return;
  }
  changingPw.value = true;
  try {
    await api('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ oldPassword: oldPassword.value, newPassword: newPassword.value }),
    });
    oldPassword.value = '';
    newPassword.value = '';
    confirmPassword.value = '';
    emit('notify', '管理员密码已修改');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    changingPw.value = false;
  }
}

function cachePct(): number {
  if (!settings.value?.cacheMaxMb) return 0;
  return Math.min(100, (cacheStats.value.totalBytes / 1024 / 1024 / settings.value.cacheMaxMb) * 100);
}
</script>

<template>
  <div v-if="!settings" class="grid gap-5 md:grid-cols-2">
    <div v-for="i in 2" :key="i" class="card space-y-3 p-5">
      <div class="skeleton h-5 w-40" />
      <div class="skeleton h-10" />
      <div class="skeleton h-10" />
    </div>
  </div>

  <div v-else class="grid gap-5 md:grid-cols-2">
    <div class="space-y-5">
      <AiSettingsCard @notify="(m: string, e?: boolean) => emit('notify', m, e)" />

      <!-- Search platforms -->
      <section class="card space-y-3 p-4">
        <div>
          <h3 class="card-title"><Search /> 内置元数据搜索平台</h3>
          <p class="section-hint mt-0.5">仅提供歌曲元数据搜索，实际播放链接由「音源管理」中导入的音源解析。</p>
        </div>
        <div class="divide-y divide-white/[0.04] rounded-xl border border-white/[0.05] bg-slate-950/40">
          <div v-for="p in PLATFORMS" :key="p" class="flex items-center justify-between px-3 py-2.5">
            <div class="flex items-center gap-2">
              <PlatformBadge :platform="p" />
              <code class="text-[10px] text-slate-600">{{ p }}</code>
            </div>
            <ToggleSwitch
              :model-value="settings.builtinPlatforms[p]"
              size="sm"
              :label="p"
              @update:model-value="(v: boolean) => togglePlatform(p, v)"
            />
          </div>
        </div>
      </section>

      <!-- Local-first + audio progress (ADR-009 M2 / ADR-010) -->
      <section class="card space-y-3 p-4">
        <h3 class="card-title"><HardDrive /> 本地内容</h3>
        <div class="flex items-start justify-between gap-3 rounded-xl border border-white/[0.05] bg-slate-950/40 px-3 py-2.5">
          <div class="text-xs">
            <div class="text-slate-200">本地优先</div>
            <div class="mt-0.5 text-[11px] text-slate-500">点歌时本地曲库有同名歌曲就直接播放 NAS 上的文件</div>
          </div>
          <ToggleSwitch :model-value="settings.localFirst" size="sm" label="本地优先" @update:model-value="(v: boolean) => saveSettings({ localFirst: v })" />
        </div>
        <div class="flex items-start justify-between gap-3 rounded-xl border border-white/[0.05] bg-slate-950/40 px-3 py-2.5">
          <div class="text-xs">
            <div class="text-slate-200">有声进度</div>
            <div class="mt-0.5 text-[11px] text-slate-500">全家共享：客厅听到第 35 集，到次卧说「继续听」接着播</div>
          </div>
          <select
            class="select py-1 text-xs"
            :value="settings.audioProgressScope"
            @change="saveSettings({ audioProgressScope: ($event.target as HTMLSelectElement).value as 'home' | 'device' })"
          >
            <option value="home">全家共享</option>
            <option value="device">每台音箱各自记录</option>
          </select>
        </div>
      </section>

      <!-- Network -->
      <section class="card space-y-3 p-4">
        <h3 class="card-title"><Globe /> 网络与安全</h3>
        <div class="flex items-center justify-between gap-3 rounded-lg bg-slate-950/40 px-3 py-2 text-xs">
          <span class="text-slate-500">PUBLIC_BASE_URL</span>
          <code class="truncate text-brand-300">{{ publicBaseUrl }}</code>
        </div>
        <div
          class="flex items-start justify-between gap-3 rounded-xl border px-3 py-2.5"
          :class="settings.allowPrivateNetwork ? 'border-amber-500/30 bg-amber-500/[0.07]' : 'border-white/[0.05] bg-slate-950/40'"
        >
          <div class="text-xs">
            <div class="flex items-center gap-1.5 text-slate-200">
              <ShieldExclamationPoint v-if="settings.allowPrivateNetwork" class="size-3.5 text-amber-400" />
              允许音源访问内网 / 私有地址
            </div>
            <div class="mt-0.5 text-[11px] text-slate-500">关闭 SSRF 拦截，仅在自建内网解析服务时开启</div>
          </div>
          <ToggleSwitch
            :model-value="settings.allowPrivateNetwork"
            size="sm"
            label="允许内网访问"
            @update:model-value="togglePrivateNetwork"
          />
        </div>
      </section>
    </div>

    <div class="space-y-5">
      <MediaLibraryCard @notify="(m: string, e?: boolean) => emit('notify', m, e)" />

      <!-- Cache -->
      <section class="card space-y-3 p-4">
        <div class="flex items-center justify-between">
          <h3 class="card-title"><HardDrive /> 转码 / 兜底缓存</h3>
          <button class="btn btn-danger btn-sm" :disabled="clearing || cacheStats.files === 0" @click="clearCache">
            <LoaderCircle v-if="clearing" class="animate-spin" />
            <Trash v-else />
            清空
          </button>
        </div>
        <div>
          <div class="mb-1.5 flex items-baseline justify-between text-xs">
            <span class="text-slate-400">
              <span class="text-lg font-semibold tabular-nums text-white">{{ (cacheStats.totalBytes / 1024 / 1024).toFixed(1) }}</span>
              / {{ settings.cacheMaxMb }} MB
            </span>
            <span class="text-slate-500 tabular-nums">{{ cacheStats.files }} 个文件</span>
          </div>
          <div class="h-2 overflow-hidden rounded-full bg-slate-800/80">
            <div
              class="h-full rounded-full bg-linear-to-r from-brand-500 to-accent-500 transition-[width] duration-500"
              :style="{ width: `${Math.max(cachePct(), cacheStats.totalBytes > 0 ? 1 : 0)}%` }"
            />
          </div>
        </div>
      </section>

      <AppTokensCard @notify="(m: string, e?: boolean) => emit('notify', m, e)" />

      <!-- Password -->
      <section class="card space-y-3 p-4">
        <h3 class="card-title"><KeyRound /> 修改管理员密码</h3>
        <form class="space-y-2.5" @submit.prevent="changePassword">
          <input
            v-model="oldPassword"
            :type="showPw ? 'text' : 'password'"
            autocomplete="current-password"
            placeholder="当前密码"
            class="input"
          />
          <div class="relative">
            <input
              v-model="newPassword"
              :type="showPw ? 'text' : 'password'"
              autocomplete="new-password"
              placeholder="新密码（至少 8 位）"
              class="input pr-10"
            />
            <button
              type="button"
              class="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-slate-500 hover:text-slate-200"
              :aria-label="showPw ? '隐藏密码' : '显示密码'"
              @click="showPw = !showPw"
            >
              <EyeOff v-if="showPw" class="size-4" />
              <Eye v-else class="size-4" />
            </button>
          </div>
          <input
            v-model="confirmPassword"
            :type="showPw ? 'text' : 'password'"
            autocomplete="new-password"
            placeholder="再次输入新密码"
            class="input"
            :class="confirmPassword && confirmPassword !== newPassword ? 'border-rose-500/60' : ''"
          />
          <p v-if="confirmPassword && confirmPassword !== newPassword" class="text-[11px] text-rose-400">两次输入不一致</p>
          <button
            class="btn btn-primary"
            :disabled="changingPw || !oldPassword || newPassword.length < 8 || newPassword !== confirmPassword"
          >
            <LoaderCircle v-if="changingPw" class="animate-spin" />
            更新密码
          </button>
        </form>
      </section>
    </div>
  </div>
</template>
