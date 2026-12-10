/**
 * 发现 (ADR-013): charts + playlist square for NetEase (wy) and QQ Music (tx).
 * Endpoints follow lx-music-desktop's musicSdk leaderboard / songList modules
 * (https://github.com/lyswhut/lx-music-desktop, Apache-2.0, see NOTICE), re-implemented against the
 * plain (non-encrypted) web APIs. Songs map through the same mappers as search, so the imported
 * 音源 scripts resolve them unchanged. Responses are cached in memory.
 */
import type { TrackCandidate } from '@xiaoagent/shared';
import { mapTxSong } from './platforms/tx.js';
import { mapWySong } from './platforms/wy.js';

export type DiscoverPlatform = 'wy' | 'tx';

export interface ChartInfo {
  id: string;
  name: string;
  group: string;
  picUrl: string | null;
  updated: string | null;
}

export interface PlaylistTag {
  id: string;
  name: string;
  group: string;
}

export interface PlaylistInfo {
  id: string;
  name: string;
  picUrl: string | null;
  playCount: number | null;
  trackCount: number | null;
  author: string | null;
}

export interface PlaylistDetail {
  id: string;
  name: string;
  picUrl: string | null;
  description: string | null;
  author: string | null;
  tracks: TrackCandidate[];
}

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const TIMEOUT_MS = 10_000;
const PAGE_SIZE = 30;
const MAX_TRACKS = 500;

async function getJson(url: string, referer: string): Promise<any> {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Referer: referer }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

