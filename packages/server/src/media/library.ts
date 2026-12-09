/**
 * Local media library (ADR-009): read-only roots, incremental scan, SQLite + FTS5 index.
 *
 * - fingerprint = (rel_path, size, mtime): unchanged files are never re-read
 * - "is it audio" is decided by content (music-metadata), not by extension
 * - an unreachable root (NAS2 down, CIFS soft-mount EIO) is skipped WITHOUT deleting its rows
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseFile } from 'music-metadata';
import type { MediaRootConfig } from '../config.js';
import type { AppDatabase } from '../db/index.js';

const SKIP_DIRS = new Set(['@eaDir', '#recycle', '.@__thumb', '#snapshot', '@Recycle', 'lost+found']);
const SKIP_FILES = new Set(['thumbs.db', 'desktop.ini']);
const MIN_DURATION_SEC = 3;
const MIN_SIZE = 4096;
const PROBE_CONCURRENCY = 4;
/** Bump when probe rules change: previously skipped files get re-probed once. */
const PROBE_VERSION = 2;

export interface MediaRootStatus {
  id: string;
  kind: 'music' | 'audio';
  path: string;
  online: boolean;
  fileCount: number;
  skippedCount: number;
  totalBytes: number;
  lastScanAt: number | null;
  lastScanMs: number | null;
  lastError: string | null;
}

export interface ScanProgress {
  running: boolean;
  rootId: string | null;
  seen: number;
  probed: number;
  added: number;
  updated: number;
  removed: number;
  skipped: number;
  startedAt: number | null;
}

export interface MediaFileRow {
  id: string;
  rootId: string;
  relPath: string;
  dir: string;
  fileName: string;
  size: number;
  durationSec: number | null;
  bitrate: number | null;
  title: string | null;
  artist: string | null;
  album: string | null;
  trackNo: number | null;
}

interface Probe {
  container: string | null;
  codec: string | null;
  durationSec: number | null;
  bitrate: number | null;
  title: string | null;
  artist: string | null;
  album: string | null;
  trackNo: number | null;
}

export type Prober = (absPath: string) => Promise<Probe | null>;

/** Default prober: header-only parse; null = not a playable audio file. */
export const probeAudio: Prober = async (absPath) => {
  try {
    const m = await parseFile(absPath, { skipCovers: true, duration: false });
    const f = m.format;
    let duration = f.duration;
    // CBR mp3 without a Xing/Info header: no duration from the header alone; estimate size*8/bitrate.
    if (!duration && f.container && f.bitrate) {
      const { size } = await fs.stat(absPath);
      duration = (size * 8) / f.bitrate;
    }
    if (!f.container || !duration || duration < MIN_DURATION_SEC) return null;
    const clean = (s: string | undefined) => {
      const t = s?.replace(/\u0000/g, '').trim();
      return t && !/^www\.|\.com$/i.test(t) ? t.slice(0, 200) : null; // drop "www.yousheng8.com" ad tags
    };
    return {
      container: f.container ?? null,
      codec: f.codec ?? null,
      durationSec: Math.round(duration * 10) / 10,
      bitrate: f.bitrate ? Math.round(f.bitrate) : null,
      title: clean(m.common.title),
      artist: clean(m.common.artist),
      album: clean(m.common.album),
      trackNo: m.common.trackNumber ?? null,
    };
  } catch {
    return null;
  }
};

function fileId(rootId: string, rel: string): string {
  return 'mf_' + crypto.createHash('sha256').update(`${rootId}\0${rel}`).digest('base64url').slice(0, 20);
}

async function runPool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) await fn(items[i++]);
    })
  );
}

export class MediaLibrary {
  private progress: ScanProgress = this.idleProgress();
  private scanning: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private firstTimer: NodeJS.Timeout | null = null;
  private scannedListeners = new Set<(rootId: string, kind: 'music' | 'audio') => void>();

