<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch, type Component } from 'vue';
import {
  AudioLines,
  BookHeadphones,
  Compass,
  Headphones,
  CircleCheck,
  CircleExclamationPoint,
  Eye,
  EyeOff,
  KeyRound,
  ListMusic,
  LoaderCircle,
  LockKeyhole,
  LogOut,
  Mic,
  Puzzle,
  Search,
  Settings,
  Speaker,
  X,
} from '@lucide/vue';
import type {
  AuthStatus,
  DeviceWithPlayer,
  PlaylistSummary,
  SourceSummary,
  VoiceLogRecord,
  WebWsEvent,
} from '@xiaoagent/shared';
import { api } from './api';
import AudioTab from './components/AudioTab.vue';
import DiscoverTab from './components/DiscoverTab.vue';
import LocalPlayerTab from './components/LocalPlayerTab.vue';
import DevicesVoiceTab from './components/DevicesVoiceTab.vue';
import PlayersTab from './components/PlayersTab.vue';
import PlaylistsTab from './components/PlaylistsTab.vue';
import SearchTab from './components/SearchTab.vue';
import SettingsTab from './components/SettingsTab.vue';
import SourcesTab from './components/SourcesTab.vue';
import ConfirmHost from './components/ui/ConfirmHost.vue';
import WebPlayerBar from './components/WebPlayerBar.vue';
import { isNativeApp, webPlayer } from './webPlayer';

type TabKey = 'players' | 'local' | 'search' | 'discover' | 'audio' | 'sources' | 'playlists' | 'devices' | 'settings';

interface Toast {
  id: number;
  msg: string;
  isError: boolean;
}

const TABS: Array<{ key: TabKey; label: string; short: string; icon: Component }> = [
  { key: 'local', label: '本机播放', short: '本机', icon: Headphones },
  { key: 'players', label: '音箱控制台', short: '音箱', icon: Speaker },
  { key: 'search', label: '搜歌点播', short: '搜歌', icon: Search },
  { key: 'discover', label: '发现', short: '发现', icon: Compass },
  { key: 'audio', label: '有声与播客', short: '有声', icon: BookHeadphones },
  { key: 'playlists', label: '歌单与历史', short: '歌单', icon: ListMusic },
  { key: 'sources', label: '音源管理', short: '音源', icon: Puzzle },
  { key: 'devices', label: '设备与语音', short: '设备', icon: Mic },
  { key: 'settings', label: '系统设置', short: '设置', icon: Settings },
];
const TAB_KEYS = TABS.map((t) => t.key);

function tabFromHash(): TabKey {
  const key = location.hash.replace(/^#\/?/, '') as TabKey;
  // Mac app opens on 本机播放; a plain browser keeps 音箱控制台 as the landing page
  return TAB_KEYS.includes(key) ? key : isNativeApp() ? 'local' : 'players';
}

const authStatus = ref<AuthStatus>({ authenticated: false, mustChangePassword: false });
const loadingAuth = ref(true);
const authBusy = ref(false);
const loginPassword = ref('');
const newPassword = ref('');
const showPassword = ref(false);
const activeTab = ref<TabKey>(tabFromHash());
const searchFocusNonce = ref(0);

const devices = ref<DeviceWithPlayer[]>([]);
const sources = ref<SourceSummary[]>([]);
const playlists = ref<PlaylistSummary[]>([]);
const voiceLogs = ref<VoiceLogRecord[]>([]);
const toasts = ref<Toast[]>([]);
const wsState = ref<'connecting' | 'open' | 'closed'>('closed');

let ws: WebSocket | null = null;
let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let toastSeq = 0;

const onlineCount = computed(() => devices.value.filter((d) => d.player.online).length);
const unhealthySources = computed(
  () => sources.value.filter((s) => s.enabled && s.health === 'unhealthy').length
);
const isAppReady = computed(
  () => authStatus.value.authenticated && !authStatus.value.mustChangePassword
);

watch(
  activeTab,
  (t) => {
    const target = `#/${t}`;
    if (location.hash !== target) history.replaceState(null, '', target);
    // Mac app: hide its native player bar while the full-size 本机播放 view is open
    (window as unknown as { webkit?: { messageHandlers?: { xiaoagent?: { postMessage: (m: unknown) => void } } } }).webkit?.messageHandlers?.xiaoagent?.postMessage({ type: 'tab', tab: t });
  },
  { immediate: true }
);

function onHashChange() {
  activeTab.value = tabFromHash();
}

function dismissToast(id: number) {
  toasts.value = toasts.value.filter((t) => t.id !== id);
}

function notify(msg: string, isError = false) {
  const id = ++toastSeq;
  toasts.value = [...toasts.value.slice(-3), { id, msg, isError }];
  setTimeout(() => dismissToast(id), isError ? 6000 : 3200);
}

async function checkAuth() {
  loadingAuth.value = true;
  try {
    authStatus.value = await api<AuthStatus>('/api/auth/status');
    if (isAppReady.value) {
      await loadAll();
      connectWs();
    }
  } catch (e) {
    notify((e as Error).message, true);
  } finally {
    loadingAuth.value = false;
  }
}

async function doLogin() {
  if (!loginPassword.value) return;
  authBusy.value = true;
  try {
    authStatus.value = await api<AuthStatus>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ password: loginPassword.value }),
    });
    showPassword.value = false;
    if (!authStatus.value.mustChangePassword) {
      loginPassword.value = '';
      await loadAll();
      connectWs();
    }
  } catch (e) {
    notify((e as Error).message, true);
  } finally {
    authBusy.value = false;
  }
}

