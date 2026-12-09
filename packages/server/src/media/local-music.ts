/**
 * Local music as a search/playback source (ADR-009 M2): platform `local`.
 *
 * File names on the NAS are curated as 「歌手 - 歌名」 and are more reliable than tags
 * (e.g. `Car/周杰伦 - 晴天.mp3` is tagged "Sunny Day / 周杰倫"), so the file name wins when it has
 * that shape. Duplicates (root vs `Car/`) collapse to one track by (core title, primary artist),
 * keeping the higher-bitrate / larger file.
 */
import type { TrackCandidate } from '@xiaoagent/shared';
import { normalizeText, stripBrackets, trackIdentityKey } from '../resolver/matcher.js';
import type { MediaFileRow, MediaLibrary } from './library.js';

interface LocalTrack {
  fileId: string;
  title: string;
  artist: string;
  album: string | null;
  durationSec: number | null;
  bitrate: number | null;
  size: number;
  titleNorm: string;
  coreNorm: string;
  artistNorm: string;
}

export function parseSongFileName(fileName: string): { title: string; artist: string | null } {
  const base = fileName.replace(/\.[A-Za-z0-9]{2,4}$/, '').trim();
  const m = /^(.+?)\s+[-–—]\s+(.+)$/.exec(base);
  if (m) return { artist: m[1].trim(), title: m[2].trim() };
  return { title: base.replace(/^\d{1,3}[.\s_-]+/, '').trim(), artist: null };
}

function toLocal(f: MediaFileRow): LocalTrack {
  const fromName = parseSongFileName(f.fileName);
  const title = fromName.artist ? fromName.title : f.title || fromName.title;
  const artist = fromName.artist ?? f.artist ?? '';
  return {
    fileId: f.id,
    title,
    artist,
    album: f.album,
    durationSec: f.durationSec,
    bitrate: f.bitrate,
    size: f.size,
    titleNorm: normalizeText(title),
    coreNorm: normalizeText(stripBrackets(title)),
    artistNorm: normalizeText(artist),
  };
}

export class LocalMusicIndex {
  private tracks: LocalTrack[] = [];
  private byFileId = new Map<string, LocalTrack>();

  constructor(private readonly media: MediaLibrary) {
    this.rebuild();
    media.onScanned((_root, kind) => {
      if (kind === 'music') this.rebuild();
    });
  }

  rebuild(): void {
    const best = new Map<string, LocalTrack>();
    const all: LocalTrack[] = [];
    for (const f of this.media.listFiles('music')) {
      const t = toLocal(f);
      all.push(t);
      const key = trackIdentityKey(t) ?? `file:${t.fileId}`;
      const cur = best.get(key);
      if (!cur || (t.bitrate ?? 0) > (cur.bitrate ?? 0) || ((t.bitrate ?? 0) === (cur.bitrate ?? 0) && t.size > cur.size)) {
        best.set(key, t);
      }
    }
    this.tracks = [...best.values()];
    // Every file id stays resolvable (old queues / playlists may point at a duplicate).
    this.byFileId = new Map(all.map((t) => [t.fileId, t]));
  }

  get size(): number {
    return this.tracks.length;
  }

  toCandidate(t: LocalTrack): TrackCandidate {
    return {
      id: t.fileId,
      platform: 'local',
      title: t.title,
      artist: t.artist,
      album: t.album ?? undefined,
      durationSec: t.durationSec ? Math.round(t.durationSec) : undefined,
      qualities: [(t.bitrate ?? 0) >= 256_000 ? '320k' : '128k'],
      rawMeta: { fileId: t.fileId },
    };
  }

  /** Candidates for the matcher: title/artist overlap with the query (scoring happens upstream). */
  search(query: string, mode: 'song' | 'artist' = 'song', limit = 10): TrackCandidate[] {
    const q = normalizeText(query);
    if (!q) return [];
    const qCompact = q.replace(/\s+/g, '');
    const hits: Array<{ t: LocalTrack; s: number }> = [];
    for (const t of this.tracks) {
      const a = t.artistNorm.replace(/\s+/g, '');
      const c = t.coreNorm.replace(/\s+/g, '');
      let s = 0;
      if (mode === 'artist') {
        if (a && (a === qCompact || a.includes(qCompact) || (qCompact.includes(a) && a.length >= 2))) s = 2;
      } else {
        if (c && qCompact.includes(c) && c.length >= 2) s += 2;
        else if (c && c.includes(qCompact) && qCompact.length >= 2) s += 1;
        if (a && a.length >= 2 && qCompact.includes(a)) s += 1;
        if (!s && a && a === qCompact) s = 1; // query is just the artist
      }
      if (s) hits.push({ t, s });
    }
    hits.sort((x, y) => y.s - x.s);
    return hits.slice(0, mode === 'artist' ? Math.max(limit, 30) : limit).map((h) => this.toCandidate(h.t));
  }

  /** Absolute path of a local track (any duplicate file id), or null. */
  resolvePath(fileId: string): string | null {
    if (!this.byFileId.has(fileId)) return null;
    return this.media.getFile(fileId)?.absPath ?? null;
  }
}
