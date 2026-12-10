import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type {
  AppSettings,
  BuiltinPlatform,
  DeviceConfig,
  InterruptLevel,
  LoopMode,
  PlayHistoryRecord,
  PlaylistDetail,
  PlaylistSummary,
  Quality,
  QueueItem,
  SourcePlatformCapability,
  SourceType,
  SourceUpdateAlert,
  TrackCandidate,
  VoiceIntentType,
  VoiceLogRecord,
  VoiceRuleRecord,
} from '@xiaoagent/shared';

export const DEFAULT_LOOSE_BLACKLIST = [
  '新闻',
  '相声',
  '评书',
  '故事',
  '有声书',
  '广播',
  '电台',
  '白噪音',
  '天气',
  '闹钟',
  '场景',
  '模式',
  '时间',
  '几点',
];

export const DEFAULT_SETTINGS: AppSettings = {
  builtinPlatforms: { kw: true, tx: true, wy: true, kg: true, mg: true },
  defaultQualityPref: ['320k', '128k'],
  allowPrivateNetwork: false,
  maxSources: 10,
  cacheMaxMb: 2048,
  looseModeBlacklist: DEFAULT_LOOSE_BLACKLIST,
  localFirst: true,
  audioProgressScope: 'home',
};

export interface DeviceRow extends DeviceConfig {
  tokenHash: string;
  queue: QueueItem[];
  queueIndex: number;
}

export interface SourceRow {
  id: string;
  type: SourceType;
  name: string;
  version: string;
  author: string;
  description: string;
  homepage: string;
  enabled: boolean;
  priority: number;
  codeOrPath: string;
  sourceUrl: string | null;
  signed: boolean;
  pubkeyPem: string | null;
  pubkeyFingerprint: string | null;
  manifestJson: Record<string, unknown> | null;
  declaredSources: Record<string, SourcePlatformCapability>;
  configJson: Record<string, unknown>;
  updateAlert: SourceUpdateAlert | null;
  createdAt: number;
  updatedAt: number;
}

export interface UrlCacheEntry {
  cacheKey: string;
  url: string;
  headers: Record<string, string>;
  quality: Quality;
  sourceId: string;
  expiresAt: number;
}

