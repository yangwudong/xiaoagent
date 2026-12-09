import type {
  BuiltinPlatform,
  Quality,
  ResolvedStream,
  SourcePlatformTestResult,
  SourceTestReport,
  TrackCandidate,
} from '@xiaoagent/shared';
import type { AppDatabase } from '../db/index.js';
import { assertOutboundUrlAllowed } from '../net/ssrf.js';
import { BUILTIN_SEARCHERS } from '../search/index.js';
import type { SourceHost } from '../sources/host.js';
import { CircuitBreakerManager } from './circuit-breaker.js';
import {
  fillMissingCovers,
  isHighConfidenceMatch,
  normalizeText,
  parseMusicQuery,
  scoreAndRankCandidates,
  selectArtistQueueTracks,
  stripBrackets,
  type ScoredCandidate,
} from './matcher.js';

const DEFAULT_URL_TTL_MS = 15 * 60 * 1000; // 15 minutes
const VOICE_SEARCH_BUDGET_MS = 1500;
const VOICE_RESOLVE_TIMEOUT_MS = 3000;
const WEB_RESOLVE_TIMEOUT_MS = 8000;

export interface SearchOptions {
  mode?: 'song' | 'artist';
  budgetMs?: number;
  earlyReturnOnHighConfidence?: boolean;
  limitPerPlatform?: number;
}

export interface ResolveOptions {
  qualityPref: Quality[];
  timeoutMs?: number;
  /** Lock to specific sourceId+quality for Range consistency re-resolve (ADR-003 §5.2). */
  strictLock?: { sourceId: string; quality: Quality };
  bypassCache?: boolean;
  excludeSourceIds?: Set<string>;
}

/** ADR-009 M2: local library searcher (platform `local`). */
export type LocalSearcher = (query: string, mode: 'song' | 'artist', limit: number) => TrackCandidate[];

/** Score bonus for local results when 「本地优先」 is on (ADR-009 M2). */
const LOCAL_FIRST_BONUS = 25;

export class MusicResolver {
  private localSearcher: LocalSearcher | null = null;

  constructor(
    private readonly db: AppDatabase,
    private readonly sourceHost: SourceHost,
    private readonly circuitBreaker: CircuitBreakerManager
  ) {}

  setLocalSearcher(fn: LocalSearcher | null): void {
    this.localSearcher = fn;
  }

  private rank(collected: TrackCandidate[], query: string, mode: 'song' | 'artist'): ScoredCandidate[] {
    const ranked = scoreAndRankCandidates(collected, query, mode);
    if (!this.db.getSettings().localFirst) return ranked;
    for (const r of ranked) if (r.track.platform === 'local') r.score += LOCAL_FIRST_BONUS;
    return ranked.sort((a, b) => b.score - a.score);
  }

