import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppDatabase } from '../db/index.js';
import { PodcastService } from '../media/podcasts.js';
import { XiaoyuzhouClient, xyzPidFromUrl } from '../media/xiaoyuzhou.js';

const PID = '6013f9f58e2f7ee375cf4216';
const ACCESS1 = '{{SECRET_eymg7x21}}';
const ACCESS2 = '{{SECRET_74zk3lnn}}';
const REFRESH = '{{SECRET_wdomnhjm}}';

/** Minimal fake of the 小宇宙 app API (shapes from xiaoyuzhou-desktop). */
function fakeXyz() {
  const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
  let validAccess = ACCESS1;
  const ep = (i: number) => ({
    eid: `e${String(i).padStart(3, '0')}`,
    title: `E${i} 第${i}期`,
    pubDate: new Date(Date.UTC(2026, 0, 1) + i * 86400_000).toISOString(),
    duration: 3600 + i,
    media: { source: { url: `https://media.xyzcdn.net/${PID}/ep${i}.m4a` } },
    podcast: { pid: PID, title: '知行小酒馆', author: '有知有行', image: { picUrl: 'https://img/z.jpg' } },
  });
  const all = Array.from({ length: 120 }, (_, i) => ep(120 - i)); // newest first, 120 > Apple's cap in this test
  let qrPolls = 0;
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ url, headers, body });
    const json = (status: number, data: unknown, extra: Record<string, string> = {}) =>
      new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...extra } });
    // web QR login (accounts.xiaoyuzhoufm.com / web-api)
    if (url === 'https://accounts.xiaoyuzhoufm.com/login') return new Response('<script type="module" src="/assets/index-Abc12345.js"></script>');
    if (url === 'https://accounts.xiaoyuzhoufm.com/assets/index-Abc12345.js')
      return new Response('const foo=1,xwe="appid123456";headers:{"x-midway-app-id":xwe}');
    if (url.endsWith('/v1/auth/qrcode/create')) {
      if (headers['x-midway-app-id'] !== 'appid123456' || body.clientId !== 'xyz-web') return json(400, { message: 'bad app' });
      return json(200, { id: 'qr1', url: 'https://www.xiaoyuzhoufm.com/qr?id=qr1' }, { 'set-cookie': 'sid=abc; Path=/; HttpOnly' });
    }
    if (url.endsWith('/v1/auth/qrcode/login')) {
      if (body.id !== 'qr1' || !String(headers.Cookie ?? '').includes('sid=abc')) return json(401, { code: 21 });
      qrPolls++;
      if (qrPolls === 1) return json(200, { status: 'WAITTING' });
      if (qrPolls === 2) return json(200, { status: 'SCANNED' });
      const h = new Headers({ 'content-type': 'application/json' });
      h.append('set-cookie', `x-jike-access-token=${ACCESS1}; Domain=.xiaoyuzhoufm.com; Path=/`);
      h.append('set-cookie', `x-jike-refresh-token=${REFRESH}; Domain=.xiaoyuzhoufm.com; Path=/`);
      return new Response(JSON.stringify({ status: 'CONFIRMED' }), { status: 200, headers: h });
    }
    if (url.endsWith('/web/user/get-me')) return json(200, { data: { nickname: '杰克' } });
    if (url.endsWith('/app_auth_tokens.refresh')) {
      if (headers['x-jike-refresh-token'] !== REFRESH) return json(401, {});
      validAccess = ACCESS2;
      return json(200, { data: { 'x-jike-access-token': ACCESS2, 'x-jike-refresh-token': REFRESH } });
    }
    if (headers['x-jike-access-token'] !== validAccess) return json(401, { message: 'unauthorized' });
    if (url.endsWith('/v1/episode/list')) {
      // real API: 15 per page regardless of limit; cursor is an object {direction, pubDate, id}
      const start = body.loadMoreKey ? Number(body.loadMoreKey.id) : 0;
      const page = all.slice(start, start + 15);
      const next = start + page.length;
      const key = { direction: 'NEXT', pubDate: page.at(-1)?.pubDate, id: String(next) };
      return json(200, { data: page, total: all.length, ...(next < all.length ? { loadMoreKey: key, loadNextKey: key } : {}) });
    }
    if (url.endsWith('/v1/search/create')) return json(200, { data: [{ type: 'PODCAST', pid: PID, title: '知行小酒馆', author: '有知有行', episodeCount: 120 }] });
    if (url.endsWith('/v1/subscription/list')) return json(200, { data: [{ pid: PID, title: '知行小酒馆' }, { pid: 'a'.repeat(24), title: '另一档' }] });
    return json(404, {});
  }) as typeof fetch;
  return { impl, calls, expireAccess: () => (validAccess = 'rotated') };
}

