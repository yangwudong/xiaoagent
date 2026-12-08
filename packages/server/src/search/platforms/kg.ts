/**
 * Kugou (kg) metadata search adapter.
 * Adapted from lx-music-desktop (https://github.com/lyswhut/lx-music-desktop)
 * under Apache License 2.0 (see NOTICE). Modified for Node.js ESM/TypeScript.
 */
import type { TrackCandidate } from '@xiaoagent/shared';
import { decodeHtmlEntities, extractQualities, formatPlayTime, formatSize } from '../utils.js';

export async function searchKg(
  query: string,
  limit = 15,
  signal?: AbortSignal
): Promise<TrackCandidate[]> {
  const url = `http://songsearch.kugou.com/song_search_v2?platform=AndroidFilter&iscorrection=1&keyword=${encodeURIComponent(query)}&hifiquality=0&pagesize=${limit}&PrivilegeFilter=0&page=1`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal,
  });
  if (!res.ok) return [];
  const json = (await res.json()) as {
    error_code?: number;
    data?: { lists?: Array<Record<string, unknown>> };
  };
  if (json.error_code !== 0) return [];
  const lists = json.data?.lists ?? [];
  const seen = new Set<string>();
  const out: TrackCandidate[] = [];

  for (const item of lists) {
    const hash = String(item.FileHash ?? '');
    const audioId = String(item.Audioid ?? '');
    const key = `${audioId}_${hash}`;
    if (!hash || seen.has(key)) continue;
    seen.add(key);

    const types: Array<{ type: string; size: string; hash: string }> = [];
    const _types: Record<string, { size: string; hash: string }> = {};

    if (Number(item.FileSize) > 0 && item.FileHash) {
      const size = formatSize(Number(item.FileSize));
      types.push({ type: '128k', size, hash: String(item.FileHash) });
      _types['128k'] = { size, hash: String(item.FileHash) };
    }
    if (Number(item.HQFileSize) > 0 && item.HQFileHash) {
      const size = formatSize(Number(item.HQFileSize));
      types.push({ type: '320k', size, hash: String(item.HQFileHash) });
      _types['320k'] = { size, hash: String(item.HQFileHash) };
    }
    if (Number(item.SQFileSize) > 0 && item.SQFileHash) {
      const size = formatSize(Number(item.SQFileSize));
      types.push({ type: 'flac', size, hash: String(item.SQFileHash) });
      _types.flac = { size, hash: String(item.SQFileHash) };
    }
    if (Number(item.ResFileSize) > 0 && item.ResFileHash) {
      const size = formatSize(Number(item.ResFileSize));
      types.push({ type: 'flac24bit', size, hash: String(item.ResFileHash) });
      _types.flac24bit = { size, hash: String(item.ResFileHash) };
    }

    const singers = Array.isArray(item.Singers)
      ? (item.Singers as Array<{ name?: string }>).map((s) => s.name ?? '').filter(Boolean).join('、')
      : String(item.SingerName ?? '');
    const suffix = item.Suffix ? ` ${String(item.Suffix)}` : '';
    const title = decodeHtmlEntities(`${String(item.OriSongName ?? item.SongName ?? '')}${suffix}`);
    const artist = decodeHtmlEntities(singers);
    const album = decodeHtmlEntities(String(item.AlbumName ?? ''));
    const durationSec = typeof item.Duration === 'number' && item.Duration > 0 ? item.Duration : undefined;
    const rawImage = String(item.Image || item.AlbumImage || '');
    const picUrl = rawImage ? rawImage.replace('{size}', '400').replace(/^http:/, 'https:') : '';

    const rawMeta = {
      singer: artist,
      name: title,
      albumName: album,
      albumId: String(item.AlbumID ?? ''),
      songmid: audioId || hash,
      albumAudioId: String(item.MixSongID ?? ''),
      source: 'kg',
      interval: durationSec ? formatPlayTime(durationSec) : '00:00',
      img: picUrl,
      hash,
      types,
      _types,
      typeUrl: {},
    };

    out.push({
      id: hash,
      platform: 'kg',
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