  constructor(
    private readonly db: AppDatabase,
    private readonly roots: MediaRootConfig[],
    private readonly log: (m: string) => void = () => {},
    private readonly prober: Prober = probeAudio
  ) {
    const upsert = this.db.db.prepare(
      `INSERT INTO media_roots (id, kind, path) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, path = excluded.path`
    );
    for (const r of roots) upsert.run(r.id, r.kind, r.path);
    if (this.db.getSettingRaw('media_probe_version') !== String(PROBE_VERSION)) {
      this.db.db.prepare('DELETE FROM media_skipped').run();
      this.db.setSettingRaw('media_probe_version', String(PROBE_VERSION));
    }
  }

  /** Scan 30s after start, then every 6h. */
  startSchedule(firstDelayMs = 30_000, everyMs = 6 * 3600_000) {
    if (!this.roots.length) return;
    this.firstTimer = setTimeout(() => void this.scanAll().catch(() => {}), firstDelayMs);
    this.timer = setInterval(() => void this.scanAll().catch(() => {}), everyMs);
    this.firstTimer.unref();
    this.timer.unref();
  }

  stop() {
    if (this.firstTimer) clearTimeout(this.firstTimer);
    if (this.timer) clearInterval(this.timer);
  }

  /** Called after a root was scanned successfully (index may have changed). */
  onScanned(cb: (rootId: string, kind: 'music' | 'audio') => void): () => void {
    this.scannedListeners.add(cb);
    return () => this.scannedListeners.delete(cb);
  }

  rootsOfKind(kind: 'music' | 'audio'): MediaRootConfig[] {
    return this.roots.filter((r) => r.kind === kind);
  }

  /** All indexed files of one kind (for in-memory indexes: ~20k rows, a few MB). */
  listFiles(kind: 'music' | 'audio'): Array<MediaFileRow & { mtimeMs: number }> {
    const ids = this.rootsOfKind(kind).map((r) => r.id);
    if (!ids.length) return [];
    const rows = this.db.db
      .prepare(`SELECT * FROM media_files WHERE root_id IN (${ids.map(() => '?').join(',')})`)
      .all(...ids) as Array<Record<string, unknown>>;
    return rows.map((r) => ({ ...mapFile(r), mtimeMs: Number(r.mtime_ms) }));
  }

  /** Image files (skipped by the audio probe) in a directory, e.g. album.jpg / cover.png. */
  listImages(rootId: string, dir: string): string[] {
    const prefix = dir ? `${dir}/` : '';
    return (
      this.db.db
        .prepare(
          `SELECT rel_path FROM media_skipped WHERE root_id = ? AND rel_path LIKE ? ESCAPE '\\'
           AND (lower(rel_path) LIKE '%.jpg' OR lower(rel_path) LIKE '%.jpeg' OR lower(rel_path) LIKE '%.png')`
        )
        .all(rootId, `${prefix.replace(/[%_\\]/g, (c) => '\\' + c)}%`) as Array<{ rel_path: string }>
    )
      .map((r) => r.rel_path)
      .filter((p) => !p.slice(prefix.length).includes('/'));
  }

  /** Absolute path of a file inside a root, or null if it would escape the root. */
  resolvePath(rootId: string, rel: string): string | null {
    const root = this.roots.find((x) => x.id === rootId);
    if (!root) return null;
    const abs = path.resolve(root.path, rel);
    return abs.startsWith(root.path + path.sep) ? abs : null;
  }

  isOnline(rootId: string): boolean {
    const r = this.db.db.prepare('SELECT online FROM media_roots WHERE id = ?').get(rootId) as { online: number } | undefined;
    return Boolean(r?.online);
  }

  getProgress(): ScanProgress {
    return { ...this.progress };
  }

