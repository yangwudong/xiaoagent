<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { CircleCheck, CircleX, FolderOpen, LoaderCircle, RefreshCw } from '@lucide/vue';
import { api } from '../api';

interface RootStatus {
  id: string;
  kind: 'music' | 'audio';
  path: string;
  online: boolean;
  fileCount: number;
  skippedCount: number;
  totalBytes: number;
  lastScanAt: number | null;
  lastScanMs: number | null;
  lastError: string | null;
}
interface ScanProgress {
  running: boolean;
  rootId: string | null;
  seen: number;
  probed: number;
}

const emit = defineEmits<{ notify: [msg: string, isError?: boolean] }>();
const roots = ref<RootStatus[] | null>(null);
const scan = ref<ScanProgress | null>(null);
let timer: ReturnType<typeof setInterval> | null = null;

const KIND_LABEL = { music: '音乐', audio: '有声' } as const;

async function load() {
  try {
    const r = await api<{ roots: RootStatus[]; scan: ScanProgress }>('/api/media/status');
    roots.value = r.roots;
    scan.value = r.scan;
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

function poll() {
  if (timer) clearInterval(timer);
  timer = setInterval(async () => {
    await load();
    if (!scan.value?.running && timer) {
      clearInterval(timer);
      timer = null;
    }
  }, 1500);
}

async function rescan() {
  await api('/api/media/scan', { method: 'POST' });
  await load();
  poll();
}

onMounted(async () => {
  await load();
  if (scan.value?.running) poll();
});
onBeforeUnmount(() => timer && clearInterval(timer));

const gb = (b: number) => (b / 1024 ** 3 >= 1 ? `${(b / 1024 ** 3).toFixed(1)} GB` : `${(b / 1024 ** 2).toFixed(0)} MB`);
const when = (t: number | null) => (t ? new Date(t).toLocaleString('zh-CN', { hour12: false }) : '尚未扫描');
</script>

<template>
  <section class="card space-y-3 p-4">
    <div class="flex items-center justify-between">
      <div>
        <h3 class="card-title"><FolderOpen /> 本地媒体库</h3>
        <p class="section-hint mt-0.5">只读扫描 NAS 上的音乐与有声目录，每 6 小时自动增量更新。</p>
      </div>
      <button class="btn btn-ghost btn-sm" :disabled="!roots?.length || scan?.running" @click="rescan">
        <LoaderCircle v-if="scan?.running" class="animate-spin" />
        <RefreshCw v-else />
        {{ scan?.running ? '扫描中' : '立即扫描' }}
      </button>
    </div>

    <div v-if="!roots" class="skeleton h-20" />
    <p v-else-if="!roots.length" class="rounded-lg bg-slate-950/40 px-3 py-2 text-xs text-slate-400">
      未配置媒体目录（compose 环境变量 <code>MEDIA_ROOTS</code>）。
    </p>
    <div v-else class="divide-y divide-white/[0.04] rounded-xl border border-white/[0.05] bg-slate-950/40">
      <div v-for="r in roots" :key="r.id" class="space-y-1 px-3 py-2.5 text-xs">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-1.5 text-slate-200">
            <CircleCheck v-if="r.online" class="size-3.5 text-emerald-400" />
            <CircleX v-else class="size-3.5 text-rose-400" />
            {{ KIND_LABEL[r.kind] }}
            <code class="text-[10px] text-slate-500">{{ r.path }}</code>
          </div>
          <span class="tabular-nums text-slate-300">{{ r.fileCount.toLocaleString() }} 个 · {{ gb(r.totalBytes) }}</span>
        </div>
        <div class="flex justify-between text-[11px] text-slate-500">
          <span v-if="scan?.running && scan.rootId === r.id" class="text-brand-300">
            扫描中：已检查 {{ scan.seen.toLocaleString() }} 个文件，读取 {{ scan.probed.toLocaleString() }} 个
          </span>
          <span v-else>
            {{ when(r.lastScanAt) }}{{ r.lastScanMs ? ` · 耗时 ${(r.lastScanMs / 1000).toFixed(1)}s` : '' }}
            {{ r.skippedCount ? ` · 跳过 ${r.skippedCount} 个非音频/损坏文件` : '' }}
          </span>
        </div>
        <p v-if="r.lastError" class="text-[11px] text-amber-300">{{ r.lastError }}</p>
      </div>
    </div>
  </section>
</template>
