/**
 * Migu (mg) metadata search adapter.
 * Adapted from lx-music-desktop (https://github.com/lyswhut/lx-music-desktop)
 * under Apache License 2.0 (see NOTICE). Modified for Node.js ESM/TypeScript.
 */
import crypto from 'node:crypto';
import type { TrackCandidate } from '@xiaomusic-listen/shared';
import { extractQualities, formatPlayTime, formatSize } from '../utils.js';

function createMgSignature(time: string, query: string): { sign: string; deviceId: string } {
  const deviceId = '963B7AA0D21511ED807EE5846EC87D20';
  const signatureMd5 = '6cdc72a439cef99a3418d2a78aa28c73';
  const sign = crypto
    .createHash('md5')
    .update(`${query}${signatureMd5}yyapp2d16148780a1dcc7408e06336b98cfd50${deviceId}${time}`)
    .digest('hex');
  return { sign, deviceId };
}

export async function searchMg(
  query: string,
  limit = 15,
  signal?: AbortSignal
): Promise<TrackCandidate[]> {
  const time = String(Date.now());
  const { sign, deviceId } = createMgSignature(time, query);
  const url = `https://jadeite.migu.cn/music_search/v3/search/searchAll?isCorrect=0&isCopyright=1&searchSwitch=%7B%22song%22%3A1%2C%22album%22%3A0%2C%22singer%22%3A0%2C%22tagSong%22%3A1%2C%22mvSong%22%3A0%2C%22bestShow%22%3A1%2C%22songlist%22%3A0%2C%22lyricSong%22%3A0%7D&pageSize=${limit}&text=${encodeURIComponent(query)}&pageNo=1&sort=0&sid=USS`;

  const res = await fetch(url, {
    headers: {
      uiVersion: 'A_music_3.6.1',
      deviceId,
      timestamp: time,
      sign,
      channel: '0146921',
      'User-Agent':
        'Mozilla/5.0 (Linux; U; Android 11.0.0; zh-cn; MI 11 Build/OPR1.170623.032) AppleWebKit/534.30 (KHTML, like Gecko) Version/4.0 Mobile Safari/534.30',
    },
    signal,
  });
  if (!res.ok) return [];
  const json = (await res.json()) as {
    code?: string;
    songResultData?: { resultList?: Array<Array<Record<string, unknown>>> };
  };
  if (json.code !== '000000') return [];

  const resultList = json.songResultData?.resultList ?? [];
  const seen = new Set<string>();
  const out: TrackCandidate[] = [];

  for (const group of resultList) {
    if (!Array.isArray(group)) continue;
    for (const data of group) {
      const songId = String(data.songId ?? '');
      const copyrightId = String(data.copyrightId ?? '');
      if (!songId || !copyrightId || seen.has(copyrightId)) continue;
      seen.add(copyrightId);

      const types: Array<{ type: string; size: string }> = [];
      const _types: Record<string, { size: string }> = {};
      const formats = Array.isArray(data.audioFormats)
        ? (data.audioFormats as Array<{ formatType?: string; asize?: number; isize?: number }>)
        : [];
      for (const f of formats) {
        const size = formatSize(f.asize ?? f.isize);
        if (f.formatType === 'PQ') {
          types.push({ type: '128k', size });
          _types['128k'] = { size };
        } else if (f.formatType === 'HQ') {
          types.push({ type: '320k', size });
          _types['320k'] = { size };
        } else if (f.formatType === 'SQ') {
          types.push({ type: 'flac', size });
          _types.flac = { size };
        } else if (f.formatType === 'ZQ24') {
          types.push({ type: 'flac24bit', size });
          _types.flac24bit = { size };
        }
      }

      const singers = Array.isArray(data.singerList)
        ? (data.singerList as Array<{ name?: string }>).map((s) => s.name ?? '').filter(Boolean).join('、')
        : '';
      const durationSec = typeof data.duration === 'number' && data.duration > 0 ? data.duration : undefined;
      let img = String(data.img3 || data.img2 || data.img1 || '');
      if (img && !/^https?:/.test(img)) img = `http://d.musicapp.migu.cn${img}`;

      const rawMeta = {
        singer: singers,
        name: String(data.name ?? ''),
        albumName: String(data.album ?? ''),
        albumId: String(data.albumId ?? ''),
        songmid: songId,
        copyrightId,
        source: 'mg',
        interval: durationSec ? formatPlayTime(durationSec) : '00:00',
        img,
        lrcUrl: data.lrcUrl,
        mrcUrl: data.mrcurl,
        trcUrl: data.trcUrl,
        types,
        _types,
        typeUrl: {},
      };

      out.push({
        id: copyrightId,
        platform: 'mg',
        title: String(data.name ?? ''),
        artist: singers,
        album: String(data.album ?? '') || undefined,
        durationSec,
        picUrl: img || undefined,
        qualities: extractQualities(types),
        rawMeta,
      });
    }
  }

  return out;
}
