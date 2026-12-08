import type { BuiltinPlatform, TrackCandidate } from '@xiaomusic-listen/shared';
import { searchKg } from './platforms/kg.js';
import { searchKw } from './platforms/kw.js';
import { searchMg } from './platforms/mg.js';
import { searchTx } from './platforms/tx.js';
import { searchWy } from './platforms/wy.js';

export type PlatformSearchFn = (
  query: string,
  limit: number,
  signal?: AbortSignal
) => Promise<TrackCandidate[]>;

export const BUILTIN_SEARCHERS: Record<BuiltinPlatform, PlatformSearchFn> = {
  kw: searchKw,
  tx: searchTx,
  wy: searchWy,
  kg: searchKg,
  mg: searchMg,
};

export async function searchBuiltinPlatforms(
  query: string,
  enabledPlatforms: Record<BuiltinPlatform, boolean>,
  options: { limitPerPlatform?: number; timeoutMs?: number } = {}
): Promise<TrackCandidate[]> {
  const limit = options.limitPerPlatform ?? 10;
  const timeoutMs = options.timeoutMs ?? 1500;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const platforms = (Object.keys(BUILTIN_SEARCHERS) as BuiltinPlatform[]).filter(
    (p) => enabledPlatforms[p]
  );

  try {
    const batches = await Promise.all(
      platforms.map((p) =>
        BUILTIN_SEARCHERS[p](query, limit, controller.signal).catch(() => [] as TrackCandidate[])
      )
    );
    return batches.flat();
  } finally {
    clearTimeout(timer);
  }
}
