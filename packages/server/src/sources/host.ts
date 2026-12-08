import crypto from 'node:crypto';
import type {
  Quality,
  SourcePlatformCapability,
  SourceSummary,
  TrackCandidate,
} from '@xiaomusic-listen/shared';
import type { AppDatabase, SourceRow } from '../db/index.js';
import { assertOutboundUrlAllowed } from '../net/ssrf.js';
import { CircuitBreakerManager } from '../resolver/circuit-breaker.js';
import { assertTofuPinning, unpackAlixArchive } from './alix-unpacker.js';
import { SourceChildRunner } from './child-runner.js';
import { parseLxScriptMeta } from './lx-meta.js';
import { RequestBridge } from './request-bridge.js';

export class SourceHost {
  private runners = new Map<string, SourceChildRunner>();
  private bridge: RequestBridge;
  private changeListeners = new Set<(summary: SourceSummary) => void>();

  constructor(
    private readonly db: AppDatabase,
    private readonly circuitBreaker: CircuitBreakerManager,
    private readonly getMaxSources: () => number,
    private readonly allowPrivateNetwork: () => boolean
  ) {
    this.bridge = new RequestBridge({ allowPrivateNetwork });
  }

  onSourceChange(cb: (summary: SourceSummary) => void): () => void {
    this.changeListeners.add(cb);
    return () => this.changeListeners.delete(cb);
  }

  private emitChange(sourceId: string): void {
    const summary = this.getSummary(sourceId);
    if (!summary) return;
    for (const cb of this.changeListeners) cb(summary);
  }

