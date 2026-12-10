/**
 * 有声 library (ADR-010): albums built from the `audio` media roots (one album per directory that
 * directly holds audio files) plus subscribed podcasts, per-album progress, and voice lookup.
 */
import crypto from 'node:crypto';
import type { AppSettings, AudioAlbum, AudioCategory, AudioEpisode, AudioProgress, QueueItem, TrackCandidate } from '@xiaoagent/shared';
import type { AppDatabase } from '../db/index.js';
import {
  CATEGORY_LABELS,
  cleanAlbumTitle,
  episodeTitle,
  inferCategory,
  inferKind,
  isBackupDir,
  naturalCompare,
  orderEpisodes,
  parseNumber,
  splitEpisodeSuffix,
  voiceKey,
  type AlbumKind,
} from './episodes.js';
import type { MediaLibrary } from './library.js';
import type { PodcastService } from './podcasts.js';

export interface Episode extends AudioEpisode {
  /** local: media file id; podcast: enclosure URL */
  fileId?: string;
  url?: string;
}

interface AlbumRec {
  id: string;
  source: 'local' | 'podcast';
  rootId: string | null;
  dir: string | null;
  title: string;
  author: string | null;
  reader: string | null;
  category: AudioCategory;
  kind: AlbumKind;
  hidden: boolean;
  picPath: string | null;
  picUrl: string | null;
  episodes: Episode[];
  totalSec: number;
  /** precomputed voice keys */
  titleKey: string;
  authorKeys: string[];
}

export interface VoiceAudioMatch {
  album: AlbumRec;
  episodeNum: number | null;
}

const CATEGORY_WORDS: Array<[string, AudioCategory]> = [
  ['评书', 'pingshu'],
  ['相声', 'xiangsheng'],
  ['单口相声', 'xiangsheng'],
  ['对口相声', 'xiangsheng'],
  ['有声书', 'novel'],
  ['有声小说', 'novel'],
  ['小说', 'novel'],
  ['播客', 'podcast'],
  ['节目', 'show'],
];

const QUEUE_BEFORE = 10;
const QUEUE_AFTER = 150;
const RESUME_REWIND_MS = 3000;

const albumIdFor = (rootId: string, dir: string) => 'al_' + crypto.createHash('sha256').update(`${rootId}\0${dir}`).digest('base64url').slice(0, 16);

export class AudioLibrary {
  private albums = new Map<string, AlbumRec>();

  constructor(
    private readonly db: AppDatabase,
    private readonly media: MediaLibrary,
    private readonly podcasts: PodcastService,
    private readonly log: (m: string) => void = () => {}
  ) {
    this.rebuild();
    media.onScanned((_r, kind) => {
      if (kind === 'audio') this.rebuild();
    });
    podcasts.onChange(() => this.rebuildPodcasts());
  }

  // ---- building ----

  rebuild(): void {
    this.rebuildLocal();
    this.rebuildPodcasts();
  }

