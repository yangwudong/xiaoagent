import type { BuiltinPlatform, TrackCandidate } from '@xiaoagent/shared';
import type { AppDatabase } from '../db/index.js';
import { BUILTIN_SEARCHERS } from '../search/index.js';
import { normalizeText, trackIdentityKey } from './matcher.js';

/** Platforms whose search results reliably carry album art, best first. */
const COVER_PLATFORM_ORDER: BuiltinPlatform[] = ['wy', 'tx', 'kg', 'mg', 'kw'];
const LOOKUP_TIMEOUT_MS = 2500;
const MAX_CONCURRENT_LOOKUPS = 2;
/** Re-try "not found" results after a day; found covers are kept for 30 days. */
const MISS_TTL_MS = 24 * 60 * 60 * 1000;
const HIT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Cover art fallback: given a track that came without `picUrl` (e.g. Kuwo results, old playlist
 * items), look up the same song (core title + primary artist) on other builtin platforms.
 * Results are cached in SQLite; lookups are coalesced per song and capped at
 * MAX_CONCURRENT_LOOKUPS to stay polite to upstream metadata APIs.
 */
export class CoverResolver {
  private inFlight = new Map<string, Promise<string | null>>();
  private active = 0;
  private waiters: Array<() => void> = [];

  constructor(
    private readonly db: AppDatabase,
    private readonly searchers: Partial<Record<BuiltinPlatform, typeof BUILTIN_SEARCHERS.kw>> = BUILTIN_SEARCHERS
  ) {}

  async lookup(track: Pick<TrackCandidate, 'title' | 'artist' | 'album'>): Promise<string | null> {
    const identity = trackIdentityKey(track);
    if (!identity) return null;

    const cached = this.db.getCachedCover(identity);
    if (cached) {
      const ttl = cached.picUrl ? HIT_TTL_MS : MISS_TTL_MS;
      if (Date.now() - cached.fetchedAt < ttl) return cached.picUrl;
    }

    const existing = this.inFlight.get(identity);
    if (existing) return existing;

    const p = this.withSlot(() => this.fetchCover(track, identity))
      .catch(() => null)
      .then((picUrl) => {
        this.db.setCachedCover(identity, picUrl);
        return picUrl;
      })
      .finally(() => this.inFlight.delete(identity));
    this.inFlight.set(identity, p);
    return p;
  }

  private async withSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= MAX_CONCURRENT_LOOKUPS) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      this.waiters.shift()?.();
    }
  }

  private async fetchCover(
    track: Pick<TrackCandidate, 'title' | 'artist' | 'album'>,
    identity: string
  ): Promise<string | null> {
    const settings = this.db.getSettings();
    const platforms = COVER_PLATFORM_ORDER.filter(
      (p) => settings.builtinPlatforms[p] && this.searchers[p]
    );
    if (platforms.length === 0) return null;

    const primaryArtist = track.artist.split(/[、,\/&]/)[0]?.trim() ?? track.artist;
    const query = `${track.title} ${primaryArtist}`.trim();
    const wantAlbum = normalizeText(track.album ?? '');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LOOKUP_TIMEOUT_MS);
    try {
      const batches = await Promise.all(
        platforms.map((p) =>
          this.searchers[p]!(query, 5, controller.signal).catch(() => [] as TrackCandidate[])
        )
      );
      const matches = batches
        .flat()
        .filter((c) => c.picUrl && trackIdentityKey(c) === identity);
      if (matches.length === 0) return null;
      const sameAlbum = wantAlbum ? matches.find((c) => normalizeText(c.album ?? '') === wantAlbum) : undefined;
      return (sameAlbum ?? matches[0]).picUrl ?? null;
    } finally {
      clearTimeout(timer);
    }
  }
}
