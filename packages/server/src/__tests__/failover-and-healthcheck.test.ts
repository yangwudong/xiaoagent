import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TrackCandidate } from '@xiaomusic-listen/shared';
import { AppDatabase } from '../db/index.js';
import { CircuitBreakerManager } from '../resolver/circuit-breaker.js';
import { MusicResolver } from '../resolver/index.js';
import { SourceHost } from '../sources/host.js';

describe('Source Health Check & Automatic Failover', () => {
  let srv: http.Server;
  let port = 0;

  beforeAll(async () => {
    srv = http.createServer((req, res) => {
      if (req.url === '/ok.mp3') {
        res.writeHead(206, {
          'Content-Type': 'audio/mpeg',
          'Content-Range': 'bytes 0-0/100',
          'Content-Length': '1',
        });
        res.end(Buffer.from([0x00]));
        return;
      }
      if (req.url === '/dead.mp3') {
        res.writeHead(403);
        res.end('forbidden');
        return;
      }
      if (req.url === '/html-page') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html>blocked</html>');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    port = (srv.address() as { port: number }).port;
  });

  afterAll(async () => {
    await new Promise<void>((r) => srv.close(() => r()));
  });

  it('auto-fails over across same-platform sources, excludes failed source on retry, and falls back cross-platform', async () => {
    const db = new AppDatabase(':memory:');
    db.updateSettings({ allowPrivateNetwork: true });
    const cb = new CircuitBreakerManager(10);
    const host = new SourceHost(db, cb, () => 10, () => true);
    const resolver = new MusicResolver(db, host, cb);

    const sourceA = `/*
 * @name PrimarySourceA
 * @version 1.0.0
 */
const { EVENT_NAMES, on, send } = globalThis.lx;
on(EVENT_NAMES.request, async ({ source, info }) => {
  if (info.musicInfo.songmid === 'fail-a') throw new Error('Source A upstream error');
  return 'http://127.0.0.1:${port}/ok.mp3?from=A&p=' + source;
});
send(EVENT_NAMES.inited, {
  sources: { kw: { type: 'music', actions: ['musicUrl'], qualitys: ['320k', '128k'] } }
});
`;

    const sourceB = `/*
 * @name BackupSourceB
 * @version 1.0.0
 */
const { EVENT_NAMES, on, send } = globalThis.lx;
on(EVENT_NAMES.request, async ({ source, info }) => {
  if (source === 'kw' && info.musicInfo.songmid === 'fail-both-kw') {
    throw new Error('Source B kw down');
  }
  return 'http://127.0.0.1:${port}/ok.mp3?from=B&p=' + source;
});
send(EVENT_NAMES.inited, {
  sources: {
    kw: { type: 'music', actions: ['musicUrl'], qualitys: ['320k', '128k'] },
    tx: { type: 'music', actions: ['musicUrl'], qualitys: ['320k', '128k'] },
  }
});
`;

    try {
      const sA = await host.importLxSource({ script: sourceA });
      const sB = await host.importLxSource({ script: sourceB });
      await host.patchSource(sA.id, { priority: 10 });
      await host.patchSource(sB.id, { priority: 20 });

      // 1. Source A throws -> automatically switches to Source B on same platform
      const trackFailA: TrackCandidate = {
        id: 'fail-a',
        platform: 'kw',
        title: '晴天',
        artist: '周杰伦',
        durationSec: 269,
        qualities: ['320k'],
        rawMeta: { songmid: 'fail-a' },
      };
      const r1 = await resolver.resolveWithCrossPlatformFallback(trackFailA, [], {
        qualityPref: ['320k', '128k'],
        allowLiveCrossPlatformSearch: false,
      });
      expect(r1.stream.sourceId).toBe(sB.id);
      expect(r1.stream.url).toContain('from=B&p=kw');

      // 2. Fallback with excludeSourceIds skips Source A even when Source A would normally succeed
      const trackNormal: TrackCandidate = {
        id: 'normal-1',
        platform: 'kw',
        title: '晴天',
        artist: '周杰伦',
        durationSec: 269,
        qualities: ['320k'],
        rawMeta: { songmid: 'normal-1' },
      };
      const r2 = await resolver.resolveWithCrossPlatformFallback(trackNormal, [], {
        qualityPref: ['320k'],
        excludeSourceIds: new Set([sA.id]),
        bypassCache: true,
        allowLiveCrossPlatformSearch: false,
      });
      expect(r2.stream.sourceId).toBe(sB.id);

      // 3. All kw sources fail -> automatically switches cross-platform to tx candidate!
      const kwBothFail: TrackCandidate = {
        id: 'fail-both-kw',
        platform: 'kw',
        title: '晴天',
        artist: '周杰伦',
        durationSec: 269,
        qualities: ['320k'],
        rawMeta: { songmid: 'fail-a' }, // fails on A; let's also exclude A or make B fail on kw
      };
      // Force A to fail via excludeSourceIds and B to fail on kw via songmid='fail-both-kw'
      const kwTrack: TrackCandidate = {
        ...kwBothFail,
        id: 'fail-both-kw',
        rawMeta: { songmid: 'fail-both-kw' },
      };
      const txAlt: TrackCandidate = {
        id: 'tx-1',
        platform: 'tx',
        title: '晴天',
        artist: '周杰伦',
        durationSec: 269,
        qualities: ['320k'],
        rawMeta: { songmid: 'tx-1' },
      };
      const r3 = await resolver.resolveWithCrossPlatformFallback(kwTrack, [txAlt], {
        qualityPref: ['320k'],
        excludeSourceIds: new Set([sA.id]),
        allowLiveCrossPlatformSearch: false,
      });
      expect(r3.track.platform).toBe('tx');
      expect(r3.stream.url).toContain('from=B&p=tx');
    } finally {
      await host.stopAll();
      db.close();
    }
  });

  it('tests every declared platform of a source and verifies HTTP URL reachability (distinguishing 206 audio vs 403/HTML)', async () => {
    const db = new AppDatabase(':memory:');
    db.updateSettings({ allowPrivateNetwork: true });
    const cb = new CircuitBreakerManager(10);
    const host = new SourceHost(db, cb, () => 10, () => true);
    const resolver = new MusicResolver(db, host, cb);

    const mixedSource = `/*
 * @name MixedHealthSource
 * @version 1.0.0
 */
const { EVENT_NAMES, on, send } = globalThis.lx;
on(EVENT_NAMES.request, async ({ source }) => {
  if (source === 'kw') return 'http://127.0.0.1:${port}/ok.mp3';
  if (source === 'tx') return 'http://127.0.0.1:${port}/dead.mp3';
  if (source === 'wy') return 'http://127.0.0.1:${port}/html-page';
  throw new Error('unsupported');
});
send(EVENT_NAMES.inited, {
  sources: {
    kw: { type: 'music', actions: ['musicUrl'], qualitys: ['320k'] },
    tx: { type: 'music', actions: ['musicUrl'], qualitys: ['320k'] },
    wy: { type: 'music', actions: ['musicUrl'], qualitys: ['320k'] },
  }
});
`;

    try {
      const s = await host.importLxSource({ script: mixedSource });
      const candidates: TrackCandidate[] = [
        { id: 'k1', platform: 'kw', title: '晴天', artist: '周杰伦', qualities: ['320k'], rawMeta: { songmid: 'k1' } },
        { id: 't1', platform: 'tx', title: '晴天', artist: '周杰伦', qualities: ['320k'], rawMeta: { songmid: 't1' } },
        { id: 'w1', platform: 'wy', title: '晴天', artist: '周杰伦', qualities: ['320k'], rawMeta: { songmid: 'w1' } },
      ];

      const report = await resolver.testSource(s.id, {
        probeUrl: true,
        preloadedCandidates: candidates,
      });

      expect(report.ok).toBe(true);
      expect(report.totalPlatforms).toBe(3);
      expect(report.passedPlatforms).toBe(1);

      const kw = report.platforms.find((p) => p.platform === 'kw')!;
      const tx = report.platforms.find((p) => p.platform === 'tx')!;
      const wy = report.platforms.find((p) => p.platform === 'wy')!;

      expect(kw.ok).toBe(true);
      expect(kw.httpStatus).toBe(206);
      expect(tx.ok).toBe(false);
      expect(tx.error).toContain('403');
      expect(wy.ok).toBe(false);
      expect(wy.error).toContain('HTML');
    } finally {
      await host.stopAll();
      db.close();
    }
  });
});