export class AppDatabase {
  public readonly db: Database.Database;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS admin_auth (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        password_hash TEXT NOT NULL,
        salt TEXT NOT NULL,
        must_change_password INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      -- ADR-012: long-lived, revocable access tokens for native clients (Mac app)
      CREATE TABLE IF NOT EXISTS app_tokens (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        sn TEXT UNIQUE,
        model TEXT,
        rom TEXT,
        agent_version TEXT,
        quality_pref_json TEXT NOT NULL,
        interrupt_level TEXT NOT NULL DEFAULT 'tier1',
        loose_mode INTEGER NOT NULL DEFAULT 1,
        auto_append_artist INTEGER NOT NULL DEFAULT 1,
        volume INTEGER NOT NULL DEFAULT 25,
        loop_mode TEXT NOT NULL DEFAULT 'list',
        queue_json TEXT NOT NULL DEFAULT '[]',
        queue_index INTEGER NOT NULL DEFAULT -1,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS sources (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        name TEXT NOT NULL,
        version TEXT NOT NULL DEFAULT '',
        author TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        homepage TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 100,
        code_or_path TEXT NOT NULL,
        source_url TEXT,
        signed INTEGER NOT NULL DEFAULT 0,
        pubkey_pem TEXT,
        pubkey_fingerprint TEXT,
        manifest_json TEXT,
        declared_sources_json TEXT NOT NULL DEFAULT '{}',
        config_json TEXT NOT NULL DEFAULT '{}',
        update_alert_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS alix_storage (
        source_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (source_id, key),
        FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS playlists (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        is_favorites INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS playlist_tracks (
        id TEXT PRIMARY KEY,
        playlist_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        track_json TEXT NOT NULL,
        added_at INTEGER NOT NULL,
        FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_playlist_tracks_pid ON playlist_tracks(playlist_id, position);

      CREATE TABLE IF NOT EXISTS play_history (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        device_name TEXT NOT NULL,
        track_json TEXT NOT NULL,
        played_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_play_history_time ON play_history(played_at DESC);

      CREATE TABLE IF NOT EXISTS url_cache (
        cache_key TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        headers_json TEXT NOT NULL DEFAULT '{}',
        quality TEXT NOT NULL,
        source_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cover_cache (
        identity TEXT PRIMARY KEY,
        pic_url TEXT,
        fetched_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS voice_rules (
        id TEXT PRIMARY KEY,
        intent TEXT NOT NULL,
        pattern TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 50
      );

      CREATE TABLE IF NOT EXISTS voice_logs (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        device_name TEXT NOT NULL,
        raw_text TEXT NOT NULL,
        normalized TEXT NOT NULL,
        matched_intent TEXT,
        arg TEXT,
        handled INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_voice_logs_time ON voice_logs(created_at DESC);

      -- ADR-009: local media library (read-only roots, incremental scan)
      CREATE TABLE IF NOT EXISTS media_roots (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        path TEXT NOT NULL,
        online INTEGER NOT NULL DEFAULT 0,
        file_count INTEGER NOT NULL DEFAULT 0,
        skipped_count INTEGER NOT NULL DEFAULT 0,
        total_bytes INTEGER NOT NULL DEFAULT 0,
        last_scan_at INTEGER,
        last_scan_ms INTEGER,
        last_error TEXT
      );
      CREATE TABLE IF NOT EXISTS media_files (
        id TEXT PRIMARY KEY,
        root_id TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        dir TEXT NOT NULL,
        file_name TEXT NOT NULL,
        size INTEGER NOT NULL,
        mtime_ms INTEGER NOT NULL,
        container TEXT,
        codec TEXT,
        duration_sec REAL,
        bitrate INTEGER,
        title TEXT,
        artist TEXT,
        album TEXT,
        track_no INTEGER,
        seen_at INTEGER NOT NULL,
        UNIQUE(root_id, rel_path)
      );
      CREATE INDEX IF NOT EXISTS idx_media_files_dir ON media_files(root_id, dir);
      -- skipped (non-audio / broken) files are remembered by fingerprint so rescans stay cheap
      CREATE TABLE IF NOT EXISTS media_skipped (
        root_id TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        size INTEGER NOT NULL,
        mtime_ms INTEGER NOT NULL,
        seen_at INTEGER NOT NULL,
        PRIMARY KEY (root_id, rel_path)
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS media_files_fts USING fts5(
        title, artist, album, dir, file_name,
        content='media_files', content_rowid='rowid', tokenize='trigram'
      );
      CREATE TRIGGER IF NOT EXISTS media_files_ai AFTER INSERT ON media_files BEGIN
        INSERT INTO media_files_fts(rowid, title, artist, album, dir, file_name)
        VALUES (new.rowid, new.title, new.artist, new.album, new.dir, new.file_name);
      END;
      CREATE TRIGGER IF NOT EXISTS media_files_ad AFTER DELETE ON media_files BEGIN
        INSERT INTO media_files_fts(media_files_fts, rowid, title, artist, album, dir, file_name)
        VALUES ('delete', old.rowid, old.title, old.artist, old.album, old.dir, old.file_name);
      END;
      -- ADR-010: 有声 albums (local dirs + podcasts), progress, podcast feeds
      CREATE TABLE IF NOT EXISTS audio_albums (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        root_id TEXT,
        dir TEXT,
        title TEXT NOT NULL,
        author TEXT,
        reader TEXT,
        category TEXT NOT NULL,
        kind TEXT NOT NULL,
        hidden INTEGER NOT NULL DEFAULT 0,
        user_category TEXT,
        user_kind TEXT,
        user_hidden INTEGER,
        episode_count INTEGER NOT NULL DEFAULT 0,
        total_sec REAL NOT NULL DEFAULT 0,
        pic_path TEXT,
        pic_url TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audio_progress (
        album_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        episode_id TEXT NOT NULL,
        episode_index INTEGER NOT NULL,
        position_ms INTEGER NOT NULL,
        completed INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (album_id, scope)
      );
      CREATE TABLE IF NOT EXISTS podcasts (
        id TEXT PRIMARY KEY,
        feed_url TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        author TEXT,
        image_url TEXT,
        description TEXT,
        apple_id TEXT,
        last_fetch_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS podcast_episodes (
        id TEXT PRIMARY KEY,
        podcast_id TEXT NOT NULL,
        guid TEXT NOT NULL,
        title TEXT NOT NULL,
        pub_ts INTEGER,
        url TEXT NOT NULL,
        mime TEXT,
        duration_sec REAL,
        size INTEGER,
        UNIQUE (podcast_id, guid)
      );
      CREATE INDEX IF NOT EXISTS idx_podcast_episodes_pod ON podcast_episodes(podcast_id, pub_ts);
      CREATE TRIGGER IF NOT EXISTS media_files_au AFTER UPDATE ON media_files BEGIN
        INSERT INTO media_files_fts(media_files_fts, rowid, title, artist, album, dir, file_name)
        VALUES ('delete', old.rowid, old.title, old.artist, old.album, old.dir, old.file_name);
        INSERT INTO media_files_fts(rowid, title, artist, album, dir, file_name)
        VALUES (new.rowid, new.title, new.artist, new.album, new.dir, new.file_name);
      END;
    `);

    // Ensure default "我喜欢的音乐" favorites playlist exists
    const fav = this.db
      .prepare('SELECT id FROM playlists WHERE is_favorites = 1 LIMIT 1')
      .get() as { id: string } | undefined;
    if (!fav) {
      const now = Date.now();
      this.db
        .prepare(
          'INSERT INTO playlists (id, name, is_favorites, created_at, updated_at) VALUES (?, ?, 1, ?, ?)'
        )
        .run('favorites', '我喜欢的音乐', now, now);
    }
  }

  // ---- Settings ----

  getSettingRaw(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : null;
  }

  setSettingRaw(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  getSettings(defaults: Partial<AppSettings> = {}): AppSettings {
    const raw = this.getSettingRaw('app_settings');
    const saved = raw ? (JSON.parse(raw) as Partial<AppSettings>) : {};
    return {
      ...DEFAULT_SETTINGS,
      ...defaults,
      ...saved,
      builtinPlatforms: {
        ...DEFAULT_SETTINGS.builtinPlatforms,
        ...(defaults.builtinPlatforms ?? {}),
        ...(saved.builtinPlatforms ?? {}),
      },
    };
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const merged = {
      ...this.getSettings(),
      ...patch,
      builtinPlatforms: {
        ...this.getSettings().builtinPlatforms,
        ...(patch.builtinPlatforms ?? {}),
      },
    };
    this.setSettingRaw('app_settings', JSON.stringify(merged));
    return merged;
  }

  // ---- Admin Auth & Sessions ----

  getAdminAuth(): { passwordHash: string; salt: string; mustChangePassword: boolean } | null {
    const row = this.db
      .prepare('SELECT password_hash, salt, must_change_password FROM admin_auth WHERE id = 1')
      .get() as { password_hash: string; salt: string; must_change_password: number } | undefined;
    if (!row) return null;
    return {
      passwordHash: row.password_hash,
      salt: row.salt,
      mustChangePassword: row.must_change_password === 1,
    };
  }

  setAdminAuth(passwordHash: string, salt: string, mustChangePassword: boolean): void {
    this.db
      .prepare(
        `INSERT INTO admin_auth (id, password_hash, salt, must_change_password, updated_at)
         VALUES (1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           password_hash = excluded.password_hash,
           salt = excluded.salt,
           must_change_password = excluded.must_change_password,
           updated_at = excluded.updated_at`
      )
      .run(passwordHash, salt, mustChangePassword ? 1 : 0, Date.now());
  }

  createSession(tokenHash: string, expiresAt: number): void {
    this.db
      .prepare('INSERT INTO sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)')
      .run(tokenHash, Date.now(), expiresAt);
  }

  hasValidSession(tokenHash: string): boolean {
    const now = Date.now();
    const row = this.db
      .prepare('SELECT expires_at FROM sessions WHERE token_hash = ?')
      .get(tokenHash) as { expires_at: number } | undefined;
    if (!row) return false;
    if (row.expires_at < now) {
      this.deleteSession(tokenHash);
      return false;
    }
    return true;
  }

  // ---- App tokens (ADR-012) ----

  createAppToken(id: string, name: string, tokenHash: string): void {
    this.db.prepare('INSERT INTO app_tokens (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)').run(id, name, tokenHash, Date.now());
  }

  findAppToken(tokenHash: string): { id: string } | null {
    return (this.db.prepare('SELECT id FROM app_tokens WHERE token_hash = ?').get(tokenHash) as { id: string } | undefined) ?? null;
  }

  touchAppToken(id: string): void {
    this.db.prepare('UPDATE app_tokens SET last_used_at = ? WHERE id = ?').run(Date.now(), id);
  }

  listAppTokens(): Array<{ id: string; name: string; createdAt: number; lastUsedAt: number | null }> {
    return (this.db.prepare('SELECT id, name, created_at, last_used_at FROM app_tokens ORDER BY created_at DESC').all() as Array<Record<string, unknown>>).map((r) => ({
      id: String(r.id),
      name: String(r.name),
      createdAt: Number(r.created_at),
      lastUsedAt: (r.last_used_at as number | null) ?? null,
    }));
  }

  deleteAppToken(id: string): boolean {
    return this.db.prepare('DELETE FROM app_tokens WHERE id = ?').run(id).changes > 0;
  }

  deleteSession(tokenHash: string): void {
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
  }

  purgeExpiredSessions(): void {
    this.db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
  }

  // ---- Devices ----

  private mapDeviceRow(r: Record<string, unknown>): DeviceRow {
    return {
      id: String(r.id),
      name: String(r.name),
      tokenHash: String(r.token_hash),
      sn: r.sn ? String(r.sn) : null,
      model: r.model ? String(r.model) : null,
      rom: r.rom ? String(r.rom) : null,
      agentVersion: r.agent_version ? String(r.agent_version) : null,
      qualityPref: JSON.parse(String(r.quality_pref_json)) as Quality[],
      interruptLevel: (r.interrupt_level === 'tier2' ? 'tier2' : 'tier1') as InterruptLevel,
      looseMode: Number(r.loose_mode) === 1,
      autoAppendArtist: Number(r.auto_append_artist) === 1,
      volume: Number(r.volume),
      loopMode: (r.loop_mode as LoopMode) || 'list',
      queue: JSON.parse(String(r.queue_json)) as QueueItem[],
      queueIndex: Number(r.queue_index),
      createdAt: Number(r.created_at),
      lastSeenAt: r.last_seen_at ? Number(r.last_seen_at) : null,
    };
  }

  listDevices(): DeviceRow[] {
    const rows = this.db
      .prepare('SELECT * FROM devices ORDER BY created_at ASC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapDeviceRow(r));
  }

  getDevice(id: string): DeviceRow | null {
    const row = this.db.prepare('SELECT * FROM devices WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapDeviceRow(row) : null;
  }

  getDeviceByTokenHash(tokenHash: string): DeviceRow | null {
    const row = this.db
      .prepare('SELECT * FROM devices WHERE token_hash = ?')
      .get(tokenHash) as Record<string, unknown> | undefined;
    return row ? this.mapDeviceRow(row) : null;
  }

  createDevice(name: string, defaultQualityPref: Quality[]): { device: DeviceRow; plaintextToken: string } {
    const id = `dev_${crypto.randomBytes(6).toString('hex')}`;
    const plaintextToken = crypto.randomBytes(24).toString('base64url');
    const tokenHash = hashToken(plaintextToken);
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO devices (id, name, token_hash, quality_pref_json, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(id, name.trim() || '小爱音箱', tokenHash, JSON.stringify(defaultQualityPref), now);
    return { device: this.getDevice(id)!, plaintextToken };
  }

  rotateDeviceToken(id: string): string | null {
    const existing = this.getDevice(id);
    if (!existing) return null;
    const plaintextToken = crypto.randomBytes(24).toString('base64url');
    const tokenHash = hashToken(plaintextToken);
    this.db.prepare('UPDATE devices SET token_hash = ? WHERE id = ?').run(tokenHash, id);
    return plaintextToken;
  }

  bindDeviceHello(
    id: string,
    info: { sn: string; model: string; rom: string; agentVersion: string }
  ): { ok: true } | { ok: false; reason: string } {
    const dev = this.getDevice(id);
    if (!dev) return { ok: false, reason: 'device not found' };
    if (dev.sn && dev.sn !== info.sn) {
      return { ok: false, reason: `device SN mismatch (expected ${dev.sn}, got ${info.sn})` };
    }
    try {
      this.db
        .prepare(
          `UPDATE devices SET sn = ?, model = ?, rom = ?, agent_version = ?, last_seen_at = ?
           WHERE id = ?`
        )
        .run(info.sn, info.model, info.rom, info.agentVersion, Date.now(), id);
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: `SN binding conflict: ${(e as Error).message}` };
    }
  }

  updateDeviceConfig(
    id: string,
    patch: Partial<{
      name: string;
      qualityPref: Quality[];
      interruptLevel: InterruptLevel;
      looseMode: boolean;
      autoAppendArtist: boolean;
      volume: number;
      loopMode: LoopMode;
    }>
  ): DeviceRow | null {
    const dev = this.getDevice(id);
    if (!dev) return null;
    this.db
      .prepare(
        `UPDATE devices SET
          name = ?, quality_pref_json = ?, interrupt_level = ?, loose_mode = ?,
          auto_append_artist = ?, volume = ?, loop_mode = ?
         WHERE id = ?`
      )
      .run(
        patch.name !== undefined ? patch.name.trim() || dev.name : dev.name,
        JSON.stringify(patch.qualityPref ?? dev.qualityPref),
        patch.interruptLevel ?? dev.interruptLevel,
        (patch.looseMode ?? dev.looseMode) ? 1 : 0,
        (patch.autoAppendArtist ?? dev.autoAppendArtist) ? 1 : 0,
        patch.volume ?? dev.volume,
        patch.loopMode ?? dev.loopMode,
        id
      );
    return this.getDevice(id);
  }

  persistDevicePlayback(
    id: string,
    data: { queue: QueueItem[]; queueIndex: number; loopMode: LoopMode; volume: number }
  ): void {
    this.db
      .prepare(
        `UPDATE devices SET queue_json = ?, queue_index = ?, loop_mode = ?, volume = ?, last_seen_at = ?
         WHERE id = ?`
      )
      .run(
        JSON.stringify(data.queue),
        data.queueIndex,
        data.loopMode,
        data.volume,
        Date.now(),
        id
      );
  }

  deleteDevice(id: string): boolean {
    const res = this.db.prepare('DELETE FROM devices WHERE id = ?').run(id);
    return res.changes > 0;
  }

  // ---- Sources ----

  private mapSourceRow(r: Record<string, unknown>): SourceRow {
    return {
      id: String(r.id),
      type: r.type as SourceType,
      name: String(r.name),
      version: String(r.version ?? ''),
      author: String(r.author ?? ''),
      description: String(r.description ?? ''),
      homepage: String(r.homepage ?? ''),
      enabled: Number(r.enabled) === 1,
      priority: Number(r.priority),
      codeOrPath: String(r.code_or_path),
      sourceUrl: r.source_url ? String(r.source_url) : null,
      signed: Number(r.signed) === 1,
      pubkeyPem: r.pubkey_pem ? String(r.pubkey_pem) : null,
      pubkeyFingerprint: r.pubkey_fingerprint ? String(r.pubkey_fingerprint) : null,
      manifestJson: r.manifest_json ? (JSON.parse(String(r.manifest_json)) as Record<string, unknown>) : null,
      declaredSources: JSON.parse(String(r.declared_sources_json || '{}')) as Record<
        string,
        SourcePlatformCapability
      >,
      configJson: JSON.parse(String(r.config_json || '{}')) as Record<string, unknown>,
      updateAlert: r.update_alert_json
        ? (JSON.parse(String(r.update_alert_json)) as SourceUpdateAlert)
        : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  listSources(): SourceRow[] {
    const rows = this.db
      .prepare('SELECT * FROM sources ORDER BY priority ASC, created_at ASC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapSourceRow(r));
  }

  getSource(id: string): SourceRow | null {
    const row = this.db.prepare('SELECT * FROM sources WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapSourceRow(row) : null;
  }

  upsertSource(src: Omit<SourceRow, 'createdAt' | 'updatedAt'> & { createdAt?: number; updatedAt?: number }): SourceRow {
    const now = Date.now();
    const existing = this.getSource(src.id);
    const createdAt = existing?.createdAt ?? src.createdAt ?? now;
    this.db
      .prepare(
        `INSERT INTO sources (
          id, type, name, version, author, description, homepage, enabled, priority,
          code_or_path, source_url, signed, pubkey_pem, pubkey_fingerprint,
          manifest_json, declared_sources_json, config_json, update_alert_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          version = excluded.version,
          author = excluded.author,
          description = excluded.description,
          homepage = excluded.homepage,
          enabled = excluded.enabled,
          priority = excluded.priority,
          code_or_path = excluded.code_or_path,
          source_url = excluded.source_url,
          signed = excluded.signed,
          pubkey_pem = excluded.pubkey_pem,
          pubkey_fingerprint = excluded.pubkey_fingerprint,
          manifest_json = excluded.manifest_json,
          declared_sources_json = excluded.declared_sources_json,
          config_json = excluded.config_json,
          update_alert_json = excluded.update_alert_json,
          updated_at = excluded.updated_at`
      )
      .run(
        src.id,
        src.type,
        src.name,
        src.version,
        src.author,
        src.description,
        src.homepage,
        src.enabled ? 1 : 0,
        src.priority,
        src.codeOrPath,
        src.sourceUrl,
        src.signed ? 1 : 0,
        src.pubkeyPem,
        src.pubkeyFingerprint,
        src.manifestJson ? JSON.stringify(src.manifestJson) : null,
        JSON.stringify(src.declaredSources),
        JSON.stringify(src.configJson),
        src.updateAlert ? JSON.stringify(src.updateAlert) : null,
        createdAt,
        now
      );
    return this.getSource(src.id)!;
  }

  updateSourceMeta(
    id: string,
    patch: Partial<{
      enabled: boolean;
      priority: number;
      declaredSources: Record<string, SourcePlatformCapability>;
      configJson: Record<string, unknown>;
      updateAlert: SourceUpdateAlert | null;
    }>
  ): SourceRow | null {
    const src = this.getSource(id);
    if (!src) return null;
    return this.upsertSource({
      ...src,
      ...patch,
    });
  }

  deleteSource(id: string): boolean {
    const res = this.db.prepare('DELETE FROM sources WHERE id = ?').run(id);
    return res.changes > 0;
  }

  // ---- Alix isolated SQLite storage (size-capped) ----

  getAlixStorage(sourceId: string, key: string): string | null {
    const row = this.db
      .prepare('SELECT value FROM alix_storage WHERE source_id = ? AND key = ?')
      .get(sourceId, key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setAlixStorage(sourceId: string, key: string, value: string, maxTotalBytes = 1024 * 1024): void {
    const totalRow = this.db
      .prepare(
        'SELECT COALESCE(SUM(LENGTH(value)), 0) as total FROM alix_storage WHERE source_id = ? AND key != ?'
      )
      .get(sourceId, key) as { total: number };
    if (totalRow.total + Buffer.byteLength(value, 'utf8') > maxTotalBytes) {
      throw new Error(`Extension storage quota exceeded (${maxTotalBytes} bytes)`);
    }
    this.db
      .prepare(
        `INSERT INTO alix_storage (source_id, key, value, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(source_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(sourceId, key, value, Date.now());
  }

  deleteAlixStorage(sourceId: string, key: string): void {
    this.db.prepare('DELETE FROM alix_storage WHERE source_id = ? AND key = ?').run(sourceId, key);
  }

  // ---- Playlists ----

  listPlaylists(): PlaylistSummary[] {
    const rows = this.db
      .prepare(
        `SELECT p.id, p.name, p.is_favorites, p.created_at, p.updated_at,
                COUNT(pt.id) as track_count
         FROM playlists p
         LEFT JOIN playlist_tracks pt ON pt.playlist_id = p.id
         GROUP BY p.id
         ORDER BY p.is_favorites DESC, p.created_at ASC`
      )
      .all() as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      isFavorites: Number(r.is_favorites) === 1,
      trackCount: Number(r.track_count),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }));
  }

  getPlaylist(id: string): PlaylistDetail | null {
    const row = this.db.prepare('SELECT * FROM playlists WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const tracks = this.db
      .prepare(
        'SELECT id, position, track_json, added_at FROM playlist_tracks WHERE playlist_id = ? ORDER BY position ASC, added_at ASC'
      )
      .all(id) as Record<string, unknown>[];
    return {
      id: String(row.id),
      name: String(row.name),
      isFavorites: Number(row.is_favorites) === 1,
      trackCount: tracks.length,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      tracks: tracks.map((t) => ({
        itemId: String(t.id),
        position: Number(t.position),
        track: JSON.parse(String(t.track_json)) as TrackCandidate,
        addedAt: Number(t.added_at),
      })),
    };
  }

  createPlaylist(name: string): PlaylistDetail {
    const id = `pl_${crypto.randomBytes(6).toString('hex')}`;
    const now = Date.now();
    this.db
      .prepare('INSERT INTO playlists (id, name, is_favorites, created_at, updated_at) VALUES (?, ?, 0, ?, ?)')
      .run(id, name.trim() || '新建歌单', now, now);
    return this.getPlaylist(id)!;
  }

  renamePlaylist(id: string, name: string): PlaylistDetail | null {
    const existing = this.getPlaylist(id);
    if (!existing) return null;
    this.db
      .prepare('UPDATE playlists SET name = ?, updated_at = ? WHERE id = ?')
      .run(name.trim() || existing.name, Date.now(), id);
    return this.getPlaylist(id);
  }

  deletePlaylist(id: string): boolean {
    const existing = this.getPlaylist(id);
    if (!existing || existing.isFavorites) return false;
    const res = this.db.prepare('DELETE FROM playlists WHERE id = ?').run(id);
    return res.changes > 0;
  }

  addTrackToPlaylist(playlistId: string, track: TrackCandidate): { itemId: string } {
    const existing = this.getPlaylist(playlistId);
    if (!existing) throw new Error('Playlist not found');
    // Deduplicate same platform + track id within a playlist
    const dup = existing.tracks.find(
      (t) => t.track.platform === track.platform && t.track.id === track.id
    );
    if (dup) return { itemId: dup.itemId };
    const maxPos = existing.tracks.reduce((m, t) => Math.max(m, t.position), -1);
    const itemId = `pt_${crypto.randomBytes(6).toString('hex')}`;
    const now = Date.now();
    this.db
      .prepare(
        'INSERT INTO playlist_tracks (id, playlist_id, position, track_json, added_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run(itemId, playlistId, maxPos + 1, JSON.stringify(track), now);
    this.db.prepare('UPDATE playlists SET updated_at = ? WHERE id = ?').run(now, playlistId);
    return { itemId };
  }

  removeTrackFromPlaylist(playlistId: string, itemId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM playlist_tracks WHERE playlist_id = ? AND id = ?')
      .run(playlistId, itemId);
    if (res.changes > 0) {
      this.db.prepare('UPDATE playlists SET updated_at = ? WHERE id = ?').run(Date.now(), playlistId);
      return true;
    }
    return false;
  }

  // ---- History ----

  addPlayHistory(deviceId: string, deviceName: string, track: TrackCandidate): void {
    const id = `hist_${crypto.randomBytes(6).toString('hex')}`;
    this.db
      .prepare(
        'INSERT INTO play_history (id, device_id, device_name, track_json, played_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run(id, deviceId, deviceName, JSON.stringify(track), Date.now());
    // Retain latest 500 entries
    this.db
      .prepare(
        'DELETE FROM play_history WHERE id NOT IN (SELECT id FROM play_history ORDER BY played_at DESC LIMIT 500)'
      )
      .run();
  }

  listPlayHistory(limit = 50): PlayHistoryRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM play_history ORDER BY played_at DESC LIMIT ?')
      .all(Math.min(limit, 200)) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      deviceId: String(r.device_id),
      deviceName: String(r.device_name),
      track: JSON.parse(String(r.track_json)) as TrackCandidate,
      playedAt: Number(r.played_at),
    }));
  }

  // ---- URL Cache ----

  getCachedUrl(cacheKey: string): UrlCacheEntry | null {
    const row = this.db.prepare('SELECT * FROM url_cache WHERE cache_key = ?').get(cacheKey) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    if (Number(row.expires_at) <= Date.now()) {
      this.deleteCachedUrl(cacheKey);
      return null;
    }
    return {
      cacheKey: String(row.cache_key),
      url: String(row.url),
      headers: JSON.parse(String(row.headers_json || '{}')) as Record<string, string>,
      quality: row.quality as Quality,
      sourceId: String(row.source_id),
      expiresAt: Number(row.expires_at),
    };
  }

  setCachedUrl(entry: UrlCacheEntry): void {
    this.db
      .prepare(
        `INSERT INTO url_cache (cache_key, url, headers_json, quality, source_id, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET
           url = excluded.url,
           headers_json = excluded.headers_json,
           quality = excluded.quality,
           source_id = excluded.source_id,
           expires_at = excluded.expires_at`
      )
      .run(
        entry.cacheKey,
        entry.url,
        JSON.stringify(entry.headers),
        entry.quality,
        entry.sourceId,
        entry.expiresAt
      );
  }

  deleteCachedUrl(cacheKey: string): void {
    this.db.prepare('DELETE FROM url_cache WHERE cache_key = ?').run(cacheKey);
  }

  purgeExpiredUrlCache(): void {
    this.db.prepare('DELETE FROM url_cache WHERE expires_at <= ?').run(Date.now());
  }

  // ---- Cover Art Cache ----

  /** Returns undefined when not cached; null when cached as "no cover found". */
  getCachedCover(identity: string): { picUrl: string | null; fetchedAt: number } | undefined {
    const row = this.db
      .prepare('SELECT pic_url, fetched_at FROM cover_cache WHERE identity = ?')
      .get(identity) as { pic_url: string | null; fetched_at: number } | undefined;
    if (!row) return undefined;
    return { picUrl: row.pic_url, fetchedAt: Number(row.fetched_at) };
  }

  setCachedCover(identity: string, picUrl: string | null): void {
    this.db
      .prepare(
        `INSERT INTO cover_cache (identity, pic_url, fetched_at) VALUES (?, ?, ?)
         ON CONFLICT(identity) DO UPDATE SET pic_url = excluded.pic_url, fetched_at = excluded.fetched_at`
      )
      .run(identity, picUrl, Date.now());
  }

  // ---- Voice Rules & Logs ----

  listVoiceRules(): VoiceRuleRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM voice_rules ORDER BY priority ASC, id ASC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      intent: r.intent as VoiceIntentType,
      pattern: String(r.pattern),
      enabled: Number(r.enabled) === 1,
      priority: Number(r.priority),
    }));
  }

  createVoiceRule(input: { intent: VoiceIntentType; pattern: string; priority?: number }): VoiceRuleRecord {
    // Validate regex before storing
    new RegExp(input.pattern);
    const id = `vr_${crypto.randomBytes(6).toString('hex')}`;
    const priority = input.priority ?? 50;
    this.db
      .prepare('INSERT INTO voice_rules (id, intent, pattern, enabled, priority) VALUES (?, ?, ?, 1, ?)')
      .run(id, input.intent, input.pattern, priority);
    return { id, intent: input.intent, pattern: input.pattern, enabled: true, priority };
  }

  updateVoiceRule(
    id: string,
    patch: Partial<{ intent: VoiceIntentType; pattern: string; enabled: boolean; priority: number }>
  ): VoiceRuleRecord | null {
    const current = this.listVoiceRules().find((r) => r.id === id);
    if (!current) return null;
    if (patch.pattern !== undefined) new RegExp(patch.pattern);
    const next: VoiceRuleRecord = {
      ...current,
      ...patch,
    };
    this.db
      .prepare('UPDATE voice_rules SET intent = ?, pattern = ?, enabled = ?, priority = ? WHERE id = ?')
      .run(next.intent, next.pattern, next.enabled ? 1 : 0, next.priority, id);
    return next;
  }

  deleteVoiceRule(id: string): boolean {
    const res = this.db.prepare('DELETE FROM voice_rules WHERE id = ?').run(id);
    return res.changes > 0;
  }

  addVoiceLog(entry: Omit<VoiceLogRecord, 'id' | 'createdAt'>): VoiceLogRecord {
    const id = `vl_${crypto.randomBytes(6).toString('hex')}`;
    const createdAt = Date.now();
    this.db
      .prepare(
        `INSERT INTO voice_logs (id, device_id, device_name, raw_text, normalized, matched_intent, arg, handled, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        entry.deviceId,
        entry.deviceName,
        entry.rawText,
        entry.normalized,
        entry.matchedIntent,
        entry.arg,
        entry.handled ? 1 : 0,
        createdAt
      );
    this.db
      .prepare(
        'DELETE FROM voice_logs WHERE id NOT IN (SELECT id FROM voice_logs ORDER BY created_at DESC LIMIT 200)'
      )
      .run();
    return { id, ...entry, createdAt };
  }

  listVoiceLogs(limit = 50): VoiceLogRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM voice_logs ORDER BY created_at DESC LIMIT ?')
      .all(Math.min(limit, 200)) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      deviceId: String(r.device_id),
      deviceName: String(r.device_name),
      rawText: String(r.raw_text),
      normalized: String(r.normalized),
      matchedIntent: r.matched_intent ? (r.matched_intent as VoiceIntentType) : null,
      arg: r.arg !== null && r.arg !== undefined ? String(r.arg) : null,
      handled: Number(r.handled) === 1,
      createdAt: Number(r.created_at),
    }));
  }
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}
