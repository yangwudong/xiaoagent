/**
 * Podcasts via standard RSS (ADR-010 §4). Discovery through the public iTunes Search API
 * (Apple Podcasts directory, no login), subscriptions stored in SQLite, refreshed periodically.
 * Episodes are streamed straight from the publisher's enclosure URL through the stream proxy.
 */
import crypto from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';
import type { ApplePodcastResult, PodcastSearchResult, PodcastSubscription } from '@xiaoagent/shared';
import type { AppDatabase } from '../db/index.js';
import { assertOutboundUrlAllowed } from '../net/ssrf.js';
import { parseDurationText } from './episodes.js';
import { xyzPidFromUrl, type XiaoyuzhouClient, type XyzPodcast } from './xiaoyuzhou.js';

const UA = 'XiaoAgent/1.0 (+podcast; self-hosted speaker bridge)';
const MAX_FEED_BYTES = 30 * 1024 * 1024;
const MAX_EPISODES = 2000;
const REFRESH_MS = 3 * 3600_000;

export interface PodcastEpisodeRow {
  id: string;
  podcastId: string;
  guid: string;
  title: string;
  pubTs: number | null;
  url: string;
  mime: string | null;
  durationSec: number | null;
}

export interface ParsedFeed {
  title: string;
  author: string | null;
  imageUrl: string | null;
  description: string | null;
  episodes: Array<{ guid: string; title: string; pubTs: number | null; url: string; mime: string | null; durationSec: number | null; size: number | null }>;
}