  listRoots(): MediaRootStatus[] {
    const ids = new Set(this.roots.map((r) => r.id));
    return (this.db.db.prepare('SELECT * FROM media_roots ORDER BY kind, id').all() as Array<Record<string, unknown>>)
      .filter((r) => ids.has(String(r.id)))
      .map((r) => ({
        id: String(r.id),
        kind: r.kind as 'music' | 'audio',
        path: String(r.path),
        online: Boolean(r.online),
        fileCount: Number(r.file_count),
        skippedCount: Number(r.skipped_count),
        totalBytes: Number(r.total_bytes),
        lastScanAt: (r.last_scan_at as number | null) ?? null,
        lastScanMs: (r.last_scan_ms as number | null) ?? null,
        lastError: (r.last_error as string | null) ?? null,
      }));
  }

  /** Full-text search over title/artist/album/dir/file name (trigram: ≥3 chars, else LIKE). */
  search(q: string, opts: { kind?: 'music' | 'audio'; limit?: number } = {}): MediaFileRow[] {
    const term = q.trim();
    if (!term) return [];
    const limit = Math.min(Math.max(opts.limit ?? 30, 1), 200);
    const kindClause = opts.kind ? 'AND r.kind = @kind' : '';
    const rows =
      [...term].length >= 3
        ? this.db.db
            .prepare(
              `SELECT f.* FROM media_files_fts x JOIN media_files f ON f.rowid = x.rowid
               JOIN media_roots r ON r.id = f.root_id
               WHERE media_files_fts MATCH @q ${kindClause} ORDER BY rank LIMIT @limit`
            )
            .all({ q: `"${term.replace(/"/g, '""')}"`, kind: opts.kind, limit })
        : this.db.db
            .prepare(
              `SELECT f.* FROM media_files f JOIN media_roots r ON r.id = f.root_id
               WHERE (f.title LIKE @like OR f.artist LIKE @like OR f.album LIKE @like OR f.dir LIKE @like OR f.file_name LIKE @like)
               ${kindClause} LIMIT @limit`
            )
            .all({ like: `%${term.replace(/[%_]/g, (c) => '\\' + c)}%`, kind: opts.kind, limit });
    return (rows as Array<Record<string, unknown>>).map(mapFile);
  }

