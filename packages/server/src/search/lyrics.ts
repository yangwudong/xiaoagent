/**
 * Lyrics for 本机播放 (ADR-014): local `.lrc` next to the file / in `LRC/`, NetEase & QQ lyric APIs
 * by song id, and a title+artist search fallback for everything else. Returns LRC text; parsing
 * and highlighting happen in the browser. Endpoints follow lx-music-desktop's musicSdk/{wy,tx}/lyric.js
 * (Apache-2.0, see NOTICE), using the plain (non-encrypted) web APIs.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { TrackCandidate } from '@xiaoagent/shared';
import { normalizeText, stripBrackets } from '../resolver/matcher.js';
import { searchTx } from './platforms/tx.js';
import { searchWy } from './platforms/wy.js';

export interface LyricResult {
  lrc: string;
  /** translation, same timestamps (NetEase / QQ when available) */
  tlrc: string | null;
  source: 'local' | 'wy' | 'tx';
}

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const TIMEOUT_MS = 8000;
const MAX_LRC_BYTES = 512 * 1024;

/** Has at least a few timed lines (not just `[ti:]` headers or "纯音乐，请欣赏"). */
export function isTimedLrc(text: string | null | undefined): text is string {
  if (!text) return false;
  const timed = text.split(/\r?\n/).filter((l) => /^\s*\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/.test(l) && l.replace(/^(\s*\[[^\]]*\])+/, '').trim());
  return timed.length >= 3;
}

async function getJson(url: string, referer: string): Promise<any> {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Referer: referer }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

async function wyLyric(id: string): Promise<LyricResult | null> {
  const d = await getJson(`https://music.163.com/api/song/lyric?id=${encodeURIComponent(id)}&lv=1&tv=1`, 'https://music.163.com/');
  const lrc = d?.lrc?.lyric;
  if (!isTimedLrc(lrc)) return null;
  const t = d?.tlyric?.lyric;
  return { lrc, tlrc: isTimedLrc(t) ? t : null, source: 'wy' };
}

async function txLyric(songmid: string): Promise<LyricResult | null> {
  const q = new URLSearchParams({ songmid, g_tk: '5381', loginUin: '0', hostUin: '0', format: 'json', inCharset: 'utf8', outCharset: 'utf-8', platform: 'yqq', nobase64: '1' });
  const d = await getJson(`https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?${q}`, 'https://y.qq.com/portal/player.html');
  const decode = (s: unknown) => (typeof s === 'string' ? s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&') : '');
  const lrc = decode(d?.lyric);
  if (!isTimedLrc(lrc)) return null;
  const t = decode(d?.trans);
  return { lrc, tlrc: isTimedLrc(t) ? t : null, source: 'tx' };
}

async function readLrc(p: string): Promise<string | null> {
  try {
    const st = await fs.stat(p);
    if (!st.isFile() || st.size > MAX_LRC_BYTES) return null;
    let s = await fs.readFile(p, 'utf8');
    if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
    return isTimedLrc(s) ? s : null;
  } catch {
    return null;
  }
}

const sameSong = (a: TrackCandidate, b: TrackCandidate) => {
  const t = (x: TrackCandidate) => normalizeText(stripBrackets(x.title)).replace(/\s+/g, '');
  const ar = (x: TrackCandidate) => normalizeText(x.artist.split(/[、,\/&]/)[0] ?? '').replace(/\s+/g, '');
  if (t(a) !== t(b)) return false;
  const aa = ar(a);
  const bb = ar(b);
  if (!aa || !bb || aa.includes(bb) || bb.includes(aa)) {
    // durations within 8 s when both are known
    return !(a.durationSec && b.durationSec && Math.abs(a.durationSec - b.durationSec) > 8);
  }
  return false;
};

export class LyricsService {
  private cache = new Map<string, { at: number; value: LyricResult | null }>();

  constructor(
    /** absolute path of a local music file (platform `local`), or null */
    private readonly localPath: (track: TrackCandidate) => string | null
  ) {}

  async get(track: TrackCandidate): Promise<LyricResult | null> {
    const key = `${track.platform}:${track.id}:${track.title}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < (hit.value ? 24 * 3600_000 : 3600_000)) return hit.value;
    const value = await this.lookup(track).catch(() => null);
    this.cache.set(key, { at: Date.now(), value });
    if (this.cache.size > 2000) this.cache.delete(this.cache.keys().next().value!);
    return value;
  }

  private async lookup(track: TrackCandidate): Promise<LyricResult | null> {
    // 有声 / 播客: no lyrics
    if (track.platform === 'audio' || track.platform === 'podcast') return null;

    if (track.platform === 'local') {
      const file = this.localPath(track);
      if (file) {
        const dir = path.dirname(file);
        const base = path.basename(file).replace(/\.[^.]+$/, '');
        // next to the song, then the music root's LRC/ folder (and one level up for Car/…)
        for (const p of [path.join(dir, `${base}.lrc`), path.join(dir, 'LRC', `${base}.lrc`), path.join(dir, '..', 'LRC', `${base}.lrc`)]) {
          const lrc = await readLrc(p);
          if (lrc) return { lrc, tlrc: null, source: 'local' };
        }
      }
    }

    const meta = track.rawMeta as { songmid?: unknown; id?: unknown };
    if (track.platform === 'wy') {
      const r = await wyLyric(String(meta.songmid ?? track.id)).catch(() => null);
      if (r) return r;
    }
    if (track.platform === 'tx') {
      const r = await txLyric(String(meta.songmid ?? track.id)).catch(() => null);
      if (r) return r;
    }

    // Anything else (local without .lrc, other platforms): find the same song on NetEase, then QQ.
    const q = `${track.artist.split(/[、,\/&]/)[0] ?? ''} ${stripBrackets(track.title)}`.trim();
    if (!q) return null;
    for (const [search, fetchLyric] of [
      [searchWy, (t: TrackCandidate) => wyLyric(String((t.rawMeta as { songmid?: unknown }).songmid ?? t.id))],
      [searchTx, (t: TrackCandidate) => txLyric(String((t.rawMeta as { songmid?: unknown }).songmid ?? t.id))],
    ] as const) {
      if (track.platform === 'wy' && search === searchWy) continue;
      if (track.platform === 'tx' && search === searchTx) continue;
      const hits = await search(q, 6, AbortSignal.timeout(TIMEOUT_MS)).catch(() => [] as TrackCandidate[]);
      const match = hits.find((h) => sameSong(track, h));
      if (match) {
        const r = await fetchLyric(match).catch(() => null);
        if (r) return r;
      }
    }
    return null;
  }
}