  /**
   * Concurrent search across enabled builtin platforms + any-listen musicSearch extensions.
   * For voice queries, honors <=1.5s budget and returns early on a high-confidence match (ADR-003 §4.1).
   */
  async search(query: string, opts: SearchOptions = {}): Promise<ScoredCandidate[]> {
    const mode = opts.mode ?? 'song';
    const budgetMs = opts.budgetMs ?? VOICE_SEARCH_BUDGET_MS;
    const earlyReturn = opts.earlyReturnOnHighConfidence ?? false;
    const limit = opts.limitPerPlatform ?? 10;

    const settings = this.db.getSettings();
    const enabledPlatforms = (Object.keys(BUILTIN_SEARCHERS) as BuiltinPlatform[]).filter(
      (p) => settings.builtinPlatforms[p]
    );

    const controller = new AbortController();
    const collected: TrackCandidate[] = [];
    const parsedQuery = parseMusicQuery(query);
    // When no artist was specified (e.g. "播放小苹果"), wait for >=3 platforms before allowing
    // early return so cross-platform popularity consensus picks the famous original!
    const minBatchesForEarlyReturn = parsedQuery.artistHint
      ? 1
      : Math.min(3, Math.max(1, enabledPlatforms.length));

    // ADR-009 M2: local library first (synchronous, in-memory).
    const local = this.localSearcher?.(query, mode, limit) ?? [];
    if (local.length && earlyReturn && mode === 'song' && settings.localFirst) {
      // A local file whose core title (and artist, when spoken) matches exactly wins without waiting.
      const exact = local.filter((t) => {
        const core = normalizeText(stripBrackets(t.title));
        if (core !== parsedQuery.titleHint && core !== parsedQuery.normalized) return false;
        if (!parsedQuery.artistHint || core === parsedQuery.normalized) return true;
        const a = normalizeText(t.artist);
        return a.includes(parsedQuery.artistHint) || parsedQuery.artistHint.includes(a);
      });
      if (exact.length) return this.rank(exact, query, mode);
    }
    collected.push(...local);

    return new Promise<ScoredCandidate[]>((resolve) => {
      let settled = false;
      let remaining = enabledPlatforms.length + 1; // +1 for alix extensions
      let receivedNonEmpty = local.length ? 1 : 0;

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        controller.abort();
        resolve(fillMissingCovers(this.rank(collected, query, mode)));
      };

      const timer = setTimeout(finish, budgetMs);

      const onBatch = (items: TrackCandidate[]) => {
        if (settled) return;
        if (items.length > 0) {
          receivedNonEmpty += 1;
          collected.push(...items);
          if (earlyReturn && mode === 'song' && receivedNonEmpty >= minBatchesForEarlyReturn) {
            const ranked = this.rank(collected, query, mode);
            const threshold = parsedQuery.artistHint ? 105 : 100;
            if (isHighConfidenceMatch(ranked[0]) && ranked[0].score >= threshold) {
              finish();
              return;
            }
          }
        }
        remaining -= 1;
        if (remaining <= 0) finish();
      };

      for (const p of enabledPlatforms) {
        BUILTIN_SEARCHERS[p](query, limit, controller.signal)
          .then(onBatch)
          .catch(() => onBatch([]));
      }

      this.sourceHost
        .searchAlixExtensions(query, limit, budgetMs)
        .then(onBatch)
        .catch(() => onBatch([]));
    });
  }

  /**
   * Resolves a single track to a playable upstream URL.
   * Respects:
   * - qualityPref ∩ script-declared qualitys ∩ track qualities (never requests undeclared quality)
   * - per-source circuit breaker & 2 QPS rate limit
   * - cross-speaker in-flight coalescing
   * - SQLite URL cache
   */
  async resolveTrack(track: TrackCandidate, opts: ResolveOptions): Promise<ResolvedStream> {
    const timeoutMs = opts.timeoutMs ?? WEB_RESOLVE_TIMEOUT_MS;

    if (opts.strictLock) {
      return this.resolveFromSingleSource(
        opts.strictLock.sourceId,
        track,
        opts.strictLock.quality,
        timeoutMs,
        true
      );
    }

    const resolvers = this.sourceHost.getUrlResolversForPlatform(
      track.platform,
      track.extensionId
    );
    const errors: string[] = [];

    for (const { row, declaredQualities } of resolvers) {
      if (opts.excludeSourceIds?.has(row.id)) continue;
      if (!this.circuitBreaker.canAttempt(row.id)) {
        errors.push(`${row.name}: circuit open`);
        continue;
      }

      // ADR-003 §4.3: intersect preference with script-declared qualitys AND track qualities
      const allowedQualities = opts.qualityPref.filter(
        (q) =>
          declaredQualities.includes(q) &&
          (track.qualities.length === 0 || track.qualities.includes(q))
      );

      for (const quality of allowedQualities) {
        try {
          return await this.resolveFromSingleSource(
            row.id,
            track,
            quality,
            timeoutMs,
            Boolean(opts.bypassCache)
          );
        } catch (e) {
          errors.push(`${row.name}[${quality}]: ${(e as Error).message}`);
        }
      }
    }

    throw new Error(
      errors.length > 0
        ? `解析失败 (${track.platform}/${track.title}): ${errors.join('; ')}`
        : `没有可用于平台 ${track.platform} 的健康音源`
    );
  }

  /**
   * Resolves a track with automatic same-platform multi-source failover AND cross-platform fallback (ADR-003 §4.3).
   * If `candidates` has no alternate-platform matches (e.g. track came from a playlist) and the primary
   * platform fails, runs a live cross-platform search to find equivalent tracks on other platforms.
   */
  async resolveWithCrossPlatformFallback(
    primaryTrack: TrackCandidate,
    candidates: TrackCandidate[],
    opts: {
      qualityPref: Quality[];
      isVoice?: boolean;
      excludeSourceIds?: Set<string>;
      bypassCache?: boolean;
      allowLiveCrossPlatformSearch?: boolean;
    }
  ): Promise<{ track: TrackCandidate; stream: ResolvedStream }> {
    const timeoutMs = opts.isVoice ? VOICE_RESOLVE_TIMEOUT_MS : WEB_RESOLVE_TIMEOUT_MS;
    const primaryTitle = normalizeText(stripBrackets(primaryTrack.title));
    const tried = new Set<string>();

    const filterMatching = (list: TrackCandidate[]): TrackCandidate[] => {
      const matched: TrackCandidate[] = [];
      for (const c of list) {
        const key = `${c.platform}:${c.id}`;
        if (key === `${primaryTrack.platform}:${primaryTrack.id}`) continue;
        const cTitle = normalizeText(stripBrackets(c.title));
        if (
          cTitle !== primaryTitle &&
          !cTitle.includes(primaryTitle) &&
          !primaryTitle.includes(cTitle)
        ) {
          continue;
        }
        if (
          primaryTrack.durationSec &&
          c.durationSec &&
          Math.abs(primaryTrack.durationSec - c.durationSec) > 10
        ) {
          continue;
        }
        matched.push(c);
      }
      return matched;
    };

    const errors: string[] = [];
    const tryList = async (list: TrackCandidate[]): Promise<{ track: TrackCandidate; stream: ResolvedStream } | null> => {
      for (const candidate of list) {
        if (tried.size >= 8) break;
        const key = `${candidate.platform}:${candidate.id}`;
        if (tried.has(key)) continue;
        tried.add(key);
        try {
          const stream = await this.resolveTrack(candidate, {
            qualityPref: opts.qualityPref,
            timeoutMs,
            excludeSourceIds: opts.excludeSourceIds,
            bypassCache: opts.bypassCache,
          });
          return { track: candidate, stream };
        } catch (e) {
          errors.push((e as Error).message);
        }
      }
      return null;
    };

    // 1. Try primary track + supplied candidates
    const initialList = [primaryTrack, ...filterMatching(candidates)].slice(0, 6);
    const firstHit = await tryList(initialList);
    if (firstHit) return firstHit;

    // 2. Live cross-platform fallback if no alternate platform was already in `candidates`
    const hasOtherPlatform = initialList.some((c) => c.platform !== primaryTrack.platform);
    if (!hasOtherPlatform && opts.allowLiveCrossPlatformSearch !== false) {
      const query = `${primaryTrack.artist} ${primaryTrack.title}`.trim();
      const liveRanked = await this.search(query, {
        mode: 'song',
        budgetMs: opts.isVoice ? 1500 : 3000,
        earlyReturnOnHighConfidence: false,
        limitPerPlatform: 6,
      }).catch(() => []);
      const altMatches = filterMatching(liveRanked.map((r) => r.track)).filter(
        (c) => c.platform !== primaryTrack.platform
      );
      const liveHit = await tryList(altMatches.slice(0, 4));
      if (liveHit) return liveHit;
    }

    throw new Error(errors.join(' | ') || `无法解析歌曲: ${primaryTrack.title}`);
  }

  /**
   * Tests every declared `musicUrl` platform of a source, optionally probing HTTP reachability
   * of each returned URL (Range: bytes=0-0) to verify the audio link is actually playable.
   */
  async testSource(
    sourceId: string,
    opts: { keyword?: string; quality?: Quality; probeUrl?: boolean; preloadedCandidates?: TrackCandidate[] } = {}
  ): Promise<SourceTestReport> {
    const summary = this.sourceHost.getSummary(sourceId);
    if (!summary) throw new Error('音源不存在');

    const keyword = opts.keyword?.trim() || '周杰伦 晴天';
    const probeUrl = opts.probeUrl !== false;
    const platformsToTest = Object.entries(summary.declaredSources)
      .filter(([plat, cap]) => plat !== 'local' && cap.actions.includes('musicUrl'))
      .map(([plat, cap]) => ({ plat, cap }));

    if (platformsToTest.length === 0) {
      return {
        sourceId: summary.id,
        sourceName: summary.name,
        ok: false,
        passedPlatforms: 0,
        totalPlatforms: 0,
        testedAt: Date.now(),
        platforms: [],
      };
    }

    const candidates =
      opts.preloadedCandidates ??
      (
        await this.search(keyword, {
          mode: 'song',
          budgetMs: 4000,
          earlyReturnOnHighConfidence: false,
          limitPerPlatform: 5,
        })
      ).map((r) => r.track);

    const allowPrivate = this.db.getSettings().allowPrivateNetwork;
    const results: SourcePlatformTestResult[] = [];

    for (const { plat, cap } of platformsToTest) {
      const t0 = Date.now();
      const candidate = candidates.find(
        (c) => c.platform === plat && (!c.extensionId || c.extensionId === summary.id)
      );
      if (!candidate) {
        results.push({
          platform: plat,
          ok: false,
          latencyMs: Date.now() - t0,
          error: '未搜到该平台的测试曲目（请检查该平台搜索开关）',
        });
        continue;
      }

      const targetQuality: Quality =
        opts.quality && cap.qualitys.includes(opts.quality)
          ? opts.quality
          : cap.qualitys.includes('320k')
            ? '320k'
            : (cap.qualitys[0] ?? '128k');

      try {
        const resolved = await this.resolveTrack(candidate, {
          qualityPref: [targetQuality],
          strictLock: { sourceId: summary.id, quality: targetQuality },
          bypassCache: true,
          timeoutMs: 8000,
        });

        let httpStatus: number | undefined;
        let contentType: string | undefined;

        if (probeUrl) {
          const safeUrl = await assertOutboundUrlAllowed(resolved.url, allowPrivate);
          const probe = await fetch(safeUrl, {
            method: 'GET',
            headers: {
              'User-Agent': 'Mozilla/5.0',
              Range: 'bytes=0-0',
              ...(resolved.headers ?? {}),
            },
            signal: AbortSignal.timeout(6000),
          });
          httpStatus = probe.status;
          contentType = probe.headers.get('content-type') ?? undefined;
          await probe.body?.cancel().catch(() => {});

          const okHttp = probe.status === 200 || probe.status === 206;
          const looksHtml = (contentType ?? '').toLowerCase().includes('text/html');
          if (!okHttp || looksHtml) {
            results.push({
              platform: plat,
              ok: false,
              latencyMs: Date.now() - t0,
              quality: resolved.quality,
              trackTitle: `${candidate.title} - ${candidate.artist}`,
              httpStatus,
              contentType,
              error: looksHtml
                ? `返回链接内容为 HTML（非音频）`
                : `音频链接不可访问 (HTTP ${probe.status})`,
            });
            continue;
          }
        }

        results.push({
          platform: plat,
          ok: true,
          latencyMs: Date.now() - t0,
          quality: resolved.quality,
          trackTitle: `${candidate.title} - ${candidate.artist}`,
          httpStatus,
          contentType,
        });
      } catch (e) {
        results.push({
          platform: plat,
          ok: false,
          latencyMs: Date.now() - t0,
          quality: targetQuality,
          trackTitle: `${candidate.title} - ${candidate.artist}`,
          error: (e as Error).message,
        });
      }
    }

    const passedPlatforms = results.filter((r) => r.ok).length;
    return {
      sourceId: summary.id,
      sourceName: summary.name,
      ok: passedPlatforms > 0,
      passedPlatforms,
      totalPlatforms: results.length,
      testedAt: Date.now(),
      platforms: results,
    };
  }

  /**
   * Batch tests all enabled sources, sharing one search query across all of them.
   */
  async testAllSources(opts: { keyword?: string; quality?: Quality } = {}): Promise<SourceTestReport[]> {
    const keyword = opts.keyword?.trim() || '周杰伦 晴天';
    const enabled = this.sourceHost.listSummaries().filter((s) => s.enabled);
    if (enabled.length === 0) return [];

    const candidates = (
      await this.search(keyword, {
        mode: 'song',
        budgetMs: 4000,
        earlyReturnOnHighConfidence: false,
        limitPerPlatform: 5,
      })
    ).map((r) => r.track);

    const reports: SourceTestReport[] = [];
    for (const s of enabled) {
      reports.push(
        await this.testSource(s.id, {
          keyword,
          quality: opts.quality,
          probeUrl: true,
          preloadedCandidates: candidates,
        })
      );
    }
    return reports;
  }

  /**
   * Background artist queue enrichment (ADR-003 Consequences #2):
   * fetches up to 10 deduplicated non-live/non-instrumental tracks by the same artist.
   */
  async fetchArtistQueueTracks(
    artist: string,
    excludeTitle: string,
    limit = 10
  ): Promise<TrackCandidate[]> {
    if (!artist.trim()) return [];
    const results = await this.search(artist, {
      mode: 'artist',
      budgetMs: 3000,
      earlyReturnOnHighConfidence: false,
      limitPerPlatform: 12,
    });
    const picked = selectArtistQueueTracks(
      results.map((r) => r.track),
      artist,
      excludeTitle,
      limit
    );
    if (!this.db.getSettings().localFirst) return picked;
    // 本地优先: the artist's local songs lead the queue (stable order otherwise).
    return [...picked.filter((t) => t.platform === 'local'), ...picked.filter((t) => t.platform !== 'local')];
  }

  invalidateCachedUrl(sourceId: string, platform: string, trackId: string, quality: Quality): void {
    this.db.deleteCachedUrl(`${sourceId}:${platform}:${trackId}:${quality}`);
  }

  private async resolveFromSingleSource(
    sourceId: string,
    track: TrackCandidate,
    quality: Quality,
    timeoutMs: number,
    bypassCache: boolean
  ): Promise<ResolvedStream> {
    const cacheKey = `${sourceId}:${track.platform}:${track.id}:${quality}`;
    if (!bypassCache) {
      const cached = this.db.getCachedUrl(cacheKey);
      if (cached) {
        return {
          url: cached.url,
          quality: cached.quality,
          headers: cached.headers,
          expiresAt: cached.expiresAt,
          sourceId: cached.sourceId,
        };
      }
    }

    const coalesceKey = `${sourceId}:${track.platform}:${track.id}:${quality}`;
    return this.circuitBreaker.coalesce(coalesceKey, async () => {
      await this.circuitBreaker.acquireQpsPermit(sourceId);
      this.circuitBreaker.markProbeStart(sourceId);
      try {
        const res = await this.sourceHost.resolveMusicUrl(sourceId, track, quality, timeoutMs);
        this.circuitBreaker.recordOutcome(sourceId, true);
        const expiresAt = inferUrlExpiry(res.url) ?? Date.now() + DEFAULT_URL_TTL_MS;
        const stream: ResolvedStream = {
          url: res.url,
          quality: res.quality,
          headers: {},
          expiresAt,
          sourceId,
        };
        this.db.setCachedUrl({
          cacheKey,
          url: stream.url,
          headers: stream.headers ?? {},
          quality: stream.quality,
          sourceId,
          expiresAt,
        });
        return stream;
      } catch (e) {
        this.circuitBreaker.recordOutcome(sourceId, false);
        throw e;
      }
    });
  }
}

function inferUrlExpiry(urlStr: string): number | null {
  try {
    const u = new URL(urlStr);
    const now = Date.now();
    for (const key of ['expires', 'expire', 'e', 'wsTime']) {
      const raw = u.searchParams.get(key);
      if (!raw) continue;
      let sec = Number.parseInt(raw, 10);
      if (Number.isNaN(sec) && /^[0-9a-fA-F]{8}$/.test(raw)) {
        sec = Number.parseInt(raw, 16);
      }
      if (sec > 1_700_000_000 && sec < 4_000_000_000) {
        const ms = sec * 1000;
        if (ms > now + 30_000) return ms - 30_000;
      }
    }
  } catch {
    // ignore
  }
  return null;
}
