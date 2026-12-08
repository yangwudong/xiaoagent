import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TrackCandidate } from '@xiaoagent/shared';
import { CircuitBreakerManager } from '../resolver/circuit-breaker.js';
import { parseMusicQuery, scoreAndRankCandidates, selectArtistQueueTracks } from '../resolver/matcher.js';
import { AudioFileCache } from '../stream/cache.js';
import { StreamProxy } from '../stream/proxy.js';

describe('CircuitBreaker, Matcher, and Range StreamProxy', () => {
  it('opens circuit at >50% failure rate (>=5 samples), coalesces concurrent requests', async () => {
    const cb = new CircuitBreakerManager(10);
    const t = 1_000_000;
    cb.recordOutcome('s1', true, t);
    cb.recordOutcome('s1', true, t + 1);
    cb.recordOutcome('s1', false, t + 2);
    cb.recordOutcome('s1', false, t + 3);
    expect(cb.canAttempt('s1', t + 4)).toBe(true); // only 4 samples
    cb.recordOutcome('s1', false, t + 4); // 3/5 = 60% failure -> OPEN
    expect(cb.canAttempt('s1', t + 5)).toBe(false);
    // After 5 minutes -> half-open probe allowed
    expect(cb.canAttempt('s1', t + 5 * 60 * 1000 + 10)).toBe(true);

    let runs = 0;
    const [a, b] = await Promise.all([
      cb.coalesce('k1', async () => {
        runs += 1;
        await new Promise((r) => setTimeout(r, 30));
        return 'ok';
      }),
      cb.coalesce('k1', async () => {
        runs += 1;
        return 'ok';
      }),
    ]);
    expect(a).toBe('ok');
    expect(b).toBe('ok');
    expect(runs).toBe(1);
  });

  it('ranks studio original above Live/preview versions and deduplicates artist tracks', () => {
    expect(parseMusicQuery('周杰伦的晴天')).toMatchObject({ artistHint: '周杰伦', titleHint: '晴天' });

    const candidates: TrackCandidate[] = [
      { id: '1', platform: 'kw', title: '晴天 (Live)', artist: '周杰伦', durationSec: 270, qualities: ['320k'], rawMeta: {} },
      { id: '2', platform: 'kw', title: '晴天', artist: '周杰伦', durationSec: 25, qualities: ['320k'], rawMeta: {} }, // preview <30s
      { id: '3', platform: 'tx', title: '晴天', artist: '周杰伦', durationSec: 269, qualities: ['320k'], rawMeta: {} },
      { id: '4', platform: 'wy', title: '七里香', artist: '周杰伦', durationSec: 299, qualities: ['320k'], rawMeta: {} },
      { id: '5', platform: 'kw', title: '七里香 (伴奏)', artist: '周杰伦', durationSec: 299, qualities: ['320k'], rawMeta: {} },
    ];

    const ranked = scoreAndRankCandidates(candidates, '周杰伦 晴天', 'song');
    expect(ranked[0].track.id).toBe('3');

    const artistQueue = selectArtistQueueTracks(candidates, '周杰伦', '晴天', 10);
    expect(artistQueue.map((t) => t.id)).toEqual(['4']); // excludes 晴天, Live, preview, 伴奏

    // Cross-platform popularity consensus picks 筷子兄弟 over obscure single-platform match 自然卷
    const xpg: TrackCandidate[] = [
      { id: 'm1', platform: 'mg', title: '小苹果', artist: '自然卷', durationSec: 146, qualities: ['320k'], rawMeta: {} },
      { id: 'k1', platform: 'kw', title: '小苹果', artist: '筷子兄弟', durationSec: 213, qualities: ['320k'], rawMeta: {} },
      { id: 't1', platform: 'tx', title: '小苹果', artist: '筷子兄弟', durationSec: 213, qualities: ['320k'], rawMeta: {} },
      { id: 'g1', platform: 'kg', title: '小苹果', artist: '筷子兄弟', durationSec: 213, qualities: ['320k'], rawMeta: {} },
    ];
    const xpgRanked = scoreAndRankCandidates(xpg, '小苹果', 'song');
    expect(xpgRanked[0].track.artist).toBe('筷子兄弟');
  });

  describe('StreamProxy Range passthrough, consistency check & full-cache fallback', () => {
    const payloadA = Buffer.alloc(1024, 0x41);
    const payloadB = Buffer.alloc(2048, 0x42); // different length!
    let upstream: http.Server;
    let upstreamPort = 0;
    let expireA = false;
    let tmpDir = '';

    beforeAll(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xl-proxy-test-'));
      upstream = http.createServer((req, res) => {
        if (req.url === '/range-a') {
          if (expireA) {
            res.writeHead(403);
            res.end('expired');
            return;
          }
          const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
          const s = m ? Number(m[1]) : 0;
          const e = m && m[2] ? Number(m[2]) : payloadA.length - 1;
          res.writeHead(m ? 206 : 200, {
            'Content-Type': 'audio/mpeg',
            'Accept-Ranges': 'bytes',
            'Content-Length': e - s + 1,
            ...(m ? { 'Content-Range': `bytes ${s}-${e}/${payloadA.length}` } : {}),
            ETag: '"etag-a"',
          });
          res.end(payloadA.subarray(s, e + 1));
          return;
        }
        if (req.url === '/range-b-diff-len') {
          const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
          const s = m ? Number(m[1]) : 0;
          const e = m && m[2] ? Number(m[2]) : payloadB.length - 1;
          res.writeHead(m ? 206 : 200, {
            'Content-Type': 'audio/mpeg',
            'Accept-Ranges': 'bytes',
            'Content-Length': e - s + 1,
            ...(m ? { 'Content-Range': `bytes ${s}-${e}/${payloadB.length}` } : {}),
          });
          res.end(payloadB.subarray(s, e + 1));
          return;
        }
        if (req.url === '/no-range') {
          res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
          res.end(payloadA);
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
      upstreamPort = (upstream.address() as { port: number }).port;
    });

    afterAll(async () => {
      await new Promise<void>((r) => upstream.close(() => r()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('passes through 206 Range, emits readToEnd, and returns 502 on Range consistency mismatch', async () => {
      let readToEndAudioId: string | null = null;
      const cache = new AudioFileCache(tmpDir, () => 50 * 1024 * 1024);
      const proxy = new StreamProxy({
        cache,
        allowPrivateNetwork: () => true,
        reResolveSameSource: async () => ({
          url: `http://127.0.0.1:${upstreamPort}/range-b-diff-len`,
          quality: '320k',
          sourceId: 's1',
        }),
        onReadToEnd: (_dev, audioId) => {
          readToEndAudioId = audioId;
        },
      });

      const app = Fastify();
      app.get<{ Params: { token: string } }>('/s/:token', async (req, reply) => {
        await proxy.handleRequest(req, reply);
        return reply;
      });
      await app.ready();

      const track: TrackCandidate = {
        id: 't1',
        platform: 'kw',
        title: 'Test',
        artist: 'A',
        qualities: ['320k'],
        rawMeta: {},
      };

      // 1. Direct passthrough + readToEnd
      expireA = false;
      const rec = proxy.createStreamToken({
        deviceId: 'dev1',
        audioId: 'xl-1-1',
        track,
        stream: { url: `http://127.0.0.1:${upstreamPort}/range-a`, quality: '320k', sourceId: 's1' },
      });

      const r1 = await app.inject({
        method: 'GET',
        url: `/s/${rec.token}`,
        headers: { range: 'bytes=0-511' },
      });
      expect(r1.statusCode).toBe(206);
      expect(r1.rawPayload.length).toBe(512);
      expect(readToEndAudioId).toBeNull();

      const r2 = await app.inject({
        method: 'GET',
        url: `/s/${rec.token}`,
        headers: { range: 'bytes=512-1023' },
      });
      expect(r2.statusCode).toBe(206);
      expect(readToEndAudioId).toBe('xl-1-1');

      // 2. Upstream expires (403) and re-resolved URL has DIFFERENT Content-Length -> 502 + token invalidated
      expireA = true;
      const r3 = await app.inject({
        method: 'GET',
        url: `/s/${rec.token}`,
        headers: { range: 'bytes=0-100' },
      });
      expect(r3.statusCode).toBe(502);
      expect(proxy.getToken(rec.token)).toBeUndefined();

      // 3. Non-range upstream triggers full-cache fallback and serves clean 206 Range
      const recNoRange = proxy.createStreamToken({
        deviceId: 'dev1',
        audioId: 'xl-2-2',
        track: { ...track, id: 't2' },
        stream: { url: `http://127.0.0.1:${upstreamPort}/no-range`, quality: '320k', sourceId: 's1' },
      });
      const r4 = await app.inject({
        method: 'GET',
        url: `/s/${recNoRange.token}`,
        headers: { range: 'bytes=100-199' },
      });
      expect(r4.statusCode).toBe(206);
      expect(r4.headers['content-range']).toBe('bytes 100-199/1024');
      expect(r4.rawPayload.length).toBe(100);

      await app.close();
    });
  });
});
