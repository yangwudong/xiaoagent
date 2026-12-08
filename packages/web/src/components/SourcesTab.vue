<script setup lang="ts">
import { ref } from 'vue';
import type { SourceSummary, SourceTestReport } from '@xiaoagent/shared';
import { api, platformStyle } from '../api';

defineProps<{
  sources: SourceSummary[];
}>();

const emit = defineEmits<{
  notify: [msg: string, isError?: boolean];
  refresh: [];
}>();

const lxUrl = ref('');
const lxCode = ref('');
const importing = ref(false);
const testingId = ref<string | null>(null);
const testingAll = ref(false);
const testKeyword = ref('周杰伦 晴天');
const testReports = ref<Record<string, SourceTestReport>>({});

async function importLx() {
  if (!lxUrl.value.trim() && !lxCode.value.trim()) return;
  importing.value = true;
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
    emit('notify', '洛雪自定义源已导入并初始化');
    emit('refresh');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    importing.value = false;
  }
}

async function onLxFileUpload(ev: Event) {
  const file = (ev.target as HTMLInputElement).files?.[0];
  if (!file) return;
  lxCode.value = await file.text();
}

async function onAlixUpload(ev: Event) {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  importing.value = true;
  try {
    const fd = new FormData();
    fd.append('file', file);
    await api('/api/sources/alix', { method: 'POST', body: fd });
    emit('notify', `.alix 扩展 ${file.name} 导入成功`);
    emit('refresh');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    importing.value = false;
    input.value = '';
  }
}

