<script setup lang="ts">
import { computed, ref } from 'vue';
import {
  ArrowDown,
  ArrowUp,
  BadgeCheck,
  CircleCheck,
  CircleExclamationPoint,
  CircleX,
  CloudDownload,
  FileCode,
  FlaskConical,
  Link,
  LoaderCircle,
  Megaphone,
  Package,
  PackagePlus,
  Puzzle,
  RefreshCw,
  RotateCw,
  ShieldExclamationPoint,
  Trash,
  Upload,
  X,
  Zap,
} from '@lucide/vue';
import type { SourceSummary, SourceTestReport } from '@xiaoagent/shared';
import { api, platformStyle } from '../api';
import { confirmDialog } from '../confirm';
import { HEALTH_META } from '../ui';
import PlatformBadge from './ui/PlatformBadge.vue';
import ToggleSwitch from './ui/ToggleSwitch.vue';

const props = defineProps<{
  sources: SourceSummary[];
}>();

const emit = defineEmits<{
  notify: [msg: string, isError?: boolean];
  refresh: [];
}>();

const lxUrl = ref('');
const lxCode = ref('');
const lxFileName = ref('');
const importing = ref<'lx' | 'alix' | null>(null);
const dragOver = ref(false);
const rowBusy = ref<Record<string, string | undefined>>({});
const testingAll = ref(false);
const testKeyword = ref('周杰伦 晴天');
const testReports = ref<Record<string, SourceTestReport>>({});

const healthyCount = computed(() => props.sources.filter((s) => s.enabled && s.health === 'healthy').length);
const enabledCount = computed(() => props.sources.filter((s) => s.enabled).length);

async function withRow(id: string, op: string, fn: () => Promise<void>) {
  rowBusy.value[id] = op;
  try {
    await fn();
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    rowBusy.value[id] = undefined;
  }
}

async function importLx() {
  if (!lxUrl.value.trim() && !lxCode.value.trim()) return;
  importing.value = 'lx';
  try {
    await api('/api/sources/lx', {
      method: 'POST',
      body: JSON.stringify({
        url: lxUrl.value.trim() || undefined,
        script: lxCode.value.trim() || undefined,
      }),
    });
    lxUrl.value = '';
    lxCode.value = '';
    lxFileName.value = '';
    emit('notify', '洛雪自定义源已导入并初始化');
    emit('refresh');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    importing.value = null;
  }
}

async function onLxFileUpload(ev: Event) {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  lxCode.value = await file.text();
  lxFileName.value = file.name;
  input.value = '';
}

async function uploadAlix(file: File) {
  importing.value = 'alix';
  try {
    const fd = new FormData();
    fd.append('file', file);
    await api('/api/sources/alix', { method: 'POST', body: fd });
    emit('notify', `.alix 扩展 ${file.name} 导入成功`);
    emit('refresh');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    importing.value = null;
  }
}

function onAlixPick(ev: Event) {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (file) void uploadAlix(file);
}

function onAlixDrop(ev: DragEvent) {
  dragOver.value = false;
  const file = ev.dataTransfer?.files?.[0];
  if (!file) return;
  if (!/\.(alix|tar)$/i.test(file.name)) {
    emit('notify', '仅支持 .alix / .tar 扩展包', true);
    return;
  }
  void uploadAlix(file);
}

function toggleSource(s: SourceSummary) {
  return withRow(s.id, 'toggle', async () => {
    await api(`/api/sources/${s.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: !s.enabled }),
    });
    emit('notify', `${s.name} 已${s.enabled ? '停用' : '启用'}`);
    emit('refresh');
  });
}

function changePriority(s: SourceSummary, delta: number) {
  return withRow(s.id, 'priority', async () => {
    await api(`/api/sources/${s.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ priority: Math.max(1, s.priority + delta) }),
    });
    emit('refresh');
  });
}

function reloadSource(s: SourceSummary) {
  return withRow(s.id, 'reload', async () => {
    await api(`/api/sources/${s.id}/reload`, { method: 'POST' });
    emit('notify', `${s.name} 子进程已重启`);
    emit('refresh');
  });
}

function updateFromUrl(s: SourceSummary) {
  return withRow(s.id, 'update', async () => {
    await api(`/api/sources/${s.id}/update`, { method: 'POST' });
    emit('notify', `${s.name} 已从远程 URL 更新`);
    emit('refresh');
  });
}