const https = (u: unknown): string | null => (typeof u === 'string' && u ? u.replace(/^http:\/\//, 'https://') : null);

// ---------------- NetEase ----------------

const wy = {
  ref: 'https://music.163.com/',

  async charts(): Promise<ChartInfo[]> {
    const d = await getJson('https://music.163.com/api/toplist', this.ref);
    if (d?.code !== 200) throw new Error('网易云榜单接口异常');
    return (d.list as any[]).map((x, i) => ({
      id: String(x.id),
      name: String(x.name),
      // the first 4 are the official charts (飙升 / 新歌 / 原创 / 热歌)
      group: i < 4 ? '官方榜' : x.ToplistType ? '特色榜' : '更多榜单',
      picUrl: https(x.coverImgUrl),
      updated: x.updateFrequency ?? null,
    }));
  },

  async playlistDetail(id: string): Promise<PlaylistDetail> {
    const d = await getJson(`https://music.163.com/api/v6/playlist/detail?id=${encodeURIComponent(id)}&n=${MAX_TRACKS}`, this.ref);
    if (d?.code !== 200 || !d.playlist) throw new Error('网易云歌单不存在或不可访问');
    const p = d.playlist;
    let songs: any[] = Array.isArray(p.tracks) ? p.tracks : [];
    // big playlists only embed the first tracks; fetch the rest by id (song/detail, ≤ 500 here)
    const ids: number[] = (p.trackIds ?? []).map((t: any) => t.id).slice(0, MAX_TRACKS);
    if (ids.length > songs.length) {
      const have = new Set(songs.map((s) => s.id));
      const missing = ids.filter((i) => !have.has(i));
      for (let i = 0; i < missing.length; i += 200) {
        const chunk = missing.slice(i, i + 200);
        const c = encodeURIComponent(JSON.stringify(chunk.map((x) => ({ id: x }))));
        const r = await getJson(`https://music.163.com/api/v3/song/detail?c=${c}`, this.ref);
        if (Array.isArray(r?.songs)) songs = songs.concat(r.songs);
      }
      const order = new Map(ids.map((x, i) => [x, i]));
      songs.sort((a, b) => (order.get(a.id) ?? 1e9) - (order.get(b.id) ?? 1e9));
    }
    return {
      id: String(p.id),
      name: String(p.name),
      picUrl: https(p.coverImgUrl),
      description: p.description ?? null,
      author: p.creator?.nickname ?? null,
      tracks: songs.map((s) => mapWySong(s)).filter((t): t is TrackCandidate => Boolean(t)),
    };
  },

  async tags(): Promise<PlaylistTag[]> {
    const [hot, cat] = await Promise.all([
      getJson('https://music.163.com/api/playlist/hottags', this.ref),
      getJson('https://music.163.com/api/playlist/catalogue', this.ref),
    ]);
    const out: PlaylistTag[] = [{ id: '全部', name: '全部', group: '热门' }];
    for (const t of hot?.tags ?? []) out.push({ id: String(t.name), name: String(t.name), group: '热门' });
    const groups: Record<string, string> = cat?.categories ?? {};
    for (const s of cat?.sub ?? []) out.push({ id: String(s.name), name: String(s.name), group: groups[String(s.category)] ?? '其他' });
    return out;
  },

  async playlists(tag: string, page: number): Promise<{ list: PlaylistInfo[]; total: number }> {
    const q = new URLSearchParams({ cat: tag || '全部', order: 'hot', limit: String(PAGE_SIZE), offset: String(PAGE_SIZE * (page - 1)), total: 'true' });
    const d = await getJson(`https://music.163.com/api/playlist/list?${q}`, this.ref);
    if (d?.code !== 200) throw new Error('网易云歌单广场接口异常');
    return {
      total: Number(d.total ?? 0),
      list: (d.playlists as any[]).map((p) => ({
        id: String(p.id),
        name: String(p.name),
        picUrl: https(p.coverImgUrl),
        playCount: typeof p.playCount === 'number' ? p.playCount : null,
        trackCount: typeof p.trackCount === 'number' ? p.trackCount : null,
        author: p.creator?.nickname ?? null,
      })),
    };
  },
};

// ---------------- QQ Music ----------------

async function musicu(body: Record<string, unknown>): Promise<any> {
  const q = new URLSearchParams({ format: 'json', data: JSON.stringify({ comm: { ct: 24, cv: 0, uin: 0 }, ...body }) });
  const d = await getJson(`https://u.y.qq.com/cgi-bin/musicu.fcg?${q}`, 'https://y.qq.com/');
  if (d?.code !== 0) throw new Error('QQ音乐接口异常');
  return d;
}

const tx = {
  async charts(): Promise<ChartInfo[]> {
    const d = await musicu({ t: { module: 'musicToplist.ToplistInfoServer', method: 'GetAll', param: {} } });
    const out: ChartInfo[] = [];
    for (const g of d.t?.data?.group ?? []) {
      for (const t of g.toplist ?? []) {
        out.push({
          id: String(t.topId),
          name: String(t.title),
          group: String(g.groupName ?? '榜单'),
          picUrl: https(t.frontPicUrl ?? t.headPicUrl),
          updated: t.period ?? null,
        });
      }
    }
    return out;
  },

  async chartDetail(id: string): Promise<PlaylistDetail> {
    const d = await musicu({ t: { module: 'musicToplist.ToplistInfoServer', method: 'GetDetail', param: { topId: Number(id), offset: 0, num: 300 } } });
    const x = d.t?.data;
    if (!x?.data) throw new Error('QQ音乐榜单不存在');
    return {
      id,
      name: String(x.data.title),
      picUrl: https(x.data.frontPicUrl ?? x.data.headPicUrl),
      description: x.data.intro ?? null,
      author: null,
      tracks: (x.songInfoList ?? []).map((s: any) => mapTxSong(s)).filter((t: TrackCandidate | null): t is TrackCandidate => Boolean(t)),
    };
  },

  async playlistDetail(id: string): Promise<PlaylistDetail> {
    const d = await musicu({
      req_1: {
        module: 'music.srfDissInfo.aiDissInfo',
        method: 'uniform_get_Dissinfo',
        param: { disstid: Number(id), userinfo: 1, tag: 1, orderlist: 1, song_begin: 0, song_num: MAX_TRACKS, onlysonglist: 0, enc_host_uin: '' },
      },
    });
    const r = d.req_1;
    if (r?.code !== 0 || !r.data?.dirinfo) throw new Error('QQ音乐歌单不存在或不可访问');
    const info = r.data.dirinfo;
    return {
      id,
      name: String(info.title),
      picUrl: https(info.picurl),
      description: info.desc ?? null,
      author: info.host_nick ?? null,
      tracks: (r.data.songlist ?? []).map((s: any) => mapTxSong(s)).filter((t: TrackCandidate | null): t is TrackCandidate => Boolean(t)),
    };
  },

  async tags(): Promise<PlaylistTag[]> {
    const d = await musicu({ t: { module: 'playlist.PlaylistAllCategoriesServer', method: 'get_all_categories', param: { qq: '' } } });
    const out: PlaylistTag[] = [{ id: 'recommend', name: '推荐', group: '热门' }];
    for (const g of d.t?.data?.v_group ?? []) {
      for (const c of g.v_item ?? []) out.push({ id: String(c.id), name: String(c.name), group: String(g.group_name) });
    }
    return out;
  },

  async playlists(tag: string, page: number): Promise<{ list: PlaylistInfo[]; total: number }> {
    if (!tag || tag === 'recommend') {
      const d = await musicu({
        t: { module: 'music.playlist.PlaylistSquare', method: 'GetRecommendWhole', param: { IsReqFeed: true, FeedReq: { From: PAGE_SIZE * (page - 1), Size: PAGE_SIZE } } },
      });
      const list = (d.t?.data?.FeedRsp?.List ?? []).map(({ Playlist: p }: any) => ({
        id: String(p.basic.tid),
        name: String(p.basic.title),
        picUrl: https(p.basic.cover?.default_url ?? p.basic.cover?.medium_url),
        playCount: p.basic.play_cnt ?? null,
        trackCount: p.basic.song_cnt ?? null,
        author: p.basic.creator?.nick ?? null,
      }));
      return { list, total: list.length < PAGE_SIZE ? PAGE_SIZE * (page - 1) + list.length : PAGE_SIZE * page + 1 };
    }
    const d = await musicu({
      t: {
        module: 'playlist.PlayListCategoryServer',
        method: 'get_category_content',
        param: { titleid: Number(tag), caller: '0', category_id: Number(tag), size: PAGE_SIZE, page: page - 1, use_page: 1 },
      },
    });
    const c = d.t?.data?.content ?? {};
    return {
      total: Number(c.total_cnt ?? 0),
      list: (c.v_item ?? []).map((i: any) => ({
        id: String(i.basic.tid),
        name: String(i.basic.title),
        picUrl: https(i.basic.cover?.default_url ?? i.basic.cover?.medium_url),
        playCount: i.basic.play_cnt ?? null,
        trackCount: i.basic.song_cnt ?? null,
        author: i.basic.creator?.nick ?? null,
      })),
    };
  },
};

// ---------------- service with cache ----------------

const TTL = {
  charts: 6 * 3600_000,
  tags: 24 * 3600_000,
  playlists: 30 * 60_000,
  detail: 30 * 60_000,
};

export class DiscoverService {
  private cache = new Map<string, { at: number; ttl: number; value: Promise<unknown> }>();

  private cached<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < hit.ttl) return hit.value as Promise<T>;
    const value = fn().catch((e) => {
      this.cache.delete(key); // never cache failures
      throw e;
    });
    this.cache.set(key, { at: Date.now(), ttl, value });
    if (this.cache.size > 300) {
      const oldest = [...this.cache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) this.cache.delete(oldest[0]);
    }
    return value;
  }

  charts(p: DiscoverPlatform): Promise<ChartInfo[]> {
    return this.cached(`charts:${p}`, TTL.charts, () => (p === 'wy' ? wy.charts() : tx.charts()));
  }

  /** Chart tracks: NetEase charts are playlists; QQ charts have their own endpoint. */
  chart(p: DiscoverPlatform, id: string): Promise<PlaylistDetail> {
    return this.cached(`chart:${p}:${id}`, TTL.detail, async () =>
      p === 'wy' ? { ...(await wy.playlistDetail(id)), author: null } : tx.chartDetail(id)
    );
  }

  tags(p: DiscoverPlatform): Promise<PlaylistTag[]> {
    return this.cached(`tags:${p}`, TTL.tags, () => (p === 'wy' ? wy.tags() : tx.tags()));
  }

  playlists(p: DiscoverPlatform, tag: string, page: number): Promise<{ list: PlaylistInfo[]; total: number }> {
    const pg = Math.max(1, Math.min(50, Math.floor(page) || 1));
    return this.cached(`pl:${p}:${tag}:${pg}`, TTL.playlists, () => (p === 'wy' ? wy.playlists(tag, pg) : tx.playlists(tag, pg)));
  }

  playlist(p: DiscoverPlatform, id: string): Promise<PlaylistDetail> {
    return this.cached(`pld:${p}:${id}`, TTL.detail, () => (p === 'wy' ? wy.playlistDetail(id) : tx.playlistDetail(id)));
  }
}