async function toggleSource(s: SourceSummary) {
  try {
    await api(`/api/sources/${s.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: !s.enabled }),
    });
    emit('refresh');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function changePriority(s: SourceSummary, delta: number) {
  try {
    await api(`/api/sources/${s.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ priority: Math.max(1, s.priority + delta) }),
    });
    emit('refresh');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function reloadSource(id: string) {
  try {
    await api(`/api/sources/${id}/reload`, { method: 'POST' });
    emit('notify', '音源子进程已重启');
    emit('refresh');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function updateFromUrl(id: string) {
  try {
    await api(`/api/sources/${id}/update`, { method: 'POST' });
    emit('notify', '已从远程 URL 更新音源');
    emit('refresh');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}

async function testSource(id: string) {
  testingId.value = id;
  try {
    const report = await api<SourceTestReport>(`/api/sources/${id}/test`, {
      method: 'POST',
      body: JSON.stringify({ keyword: testKeyword.value.trim() || '周杰伦 晴天', quality: '320k' }),
    });
    testReports.value[id] = report;
    emit(
      'notify',
      `${report.sourceName} 检测完成：${report.passedPlatforms}/${report.totalPlatforms} 个平台可用`,
      !report.ok
    );
  } catch (e) {
    emit('notify', (e as Error).message, true);
  } finally {
    testingId.value = null;
  }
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

async function deleteSource(id: string) {
  if (!confirm('确定删除此音源？')) return;
  try {
    await api(`/api/sources/${id}`, { method: 'DELETE' });
    emit('notify', '音源已删除');
    emit('refresh');
  } catch (e) {
    emit('notify', (e as Error).message, true);
  }
}
</script>

<template>
  <div class="space-y-6">
    <!-- Security Trust Warning (ADR-001 §3, ADR-003 §1) -->
    <div class="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-xs text-amber-200 leading-relaxed">
      <strong class="font-semibold">安全提示：</strong>
      本软件不内置任何音源。导入第三方音源脚本 / 扩展相当于在容器内以独立受限子进程执行代码（Node 26 Permission Model 禁直连网络、网络统一经主进程桥接并默认拦截内网 SSRF）。
      <strong>请仅导入你信任来源的洛雪脚本（.js）或 any-listen 扩展（.alix）</strong>。
    </div>

    <!-- Import Panels -->
    <div class="grid gap-4 md:grid-cols-2">
      <!-- LX Import -->
      <div class="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-3">
        <h3 class="font-medium text-white">导入洛雪自定义源（.js）</h3>
        <input
          v-model="lxUrl"
          type="url"
          placeholder="脚本远程 URL（可选，支持后续一键更新）"
          class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white placeholder-slate-500"
        />
        <div class="flex items-center justify-between text-xs text-slate-400">
          <span>或直接选择本地 .js 文件 / 粘贴代码：</span>
          <label class="cursor-pointer text-indigo-400 hover:underline">
            选择 .js 文件
            <input type="file" accept=".js" class="hidden" @change="onLxFileUpload" />
          </label>
        </div>
        <textarea
          v-model="lxCode"
          rows="4"
          placeholder="/* @name ... */"
          class="w-full rounded-lg border border-slate-700 bg-slate-950 p-2.5 font-mono text-xs text-slate-200 placeholder-slate-600"
        />
        <button
          :disabled="importing"
          class="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
          @click="importLx"
        >
          {{ importing ? '导入中...' : '导入洛雪脚本' }}
        </button>
      </div>

      <!-- Alix Import -->
      <div class="rounded-xl border border-slate-800 bg-slate-900/70 p-4 flex flex-col justify-between space-y-3">
        <div class="space-y-2">
          <h3 class="font-medium text-white">导入 any-listen 扩展（.alix）</h3>
          <p class="text-xs text-slate-400 leading-relaxed">
            支持独立实现的 <code>any-listen</code> 扩展契约（<code>musicSearch</code> / <code>musicUrl</code>）。
            首次安装带签名扩展时自动采用 <strong>TOFU 公钥固定</strong>，后续更新如发布者公钥变更将被拒绝。
          </p>
        </div>
        <label
          class="flex cursor-pointer flex-col items-center justify-center rounded-lg border-2 border-dashed border-slate-700 bg-slate-950/60 p-8 text-sm text-slate-400 hover:border-indigo-500 hover:text-indigo-300"
        >
          <span>点击选择 .alix 文件上传</span>
          <input type="file" accept=".alix,.tar" class="hidden" @change="onAlixUpload" />
        </label>
      </div>
    </div>

    <!-- Installed Sources List -->
    <div class="space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h3 class="text-sm font-medium text-slate-300">
          已安装音源（{{ sources.length }}）— 按优先级从上到下自动故障切换
        </h3>
        <div v-if="sources.length > 0" class="flex items-center gap-2 text-xs">
          <input
            v-model="testKeyword"
            type="text"
            placeholder="检测关键词"
            class="w-40 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-200"
          />
          <button
            :disabled="testingAll"
            class="rounded-lg bg-emerald-600 px-3 py-1.5 font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
            @click="testAllSources"
          >
            {{ testingAll ? '全量检测中...' : '一键检测全部音源' }}
          </button>
        </div>
      </div>
      <div v-if="sources.length === 0" class="rounded-xl border border-slate-800 bg-slate-900/40 p-6 text-center text-sm text-slate-500">
        暂无音源，请先导入至少一个洛雪脚本或 .alix 扩展。
      </div>

      <div
        v-for="s in sources"
        :key="s.id"
        class="rounded-xl border border-slate-800 bg-slate-900/80 p-4 space-y-2"
      >
        <div class="flex flex-wrap items-start justify-between gap-2">
          <div class="space-y-1">
            <div class="flex flex-wrap items-center gap-2">
              <span class="rounded bg-indigo-500/20 px-2 py-0.5 text-xs font-semibold uppercase text-indigo-300">
                {{ s.type }}
              </span>
              <span class="font-semibold text-white">{{ s.name }}</span>
              <span v-if="s.version" class="text-xs text-slate-400">v{{ s.version }}</span>
              <span
                class="rounded-full px-2 py-0.5 text-xs"
                :class="{
                  'bg-emerald-500/20 text-emerald-300': s.health === 'healthy',
                  'bg-amber-500/20 text-amber-300': s.health === 'initializing',
                  'bg-rose-500/20 text-rose-300': s.health === 'unhealthy',
                  'bg-slate-700 text-slate-400': s.health === 'disabled',
                }"
              >
                {{ s.health }}
              </span>
              <span v-if="s.circuitOpenUntil" class="rounded bg-rose-600/30 px-2 py-0.5 text-xs text-rose-200">
                已熔断
              </span>
              <span v-if="s.type === 'alix'" class="rounded bg-slate-800 px-2 py-0.5 text-xs text-slate-300">
                {{ s.signed ? `已签名 (${s.pubkeyFingerprint?.slice(0, 12)}...)` : '未签名' }}
              </span>
            </div>
            <p class="text-xs text-slate-400">
              {{ s.description || '无描述' }} <span v-if="s.author">· 作者：{{ s.author }}</span> · 优先级：{{ s.priority }}
              · 请求：{{ s.stats.requests }}（失败率 {{ Math.round(s.stats.failureRate * 100) }}%）
            </p>
            <div class="flex flex-wrap gap-1.5 pt-1">
              <span
                v-for="(cap, plat) in s.declaredSources"
                :key="plat"
                class="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px]"
                :class="platformStyle(String(plat)).badgeClass"
              >
                <span
                  class="h-1.5 w-1.5 rounded-full"
                  :style="{ backgroundColor: platformStyle(String(plat)).dot }"
                />
                {{ platformStyle(String(plat)).name }}: {{ cap.qualitys.join('/') || cap.actions.join(',') }}
              </span>
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-1.5 text-xs">
            <button class="rounded bg-slate-800 px-2 py-1 hover:bg-slate-700" @click="changePriority(s, -10)">
              ↑
            </button>
            <button class="rounded bg-slate-800 px-2 py-1 hover:bg-slate-700" @click="changePriority(s, 10)">
              ↓
            </button>
            <button
              class="rounded px-2.5 py-1"
              :class="s.enabled ? 'bg-emerald-700/60 text-emerald-100' : 'bg-slate-800 text-slate-400'"
              @click="toggleSource(s)"
            >
              {{ s.enabled ? '已启用' : '已禁用' }}
            </button>
            <button
              :disabled="testingId === s.id"
              class="rounded bg-indigo-600/80 px-2.5 py-1 text-white hover:bg-indigo-500"
              @click="testSource(s.id)"
            >
              {{ testingId === s.id ? '测试中...' : '测试取链' }}
            </button>
            <button class="rounded bg-slate-800 px-2.5 py-1 hover:bg-slate-700" @click="reloadSource(s.id)">
              重载
            </button>
            <button
              v-if="s.sourceUrl"
              class="rounded bg-slate-800 px-2.5 py-1 hover:bg-slate-700"
              @click="updateFromUrl(s.id)"
            >
              更新
            </button>
            <button
              class="rounded bg-rose-900/50 px-2.5 py-1 text-rose-200 hover:bg-rose-800/60"
              @click="deleteSource(s.id)"
            >
              删除
            </button>
          </div>
        </div>

        <div v-if="s.lastError" class="rounded bg-rose-950/60 px-2.5 py-1.5 text-xs text-rose-300">
          错误：{{ s.lastError }}
        </div>
        <div v-if="testReports[s.id]" class="rounded bg-slate-950 px-3 py-2 text-xs space-y-1.5">
          <div class="flex items-center justify-between text-slate-400">
            <span>
              检测结果：{{ testReports[s.id].passedPlatforms }}/{{ testReports[s.id].totalPlatforms }} 平台可用（已验证音频直链可达）
            </span>
            <span>{{ new Date(testReports[s.id].testedAt).toLocaleTimeString() }}</span>
          </div>
          <div class="flex flex-wrap gap-1.5">
            <span
              v-for="p in testReports[s.id].platforms"
              :key="p.platform"
              class="rounded px-2 py-0.5 text-[11px]"
              :class="p.ok ? 'bg-emerald-500/20 text-emerald-300' : 'bg-rose-500/20 text-rose-300'"
              :title="p.error || `${p.trackTitle ?? ''} HTTP ${p.httpStatus ?? '-'}`"
            >
              {{ platformStyle(p.platform).name }} {{ p.ok ? `✓ ${p.latencyMs}ms (${p.quality})` : `✗ ${p.error}` }}
            </span>
          </div>
        </div>
        <div v-if="s.updateAlert" class="rounded bg-indigo-950/60 px-2.5 py-1.5 text-xs text-indigo-200">
          脚本更新提示：{{ s.updateAlert.log }}
        </div>
      </div>
    </div>
  </div>
</template>