function testSource(s: SourceSummary) {
  return withRow(s.id, 'test', async () => {
    const report = await api<SourceTestReport>(`/api/sources/${s.id}/test`, {
      method: 'POST',
      body: JSON.stringify({ keyword: testKeyword.value.trim() || '周杰伦 晴天', quality: '320k' }),
    });
    testReports.value[s.id] = report;
    emit(
      'notify',
      `${report.sourceName} 检测完成：${report.passedPlatforms}/${report.totalPlatforms} 个平台可用`,
      !report.ok
    );
  });
}

async function testAllSources() {
  testingAll.value = true;
  try {
    const res = await api<{ reports: SourceTestReport[] }>('/api/sources/test-all', {
      method: 'POST',
      body: JSON.stringify({ keyword: testKeyword.value.trim() || '周杰伦 晴天', quality: '320k' }),
    });
    for (const r of res.reports) {
      testReports.value[r.sourceId] = r;
    }
    const okCount = res.reports.filter((r) => r.ok).length;
    emit('notify', `全部检测完成：${okCount}/${res.reports.length} 个音源可用`, okCount === 0);
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    testingAll.value = false;
  }
}

async function deleteSource(s: SourceSummary) {
  const ok = await confirmDialog({
    title: `删除音源「${s.name}」？`,
    message: '删除后该音源脚本与配置将被移除，需要重新导入才能使用。',
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  await withRow(s.id, 'delete', async () => {
    await api(`/api/sources/${s.id}`, { method: 'DELETE' });
    emit('notify', '音源已删除');
    emit('refresh');
  });
}

function failClass(rate: number): string {
  if (rate >= 0.5) return 'text-rose-400';
  if (rate >= 0.15) return 'text-amber-300';
  return 'text-slate-400';
}
</script>

<template>
  <div class="space-y-5">
    <!-- Security notice -->
    <div class="flex gap-3 rounded-2xl border border-amber-500/25 bg-amber-500/[0.07] p-4 text-xs leading-relaxed text-amber-100/90">
      <ShieldExclamationPoint class="mt-0.5 size-5 shrink-0 text-amber-400" />
      <div>
        <strong class="font-semibold text-amber-200">仅导入你信任来源的音源。</strong>
        本软件不内置任何音源；第三方脚本 / 扩展会在容器内以独立受限子进程执行（Node Permission Model 禁直连网络，网络统一经主进程桥接并默认拦截内网 SSRF）。
      </div>
    </div>

    <!-- Import panels -->
    <div class="grid gap-4 md:grid-cols-2">
      <div class="card flex flex-col gap-3 p-4">
        <h3 class="card-title"><FileCode /> 导入洛雪自定义源 <span class="chip chip-muted">.js</span></h3>
        <div class="input-icon-wrap">
          <Link />
          <input v-model="lxUrl" type="url" placeholder="脚本远程 URL（可选，支持后续一键更新）" class="input" />
        </div>
        <div class="flex items-center gap-2 text-[11px] text-slate-500">
          <span class="h-px flex-1 bg-white/[0.06]" /> 或 <span class="h-px flex-1 bg-white/[0.06]" />
        </div>
        <div class="relative">
          <textarea
            v-model="lxCode"
            rows="4"
            placeholder="粘贴脚本代码：/* @name ... */"
            class="input resize-y font-mono text-xs"
          />
          <div class="absolute bottom-2 right-2 flex items-center gap-1.5">
            <span v-if="lxFileName" class="chip chip-brand">
              <FileCode /> {{ lxFileName }}
              <button aria-label="清除" @click="(lxCode = ''), (lxFileName = '')"><X /></button>
            </span>
            <label class="btn btn-secondary btn-sm">
              <Upload /> 选择文件
              <input type="file" accept=".js" class="hidden" @change="onLxFileUpload" />
            </label>
          </div>
        </div>
        <button
          :disabled="importing !== null || (!lxUrl.trim() && !lxCode.trim())"
          class="btn btn-primary self-start"
          @click="importLx"
        >
          <LoaderCircle v-if="importing === 'lx'" class="animate-spin" />
          <PackagePlus v-else />
          {{ importing === 'lx' ? '导入中...' : '导入洛雪脚本' }}
        </button>
      </div>

      <div class="card flex flex-col gap-3 p-4">
        <h3 class="card-title"><Puzzle /> 导入 any-listen 扩展 <span class="chip chip-muted">.alix</span></h3>
        <p class="section-hint">
          支持独立实现的 <code class="text-slate-300">any-listen</code> 扩展契约（<code class="text-slate-300">musicSearch</code> / <code class="text-slate-300">musicUrl</code>）。
          首次安装带签名扩展时自动 <strong class="text-slate-300">TOFU 公钥固定</strong>，后续更新若发布者公钥变更将被拒绝。
        </p>
        <label
          class="flex flex-1 cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed p-6 text-sm transition"
          :class="
            dragOver
              ? 'border-brand-400 bg-brand-500/10 text-brand-200'
              : 'border-white/10 bg-slate-950/40 text-slate-400 hover:border-brand-500/50 hover:text-brand-300'
          "
          @dragover.prevent="dragOver = true"
          @dragleave.prevent="dragOver = false"
          @drop.prevent="onAlixDrop"
        >
          <LoaderCircle v-if="importing === 'alix'" class="size-7 animate-spin text-brand-300" />
          <Upload v-else class="size-7" />
          <span>{{ importing === 'alix' ? '上传中...' : '拖拽 .alix 文件到这里，或点击选择' }}</span>
          <input type="file" accept=".alix,.tar" class="hidden" :disabled="importing !== null" @change="onAlixPick" />
        </label>
      </div>
    </div>

    <!-- Installed list -->
    <div class="space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 class="card-title"><Package /> 已安装音源 <span class="chip chip-muted tabular-nums">{{ sources.length }}</span></h3>
          <p class="mt-0.5 text-[11px] text-slate-500">
            按优先级从上到下自动故障切换 · 启用 {{ enabledCount }} · 健康 {{ healthyCount }}
          </p>
        </div>
        <div v-if="sources.length > 0" class="flex items-center gap-2">
          <input v-model="testKeyword" type="text" placeholder="检测关键词" class="input w-36 py-1.5 text-xs" />
          <button :disabled="testingAll" class="btn btn-success btn-sm py-1.5" @click="testAllSources">
            <LoaderCircle v-if="testingAll" class="animate-spin" />
            <FlaskConical v-else />
            {{ testingAll ? '检测中...' : '一键检测全部' }}
          </button>
        </div>
      </div>

      <div v-if="sources.length === 0" class="card empty-state">
        <div class="empty-state-icon"><Puzzle /></div>
        <div>
          <div class="font-medium text-white">暂无音源</div>
          <p class="section-hint mt-1">请先在上方导入至少一个洛雪脚本或 .alix 扩展，才能取链播放。</p>
        </div>
      </div>

      <article
        v-for="(s, idx) in sources"
        :key="s.id"
        class="card space-y-3 p-4 transition"
        :class="s.enabled ? '' : 'opacity-60'"
      >
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div class="flex min-w-0 items-start gap-3">
            <div class="flex flex-col items-center gap-0.5">
              <button
                class="btn-icon btn-icon-sm"
                aria-label="提高优先级"
                :disabled="idx === 0 || !!rowBusy[s.id]"
                @click="changePriority(s, -10)"
              >
                <ArrowUp />
              </button>
              <span class="font-mono text-[10px] tabular-nums text-slate-500" title="优先级（越小越优先）">{{ s.priority }}</span>
              <button
                class="btn-icon btn-icon-sm"
                aria-label="降低优先级"
                :disabled="idx === sources.length - 1 || !!rowBusy[s.id]"
                @click="changePriority(s, 10)"
              >
                <ArrowDown />
              </button>
            </div>

            <div class="min-w-0 space-y-1.5">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="chip chip-brand font-mono uppercase">{{ s.type }}</span>
                <span class="font-semibold text-white">{{ s.name }}</span>
                <span v-if="s.version" class="font-mono text-[11px] text-slate-500">v{{ s.version }}</span>
                <span class="chip" :class="HEALTH_META[s.health].cls">
                  <component :is="HEALTH_META[s.health].icon" :class="s.health === 'initializing' ? 'animate-spin' : ''" />
                  {{ HEALTH_META[s.health].label }}
                </span>
                <span v-if="s.circuitOpenUntil" class="chip chip-err"><Zap /> 已熔断</span>
                <span v-if="s.type === 'alix'" class="chip" :class="s.signed ? 'chip-ok' : 'chip-muted'" :title="s.pubkeyFingerprint ?? ''">
                  <BadgeCheck v-if="s.signed" />
                  {{ s.signed ? `已签名 ${s.pubkeyFingerprint?.slice(0, 8)}…` : '未签名' }}
                </span>
              </div>
              <p class="text-xs text-slate-400">
                {{ s.description || '无描述' }}<span v-if="s.author" class="text-slate-500"> · {{ s.author }}</span>
              </p>
              <p class="text-[11px] text-slate-500">
                请求 <span class="tabular-nums text-slate-400">{{ s.stats.requests }}</span> · 失败率
                <span class="tabular-nums" :class="failClass(s.stats.failureRate)">{{ Math.round(s.stats.failureRate * 100) }}%</span>
              </p>
              <div class="flex flex-wrap gap-1.5 pt-0.5">
                <PlatformBadge v-for="(cap, plat) in s.declaredSources" :key="plat" :platform="String(plat)" size="xs">
                  <span class="font-mono opacity-70">{{ cap.qualitys.join('/') || cap.actions.join(',') }}</span>
                </PlatformBadge>
              </div>
            </div>
          </div>

          <div class="flex items-center gap-1">
            <button
              class="btn btn-secondary btn-sm"
              :disabled="!!rowBusy[s.id] || !s.enabled"
              @click="testSource(s)"
            >
              <LoaderCircle v-if="rowBusy[s.id] === 'test'" class="animate-spin" />
              <FlaskConical v-else />
              测试取链
            </button>
            <button class="btn-icon" data-tip="重启子进程" aria-label="重启子进程" :disabled="!!rowBusy[s.id]" @click="reloadSource(s)">
              <RotateCw :class="rowBusy[s.id] === 'reload' ? 'animate-spin' : ''" />
            </button>
            <button
              v-if="s.sourceUrl"
              class="btn-icon"
              data-tip="从远程 URL 更新"
              aria-label="从远程 URL 更新"
              :disabled="!!rowBusy[s.id]"
              @click="updateFromUrl(s)"
            >
              <LoaderCircle v-if="rowBusy[s.id] === 'update'" class="animate-spin" />
              <CloudDownload v-else />
            </button>
            <button
              class="btn-icon hover:bg-rose-500/10 hover:text-rose-400"
              data-tip="删除音源"
              aria-label="删除音源"
              :disabled="!!rowBusy[s.id]"
              @click="deleteSource(s)"
            >
              <Trash />
            </button>
            <span class="mx-1 h-5 w-px bg-white/[0.08]" />
            <ToggleSwitch
              :model-value="s.enabled"
              :disabled="rowBusy[s.id] === 'toggle'"
              :label="s.enabled ? '停用音源' : '启用音源'"
              size="sm"
              @update:model-value="toggleSource(s)"
            />
          </div>
        </div>

        <div v-if="s.lastError" class="flex items-start gap-2 rounded-lg border border-rose-500/20 bg-rose-500/[0.07] px-3 py-2 text-xs text-rose-300">
          <CircleExclamationPoint class="mt-px size-3.5 shrink-0" />
          <span class="break-all">{{ s.lastError }}</span>
        </div>

        <div v-if="testReports[s.id]" class="card-inset space-y-2 px-3 py-2.5 text-xs">
          <div class="flex items-center justify-between text-slate-400">
            <span class="flex items-center gap-1.5">
              <CircleCheck v-if="testReports[s.id].ok" class="size-3.5 text-emerald-400" />
              <CircleX v-else class="size-3.5 text-rose-400" />
              {{ testReports[s.id].passedPlatforms }}/{{ testReports[s.id].totalPlatforms }} 平台可用（已验证音频直链可达）
            </span>
            <span class="flex items-center gap-2 text-slate-500">
              {{ new Date(testReports[s.id].testedAt).toLocaleTimeString() }}
              <button class="hover:text-slate-200" aria-label="关闭检测结果" @click="delete testReports[s.id]"><X class="size-3.5" /></button>
            </span>
          </div>
          <div class="flex flex-wrap gap-1.5">
            <span
              v-for="p in testReports[s.id].platforms"
              :key="p.platform"
              class="chip"
              :class="p.ok ? 'chip-ok' : 'chip-err'"
              :title="p.error || `${p.trackTitle ?? ''} HTTP ${p.httpStatus ?? '-'}`"
            >
              <CircleCheck v-if="p.ok" />
              <CircleX v-else />
              {{ platformStyle(p.platform).name }}
              <span class="font-mono opacity-80">{{ p.ok ? `${p.latencyMs}ms · ${p.quality}` : p.error }}</span>
            </span>
          </div>
        </div>

        <div v-if="s.updateAlert" class="flex items-start gap-2 rounded-lg border border-brand-500/20 bg-brand-500/[0.08] px-3 py-2 text-xs text-brand-200">
          <Megaphone class="mt-px size-3.5 shrink-0" />
          <span class="min-w-0 flex-1 whitespace-pre-line">{{ s.updateAlert.log }}</span>
          <button v-if="s.sourceUrl" class="btn btn-secondary btn-sm shrink-0" :disabled="!!rowBusy[s.id]" @click="updateFromUrl(s)">
            <RefreshCw /> 立即更新
          </button>
        </div>
      </article>
    </div>
  </div>
</template>