async function doInitialPasswordChange() {
  if (newPassword.value.length < 8) {
    notify('新密码至少需要 8 位', true);
    return;
  }
  authBusy.value = true;
  try {
    await api('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ oldPassword: loginPassword.value, newPassword: newPassword.value }),
    });
    authStatus.value.mustChangePassword = false;
    loginPassword.value = '';
    newPassword.value = '';
    notify('密码修改成功，欢迎使用 XiaoAgent');
    await loadAll();
    connectWs();
  } catch (e) {
    notify((e as Error).message, true);
  } finally {
    authBusy.value = false;
  }
}

async function doLogout() {
  await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
  if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
  authStatus.value = { authenticated: false, mustChangePassword: false };
  ws?.close();
  ws = null;
}

async function loadAll() {
  try {
    const [dRes, sRes, pRes, vRes] = await Promise.all([
      api<{ devices: DeviceWithPlayer[] }>('/api/devices'),
      api<{ sources: SourceSummary[] }>('/api/sources'),
      api<{ playlists: PlaylistSummary[] }>('/api/playlists'),
      api<{ logs: VoiceLogRecord[] }>('/api/voice/logs'),
    ]);
    devices.value = dRes.devices;
    sources.value = sRes.sources;
    playlists.value = pRes.playlists;
    voiceLogs.value = vRes.logs;
  } catch (e) {
    notify((e as Error).message, true);
  }
}

function connectWs() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  wsState.value = 'connecting';
  ws = new WebSocket(`${proto}//${location.host}/api/ws`);
  ws.onopen = () => {
    wsState.value = 'open';
  };
  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data) as WebWsEvent;
      if (msg.type === 'snapshot') {
        devices.value = msg.devices;
        sources.value = msg.sources;
      } else if (msg.type === 'player_update') {
        const idx = devices.value.findIndex((d) => d.id === msg.deviceId);
        if (idx >= 0) {
          devices.value[idx] = { ...devices.value[idx], player: msg.player };
        }
      } else if (msg.type === 'device_update') {
        const idx = devices.value.findIndex((d) => d.id === msg.device.id);
        if (idx >= 0) devices.value[idx] = msg.device;
        else devices.value.push(msg.device);
      } else if (msg.type === 'source_update') {
        const idx = sources.value.findIndex((s) => s.id === msg.source.id);
        if (idx >= 0) sources.value[idx] = msg.source;
        else sources.value.push(msg.source);
      } else if (msg.type === 'voice_log') {
        voiceLogs.value = [msg.log, ...voiceLogs.value].slice(0, 80);
      }
    } catch {
      // ignore
    }
  };
  ws.onclose = () => {
    ws = null;
    wsState.value = 'closed';
    if (isAppReady.value) {
      wsReconnectTimer = setTimeout(connectWs, 3000);
    }
  };
}

function isTypingTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  return el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName);
}