describe('小宇宙 account (ADR-011)', () => {
  let dir: string;
  let db: AppDatabase;
  const fake = fakeXyz();
  let xyz: XiaoyuzhouClient;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xa-xyz-'));
    db = new AppDatabase(path.join(dir, 'db.sqlite'));
    xyz = new XiaoyuzhouClient(db, dir, () => {}, fake.impl, 0);
  });
  afterAll(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('extracts the pid from web links and Apple-listed audio URLs', () => {
    expect(xyzPidFromUrl(`https://www.xiaoyuzhoufm.com/podcast/${PID}?s=abc`)).toBe(PID);
    expect(xyzPidFromUrl(`https://dts-api.xiaoyuzhoufm.com/track/${PID}/6b10050a8b841ef58e5127c2/media.xyzcdn.net/${PID}/x.m4a`)).toBe(PID);
    expect(xyzPidFromUrl('https://example.com/feed.xml')).toBeNull();
  });

  it('logs in by scanning a QR code; tokens come from Set-Cookie and are sealed', async () => {
    const start = await xyz.startQrLogin();
    expect(start.url).toBe('https://www.xiaoyuzhoufm.com/qr?id=qr1');
    expect(await xyz.pollQrLogin(start.sessionId)).toEqual({ status: 'WAITTING' });
    expect(await xyz.pollQrLogin(start.sessionId)).toEqual({ status: 'SCANNED' });
    const done = await xyz.pollQrLogin(start.sessionId);
    expect(done.status).toBe('CONFIRMED');
    expect(done.account).toMatchObject({ loggedIn: true, nickname: '杰克' });
    const raw = db.getSettingRaw('xyz_account')!;
    expect(raw).not.toContain(ACCESS1);
    expect(raw).not.toContain(REFRESH);
    // the session is single-use
    expect(await xyz.pollQrLogin(start.sessionId)).toEqual({ status: 'EXPIRED' });
    expect(await xyz.pollQrLogin('made-up')).toEqual({ status: 'EXPIRED' });
  });

  it('pages through the full episode list and refreshes the token once on 401', async () => {
    fake.expireAccess();
    const { podcast, episodes } = await xyz.listEpisodes(PID);
    expect(podcast).toMatchObject({ pid: PID, title: '知行小酒馆', imageUrl: 'https://img/z.jpg' });
    expect(episodes).toHaveLength(120);
    expect(episodes[0]).toMatchObject({ eid: 'e120', durationSec: 3720 });
    expect(fake.calls.some((c) => c.url.endsWith('/app_auth_tokens.refresh'))).toBe(true);
    expect(fake.calls.filter((c) => c.url.endsWith('/v1/episode/list')).at(-1)!.headers['x-jike-access-token']).toBe(ACCESS2);
  });

  it('upgrades an Apple-directory subscription of the same show to the full 小宇宙 list', async () => {
    const svc = new PodcastService(db, () => {});
    svc.setXiaoyuzhou(xyz);
    // existing row as created by the Apple fallback: feed is the blocked xyzfm RSS, audio on dts-api
    db.db.prepare("INSERT INTO podcasts (id, feed_url, title, created_at) VALUES ('pod_old', 'https://feed.xyzfm.space/j8yp8gxkmgqr', '知行小酒馆', 1)").run();
    db.db
      .prepare("INSERT INTO podcast_episodes (id, podcast_id, guid, title, url) VALUES ('pe1', 'pod_old', 'g', 'x', ?)")
      .run(`https://dts-api.xiaoyuzhoufm.com/track/${PID}/abc/media.xyzcdn.net/${PID}/x.m4a`);
    const p = await svc.subscribeXyz(PID);
    expect(p.id).toBe('pod_old');
    expect(p.episodeCount).toBe(121); // 120 from 小宇宙 + the old Apple row (kept; progress ids stay valid)
    // refresh of the blocked RSS now goes through the account
    await svc.refresh('pod_old');
    expect(svc.get('pod_old')!.lastError).toBeNull();
    // a pasted 小宇宙 web link subscribes the same show
    expect((await svc.subscribe({ feedUrl: `https://www.xiaoyuzhoufm.com/podcast/${PID}` })).id).toBe('pod_old');
  });

  it('search and subscriptions', async () => {
    expect((await xyz.searchPodcasts('知行'))[0]).toMatchObject({ pid: PID, episodeCount: 120 });
    expect((await xyz.listSubscriptions()).map((p) => p.title)).toEqual(['知行小酒馆', '另一档']);
  });

  it('a failed refresh marks the account expired; logout clears it', async () => {
    const dead = new XiaoyuzhouClient(db, dir, () => {}, (async (u: RequestInfo | URL) =>
      new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } })) as typeof fetch);
    await expect(dead.listEpisodes(PID)).rejects.toThrow(/过期/);
    expect(dead.view()).toMatchObject({ loggedIn: false, expired: true });
    dead.logout();
    expect(dead.view()).toMatchObject({ loggedIn: false, expired: false, phone: null });
    const svc = new PodcastService(db, () => {});
    svc.setXiaoyuzhou(dead);
    await expect(svc.subscribe({ feedUrl: `https://www.xiaoyuzhoufm.com/podcast/${PID}` })).rejects.toThrow(/登录小宇宙/);
  });
});