  private rebuildLocal(): void {
    const overrides = new Map(
      (this.db.db.prepare("SELECT id, user_category, user_kind, user_hidden FROM audio_albums WHERE source = 'local'").all() as Array<{
        id: string;
        user_category: string | null;
        user_kind: string | null;
        user_hidden: number | null;
      }>).map((r) => [r.id, r])
    );
    const groups = new Map<string, { rootId: string; dir: string; files: ReturnType<MediaLibrary['listFiles']> }>();
    for (const f of this.media.listFiles('audio')) {
      if (!f.dir) continue; // loose files at the root are not an album
      const key = `${f.rootId}\0${f.dir}`;
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { rootId: f.rootId, dir: f.dir, files: [] }));
      g.files.push(f);
    }
    for (const [id, a] of this.albums) if (a.source === 'local') this.albums.delete(id);

    const upsert = this.db.db.prepare(
      `INSERT INTO audio_albums (id, source, root_id, dir, title, author, reader, category, kind, hidden, episode_count, total_sec, pic_path, updated_at)
       VALUES (@id, 'local', @root, @dir, @title, @author, @reader, @category, @kind, @hidden, @n, @sec, @pic, @now)
       ON CONFLICT(id) DO UPDATE SET title = excluded.title, author = excluded.author, reader = excluded.reader,
         category = excluded.category, kind = excluded.kind, hidden = excluded.hidden, episode_count = excluded.episode_count,
         total_sec = excluded.total_sec, pic_path = excluded.pic_path, updated_at = excluded.updated_at`
    );
    const seen = new Set<string>();
    const tx = this.db.db.transaction(() => {
      for (const g of groups.values()) {
        const id = albumIdFor(g.rootId, g.dir);
        seen.add(id);
        const parts = g.dir.split('/');
        const dirName = parts[parts.length - 1];
        const { title, reader } = cleanAlbumTitle(dirName);
        const author = parts.length >= 2 ? parts[0].replace(/_/g, '、') : null;
        const ov = overrides.get(id);
        const autoKind = inferKind(g.files.map((f) => f.fileName));
        const category = (ov?.user_category as AudioCategory | null) ?? inferCategory(g.dir);
        const kind = (ov?.user_kind as AlbumKind | null) ?? autoKind;
        const hidden = ov?.user_hidden !== null && ov?.user_hidden !== undefined ? Boolean(ov.user_hidden) : isBackupDir(dirName);
        const ordered = orderEpisodes(g.files, kind);
        const episodes: Episode[] = ordered.map((f, i) => ({
          id: f.id,
          index: i,
          num: f.num,
          title: episodeTitle(f.fileName, f.num, category),
          durationSec: f.durationSec,
          fileId: f.id,
        }));
        const totalSec = episodes.reduce((s, e) => s + (e.durationSec ?? 0), 0);
        const pic = this.media.listImages(g.rootId, g.dir).sort((a, b) => (/(?:album|cover|folder)\./i.test(a) ? -1 : 0) - (/(?:album|cover|folder)\./i.test(b) ? -1 : 0))[0] ?? null;
        const rec: AlbumRec = {
          id,
          source: 'local',
          rootId: g.rootId,
          dir: g.dir,
          title,
          author,
          reader,
          category,
          kind,
          hidden,
          picPath: pic,
          picUrl: null,
          episodes,
          totalSec,
          titleKey: voiceKey(title),
          authorKeys: [author, reader, ...(author ? author.split('、') : [])].filter((x): x is string => Boolean(x)).map(voiceKey),
        };
        this.albums.set(id, rec);
        upsert.run({ id, root: g.rootId, dir: g.dir, title, author, reader, category, kind, hidden: hidden ? 1 : 0, n: episodes.length, sec: totalSec, pic, now: Date.now() });
      }
      // Drop albums that disappeared from a reachable root (keep everything from offline roots).
      for (const r of this.db.db.prepare("SELECT id, root_id FROM audio_albums WHERE source = 'local'").all() as Array<{ id: string; root_id: string }>) {
        if (!seen.has(r.id) && this.media.isOnline(r.root_id)) this.db.db.prepare('DELETE FROM audio_albums WHERE id = ?').run(r.id);
      }
    });
    tx();
    this.log(`audio: ${groups.size} local albums`);
  }

  private rebuildPodcasts(): void {
    for (const [id, a] of this.albums) if (a.source === 'podcast') this.albums.delete(id);
    for (const p of this.podcasts.list()) {
      const eps = this.podcasts.episodes(p.id);
      const episodes: Episode[] = eps.map((e, i) => ({
        id: e.id,
        index: i,
        num: null,
        title: e.title,
        durationSec: e.durationSec,
        pubTs: e.pubTs,
        url: e.url,
      }));
      this.albums.set(p.id, {
        id: p.id,
        source: 'podcast',
        rootId: null,
        dir: null,
        title: p.title,
        author: p.author,
        reader: null,
        category: 'podcast',
        kind: 'serial',
        hidden: false,
        picPath: null,
        picUrl: p.imageUrl,
        episodes,
        totalSec: episodes.reduce((s, e) => s + (e.durationSec ?? 0), 0),
        titleKey: voiceKey(p.title),
        authorKeys: p.author ? [voiceKey(p.author)] : [],
      });
    }
  }

  // ---- queries ----

  private scopeFor(deviceId: string | null): { write: string; read: string[] } {
    const s = this.db.getSettings() as AppSettings;
    if (s.audioProgressScope === 'device' && deviceId) return { write: deviceId, read: [deviceId, 'home'] };
    return { write: 'home', read: ['home'] };
  }

  getProgress(albumId: string, deviceId: string | null): AudioProgress | null {
    for (const scope of this.scopeFor(deviceId).read) {
      const r = this.db.db.prepare('SELECT * FROM audio_progress WHERE album_id = ? AND scope = ?').get(albumId, scope) as Record<string, unknown> | undefined;
      if (r) {
        const album = this.albums.get(albumId);
        const ep = album?.episodes.find((e) => e.id === r.episode_id) ?? album?.episodes[Number(r.episode_index)];
        return {
          episodeId: String(r.episode_id),
          episodeIndex: ep?.index ?? Number(r.episode_index),
          positionMs: Number(r.position_ms),
          completed: Boolean(r.completed),
          updatedAt: Number(r.updated_at),
          episodeTitle: ep?.title,
        };
      }
    }
    return null;
  }

  saveProgress(albumId: string, deviceId: string | null, episodeIndex: number, positionMs: number, completed = false): void {
    const album = this.albums.get(albumId);
    const ep = album?.episodes[episodeIndex];
    if (!album || !ep) return;
    this.db.db
      .prepare(
        `INSERT INTO audio_progress (album_id, scope, episode_id, episode_index, position_ms, completed, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(album_id, scope) DO UPDATE SET episode_id = excluded.episode_id, episode_index = excluded.episode_index,
           position_ms = excluded.position_ms, completed = excluded.completed, updated_at = excluded.updated_at`
      )
      .run(albumId, this.scopeFor(deviceId).write, ep.id, episodeIndex, Math.max(0, Math.round(positionMs)), completed ? 1 : 0, Date.now());
  }

  resetProgress(albumId: string): void {
    this.db.db.prepare('DELETE FROM audio_progress WHERE album_id = ?').run(albumId);
  }

  private lastListenedAt(albumId: string, deviceId: string | null): number {
    return this.getProgress(albumId, deviceId)?.updatedAt ?? 0;
  }

  toView(a: AlbumRec, deviceId: string | null): AudioAlbum {
    return {
      id: a.id,
      source: a.source,
      title: a.title,
      author: a.author,
      reader: a.reader,
      category: a.category,
      kind: a.kind,
      hidden: a.hidden,
      episodeCount: a.episodes.length,
      totalSec: Math.round(a.totalSec),
      picUrl: a.picUrl ?? (a.picPath ? `/api/audio/albums/${a.id}/cover` : null),
      dir: a.dir,
      progress: this.getProgress(a.id, deviceId),
    };
  }

  list(opts: { deviceId?: string | null; includeHidden?: boolean } = {}): AudioAlbum[] {
    const out = [...this.albums.values()]
      .filter((a) => opts.includeHidden || !a.hidden)
      .map((a) => this.toView(a, opts.deviceId ?? null));
    return out.sort((x, y) => {
      const px = x.progress?.updatedAt ?? 0;
      const py = y.progress?.updatedAt ?? 0;
      if (px !== py) return py - px;
      return naturalCompare(`${x.author ?? ''}/${x.title}`, `${y.author ?? ''}/${y.title}`);
    });
  }

  get(albumId: string): AlbumRec | undefined {
    return this.albums.get(albumId);
  }

  episodes(albumId: string): Episode[] {
    return this.albums.get(albumId)?.episodes ?? [];
  }

  coverPath(albumId: string): string | null {
    const a = this.albums.get(albumId);
    if (!a?.picPath || !a.rootId) return null;
    return this.media.resolvePath(a.rootId, a.picPath);
  }

  setOverrides(albumId: string, patch: { category?: AudioCategory; kind?: AlbumKind; hidden?: boolean }): AudioAlbum | null {
    const a = this.albums.get(albumId);
    if (!a || a.source !== 'local') return null;
    if (patch.category && !(patch.category in CATEGORY_LABELS)) throw new Error('未知分类');
    if (patch.kind && patch.kind !== 'serial' && patch.kind !== 'collection') throw new Error('未知类型');
    this.db.db
      .prepare(
        `UPDATE audio_albums SET user_category = COALESCE(?, user_category), user_kind = COALESCE(?, user_kind),
           user_hidden = COALESCE(?, user_hidden) WHERE id = ?`
      )
      .run(patch.category ?? null, patch.kind ?? null, patch.hidden === undefined ? null : patch.hidden ? 1 : 0, albumId);
    if (patch.category) a.category = patch.category;
    if (patch.hidden !== undefined) a.hidden = patch.hidden;
    if (patch.kind && patch.kind !== a.kind) {
      a.kind = patch.kind;
      const ordered = orderEpisodes(a.episodes.map((e) => ({ ...e, fileName: this.media.getFile(e.fileId ?? '')?.fileName ?? e.title })), a.kind);
      a.episodes = ordered.map((e, i) => ({ id: e.id, index: i, num: e.num, title: e.title, durationSec: e.durationSec, fileId: e.fileId }));
    }
    return this.toView(a, null);
  }

  // ---- playback helpers ----

  /** Queue window around `startIndex` (absolute episode index) + where to start in it. */
  buildQueue(albumId: string, startIndex: number): { items: QueueItem[]; startQueueIndex: number } | null {
    const a = this.albums.get(albumId);
    if (!a || a.episodes.length === 0) return null;
    const idx = Math.max(0, Math.min(startIndex, a.episodes.length - 1));
    const from = Math.max(0, idx - QUEUE_BEFORE);
    const to = Math.min(a.episodes.length, idx + QUEUE_AFTER);
    const cover = a.picUrl ?? (a.picPath ? `/api/audio/albums/${a.id}/cover` : undefined);
    const items = a.episodes.slice(from, to).map((e) => ({
      queueId: `qa_${crypto.randomBytes(6).toString('hex')}`,
      addedAt: Date.now(),
      track: this.episodeTrack(a, e, cover),
    }));
    return { items, startQueueIndex: idx - from };
  }

  /** Episode → queue track (also used by the in-browser player). */
  episodeTrackAt(albumId: string, index: number): TrackCandidate | null {
    const a = this.albums.get(albumId);
    const e = a?.episodes[index];
    if (!a || !e) return null;
    return this.episodeTrack(a, e, a.picUrl ?? (a.picPath ? `/api/audio/albums/${a.id}/cover` : undefined));
  }

  private episodeTrack(a: AlbumRec, e: Episode, cover: string | undefined): TrackCandidate {
    return {
      id: e.id,
      platform: a.source === 'podcast' ? 'podcast' : 'audio',
      title: e.title,
      artist: [a.title, a.reader ?? a.author].filter(Boolean).join(' · '),
      album: a.title,
      durationSec: e.durationSec ? Math.round(e.durationSec) : undefined,
      picUrl: cover,
      qualities: ['128k'],
      rawMeta: { albumId: a.id, episodeIndex: e.index, ...(e.fileId ? { fileId: e.fileId } : {}), ...(e.url ? { url: e.url } : {}) },
    };
  }

  /** Absolute path of a local episode file, or null (podcast / offline root / unknown). */
  episodeFile(fileId: string): { path: string; rootId: string } | null {
    const f = this.media.getFile(fileId);
    return f ? { path: f.absPath, rootId: f.rootId } : null;
  }

  isAlbumReachable(albumId: string): boolean {
    const a = this.albums.get(albumId);
    if (!a) return false;
    return a.source === 'podcast' || (a.rootId !== null && this.media.isOnline(a.rootId));
  }

  /** Where to start an album: explicit episode number, saved progress, or the beginning. */
  startPoint(albumId: string, deviceId: string | null, episodeNum: number | null): { index: number; positionMs: number } {
    const a = this.albums.get(albumId)!;
    if (episodeNum !== null) {
      const byNum = a.episodes.find((e) => e.num === episodeNum);
      return { index: byNum ? byNum.index : Math.min(Math.max(0, episodeNum - 1), a.episodes.length - 1), positionMs: 0 };
    }
    const p = this.getProgress(albumId, deviceId);
    if (!p) return { index: 0, positionMs: 0 };
    if (p.completed) {
      // podcasts: a finished episode → the newest one; serials: finished → start over
      return { index: 0, positionMs: 0 };
    }
    return { index: p.episodeIndex, positionMs: Math.max(0, p.positionMs - RESUME_REWIND_MS) };
  }

  /** Spoken answer for 「这是第几集」. */
  describeEpisode(albumId: string, episodeIndex: number): string {
    const a = this.albums.get(albumId);
    const e = a?.episodes[episodeIndex];
    if (!a || !e) return '没有在播有声内容';
    const unit = a.category === 'pingshu' ? '回' : '集';
    if (a.kind === 'serial' && e.num !== null) return `正在播放${a.title}，第${e.num}${unit}，共${a.episodes.length}${unit}`;
    return `正在播放${a.title}：${e.title}`;
  }

  // ---- voice lookup ----

  /** Most recently listened first; otherwise series order (`鬼吹灯1-1` before `1-4`) or biggest album. */
  private recencyPick(cands: AlbumRec[], deviceId: string | null, preferWord?: string, tie: 'natural' | 'size' = 'size'): AlbumRec | null {
    if (cands.length === 0) return null;
    return [...cands].sort((x, y) => {
      const rx = this.lastListenedAt(x.id, deviceId);
      const ry = this.lastListenedAt(y.id, deviceId);
      if (rx !== ry) return ry - rx;
      if (preferWord) {
        const wx = x.titleKey.includes(preferWord) ? 1 : 0;
        const wy = y.titleKey.includes(preferWord) ? 1 : 0;
        if (wx !== wy) return wy - wx;
      }
      if (x.source !== y.source) return x.source === 'podcast' ? -1 : 1;
      if (tie === 'natural') return naturalCompare(x.dir ?? x.title, y.dir ?? y.title);
      return y.episodes.length - x.episodes.length;
    })[0];
  }

  /**
   * Resolve a spoken request to an album.
   * strict (「播放X」): exact title, author+title, author+category, a bare category word.
   * loose (「继续听X」): also partial titles; empty X = the most recently listened album.
   */
  findForVoice(raw: string, opts: { loose?: boolean; deviceId?: string | null } = {}): VoiceAudioMatch | null {
    const deviceId = opts.deviceId ?? null;
    const visible = [...this.albums.values()].filter((a) => !a.hidden && a.episodes.length > 0);
    const { rest, episode } = splitEpisodeSuffix(raw.normalize('NFKC'));
    let q = voiceKey(rest).replace(/^(?:有声书|有声小说)(?=.)/, '');
    if (!q) {
      if (!opts.loose) return null;
      const a = this.recencyPick(visible.filter((x) => this.lastListenedAt(x.id, deviceId) > 0), deviceId);
      return a ? { album: a, episodeNum: episode } : null;
    }

    // category word alone (+ optional 「的」 prefix like 「郭德纲的相声」)
    const catOf = (s: string): AudioCategory | null => CATEGORY_WORDS.find(([w]) => s === voiceKey(w))?.[1] ?? null;
    const cat = catOf(q);
    if (cat) {
      const a = this.recencyPick(visible.filter((x) => x.category === cat), deviceId);
      return a ? { album: a, episodeNum: null } : null;
    }

    const de = /^(.+?)的(.+)$/.exec(q);
    if (de) {
      const [, who, what] = de;
      const byAuthor = visible.filter((a) => a.authorKeys.some((k) => k === who || k.includes(who)) || a.titleKey.includes(who));
      const whatCat = catOf(what);
      if (whatCat) {
        const a = this.recencyPick(
          byAuthor.filter((x) => x.category === whatCat || (whatCat === 'novel' && x.category !== 'podcast')),
          deviceId,
          voiceKey(what)
        );
        if (a) return { album: a, episodeNum: null };
      }
      const exact = byAuthor.filter((a) => a.titleKey === what);
      const a = this.recencyPick(exact.length ? exact : opts.loose ? byAuthor.filter((x) => x.titleKey.includes(what)) : [], deviceId);
      if (a) return { album: a, episodeNum: episode };
      if (byAuthor.length === 0 && !opts.loose) return null;
    }

    const noDigits = (s: string) => s.replace(/[0-9]+/g, '');
    const exact = visible.filter(
      (a) => a.titleKey === q || `${a.authorKeys[0] ?? ''}${a.titleKey}` === q || (noDigits(a.titleKey) === noDigits(q) && noDigits(q).length >= 3)
    );
    if (exact.length) return { album: this.recencyPick(exact, deviceId, undefined, 'natural')!, episodeNum: episode };
    // the whole title spoken with extra words (「单田芳三侠剑」, 「三侠剑评书」)
    const contained = visible.filter((a) => a.titleKey.length >= 3 && q.includes(a.titleKey));
    if (contained.length) {
      const longest = Math.max(...contained.map((a) => a.titleKey.length));
      return { album: this.recencyPick(contained.filter((a) => a.titleKey.length === longest), deviceId)!, episodeNum: episode };
    }
    // An author spoken alone (「播放郭德纲」「我想听单田芳」): their most recent / biggest album.
    const byAuthor = visible.filter((a) => a.authorKeys.some((k) => k === q));
    if (byAuthor.length) {
      // a series folder (鬼吹灯/鬼吹灯1-1…1-4): start with the first part, not the biggest
      const series = byAuthor.every((a) => a.titleKey.includes(q));
      return { album: this.recencyPick(byAuthor, deviceId, undefined, series ? 'natural' : 'size')!, episodeNum: null };
    }
    // Part of a title: always for 「继续听/我想听」; for 「播放」 only when specific enough (≥4 chars).
    const len = [...q].length;
    if ((opts.loose && len >= 2) || len >= 4) {
      const partial = visible.filter((a) => a.titleKey.includes(q) || noDigits(a.titleKey).includes(noDigits(q)));
      if (partial.length) return { album: this.recencyPick(partial, deviceId, undefined, 'natural')!, episodeNum: episode };
    }
    return null;
  }

  /** The episode number spoken alone (「第三十五集」) for the album already playing. */
  static parseEpisodeOnly(raw: string): number | null {
    const m = /^(?:播放|放|听|跳到|跳转到|切到)?\s*第\s*(\d{1,4}|[零〇一二两三四五六七八九十百千]+)\s*[集回章期讲]$/.exec(raw.trim());
    return m ? parseNumber(m[1]) : null;
  }

  stats(): { albums: number; episodes: number; podcasts: number } {
    let episodes = 0;
    let podcasts = 0;
    for (const a of this.albums.values()) {
      episodes += a.episodes.length;
      if (a.source === 'podcast') podcasts++;
    }
    return { albums: this.albums.size, episodes, podcasts };
  }
}
