/**
 * NetEase Cloud Music (wy) metadata search adapter.
 * Adapted from lx-music-desktop (https://github.com/lyswhut/lx-music-desktop)
 * under Apache License 2.0 (see NOTICE). Modified for Node.js ESM/TypeScript.
 */
import type { TrackCandidate } from '@xiaoagent/shared';
import { extractQualities, formatPlayTime, formatSize } from '../utils.js';

export async function searchWy(
  query: string,
  limit = 15,
  signal?: AbortSignal
): Promise<TrackCandidate[]> {
  const form = new URLSearchParams({
    s: query,
    type: '1',
    offset: '0',
    limit: String(limit),
    total: 'true',
  });
  const res = await fetch('https://music.163.com/api/cloudsearch/pc', {
    method: 'POST',
    headers: {
      'User-Agent':
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      Referer: 'https://music.163.com/',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
    signal,
  });
  if (!res.ok) return [];
  const data = (await res.json()) as {
    code?: number;
    result?: { songs?: Array<Record<string, unknown>> };
  };
  const songs = data?.result?.songs ?? [];
  const out: TrackCandidate[] = [];

  for (const item of songs) {
    const t = mapWySong(item);
    if (t) out.push(t);
  }

  return out;
}

/** One NetEase song object (search / song detail / playlist tracks) → TrackCandidate. */
export function mapWySong(item: Record<string, unknown>): TrackCandidate | null {
    const id = item.id;
    if (!id) return null;

    const types: Array<{ type: string; size: string }> = [];
    const _types: Record<string, { size: string }> = {};
    const privilege = (item.privilege ?? {}) as { maxbr?: number; maxBrLevel?: string };
    const hr = item.hr as { size?: number } | undefined;
    const sq = item.sq as { size?: number } | undefined;
    const h = item.h as { size?: number } | undefined;
    const l = item.l as { size?: number } | undefined;

    if (privilege.maxBrLevel === 'hires' || hr?.size) {
      const size = formatSize(hr?.size);
      types.push({ type: 'flac24bit', size });
      _types.flac24bit = { size };
    }
    if ((privilege.maxbr ?? 0) >= 999000 || sq?.size) {
      const size = formatSize(sq?.size);
      types.push({ type: 'flac', size });
      _types.flac = { size };
    }
    if ((privilege.maxbr ?? 0) >= 320000 || h?.size) {
      const size = formatSize(h?.size);
      types.push({ type: '320k', size });
      _types['320k'] = { size };
    }
    {
      const size = formatSize(l?.size);
      types.push({ type: '128k', size });
      _types['128k'] = { size };
    }
    types.reverse();

    const artists = Array.isArray(item.ar) ? (item.ar as Array<{ name?: string }>) : [];
    const artist = artists.map((a) => a.name ?? '').filter(Boolean).join('、');
    const al = (item.al ?? {}) as { id?: number; name?: string; picUrl?: string };
    const durationSec = typeof item.dt === 'number' && item.dt > 0 ? Math.round(item.dt / 1000) : undefined;
    const title = String(item.name ?? '');

    const rawMeta = {
      singer: artist,
      name: title,
      albumName: al.name ?? '',
      albumId: al.id ?? '',
      source: 'wy',
      interval: durationSec ? formatPlayTime(durationSec) : '00:00',
      songmid: id,
      img: al.picUrl ?? '',
      types,
      _types,
      typeUrl: {},
    };

    return {
      id: String(id),
      platform: 'wy',
      title,
      artist,
      album: al.name || undefined,
      durationSec,
      picUrl: al.picUrl || undefined,
      qualities: extractQualities(types),
      rawMeta,
    };
}