function onGlobalKey(e: KeyboardEvent) {
  if (!isAppReady.value || e.metaKey || e.ctrlKey || e.altKey) return;
  if (isTypingTarget(e.target)) return;
  if (e.key === '/') {
    e.preventDefault();
    activeTab.value = 'search';
    searchFocusNonce.value++;
    return;
  }
  const n = Number(e.key);
  if (n >= 1 && n <= TABS.length) {
    // Prevent the digit from being typed into an input that the new tab auto-focuses (e.g. search).
    e.preventDefault();
    activeTab.value = TABS[n - 1].key;
  }
}

onMounted(() => {
  window.addEventListener('hashchange', onHashChange);
  window.addEventListener('keydown', onGlobalKey);
  void checkAuth();
});
onUnmounted(() => {
  window.removeEventListener('hashchange', onHashChange);
  window.removeEventListener('keydown', onGlobalKey);
  if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
  ws?.close();
});
</script>

<template>
  <div class="min-h-screen">
    <ConfirmHost />

    <!-- Toast stack -->
    <div class="pointer-events-none fixed right-4 top-4 z-[70] flex w-[calc(100%-2rem)] max-w-sm flex-col gap-2 sm:top-20">
      <TransitionGroup
        enter-active-class="animate-slide-in"
        leave-active-class="transition duration-150 ease-in"
        leave-to-class="opacity-0 translate-x-4"
      >
        <div
          v-for="t in toasts"
          :key="t.id"
          class="pointer-events-auto flex items-start gap-2.5 rounded-xl border px-3.5 py-3 text-sm shadow-2xl backdrop-blur-md"
          :class="
            t.isError
              ? 'border-rose-500/30 bg-rose-950/85 text-rose-100'
              : 'border-emerald-500/30 bg-emerald-950/85 text-emerald-50'
          "
          role="status"
        >
          <CircleExclamationPoint v-if="t.isError" class="mt-px size-4 shrink-0 text-rose-400" />
          <CircleCheck v-else class="mt-px size-4 shrink-0 text-emerald-400" />
          <span class="min-w-0 flex-1 break-words leading-snug">{{ t.msg }}</span>
          <button class="-m-1 rounded p-1 opacity-60 hover:opacity-100" aria-label="关闭" @click="dismissToast(t.id)">
            <X class="size-3.5" />
          </button>
        </div>
      </TransitionGroup>
    </div>

    <!-- Boot splash -->
    <div v-if="loadingAuth" class="flex min-h-screen flex-col items-center justify-center gap-3 text-slate-400">
      <div class="flex size-12 items-center justify-center rounded-2xl bg-linear-to-br from-brand-500 to-accent-500 shadow-lg shadow-brand-500/30">
        <AudioLines class="size-6 text-white" />
      </div>
      <div class="flex items-center gap-2 text-sm">
        <LoaderCircle class="size-4 animate-spin" />
        正在连接 XiaoAgent...
      </div>
    </div>

    <!-- Login / Mandatory Password Change Gate -->
    <div v-else-if="!isAppReady" class="flex min-h-screen items-center justify-center p-4">
      <div class="card w-full max-w-sm animate-fade-in p-7">
        <div class="mb-6 flex flex-col items-center text-center">
          <div class="mb-4 flex size-14 items-center justify-center rounded-2xl bg-linear-to-br from-brand-500 to-accent-500 shadow-xl shadow-brand-500/30">
            <AudioLines class="size-7 text-white" />
          </div>
          <h1 class="text-2xl font-bold tracking-tight"><span class="gradient-text">XiaoAgent</span></h1>
          <p class="mt-1 text-xs text-slate-500">小爱音箱智能音频控制台</p>
        </div>

        <div
          class="mb-4 flex items-start gap-2 rounded-lg border px-3 py-2.5 text-xs leading-relaxed"
          :class="
            authStatus.mustChangePassword
              ? 'border-amber-500/30 bg-amber-500/10 text-amber-200'
              : 'border-white/[0.06] bg-slate-950/50 text-slate-400'
          "
        >
          <KeyRound v-if="authStatus.mustChangePassword" class="mt-px size-3.5 shrink-0" />
          <LockKeyhole v-else class="mt-px size-3.5 shrink-0" />
          {{
            authStatus.mustChangePassword
              ? '首次启动使用了随机密码，请先设置新的管理员密码（至少 8 位）'
              : '请输入管理员密码登录（首次启动的随机密码见容器日志）'
          }}
        </div>

        <form v-if="!authStatus.authenticated" class="space-y-3" @submit.prevent="doLogin">
          <div class="input-icon-wrap">
            <LockKeyhole />
            <input
              v-model="loginPassword"
              :type="showPassword ? 'text' : 'password'"
              autofocus
              autocomplete="current-password"
              placeholder="管理员密码"
              class="input py-2.5 pr-10"
            />
            <button
              type="button"
              class="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-slate-500 hover:text-slate-200"
              :aria-label="showPassword ? '隐藏密码' : '显示密码'"
              @click="showPassword = !showPassword"
            >
              <EyeOff v-if="showPassword" class="size-4" />
              <Eye v-else class="size-4" />
            </button>
          </div>
          <button class="btn btn-primary btn-lg w-full" :disabled="authBusy || !loginPassword">
            <LoaderCircle v-if="authBusy" class="animate-spin" />
            登录
          </button>
        </form>

        <form v-else class="space-y-3" @submit.prevent="doInitialPasswordChange">
          <div class="input-icon-wrap">
            <KeyRound />
            <input
              v-model="newPassword"
              :type="showPassword ? 'text' : 'password'"
              autofocus
              autocomplete="new-password"
              placeholder="设置新密码（至少 8 位）"
              class="input py-2.5 pr-10"
            />
            <button
              type="button"
              class="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-slate-500 hover:text-slate-200"
              @click="showPassword = !showPassword"
            >
              <EyeOff v-if="showPassword" class="size-4" />
              <Eye v-else class="size-4" />
            </button>
          </div>
          <div class="flex gap-1">
            <span
              v-for="i in 4"
              :key="i"
              class="h-1 flex-1 rounded-full transition-colors"
              :class="
                newPassword.length >= i * 3
                  ? newPassword.length >= 12
                    ? 'bg-emerald-500'
                    : newPassword.length >= 8
                      ? 'bg-amber-400'
                      : 'bg-rose-500'
                  : 'bg-slate-800'
              "
            />
          </div>
          <button class="btn btn-success btn-lg w-full" :disabled="authBusy || newPassword.length < 8">
            <LoaderCircle v-if="authBusy" class="animate-spin" />
            确认修改密码
          </button>
        </form>
      </div>
    </div>

    <!-- Main App Shell -->
    <template v-else>
      <header class="sticky top-0 z-40 border-b border-white/[0.06] bg-slate-950/70 backdrop-blur-xl">
        <div class="mx-auto flex h-14 max-w-6xl items-center justify-between gap-3 px-4">
          <div class="flex items-center gap-2.5">
            <div class="flex size-8 items-center justify-center rounded-xl bg-linear-to-br from-brand-500 to-accent-500 shadow-lg shadow-brand-500/30">
              <AudioLines class="size-4.5 text-white" />
            </div>
            <span class="text-base font-bold tracking-tight"><span class="gradient-text">XiaoAgent</span></span>
          </div>

          <nav class="hidden items-center gap-0.5 rounded-xl border border-white/[0.05] bg-slate-900/50 p-1 md:flex">
            <button
              v-for="(t, i) in TABS"
              :key="t.key"
              class="relative inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-sm transition xl:px-3"
              :class="
                activeTab === t.key
                  ? 'bg-white/[0.08] font-medium text-white shadow-sm'
                  : 'text-slate-400 hover:bg-white/[0.04] hover:text-slate-100'
              "
              :title="`${t.label}（快捷键 ${i + 1}）`"
              @click="activeTab = t.key"
            >
              <component :is="t.icon" class="size-4" :class="activeTab === t.key ? 'text-brand-300' : ''" />
              <span class="hidden xl:inline">{{ t.label }}</span>
              <span class="xl:hidden">{{ t.short }}</span>
              <span
                v-if="t.key === 'sources' && unhealthySources > 0"
                class="absolute right-1 top-1 size-1.5 rounded-full bg-rose-500"
              />
              <span
                v-if="t.key === 'local' && webPlayer.playing"
                class="status-dot is-live absolute right-1 top-1 size-1.5 rounded-full bg-emerald-400"
              />
            </button>
          </nav>

          <div class="flex shrink-0 items-center gap-2">
            <span
              class="chip hidden whitespace-nowrap sm:inline-flex"
              :class="onlineCount > 0 ? 'chip-ok' : 'chip-muted'"
              :data-tip="wsState === 'open' ? '实时通道已连接' : '实时通道重连中...'"
            >
              <span
                class="status-dot"
                :class="
                  wsState === 'open'
                    ? 'is-live bg-emerald-400'
                    : wsState === 'connecting'
                      ? 'animate-pulse bg-amber-400'
                      : 'bg-rose-500'
                "
              />
              音箱 {{ onlineCount }}/{{ devices.length }}
            </span>
            <button class="btn-icon" data-tip="退出登录" aria-label="退出登录" @click="doLogout">
              <LogOut />
            </button>
          </div>
        </div>
        <div v-if="wsState !== 'open'" class="border-t border-amber-500/20 bg-amber-500/10 py-1 text-center text-[11px] text-amber-200">
          <LoaderCircle class="mr-1 inline size-3 animate-spin" />
          实时状态通道断开，正在自动重连...
        </div>
      </header>

      <main class="mx-auto max-w-6xl px-4 pt-5" :class="webPlayer.visible && !isNativeApp() && activeTab !== 'local' ? 'pb-44 md:pb-28' : 'pb-24 md:pb-10'">
        <div class="mb-5 flex items-center gap-2.5">
          <component :is="TABS.find((t) => t.key === activeTab)!.icon" class="size-5 text-brand-400" />
          <h1 class="text-lg font-semibold text-white">{{ TABS.find((t) => t.key === activeTab)!.label }}</h1>
          <span class="ml-auto hidden items-center gap-1.5 text-[11px] text-slate-500 md:flex">
            <span class="kbd">/</span> 搜歌
            <span class="kbd ml-1.5">1</span>–<span class="kbd">{{ TABS.length }}</span> 切换页面
          </span>
        </div>

        <PlayersTab
          v-if="activeTab === 'players'"
          :devices="devices"
          @notify="notify"
          @refresh="loadAll"
          @goto="(t: TabKey) => (activeTab = t)"
        />
        <SearchTab
          v-else-if="activeTab === 'search'"
          :devices="devices"
          :playlists="playlists"
          :focus-nonce="searchFocusNonce"
          @notify="notify"
          @refresh="loadAll"
        />
        <AudioTab v-else-if="activeTab === 'audio'" :devices="devices" @notify="notify" />
        <DiscoverTab v-else-if="activeTab === 'discover'" :devices="devices" @notify="notify" @refresh="loadAll" />
        <LocalPlayerTab v-else-if="activeTab === 'local'" @notify="notify" @goto="(t: string) => (activeTab = t as TabKey)" />
        <SourcesTab v-else-if="activeTab === 'sources'" :sources="sources" @notify="notify" @refresh="loadAll" />
        <PlaylistsTab
          v-else-if="activeTab === 'playlists'"
          :devices="devices"
          :playlists="playlists"
          @notify="notify"
          @refresh="loadAll"
          @goto="(t: TabKey) => (activeTab = t)"
        />
        <DevicesVoiceTab
          v-else-if="activeTab === 'devices'"
          :devices="devices"
          :voice-logs="voiceLogs"
          @notify="notify"
          @refresh="loadAll"
        />
        <SettingsTab v-else-if="activeTab === 'settings'" @notify="notify" />
      </main>

      <WebPlayerBar v-if="activeTab !== 'local'" />

      <!-- Mobile bottom nav -->
      <nav
        class="fixed inset-x-0 bottom-0 z-40 grid grid-cols-9 border-t border-white/[0.06] bg-slate-950/85 pb-[env(safe-area-inset-bottom)] backdrop-blur-xl md:hidden"
      >
        <button
          v-for="t in TABS"
          :key="t.key"
          class="relative flex flex-col items-center gap-0.5 py-2 text-[10px] transition"
          :class="activeTab === t.key ? 'text-white' : 'text-slate-500'"
          @click="activeTab = t.key"
        >
          <span
            v-if="activeTab === t.key"
            class="absolute inset-x-4 top-0 h-0.5 rounded-full bg-linear-to-r from-brand-500 to-accent-500"
          />
          <component :is="t.icon" class="size-5" :class="activeTab === t.key ? 'text-brand-300' : ''" />
          {{ t.short }}
          <span
            v-if="t.key === 'sources' && unhealthySources > 0"
            class="absolute right-1/4 top-1.5 size-1.5 rounded-full bg-rose-500"
          />
          <span
            v-if="t.key === 'local' && webPlayer.playing"
            class="absolute right-1/4 top-1.5 size-1.5 rounded-full bg-emerald-400"
          />
        </button>
      </nav>
    </template>
  </div>
</template>
