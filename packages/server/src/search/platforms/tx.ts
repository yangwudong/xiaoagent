/**
 * QQ Music (tx) metadata search adapter.
 * Adapted from lx-music-desktop (https://github.com/lyswhut/lx-music-desktop)
 * under Apache License 2.0 (see NOTICE). Modified for Node.js ESM/TypeScript.
 */
import crypto from 'node:crypto';
import type { TrackCandidate } from '@xiaoagent/shared';
import { extractQualities, formatPlayTime, formatSize } from '../utils.js';

const PART_1_INDEXES = [23, 14, 6, 36, 16, 40, 7, 19];
const PART_2_INDEXES = [16, 1, 32, 12, 19, 27, 8, 5];
const SCRAMBLE_VALUES = [
  89, 39, 179, 150, 218, 82, 58, 252, 177, 52, 186, 123, 120, 64, 242, 133, 143, 161, 121, 179,
];

function zzcSign(text: string): string {
  const hash = crypto.createHash('sha1').update(text).digest('hex');
  const part1 = PART_1_INDEXES.map((idx) => hash[idx]).join('');
  const part2 = PART_2_INDEXES.map((idx) => hash[idx]).join('');
  const part3 = Buffer.from(
    SCRAMBLE_VALUES.map((val, i) => val ^ Number.parseInt(hash.slice(i * 2, i * 2 + 2), 16))
  );
  const b64 = part3.toString('base64').replace(/[\\/+=]/g, '');
  return `zzc${part1}${b64}${part2}`.toLowerCase();
}

function makeSearchId(): string {
  return (
    crypto.randomBytes(16).toString('hex').toUpperCase() +
    String(Math.floor(Math.random() * 100000)).padStart(5, '0')
  );
}

export async function searchTx(
  query: string,
  limit = 15,
  signal?: AbortSignal
): Promise<TrackCandidate[]> {
  const payload = {
    comm: {
      _channelid: '0',
      _os_version: '6.2.9200-2',
      ct: '19',
      cv: '2151',
      guid: '1F70E520B2EAA7D25E11760783C53CA9',
      patch: '118',
      tmeAppID: 'qqmusic',
      tmeLoginType: 0,
      uin: '0',
    },
    'music.search.SearchCgiService': {
      module: 'music.search.SearchCgiService',
      method: 'DoSearchForQQMusicDesktop',
      param: {
        grp: 1,
        num_per_page: limit,
        page_num: 1,
        query,
        remoteplace: 'txt.newclient.top',
        search_type: 0,
        searchid: makeSearchId(),
      },
    },
  };

  const bodyStr = JSON.stringify(payload);
  const sign = zzcSign(bodyStr);
  const res = await fetch(`https://u.y.qq.com/cgi-bin/musics.fcg?sign=${sign}`, {
    method: 'POST',
    headers: {
      'User-Agent': 'QQMusic 14090508(android 12)',
      'Content-Type': 'application/json',
    },
    body: bodyStr,
    signal,
  });
  if (!res.ok) return [];
  const data = (await res.json()) as {
    code?: number;
    'music.search.SearchCgiService'?: {
      code?: number;
      data?: { body?: { song?: { list?: Array<Record<string, unknown>> } } };
    };
  };
  const list = data?.['music.search.SearchCgiService']?.data?.body?.song?.list ?? [];
  const out: TrackCandidate[] = [];

  for (const item of list) {
    const t = mapTxSong(item);
    if (t) out.push(t);
  }

  return out;
}

/** One QQ Music song object (search / toplist / playlist) → TrackCandidate. */
export function mapTxSong(item: Record<string, unknown>): TrackCandidate | null {
    const file = item.file as Record<string, unknown> | undefined;
    if (!file?.media_mid) return null;

    const types: Array<{ type: string; size: string }> = [];
    const _types: Record<string, { size: string }> = {};
    if (Number(file.size_128mp3) > 0) {
      const size = formatSize(Number(file.size_128mp3));
      types.push({ type: '128k', size });
      _types['128k'] = { size };
    }
    if (Number(file.size_320mp3) > 0) {
      const size = formatSize(Number(file.size_320mp3));
      types.push({ type: '320k', size });
      _types['320k'] = { size };
    }
    if (Number(file.size_flac) > 0) {
      const size = formatSize(Number(file.size_flac));
      types.push({ type: 'flac', size });
      _types.flac = { size };
    }
    if (Number(file.size_hires) > 0) {
      const size = formatSize(Number(file.size_hires));
      types.push({ type: 'flac24bit', size });
      _types.flac24bit = { size };
    }

    const singers = Array.isArray(item.singer)
      ? (item.singer as Array<{ name?: string; mid?: string }>)
      : [];
    const artist = singers.map((s) => s.name ?? '').filter(Boolean).join('、');
    const albumObj = item.album as { name?: string; mid?: string } | undefined;
    const albumMid = albumObj?.mid ?? '';
    const albumName = albumObj?.name ?? '';
    const durationSec = typeof item.interval === 'number' && item.interval > 0 ? item.interval : undefined;
    const picUrl = albumMid
      ? `https://y.gtimg.cn/music/photo_new/T002R500x500M000${albumMid}.jpg`
      : '';
    const songmid = String(item.mid ?? '');
    const title = String(item.title ?? item.name ?? '');

    const rawMeta = {
      singer: artist,
      name: title,
      albumName,
      albumId: albumMid,
      source: 'tx',
      interval: durationSec ? formatPlayTime(durationSec) : '00:00',
      songId: item.id,
      albumMid,
      strMediaMid: String(file.media_mid),
      songmid,
      img: picUrl,
      types,
      _types,
      typeUrl: {},
    };

    return {
      id: songmid,
      platform: 'tx',
      title,
      artist,
      album: albumName || undefined,
      durationSec,
      picUrl: picUrl || undefined,
      qualities: extractQualities(types),
      rawMeta,
    };
}