  getFile(id: string): (MediaFileRow & { absPath: string }) | null {
    const r = this.db.db.prepare('SELECT * FROM media_files WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!r) return null;
    const root = this.roots.find((x) => x.id === r.root_id);
    if (!root) return null;
    const abs = path.resolve(root.path, String(r.rel_path));
    if (!abs.startsWith(root.path + path.sep)) return null;
    return { ...mapFile(r), absPath: abs };
  }

  /** Scan every root once (coalesces concurrent calls). */
  scanAll(): Promise<void> {
    if (this.scanning) return this.scanning;
    this.scanning = (async () => {
      try {
        for (const root of this.roots) await this.scanRoot(root);
      } finally {
        this.progress = { ...this.idleProgress(), ...this.lastCounts() };
        this.scanning = null;
      }
    })();
    return this.scanning;
  }

  private lastCounts() {
    const { added, updated, removed, skipped, seen, probed } = this.progress;
    return { added, updated, removed, skipped, seen, probed };
  }

  private idleProgress(): ScanProgress {
    return { running: false, rootId: null, seen: 0, probed: 0, added: 0, updated: 0, removed: 0, skipped: 0, startedAt: null };
  }

  private async scanRoot(root: MediaRootConfig) {
    const t0 = Date.now();
    this.progress = { ...this.idleProgress(), running: true, rootId: root.id, startedAt: t0 };
    const setRoot = this.db.db.prepare(
      `UPDATE media_roots SET online = @online, last_error = @err, last_scan_at = @at, last_scan_ms = @ms,
         file_count = COALESCE(@files, file_count), skipped_count = COALESCE(@skipped, skipped_count),
         total_bytes = COALESCE(@bytes, total_bytes) WHERE id = @id`
    );

    // Reachability: a dead soft CIFS mount throws EIO/EHOSTDOWN/ENOTCONN here.
    try {
      await fs.readdir(root.path);
    } catch (e) {
      const msg = (e as NodeJS.ErrnoException).code ?? (e as Error).message;
      setRoot.run({ id: root.id, online: 0, err: `不可访问：${msg}`, at: Date.now(), ms: Date.now() - t0, files: null, skipped: null, bytes: null });
      this.log(`media: root ${root.id} (${root.path}) unreachable (${msg}); keeping existing index`);
      return;
    }

    const known = new Map<string, { size: number; mtime: number }>();
    for (const r of this.db.db.prepare('SELECT rel_path, size, mtime_ms FROM media_files WHERE root_id = ?').all(root.id) as Array<{ rel_path: string; size: number; mtime_ms: number }>) {
      known.set(r.rel_path, { size: r.size, mtime: r.mtime_ms });
    }
    const skippedKnown = new Map<string, { size: number; mtime: number }>();
    for (const r of this.db.db.prepare('SELECT rel_path, size, mtime_ms FROM media_skipped WHERE root_id = ?').all(root.id) as Array<{ rel_path: string; size: number; mtime_ms: number }>) {
      skippedKnown.set(r.rel_path, { size: r.size, mtime: r.mtime_ms });
    }

    const seen = new Set<string>();
    const toProbe: Array<{ rel: string; size: number; mtime: number; isNew: boolean }> = [];
    let walkError: string | null = null;

    const walk = async (relDir: string): Promise<void> => {
      let entries: import('node:fs').Dirent[];
      try {
        entries = await fs.readdir(path.join(root.path, relDir), { withFileTypes: true });
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        // Mid-scan I/O failure on the mount: abort so we don't treat the rest as deleted.
        if (code === 'EIO' || code === 'EHOSTDOWN' || code === 'ENOTCONN' || code === 'ETIMEDOUT' || code === 'ESTALE') {
          throw e;
        }
        walkError = `${relDir || '.'}: ${code ?? (e as Error).message}`;
        // Unreadable subdir (permissions): keep its rows by marking them seen.
        for (const k of known.keys()) if (k.startsWith(relDir ? relDir + '/' : '')) seen.add(k);
        return;
      }
      for (const ent of entries) {
        const name = ent.name;
        if (name.startsWith('.')) continue;
        const rel = relDir ? `${relDir}/${name}` : name;
        if (ent.isDirectory()) {
          if (SKIP_DIRS.has(name)) continue;
          await walk(rel);
        } else if (ent.isFile()) {
          if (SKIP_FILES.has(name.toLowerCase())) continue;
          let st: import('node:fs').Stats;
          try {
            st = await fs.stat(path.join(root.path, rel));
          } catch {
            continue;
          }
          this.progress.seen++;
          seen.add(rel);
          const mtime = Math.floor(st.mtimeMs);
          const k = known.get(rel);
          if (k && k.size === st.size && k.mtime === mtime) continue;
          const sk = skippedKnown.get(rel);
          if (!k && sk && sk.size === st.size && sk.mtime === mtime) continue;
          if (st.size < MIN_SIZE) {
            this.markSkipped(root.id, rel, st.size, mtime);
            continue;
          }
          toProbe.push({ rel, size: st.size, mtime, isNew: !k });
        }
      }
    };

    try {
      await walk('');
    } catch (e) {
      const msg = (e as NodeJS.ErrnoException).code ?? (e as Error).message;
      setRoot.run({ id: root.id, online: 0, err: `扫描中断：${msg}`, at: Date.now(), ms: Date.now() - t0, files: null, skipped: null, bytes: null });
      this.log(`media: scan of ${root.id} aborted (${msg}); keeping existing index`);
      return;
    }

    const upsert = this.db.db.prepare(
      `INSERT INTO media_files (id, root_id, rel_path, dir, file_name, size, mtime_ms, container, codec, duration_sec, bitrate, title, artist, album, track_no, seen_at)
       VALUES (@id, @root, @rel, @dir, @name, @size, @mtime, @container, @codec, @dur, @bitrate, @title, @artist, @album, @track, @now)
       ON CONFLICT(root_id, rel_path) DO UPDATE SET size = excluded.size, mtime_ms = excluded.mtime_ms,
         container = excluded.container, codec = excluded.codec, duration_sec = excluded.duration_sec,
         bitrate = excluded.bitrate, title = excluded.title, artist = excluded.artist, album = excluded.album,
         track_no = excluded.track_no, seen_at = excluded.seen_at`
    );
    const delFile = this.db.db.prepare('DELETE FROM media_files WHERE root_id = ? AND rel_path = ?');
    const delSkip = this.db.db.prepare('DELETE FROM media_skipped WHERE root_id = ? AND rel_path = ?');

    await runPool(toProbe, PROBE_CONCURRENCY, async (f) => {
      const p = await this.prober(path.join(root.path, f.rel));
      this.progress.probed++;
      if (!p) {
        if (!f.isNew) delFile.run(root.id, f.rel); // became unplayable
        this.markSkipped(root.id, f.rel, f.size, f.mtime);
        return;
      }
      delSkip.run(root.id, f.rel);
      const dir = path.posix.dirname(f.rel);
      upsert.run({
        id: fileId(root.id, f.rel),
        root: root.id,
        rel: f.rel,
        dir: dir === '.' ? '' : dir,
        name: path.posix.basename(f.rel),
        size: f.size,
        mtime: f.mtime,
        container: p.container,
        codec: p.codec,
        dur: p.durationSec,
        bitrate: p.bitrate,
        title: p.title,
        artist: p.artist,
        album: p.album,
        track: p.trackNo,
        now: Date.now(),
      });
      if (f.isNew) this.progress.added++;
      else this.progress.updated++;
    });

    // Deletions: only rows/skips under a reachable root that were not seen this time.
    const removeTx = this.db.db.transaction(() => {
      for (const rel of known.keys()) {
        if (!seen.has(rel)) {
          delFile.run(root.id, rel);
          this.progress.removed++;
        }
      }
      for (const rel of skippedKnown.keys()) if (!seen.has(rel)) delSkip.run(root.id, rel);
    });
    removeTx();

    const agg = this.db.db
      .prepare('SELECT COUNT(*) n, COALESCE(SUM(size), 0) b FROM media_files WHERE root_id = ?')
      .get(root.id) as { n: number; b: number };
    const skipped = (this.db.db.prepare('SELECT COUNT(*) n FROM media_skipped WHERE root_id = ?').get(root.id) as { n: number }).n;
    this.progress.skipped = skipped;
    const ms = Date.now() - t0;
    setRoot.run({ id: root.id, online: 1, err: walkError, at: Date.now(), ms, files: agg.n, skipped, bytes: agg.b });
    for (const cb of this.scannedListeners) {
      try {
        cb(root.id, root.kind);
      } catch (e) {
        this.log(`media: post-scan hook failed: ${(e as Error).message}`);
      }
    }
    this.log(
      `media: scanned ${root.id} in ${(ms / 1000).toFixed(1)}s — ${agg.n} files (+${this.progress.added} ~${this.progress.updated} -${this.progress.removed}), ${skipped} skipped`
    );
  }

  private markSkipped(rootId: string, rel: string, size: number, mtime: number) {
    this.db.db
      .prepare(
        `INSERT INTO media_skipped (root_id, rel_path, size, mtime_ms, seen_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(root_id, rel_path) DO UPDATE SET size = excluded.size, mtime_ms = excluded.mtime_ms, seen_at = excluded.seen_at`
      )
      .run(rootId, rel, size, mtime, Date.now());
  }
}

function mapFile(r: Record<string, unknown>): MediaFileRow {
  return {
    id: String(r.id),
    rootId: String(r.root_id),
    relPath: String(r.rel_path),
    dir: String(r.dir),
    fileName: String(r.file_name),
    size: Number(r.size),
    durationSec: (r.duration_sec as number | null) ?? null,
    bitrate: (r.bitrate as number | null) ?? null,
    title: (r.title as string | null) ?? null,
    artist: (r.artist as string | null) ?? null,
    album: (r.album as string | null) ?? null,
    trackNo: (r.track_no as number | null) ?? null,
  };
}