const asArray = <T>(v: T | T[] | undefined): T[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
const text = (v: unknown): string | null => {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string' || typeof v === 'number') return String(v).trim() || null;
  if (typeof v === 'object' && '#text' in (v as Record<string, unknown>)) return text((v as Record<string, unknown>)['#text']);
  return null;
};

/** Parses RSS 2.0 (+ itunes namespace). Throws when the document is not a podcast feed. */
export function parsePodcastFeed(xml: string): ParsedFeed {
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', processEntities: true, htmlEntities: true });
  const doc = parser.parse(xml) as Record<string, any>;
  const ch = doc?.rss?.channel;
  if (!ch) throw new Error('不是 RSS 播客订阅（缺少 rss/channel）');
  const image = text(ch['itunes:image']?.['@_href']) ?? text(ch.image?.url);
  const episodes: ParsedFeed['episodes'] = [];
  for (const it of asArray<any>(ch.item)) {
    const enc = asArray<any>(it.enclosure)[0];
    const url = text(enc?.['@_url']);
    if (!url || !/^https?:\/\//i.test(url)) continue;
    const mime = text(enc?.['@_type']);
    if (mime && !/^audio\/|video\/mp4|application\/octet-stream/i.test(mime)) continue;
    const pub = text(it.pubDate);
    const ts = pub ? Date.parse(pub) : Number.NaN;
    const guid = text(it.guid) ?? url;
    const len = Number(text(enc?.['@_length']));
    episodes.push({
      guid: guid.slice(0, 500),
      title: (text(it.title) ?? text(it['itunes:title']) ?? '未命名单集').slice(0, 300),
      pubTs: Number.isFinite(ts) ? ts : null,
      url,
      mime,
      durationSec: parseDurationText(text(it['itunes:duration'])),
      size: Number.isFinite(len) && len > 0 ? len : null,
    });
    if (episodes.length >= MAX_EPISODES) break;
  }
  return {
    title: (text(ch.title) ?? '未命名播客').slice(0, 200),
    author: text(ch['itunes:author'])?.slice(0, 200) ?? null,
    imageUrl: image,
    description: (text(ch.description) ?? text(ch['itunes:summary']))?.slice(0, 2000) ?? null,
    episodes,
  };
}

async function fetchText(url: string, timeoutMs: number, maxBytes: number, allowPrivate = false): Promise<string> {
  const safe = await assertOutboundUrlAllowed(url, allowPrivate);
  const res = await fetch(safe, { headers: { 'User-Agent': UA, Accept: 'application/rss+xml, application/xml, text/xml, */*' }, signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${res.status}`);
  }
  const ct = res.headers.get('content-type') ?? '';
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new Error('订阅文件过大');
  const body = buf.toString('utf8');
  if (/text\/html/i.test(ct) && !/<rss[\s>]/i.test(body.slice(0, 5000))) {
    throw new Error('返回的是网页而不是 RSS（该平台可能禁止服务器抓取）');
  }
  return body;
}

/** iTunes Search API → podcasts with their public RSS feed URL. */
export async function searchApplePodcasts(term: string, country = 'cn', limit = 15): Promise<ApplePodcastResult[]> {
  const q = term.trim();
  if (!q) return [];
  const url = `https://itunes.apple.com/search?media=podcast&entity=podcast&country=${encodeURIComponent(country)}&limit=${limit}&term=${encodeURIComponent(q)}`;
  const body = JSON.parse(await fetchText(url, 8000, 5 * 1024 * 1024)) as { results?: Array<Record<string, unknown>> };
  return (body.results ?? []).map((r) => ({
    appleId: String(r.collectionId ?? r.trackId ?? ''),
    title: String(r.collectionName ?? r.trackName ?? ''),
    author: String(r.artistName ?? ''),
    feedUrl: typeof r.feedUrl === 'string' ? r.feedUrl : null,
    artworkUrl: typeof r.artworkUrl600 === 'string' ? r.artworkUrl600 : typeof r.artworkUrl100 === 'string' ? r.artworkUrl100 : null,
    episodeCount: typeof r.trackCount === 'number' ? r.trackCount : null,
    genre: typeof r.primaryGenreName === 'string' ? r.primaryGenreName : null,
  }));
}

/** Apple Podcasts page URL (`podcasts.apple.com/.../id123`) → feed URL via iTunes lookup. */
async function feedFromAppleUrl(url: string): Promise<{ feedUrl: string; appleId: string } | null> {
  const m = /podcasts\.apple\.com\/.*\/id(\d+)/.exec(url);
  if (!m) return null;
  const body = JSON.parse(await fetchText(`https://itunes.apple.com/lookup?id=${m[1]}&entity=podcast`, 8000, 1024 * 1024)) as { results?: Array<{ feedUrl?: string }> };
  const feedUrl = body.results?.find((r) => r.feedUrl)?.feedUrl;
  return feedUrl ? { feedUrl, appleId: m[1] } : null;
}

/**
 * Apple's own episode directory for a show (iTunes lookup, max 200 newest). Used when the
 * publisher's RSS refuses server fetches (小宇宙-hosted feeds): Apple lists the same episodes with
 * their public enclosure URLs, which stream fine from the NAS.
 */
export async function feedFromAppleEpisodes(appleId: string): Promise<ParsedFeed> {
  const body = JSON.parse(
    await fetchText(`https://itunes.apple.com/lookup?id=${encodeURIComponent(appleId)}&entity=podcastEpisode&limit=200&country=cn`, 10_000, 10 * 1024 * 1024)
  ) as { results?: Array<Record<string, unknown>> };
  const rows = body.results ?? [];
  const show = rows.find((r) => r.wrapperType === 'track' || r.kind === 'podcast');
  const episodes: ParsedFeed['episodes'] = [];
  for (const r of rows) {
    if (r.wrapperType !== 'podcastEpisode') continue;
    const url = typeof r.episodeUrl === 'string' ? r.episodeUrl : null;
    if (!url || !/^https?:\/\//.test(url)) continue;
    const ts = typeof r.releaseDate === 'string' ? Date.parse(r.releaseDate) : Number.NaN;
    episodes.push({
      guid: String(r.episodeGuid ?? r.trackId ?? url).slice(0, 500),
      title: String(r.trackName ?? '未命名单集').slice(0, 300),
      pubTs: Number.isFinite(ts) ? ts : null,
      url,
      mime: typeof r.episodeContentType === 'string' ? `audio/${r.episodeFileExtension ?? 'mpeg'}` : null,
      durationSec: typeof r.trackTimeMillis === 'number' ? Math.round(r.trackTimeMillis / 1000) : null,
      size: null,
    });
  }
  if (!show && episodes.length === 0) throw new Error('Apple 播客目录里没有这档节目');
  return {
    title: String(show?.collectionName ?? show?.trackName ?? '未命名播客').slice(0, 200),
    author: typeof show?.artistName === 'string' ? show.artistName : null,
    imageUrl: typeof show?.artworkUrl600 === 'string' ? show.artworkUrl600 : null,
    description: null,
    episodes,
  };
}

const showKey = (title: string) => title.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, '');

/**
 * Merge Apple and 小宇宙 hits: same show = 小宇宙 pid matches (Apple feed on xyzfm / dts-api audio),
 * or same normalized title + author. Order: relevance from both lists, interleaved.
 */
export function mergePodcastSearch(
  apple: ApplePodcastResult[],
  xyz: XyzPodcast[],
  isSubscribed: (hit: { feedUrls: string[]; xyzPid: string | null; title: string; appleIds: string[] }) => string | null
): PodcastSearchResult[] {
  const out: PodcastSearchResult[] = [];
  const feedsOf = new Map<PodcastSearchResult, Set<string>>();
  const appleIdsOf = new Map<PodcastSearchResult, Set<string>>();
  const remember = (r: PodcastSearchResult, feed: string | null, appleId: string | null) => {
    if (feed) (feedsOf.get(r) ?? feedsOf.set(r, new Set()).get(r)!).add(feed);
    if (appleId) (appleIdsOf.get(r) ?? appleIdsOf.set(r, new Set()).get(r)!).add(appleId);
  };
  const byTitle = new Map<string, PodcastSearchResult>();
  const push = (r: PodcastSearchResult) => {
    out.push(r);
    byTitle.set(`${showKey(r.title)}|${showKey(r.author ?? '')}`, r);
    byTitle.set(showKey(r.title), r);
  };
  const xyzQueue = [...xyz];
  const appleQueue = [...apple];
  while (xyzQueue.length || appleQueue.length) {
    const x = xyzQueue.shift();
    if (x) {
      const dup = byTitle.get(`${showKey(x.title)}|${showKey(x.author ?? '')}`) ?? out.find((o) => o.xyzPid === x.pid);
      if (dup) {
        dup.xyzPid ??= x.pid;
        if (!dup.sources.includes('xiaoyuzhou')) dup.sources.push('xiaoyuzhou');
        dup.episodeCount = Math.max(dup.episodeCount ?? 0, x.episodeCount ?? 0) || null;
      } else {
        push({ key: `x:${x.pid}`, title: x.title, author: x.author, artworkUrl: x.imageUrl, episodeCount: x.episodeCount, genre: null, sources: ['xiaoyuzhou'], appleId: null, feedUrl: null, xyzPid: x.pid, subscribedId: null });
      }
    }
    const a = appleQueue.shift();
    if (a) {
      const pid = a.feedUrl ? xyzPidFromUrl(a.feedUrl) : null;
      const dup =
        (pid && out.find((o) => o.xyzPid === pid)) ||
        byTitle.get(`${showKey(a.title)}|${showKey(a.author)}`) ||
        // 小宇宙-hosted Apple listing with the same title: same show
        (a.feedUrl && /xyzfm\.space/.test(a.feedUrl) ? byTitle.get(showKey(a.title)) : undefined);
      if (dup) {
        remember(dup, a.feedUrl, a.appleId);
        dup.appleId ??= a.appleId;
        // prefer a public (non-小宇宙) RSS as the fallback feed
        if (!dup.feedUrl || (/xyzfm\.space/.test(dup.feedUrl) && a.feedUrl && !/xyzfm\.space/.test(a.feedUrl))) dup.feedUrl = a.feedUrl;
        dup.genre ??= a.genre;
        dup.artworkUrl ??= a.artworkUrl;
        if (!dup.sources.includes('apple')) dup.sources.push('apple');
        dup.episodeCount = Math.max(dup.episodeCount ?? 0, a.episodeCount ?? 0) || null;
      } else {
        const r: PodcastSearchResult = { key: `a:${a.appleId}`, title: a.title, author: a.author || null, artworkUrl: a.artworkUrl, episodeCount: a.episodeCount, genre: a.genre, sources: ['apple'], appleId: a.appleId, feedUrl: a.feedUrl, xyzPid: pid, subscribedId: null };
        push(r);
        remember(r, a.feedUrl, a.appleId);
      }
    }
  }
  for (const r of out) {
    r.subscribedId = isSubscribed({ feedUrls: [...(feedsOf.get(r) ?? [])], xyzPid: r.xyzPid, title: r.title, appleIds: [...(appleIdsOf.get(r) ?? [])] });
  }
  return out;
}

const podcastId = (feedUrl: string) => 'pod_' + crypto.createHash('sha256').update(feedUrl).digest('base64url').slice(0, 16);
const episodeId = (pid: string, guid: string) => 'pe_' + crypto.createHash('sha256').update(`${pid}\0${guid}`).digest('base64url').slice(0, 20);

export class PodcastService {
  private timer: NodeJS.Timeout | null = null;
  private listeners = new Set<() => void>();

  private xyz: XiaoyuzhouClient | null = null;

  constructor(
    private readonly db: AppDatabase,
    private readonly log: (m: string) => void = () => {},
    /** Same switch as 音源 (设置 → 允许内网): self-hosted feeds on the LAN. */
    private readonly allowPrivate: () => boolean = () => false
  ) {}

  /** ADR-011: optional 小宇宙 account for full episode lists of 小宇宙-hosted shows. */
  setXiaoyuzhou(client: XiaoyuzhouClient | null): void {
    this.xyz = client;
  }

  /** 小宇宙 pid behind a subscription (its RSS host, its web link, or its Apple-listed audio). */
  xyzPidFor(podcastId: string, feedUrl: string): string | null {
    if (feedUrl.startsWith('xyz:')) return feedUrl.slice(4);
    const direct = xyzPidFromUrl(feedUrl);
    if (direct) return direct;
    const row = this.db.db.prepare('SELECT url FROM podcast_episodes WHERE podcast_id = ? LIMIT 1').get(podcastId) as { url: string } | undefined;
    return row ? xyzPidFromUrl(row.url) : null;
  }

  private async feedFromXyz(pid: string): Promise<ParsedFeed> {
    const { podcast, episodes } = await this.xyz!.listEpisodes(pid);
    if (episodes.length === 0) throw new Error('小宇宙里这档节目没有可播放的单集');
    return {
      title: podcast?.title ?? '未命名播客',
      author: podcast?.author ?? null,
      imageUrl: podcast?.imageUrl ?? null,
      description: podcast?.description ?? null,
      episodes: episodes.map((e) => ({ guid: e.eid, title: e.title, pubTs: e.pubTs, url: e.url, mime: null, durationSec: e.durationSec, size: null })),
    };
  }

  /** Search Apple (+ 小宇宙 when logged in) and merge the same show into one hit. */
  async searchAll(q: string): Promise<{ results: PodcastSearchResult[]; xyzError: string | null; appleError: string | null }> {
    const [apple, xyz] = await Promise.allSettled([
      searchApplePodcasts(q),
      this.xyz?.isLoggedIn() ? this.xyz.searchPodcasts(q) : Promise.resolve([] as XyzPodcast[]),
    ]);
    const subs = this.list().map((p) => ({
      ...p,
      pid: this.xyzPidFor(p.id, p.feedUrl),
      appleId: (this.db.db.prepare('SELECT apple_id FROM podcasts WHERE id = ?').get(p.id) as { apple_id: string | null } | undefined)?.apple_id ?? null,
    }));
    const isSubscribed = (hit: { feedUrls: string[]; xyzPid: string | null; title: string; appleIds: string[] }) =>
      subs.find(
        (p) =>
          hit.feedUrls.includes(p.feedUrl) ||
          (hit.xyzPid !== null && p.pid === hit.xyzPid) ||
          (p.appleId !== null && hit.appleIds.includes(p.appleId)) ||
          showKey(p.title) === showKey(hit.title)
      )?.id ?? null;
    return {
      results: mergePodcastSearch(apple.status === 'fulfilled' ? apple.value : [], xyz.status === 'fulfilled' ? xyz.value : [], isSubscribed),
      appleError: apple.status === 'rejected' ? (apple.reason as Error).message : null,
      xyzError: xyz.status === 'rejected' ? (xyz.reason as Error).message : null,
    };
  }

  /** Subscribe to the best source of a merged hit: 小宇宙 full list > public RSS > Apple directory. */
  async subscribeHit(hit: { xyzPid?: string | null; feedUrl?: string | null; appleId?: string | null; title?: string }): Promise<PodcastSubscription> {
    if (hit.xyzPid && this.xyz?.isLoggedIn()) {
      try {
        return await this.subscribeXyz(hit.xyzPid);
      } catch (e) {
        this.log(`podcast: 小宇宙 subscribe failed (${(e as Error).message}); trying RSS/Apple`);
        if (!hit.feedUrl && !hit.appleId) throw e;
      }
    }
    if (!hit.feedUrl && !hit.appleId) throw new Error(hit.xyzPid ? '这档节目只在小宇宙上：请先登录小宇宙账号' : '这档节目没有可订阅的地址');
    return this.subscribeLogged({ feedUrl: hit.feedUrl ?? undefined, appleId: hit.appleId ?? undefined, title: hit.title });
  }

  /** Subscribe to a 小宇宙 show by pid (needs the account). Reuses an existing subscription of the same show. */
  async subscribeXyz(pid: string): Promise<PodcastSubscription> {
    if (!this.xyz?.isLoggedIn()) throw new Error('请先登录小宇宙账号');
    if (!/^[0-9a-f]{24}$/i.test(pid)) throw new Error('无法识别的小宇宙节目');
    const feed = await this.feedFromXyz(pid);
    // Same show already subscribed via its blocked RSS / Apple directory? upgrade that row in place.
    const existing = this.list().find((p) => this.xyzPidFor(p.id, p.feedUrl) === pid.toLowerCase());
    const id = existing?.id ?? podcastId(`xyz:${pid}`);
    this.db.db
      .prepare(
        `INSERT INTO podcasts (id, feed_url, title, author, image_url, description, apple_id, last_fetch_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)
         ON CONFLICT(id) DO UPDATE SET title = excluded.title, author = excluded.author, image_url = excluded.image_url,
           description = excluded.description, last_fetch_at = excluded.last_fetch_at, last_error = NULL`
      )
      .run(id, existing?.feedUrl ?? `xyz:${pid}`, feed.title, feed.author, feed.imageUrl, feed.description, Date.now(), Date.now());
    this.storeEpisodes(id, feed);
    this.log(`podcast: subscribed 「${feed.title}」 via 小宇宙 (${feed.episodes.length} episodes)`);
    this.changed();
    return this.get(id)!;
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private changed() {
    for (const cb of this.listeners) cb();
  }

  startSchedule(everyMs = REFRESH_MS) {
    this.timer = setInterval(() => void this.refreshAll().catch(() => {}), everyMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  list(): PodcastSubscription[] {
    return (
      this.db.db
        .prepare(
          `SELECT p.*, (SELECT COUNT(*) FROM podcast_episodes e WHERE e.podcast_id = p.id) n FROM podcasts p ORDER BY p.created_at`
        )
        .all() as Array<Record<string, unknown>>
    ).map((r) => ({
      id: String(r.id),
      feedUrl: String(r.feed_url),
      title: String(r.title),
      author: (r.author as string | null) ?? null,
      imageUrl: (r.image_url as string | null) ?? null,
      episodeCount: Number(r.n),
      lastFetchAt: (r.last_fetch_at as number | null) ?? null,
      lastError: (r.last_error as string | null) ?? null,
    }));
  }

  get(id: string): PodcastSubscription | null {
    return this.list().find((p) => p.id === id) ?? null;
  }

  /** Newest first (podcast order). */
  episodes(id: string): PodcastEpisodeRow[] {
    return (
      this.db.db
        .prepare('SELECT * FROM podcast_episodes WHERE podcast_id = ? ORDER BY COALESCE(pub_ts, 0) DESC, title DESC')
        .all(id) as Array<Record<string, unknown>>
    ).map((r) => ({
      id: String(r.id),
      podcastId: String(r.podcast_id),
      guid: String(r.guid),
      title: String(r.title),
      pubTs: (r.pub_ts as number | null) ?? null,
      url: String(r.url),
      mime: (r.mime as string | null) ?? null,
      durationSec: (r.duration_sec as number | null) ?? null,
    }));
  }

  getEpisode(id: string): PodcastEpisodeRow | null {
    const r = this.db.db.prepare('SELECT * FROM podcast_episodes WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      id: String(r.id),
      podcastId: String(r.podcast_id),
      guid: String(r.guid),
      title: String(r.title),
      pubTs: (r.pub_ts as number | null) ?? null,
      url: String(r.url),
      mime: (r.mime as string | null) ?? null,
      durationSec: (r.duration_sec as number | null) ?? null,
    };
  }

  /** Subscribe by RSS URL or Apple Podcasts page URL. Fetches the feed immediately. */
  async subscribe(input: { feedUrl?: string; appleId?: string; title?: string }): Promise<PodcastSubscription> {
    // Old pages / pasted feeds may not carry the Apple id: recover it from the directory by title + feed.
    if (!input.appleId && input.title && input.feedUrl && /xyzfm\.space/.test(input.feedUrl)) {
      const hit = (await searchApplePodcasts(input.title).catch(() => [])).find((r) => r.feedUrl === input.feedUrl);
      if (hit) input = { ...input, appleId: hit.appleId };
    }
    try {
      // With a title we can still look for another public RSS; keep Apple's episode list as the last resort.
      return await this.subscribeOnce(input, Boolean(input.title));
    } catch (e) {
      // 小宇宙-hosted feeds refuse server fetches; the same show is often listed again on Apple with
      // another publisher feed (喜马拉雅 / 荔枝 / 自建). Try those before giving up.
      const title = input.title?.trim();
      if (!title || !/xyzfm\.space|xiaoyuzhou/i.test(input.feedUrl ?? '')) throw e;
      const alts = (await searchApplePodcasts(title).catch(() => [])).filter(
        (r) => r.feedUrl && r.feedUrl !== input.feedUrl && !/xyzfm\.space/.test(r.feedUrl) && r.title.trim() === title
      );
      for (const alt of alts) {
        try {
          const sub = await this.subscribeOnce({ feedUrl: alt.feedUrl!, appleId: alt.appleId }, true);
          this.log(`podcast: 「${title}」 小宇宙 feed blocked, using ${alt.feedUrl}`);
          return sub;
        } catch {
          // next
        }
      }
      if (input.appleId) return this.subscribeOnce(input);
      throw new Error(`${(e as Error).message}；也没找到这档节目的其他公开 RSS`);
    }
  }

  /** Subscribe and log why it failed (the API only returns the message to the browser). */
  async subscribeLogged(input: { feedUrl?: string; appleId?: string; title?: string }): Promise<PodcastSubscription> {
    try {
      return await this.subscribe(input);
    } catch (e) {
      this.log(`podcast: subscribe failed for ${input.feedUrl ?? `apple:${input.appleId}`}: ${(e as Error).message}`);
      throw e;
    }
  }

  private async subscribeOnce(input: { feedUrl?: string; appleId?: string }, rssOnly = false): Promise<PodcastSubscription> {
    let feedUrl = input.feedUrl?.trim() ?? '';
    let appleId = input.appleId?.trim() || null;
    if (!feedUrl && appleId) {
      const r = await feedFromAppleUrl(`https://podcasts.apple.com/cn/podcast/x/id${appleId}`);
      if (!r) throw new Error('Apple 播客没有提供公开 RSS');
      feedUrl = r.feedUrl;
    } else if (/podcasts\.apple\.com\//.test(feedUrl)) {
      const r = await feedFromAppleUrl(feedUrl);
      if (!r) throw new Error('这个 Apple 播客链接没有公开 RSS');
      feedUrl = r.feedUrl;
      appleId = r.appleId;
    }
    if (/xiaoyuzhoufm\.com\//.test(feedUrl)) {
      const pid = xyzPidFromUrl(feedUrl);
      if (pid && this.xyz?.isLoggedIn()) return this.subscribeXyz(pid);
      throw new Error(
        /xiaoyuzhoufm\.com\/episode\//.test(feedUrl)
          ? '这是单集链接：请粘贴节目页链接（xiaoyuzhoufm.com/podcast/…）'
          : '小宇宙节目链接需要先登录小宇宙账号（有声与播客 → 小宇宙账号），或改用 Apple 播客链接'
      );
    }
    if (!/^https?:\/\//i.test(feedUrl)) throw new Error('请填写 RSS 地址（http/https）');
    let feed: ParsedFeed;
    try {
      feed = await this.loadFeed(feedUrl, appleId, rssOnly);
    } catch (e) {
      if (!appleId && !rssOnly && /xyzfm\.space/.test(feedUrl)) {
        throw new Error('这是小宇宙托管的 RSS，服务器读不到：请改为粘贴这档节目的 Apple 播客链接，或在上方按节目名搜索后订阅');
      }
      throw e;
    }
    if (feed.episodes.length === 0) throw new Error('订阅里没有可播放的音频单集');
    const id = podcastId(feedUrl);
    this.db.db
      .prepare(
        `INSERT INTO podcasts (id, feed_url, title, author, image_url, description, apple_id, last_fetch_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET title = excluded.title, author = excluded.author, image_url = excluded.image_url,
           description = excluded.description, apple_id = COALESCE(excluded.apple_id, podcasts.apple_id)`
      )
      .run(id, feedUrl, feed.title, feed.author, feed.imageUrl, feed.description, appleId, Date.now(), Date.now());
    this.storeEpisodes(id, feed);
    this.log(`podcast: subscribed 「${feed.title}」 (${feed.episodes.length} episodes)`);
    this.changed();
    return this.get(id)!;
  }

  unsubscribe(id: string): boolean {
    const tx = this.db.db.transaction(() => {
      this.db.db.prepare('DELETE FROM podcast_episodes WHERE podcast_id = ?').run(id);
      return this.db.db.prepare('DELETE FROM podcasts WHERE id = ?').run(id).changes > 0;
    });
    const ok = tx();
    if (ok) this.changed();
    return ok;
  }

  /**
   * RSS first; when the publisher blocks servers (小宇宙) and the show is in Apple's directory,
   * fall back to Apple's episode list. When `rssOnly`, the RSS error is thrown as is.
   */
  private async loadFeed(feedUrl: string, appleId: string | null, rssOnly = false, podcastIdForXyz?: string): Promise<ParsedFeed> {
    if (feedUrl.startsWith('xyz:')) {
      if (!this.xyz?.isLoggedIn()) throw new Error('小宇宙账号未登录或已过期：重新登录后即可更新');
      return this.feedFromXyz(feedUrl.slice(4));
    }
    try {
      return parsePodcastFeed(await fetchText(feedUrl, 20_000, MAX_FEED_BYTES, this.allowPrivate()));
    } catch (e) {
      // Blocked 小宇宙 RSS + logged-in account → the complete list from 小宇宙 itself.
      const pid = podcastIdForXyz ? this.xyzPidFor(podcastIdForXyz, feedUrl) : xyzPidFromUrl(feedUrl);
      if (pid && this.xyz?.isLoggedIn() && !rssOnly) {
        const feed = await this.feedFromXyz(pid).catch((xe: Error) => {
          this.log(`podcast: 小宇宙 list for ${pid} failed: ${xe.message}`);
          return null;
        });
        if (feed) return feed;
      }
      if (!appleId || rssOnly) throw e;
      const feed = await feedFromAppleEpisodes(appleId).catch(() => null);
      if (!feed || feed.episodes.length === 0) throw e;
      // Apple lists 小宇宙 audio as dts-api.xiaoyuzhoufm.com/track/<pid>/…: with the account, get the full list.
      const applePid = feed.episodes.map((ep) => xyzPidFromUrl(ep.url)).find(Boolean);
      if (applePid && this.xyz?.isLoggedIn()) {
        const full = await this.feedFromXyz(applePid).catch(() => null);
        if (full && full.episodes.length >= feed.episodes.length) {
          this.log(`podcast: RSS ${feedUrl} blocked; using 小宇宙 account (${full.episodes.length} episodes)`);
          return full;
        }
      }
      this.log(`podcast: RSS ${feedUrl} unavailable (${(e as Error).message}); using Apple directory (${feed.episodes.length} episodes)`);
      return feed;
    }
  }

  async refresh(id: string): Promise<void> {
    const p = this.get(id);
    if (!p) throw new Error('播客不存在');
    try {
      const appleId = (this.db.db.prepare('SELECT apple_id FROM podcasts WHERE id = ?').get(id) as { apple_id: string | null } | undefined)?.apple_id ?? null;
      const feed = await this.loadFeed(p.feedUrl, appleId, false, id);
      this.db.db
        .prepare('UPDATE podcasts SET title = ?, author = ?, image_url = ?, last_fetch_at = ?, last_error = NULL WHERE id = ?')
        .run(feed.title, feed.author, feed.imageUrl, Date.now(), id);
      this.storeEpisodes(id, feed);
    } catch (e) {
      this.db.db.prepare('UPDATE podcasts SET last_fetch_at = ?, last_error = ? WHERE id = ?').run(Date.now(), (e as Error).message.slice(0, 300), id);
      throw e;
    } finally {
      this.changed();
    }
  }

  async refreshAll(): Promise<void> {
    for (const p of this.list()) {
      await this.refresh(p.id).catch((e: Error) => this.log(`podcast: refresh 「${p.title}」 failed: ${e.message}`));
    }
  }

  private storeEpisodes(id: string, feed: ParsedFeed) {
    const ins = this.db.db.prepare(
      `INSERT INTO podcast_episodes (id, podcast_id, guid, title, pub_ts, url, mime, duration_sec, size)
       VALUES (@id, @pid, @guid, @title, @pub, @url, @mime, @dur, @size)
       ON CONFLICT(podcast_id, guid) DO UPDATE SET title = excluded.title, pub_ts = excluded.pub_ts, url = excluded.url,
         mime = excluded.mime, duration_sec = COALESCE(excluded.duration_sec, podcast_episodes.duration_sec), size = excluded.size`
    );
    const tx = this.db.db.transaction(() => {
      for (const e of feed.episodes) {
        ins.run({ id: episodeId(id, e.guid), pid: id, guid: e.guid, title: e.title, pub: e.pubTs, url: e.url, mime: e.mime, dur: e.durationSec, size: e.size });
      }
    });
    tx();
  }
}