  async startAll(): Promise<void> {
    const sources = this.db.listSources();
    await Promise.all(sources.map((s) => this.ensureRunner(s).start()));
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.runners.values()].map((r) => r.stop()));
    this.runners.clear();
  }

  private ensureRunner(row: SourceRow): SourceChildRunner {
    let runner = this.runners.get(row.id);
    if (!runner) {
      runner = new SourceChildRunner(row, this.db, this.bridge, {
        onDeclaredSources: (sourceId, declared) => {
          this.db.updateSourceMeta(sourceId, { declaredSources: declared });
          this.emitChange(sourceId);
        },
        onUpdateAlert: (sourceId, alert) => {
          this.db.updateSourceMeta(sourceId, { updateAlert: alert });
          this.emitChange(sourceId);
        },
        onHealthChange: (sourceId) => {
          this.emitChange(sourceId);
        },
      });
      this.runners.set(row.id, runner);
    } else {
      runner.updateSourceRow(row);
    }
    return runner;
  }

  listSummaries(): SourceSummary[] {
    return this.db.listSources().map((row) => this.toSummary(row));
  }

  getSummary(id: string): SourceSummary | null {
    const row = this.db.getSource(id);
    return row ? this.toSummary(row) : null;
  }

  private toSummary(row: SourceRow): SourceSummary {
    const runner = this.runners.get(row.id);
    const stats = this.circuitBreaker.getStats(row.id);
    return {
      id: row.id,
      type: row.type,
      name: row.name,
      version: row.version,
      author: row.author,
      description: row.description,
      homepage: row.homepage,
      enabled: row.enabled,
      priority: row.priority,
      sourceUrl: row.sourceUrl,
      signed: row.signed,
      pubkeyFingerprint: row.pubkeyFingerprint,
      declaredSources: runner?.getDeclaredSources() ?? row.declaredSources,
      health: !row.enabled ? 'disabled' : (runner?.getHealth() ?? 'unhealthy'),
      circuitOpenUntil: stats.openUntil,
      lastError: runner?.getLastError() ?? null,
      updateAlert: row.updateAlert,
      stats: {
        requests: stats.requests,
        failures: stats.failures,
        failureRate: stats.failureRate,
      },
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  async importLxSource(input: { script?: string; url?: string; id?: string }): Promise<SourceSummary> {
    const existing = input.id ? this.db.getSource(input.id) : null;
    if (!existing && this.db.listSources().length >= this.getMaxSources()) {
      throw new Error(`音源数量已达上限（${this.getMaxSources()}）`);
    }

    let script = input.script?.trim() ?? '';
    let sourceUrl = input.url?.trim() || existing?.sourceUrl || null;

    if (!script && sourceUrl) {
      const parsed = await assertOutboundUrlAllowed(sourceUrl, this.allowPrivateNetwork());
      const res = await fetch(parsed, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`下载音源脚本失败: HTTP ${res.status}`);
      script = await res.text();
    }
    if (!script) throw new Error('必须提供脚本内容或脚本 URL');
    if (Buffer.byteLength(script, 'utf8') > 5 * 1024 * 1024) {
      throw new Error('脚本文件过大（超过 5MB）');
    }

    const meta = parseLxScriptMeta(script);
    const id = existing?.id ?? `lx_${crypto.randomBytes(6).toString('hex')}`;
    const nextPriority = existing?.priority ?? (this.db.listSources().length + 1) * 10;

    const row = this.db.upsertSource({
      id,
      type: 'lx',
      name: meta.name,
      version: meta.version,
      author: meta.author,
      description: meta.description,
      homepage: meta.homepage,
      enabled: existing?.enabled ?? true,
      priority: nextPriority,
      codeOrPath: script,
      sourceUrl,
      signed: false,
      pubkeyPem: null,
      pubkeyFingerprint: null,
      manifestJson: null,
      declaredSources: {},
      configJson: existing?.configJson ?? {},
      updateAlert: null,
    });

    await this.ensureRunner(row).reload(row);
    return this.getSummary(row.id)!;
  }

  async importAlixExtension(archiveBuf: Buffer, sourceUrl: string | null = null): Promise<SourceSummary> {
    const unpacked = await unpackAlixArchive(archiveBuf);
    const id = `alix_${unpacked.manifest.id}`;
    const existing = this.db.getSource(id);

    if (!existing && this.db.listSources().length >= this.getMaxSources()) {
      throw new Error(`音源数量已达上限（${this.getMaxSources()}）`);
    }

    // ADR-003 §3: TOFU public key pinning on update
    assertTofuPinning(
      existing ? { signed: existing.signed, pubkeyFingerprint: existing.pubkeyFingerprint } : null,
      { signed: unpacked.signed, pubkeyFingerprint: unpacked.pubkeyFingerprint }
    );

    const nextPriority = existing?.priority ?? (this.db.listSources().length + 1) * 10;
    const row = this.db.upsertSource({
      id,
      type: 'alix',
      name: unpacked.manifest.name,
      version: unpacked.manifest.version,
      author: unpacked.manifest.author ?? '',
      description: unpacked.manifest.description ?? '',
      homepage: unpacked.manifest.homepage ?? '',
      enabled: existing?.enabled ?? true,
      priority: nextPriority,
      codeOrPath: JSON.stringify(unpacked.files),
      sourceUrl: sourceUrl ?? existing?.sourceUrl ?? null,
      signed: unpacked.signed,
      pubkeyPem: unpacked.pubkeyPem,
      pubkeyFingerprint: unpacked.pubkeyFingerprint,
      manifestJson: unpacked.manifest as unknown as Record<string, unknown>,
      declaredSources: unpacked.declaredSources,
      configJson: existing?.configJson ?? {},
      updateAlert: null,
    });

    await this.ensureRunner(row).reload(row);
    return this.getSummary(row.id)!;
  }

  async updateSourceFromUrl(id: string): Promise<SourceSummary> {
    const row = this.db.getSource(id);
    if (!row) throw new Error('音源不存在');
    if (!row.sourceUrl) throw new Error('该音源没有记录远程 URL，无法自动更新');
    if (row.type === 'lx') {
      return this.importLxSource({ url: row.sourceUrl, id: row.id });
    }
    const parsed = await assertOutboundUrlAllowed(row.sourceUrl, this.allowPrivateNetwork());
    const res = await fetch(parsed, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`下载扩展失败: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    return this.importAlixExtension(buf, row.sourceUrl);
  }

  async patchSource(
    id: string,
    patch: { enabled?: boolean; priority?: number; configJson?: Record<string, unknown> }
  ): Promise<SourceSummary> {
    const updated = this.db.updateSourceMeta(id, patch);
    if (!updated) throw new Error('音源不存在');
    const runner = this.ensureRunner(updated);
    if (patch.enabled !== undefined || patch.configJson !== undefined) {
      await runner.reload(updated);
    }
    this.emitChange(id);
    return this.getSummary(id)!;
  }

  async reloadSource(id: string): Promise<SourceSummary> {
    const row = this.db.getSource(id);
    if (!row) throw new Error('音源不存在');
    this.circuitBreaker.reset(id);
    await this.ensureRunner(row).reload(row);
    return this.getSummary(id)!;
  }

  async removeSource(id: string): Promise<boolean> {
    const runner = this.runners.get(id);
    if (runner) {
      await runner.stop();
      this.runners.delete(id);
    }
    this.circuitBreaker.reset(id);
    return this.db.deleteSource(id);
  }

  /**
   * Lists enabled, healthy runners sorted by priority that can resolve `musicUrl` for `platform`.
   */
  getUrlResolversForPlatform(
    platform: string,
    onlySourceId?: string
  ): Array<{ row: SourceRow; runner: SourceChildRunner; declaredQualities: Quality[] }> {
    const result: Array<{ row: SourceRow; runner: SourceChildRunner; declaredQualities: Quality[] }> = [];
    for (const row of this.db.listSources()) {
      if (!row.enabled) continue;
      if (onlySourceId && row.id !== onlySourceId) continue;
      const runner = this.runners.get(row.id);
      if (!runner || runner.getHealth() !== 'healthy') continue;
      const cap = runner.getDeclaredSources()[platform];
      if (!cap || !cap.actions.includes('musicUrl')) continue;
      result.push({ row, runner, declaredQualities: cap.qualitys });
    }
    return result;
  }

  /**
   * Resolves a music URL from a specific source runner.
   */
  async resolveMusicUrl(
    sourceId: string,
    track: TrackCandidate,
    quality: Quality,
    timeoutMs: number
  ): Promise<{ url: string; quality: Quality }> {
    const row = this.db.getSource(sourceId);
    const runner = this.runners.get(sourceId);
    if (!row || !runner || runner.getHealth() !== 'healthy') {
      throw new Error(`Source ${sourceId} unavailable`);
    }

    if (row.type === 'lx') {
      const data = (await runner.callLx(
        track.platform,
        'musicUrl',
        { type: quality, musicInfo: track.rawMeta },
        timeoutMs
      )) as { url: string; type?: Quality };
      return { url: data.url, quality: data.type ?? quality };
    }

    const fileType = quality === 'flac' || quality === 'flac24bit' ? 'flac' : 'mp3';
    const data = (await runner.callAlix(
      'musicUrl',
      {
        source: track.platform,
        musicInfo: track.rawMeta,
        quality,
        type: fileType,
      },
      timeoutMs
    )) as { url: string; quality?: Quality };
    return { url: data.url, quality: data.quality ?? quality };
  }

  /**
   * Searches enabled any-listen extensions that declare `musicSearch`.
   */
  async searchAlixExtensions(
    query: string,
    limit: number,
    timeoutMs: number
  ): Promise<TrackCandidate[]> {
    const tasks: Array<Promise<TrackCandidate[]>> = [];

    for (const row of this.db.listSources()) {
      if (!row.enabled || row.type !== 'alix') continue;
      const runner = this.runners.get(row.id);
      if (!runner || runner.getHealth() !== 'healthy') continue;
      const declared = runner.getDeclaredSources();

      for (const [resId, cap] of Object.entries(declared)) {
        if (!cap.actions.includes('musicSearch')) continue;
        tasks.push(
          runner
            .callAlix('musicSearch', { source: resId, name: query, page: 1, limit }, timeoutMs)
            .then((res) => {
              const obj = res as { list?: Array<Record<string, unknown>> };
              const items = Array.isArray(obj?.list) ? obj.list : [];
              return items.map((it): TrackCandidate => {
                const meta = (it.meta ?? {}) as Record<string, unknown>;
                const qualitiesObj = (meta.qualitys ?? {}) as Record<string, unknown>;
                const qualities = (Object.keys(qualitiesObj).filter((q) =>
                  ['128k', '320k', 'flac', 'flac24bit'].includes(q)
                ) as Quality[]);
                return {
                  id: String(it.id ?? meta.musicId ?? crypto.randomUUID()),
                  platform: resId,
                  title: String(it.name ?? ''),
                  artist: String(it.singer ?? ''),
                  album: typeof meta.albumName === 'string' ? meta.albumName : undefined,
                  durationSec: parseIntervalToSec(typeof it.interval === 'string' ? it.interval : undefined),
                  picUrl: typeof meta.picUrl === 'string' ? meta.picUrl : undefined,
                  qualities: qualities.length > 0 ? qualities : ['320k', '128k'],
                  rawMeta: it,
                  extensionId: row.id,
                };
              });
            })
            .catch(() => [])
        );
      }
    }

    const batches = await Promise.all(tasks);
    return batches.flat();
  }
}

function parseIntervalToSec(interval?: string): number | undefined {
  if (!interval) return undefined;
  const parts = interval.split(':').map(Number);
  if (parts.some((n) => Number.isNaN(n))) return undefined;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return undefined;
}
