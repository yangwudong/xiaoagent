/**
 * Kuwo (kw) metadata search adapter.
 * Adapted from lx-music-desktop (https://github.com/lyswhut/lx-music-desktop)
 * under Apache License 2.0 (see NOTICE). Modified for Node.js ESM/TypeScript.
 */
import type { TrackCandidate } from '@xiaoagent/shared';
import { decodeHtmlEntities, extractQualities, formatPlayTime } from '../utils.js';

const MINFO_RX = /level:(\w+),bitrate:(\d+),format:(\w+),size:([\w.]+)/;

/** `web_albumpic_short` looks like "120/s4s62/73/3496301654.jpg"; swap the size prefix for 500px. */
function kwAlbumCover(short?: string): string {
  if (!short) return '';
  const rel = short.replace(/^\d+\//, '');
  return rel ? `https://img4.kuwo.cn/star/albumcover/500/${rel}` : '';
}

export async function searchKw(
  query: string,
  limit = 15,
  signal?: AbortSignal
): Promise<TrackCandidate[]> {
  const url = `http://search.kuwo.cn/r.s?client=kt&all=${encodeURIComponent(query)}&pn=0&rn=${limit}&uid=794762570&ver=kwplayer_ar_9.2.2.1&vipver=1&show_copyright_off=1&newver=1&ft=music&cluster=0&strategy=2012&encoding=utf8&rformat=json&vermerge=1&mobi=1&issubtitle=1`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal,
  });
  if (!res.ok) return [];
  const text = await res.text();
  // Kuwo occasionally returns single-quoted pseudo-JSON
  let json: { abslist?: Array<Record<string, string>> };
  try {
    json = JSON.parse(text);
  } catch {
    json = JSON.parse(text.replace(/'/g, '"'));
  }
  const abslist = json.abslist ?? [];
  const out: TrackCandidate[] = [];

  for (const info of abslist) {
    const rid = info.MUSICRID?.replace('MUSIC_', '');
    if (!rid || !info.N_MINFO) continue;

    const types: Array<{ type: string; size: string }> = [];
    const _types: Record<string, { size: string }> = {};

    for (const seg of info.N_MINFO.split(';')) {
      const m = MINFO_RX.exec(seg);
      if (!m) continue;
      const size = m[4].toUpperCase();
      if (m[2] === '4000') {
        types.push({ type: 'flac24bit', size });
        _types.flac24bit = { size };
      } else if (m[2] === '2000') {
        types.push({ type: 'flac', size });
        _types.flac = { size };
      } else if (m[2] === '320') {
        types.push({ type: '320k', size });
        _types['320k'] = { size };
      } else if (m[2] === '128') {
        types.push({ type: '128k', size });
        _types['128k'] = { size };
      }
    }
    types.reverse();

    const durationSec = Number.parseInt(info.DURATION ?? '0', 10) || undefined;
    const title = decodeHtmlEntities(info.SONGNAME ?? '');
    const artist = decodeHtmlEntities((info.ARTIST ?? '').replace(/&/g, '、'));
    const album = decodeHtmlEntities(info.ALBUM ?? '');
    const interval = durationSec ? formatPlayTime(durationSec) : '00:00';
    const picUrl = kwAlbumCover(info.web_albumpic_short);

    const rawMeta = {
      name: title,
      singer: artist,
      source: 'kw',
      songmid: rid,
      albumId: decodeHtmlEntities(info.ALBUMID ?? ''),
      interval,
      albumName: album,
      img: picUrl,
      types,
      _types,
      typeUrl: {},
    };

    out.push({
      id: rid,
      platform: 'kw',
      title,
      artist,
      album: album || undefined,
      durationSec,
      picUrl: picUrl || undefined,
      qualities: extractQualities(types),
      rawMeta,
    });
  }

  return out;
}
