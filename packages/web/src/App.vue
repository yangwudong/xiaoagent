<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import type {
  AuthStatus,
  DeviceWithPlayer,
  PlaylistSummary,
  SourceSummary,
  VoiceLogRecord,
  WebWsEvent,
} from '@xiaomusic-listen/shared';
import { api } from './api';
import DevicesVoiceTab from './components/DevicesVoiceTab.vue';
import PlayersTab from './components/PlayersTab.vue';
import PlaylistsTab from './components/PlaylistsTab.vue';
import SearchTab from './components/SearchTab.vue';
import SettingsTab from './components/SettingsTab.vue';
import SourcesTab from './components/SourcesTab.vue';

type TabKey = 'players' | 'search' | 'sources' | 'playlists' | 'devices' | 'settings';

const authStatus = ref<AuthStatus>({ authenticated: false, mustChangePassword: false });
const loadingAuth = ref(true);
const loginPassword = ref('');
const newPassword = ref('');
const activeTab = ref<TabKey>('players');

const devices = ref<DeviceWithPlayer[]>([]);
const sources = ref<SourceSummary[]>([]);
const playlists = ref<PlaylistSummary[]>([]);
const voiceLogs = ref<VoiceLogRecord[]>([]);
const toast = ref<{ msg: string; isError: boolean } | null>(null);

let ws: WebSocket | null = null;
let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;

function notify(msg: string, isError = false) {
  toast.value = { msg, isError };
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.value = null;
  }, 4000);
}

async function checkAuth() {
  loadingAuth.value = true;
  try {
    authStatus.value = await api<AuthStatus>('/api/auth/status');
    if (authStatus.value.authenticated && !authStatus.value.mustChangePassword) {
      await loadAll();
      connectWs();
    }
  } finally {
    loadingAuth.value = false;
  }
}

async function doLogin() {
  try {
    authStatus.value = await api<AuthStatus>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ password: loginPassword.value }),
    });
    if (!authStatus.value.mustChangePassword) {
      loginPassword.value = '';
      await loadAll();
      connectWs();
    }
  } catch (e) {
    notify((e as Error).message, true);
  }
}

async function doInitialPasswordChange() {
  try {
    await api('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ oldPassword: loginPassword.value, newPassword: newPassword.value }),
    });
    authStatus.value.mustChangePassword = false;
    loginPassword.value = '';
    newPassword.value = '';
    notify('密码修改成功');
    await loadAll();
    connectWs();
  } catch (e) {
    notify((e as Error).message, true);
  }
}

async function doLogout() {
  await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
  ws?.close();
  ws = null;
  authStatus.value = { authenticated: false, mustChangePassword: false };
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
  if (ws && ws.readyState === WebSocket.OPEN) return;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/api/ws`);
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
    if (authStatus.value.authenticated && !authStatus.value.mustChangePassword) {
      wsReconnectTimer = setTimeout(connectWs, 3000);
    }
  };
}

onMounted(() => void checkAuth());
onUnmounted(() => {
  if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
  ws?.close();
});

const TABS: Array<{ key: TabKey; label: string }> = [
  { key: 'players', label: '音箱控制台' },
  { key: 'search', label: '搜歌点播' },
  { key: 'sources', label: '音源管理' },
  { key: 'playlists', label: '歌单与历史' },
  { key: 'devices', label: '设备与语音' },
  { key: 'settings', label: '系统设置' },
];
</script>

<template>
  <div class="min-h-screen bg-slate-950 text-slate-100">
    <!-- Toast -->
    <div
      v-if="toast"
      class="fixed right-4 top-4 z-50 max-w-md rounded-lg border px-4 py-2.5 text-sm shadow-xl"
      :class="
        toast.isError
          ? 'border-rose-500/50 bg-rose-950/95 text-rose-100'
          : 'border-emerald-500/50 bg-emerald-950/95 text-emerald-100'
      "
    >
      {{ toast.msg }}
    </div>

    <div v-if="loadingAuth" class="flex min-h-screen items-center justify-center text-slate-400">
      正在检查登录状态...
    </div>

    <!-- Login / Mandatory Password Change Gate -->
    <div v-else-if="!authStatus.authenticated || authStatus.mustChangePassword" class="flex min-h-screen items-center justify-center p-4">
      <div class="w-full max-w-sm rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-2xl space-y-5">
        <div>
          <h1 class="text-xl font-bold text-white">xiaomusic-listen</h1>
          <p class="mt-1 text-xs text-slate-400">
            {{
              authStatus.mustChangePassword
                ? '首次启动使用了随机密码，请先修改管理员密码（≥8位）后继续'
                : '管理员强制鉴权已启用，请输入管理员密码登录'
            }}
          </p>
        </div>

        <form v-if="!authStatus.authenticated" class="space-y-3" @submit.prevent="doLogin">
          <input
            v-model="loginPassword"
            type="password"
            autofocus
            placeholder="管理员密码（首次见容器日志）"
            class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-white focus:border-indigo-500 focus:outline-none"
          />
          <button class="w-full rounded-lg bg-indigo-600 py-2.5 text-sm font-medium text-white hover:bg-indigo-500">
            登录
          </button>
        </form>

        <form v-else class="space-y-3" @submit.prevent="doInitialPasswordChange">
          <input
            v-model="newPassword"
            type="password"
            autofocus
            placeholder="设置新密码（至少 8 位）"
            class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-white focus:border-indigo-500 focus:outline-none"
          />
          <button class="w-full rounded-lg bg-emerald-600 py-2.5 text-sm font-medium text-white hover:bg-emerald-500">
            确认修改密码
          </button>
        </form>
      </div>
    </div>

    <!-- Main App Shell -->
    <div v-else class="mx-auto max-w-6xl px-4 py-5 space-y-5">
      <header class="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-4">
        <div class="flex items-center gap-3">
          <h1 class="text-xl font-bold tracking-tight text-white">xiaomusic-listen</h1>
          <span class="rounded-full bg-slate-800 px-2.5 py-0.5 text-xs text-slate-400">
            在线音箱 {{ devices.filter((d) => d.player.online).length }}/{{ devices.length }}
          </span>
        </div>

        <div class="flex flex-wrap items-center gap-1.5">
          <button
            v-for="t in TABS"
            :key="t.key"
            class="rounded-lg px-3 py-1.5 text-sm transition"
            :class="
              activeTab === t.key
                ? 'bg-indigo-600 font-medium text-white'
                : 'text-slate-400 hover:bg-slate-800 hover:text-white'
            "
            @click="activeTab = t.key"
          >
            {{ t.label }}
          </button>
          <button
            class="ml-2 rounded-lg border border-slate-800 px-3 py-1.5 text-xs text-slate-400 hover:border-slate-700 hover:text-white"
            @click="doLogout"
          >
            退出
          </button>
        </div>
      </header>

      <main>
        <PlayersTab v-if="activeTab === 'players'" :devices="devices" @notify="notify" @refresh="loadAll" />
        <SearchTab v-else-if="activeTab === 'search'" :devices="devices" :playlists="playlists" @notify="notify" />
        <SourcesTab v-else-if="activeTab === 'sources'" :sources="sources" @notify="notify" @refresh="loadAll" />
        <PlaylistsTab
          v-else-if="activeTab === 'playlists'"
          :devices="devices"
          :playlists="playlists"
          @notify="notify"
          @refresh="loadAll"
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
    </div>
  </div>
</template>