describe('merged podcast search (Apple + 小宇宙)', () => {
  it('merges the same show, keeps unique ones from both, marks subscriptions', async () => {
    const { mergePodcastSearch } = await import('../media/podcasts.js');
    const apple = [
      { appleId: '1559695855', title: '知行小酒馆', author: '有知有行', feedUrl: 'https://feed.xyzfm.space/j8yp8gxkmgqr', artworkUrl: 'https://a/1.jpg', episodeCount: 200, genre: '投资' },
      { appleId: '1341481060', title: '忽左忽右', author: 'JustPod', feedUrl: 'http://www.ximalaya.com/album/12817863.xml', artworkUrl: null, episodeCount: 587, genre: '历史' },
    ];
    const xyz = [
      { pid: PID, title: '知行小酒馆', author: '有知有行', imageUrl: 'https://x/1.jpg', description: null, episodeCount: 280, subscriptionCount: 1 },
      { pid: 'b'.repeat(24), title: '只在小宇宙', author: '某人', imageUrl: null, description: null, episodeCount: 9, subscriptionCount: 1 },
    ];
    const merged = mergePodcastSearch(apple, xyz, (h) => (h.feedUrls.some((f) => f.includes('ximalaya')) ? 'pod_hz' : null));
    // interleaved by relevance: 小宇宙 #1, Apple #1 (merged into it), 小宇宙 #2, Apple #2
    expect(merged.map((r) => [r.title, r.sources.join('+'), r.episodeCount])).toEqual([
      ['知行小酒馆', 'xiaoyuzhou+apple', 280],
      ['只在小宇宙', 'xiaoyuzhou', 9],
      ['忽左忽右', 'apple', 587],
    ]);
    expect(merged[0]).toMatchObject({ xyzPid: PID, appleId: '1559695855', feedUrl: 'https://feed.xyzfm.space/j8yp8gxkmgqr', artworkUrl: 'https://x/1.jpg' });
    expect(merged.find((r) => r.title === '忽左忽右')!.subscribedId).toBe('pod_hz');
  });
});
