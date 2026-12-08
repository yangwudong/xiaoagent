import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { TrackCandidate } from '@xiaoagent/shared';
import { AppDatabase } from '../db/index.js';
import { CoverResolver } from '../resolver/cover.js';
import { fillMissingCovers } from '../resolver/matcher.js';

function track(partial: Partial<TrackCandidate>): TrackCandidate {
  return {
    id: partial.id ?? Math.random().toString(36).slice(2),
    platform: partial.platform ?? 'kw',
    title: partial.title ?? '晴天',
    artist: partial.artist ?? '周杰伦',
    album: partial.album,
    picUrl: partial.picUrl,
    qualities: ['128k'],
    rawMeta: {},
  };
}

describe('Cover art fallback', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xa-cover-'));
  afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  it('fills missing covers from the same song on another platform, preferring same album', () => {
    const items = [
      { track: track({ platform: 'kw', title: '晴天', artist: '周杰伦', album: '叶惠美' }) },
      { track: track({ platform: 'wy', title: '晴天', artist: '周杰伦', album: '晴天 (Live)', picUrl: 'https://x/live.jpg' }) },
      { track: track({ platform: 'tx', title: '晴天', artist: '周杰倫', album: '葉惠美', picUrl: 'https://x/yhm.jpg' }) },
      { track: track({ platform: 'kg', title: '晴天 (女声版)', artist: 'GYBeat' }) },
    ];
    fillMissingCovers(items);
    // traditional chars normalize to the same identity + album match wins
    expect(items[0].track.picUrl).toBe('https://x/yhm.jpg');
    // different artist -> no borrowing
    expect(items[3].track.picUrl).toBeUndefined();
  });

  it('looks up covers on other platforms and caches hits and misses in SQLite', async () => {
    const db = new AppDatabase(path.join(tmpDir, 'c.db'));
    let calls = 0;
    const resolver = new CoverResolver(db, {
      wy: async () => {
        calls += 1;
        return [
          track({ platform: 'wy', title: '七里香', artist: '周杰伦', picUrl: 'https://x/qlx.jpg' }),
          track({ platform: 'wy', title: '七里香', artist: '某翻唱', picUrl: 'https://x/cover.jpg' }),
        ];
      },
    });

    const [a, b] = await Promise.all([
      resolver.lookup({ title: '七里香', artist: '周杰伦' }),
      resolver.lookup({ title: '七里香', artist: '周杰伦' }),
    ]);
    expect(a).toBe('https://x/qlx.jpg');
    expect(b).toBe('https://x/qlx.jpg');
    expect(calls).toBe(1); // coalesced

    expect(await resolver.lookup({ title: '七里香', artist: '周杰伦' })).toBe('https://x/qlx.jpg');
    expect(calls).toBe(1); // served from SQLite

    expect(await resolver.lookup({ title: '不存在的歌', artist: '无名' })).toBeNull();
    expect(db.getCachedCover('不存在的歌::无名')?.picUrl).toBeNull();
    db.close();
  });
});
