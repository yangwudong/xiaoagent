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
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ url, headers, body });
    const json = (status: number, data: unknown, extra: Record<string, string> = {}) =>
      new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...extra } });
    if (url.endsWith('/v1/auth/send-code')) return json(200, { data: { ok: true } });
    if (url.endsWith('/v1/auth/login-with-sms')) {
      if (body.verifyCode !== '123456') return json(400, { message: '验证码错误' });
      return json(200, { data: { user: { nickname: '杰克' } } }, { 'x-jike-access-token': ACCESS1, 'x-jike-refresh-token': REFRESH });
    }
    if (url.endsWith('/app_auth_tokens.refresh')) {
      if (headers['x-jike-refresh-token'] !== REFRESH) return json(401, {});
      validAccess = ACCESS2;
      return json(200, { data: { 'x-jike-access-token': ACCESS2, 'x-jike-refresh-token': REFRESH } });
    }
    if (headers['x-jike-access-token'] !== validAccess) return json(401, { message: 'unauthorized' });
    if (url.endsWith('/v1/episode/list')) {
      const start = body.loadMoreKey ? Number(body.loadMoreKey) : 0;
      const page = all.slice(start, start + (body.limit ?? 50));
      const next = start + page.length;
      return json(200, { data: page, ...(next < all.length ? { loadMoreKey: String(next) } : {}) });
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
    xyz = new XiaoyuzhouClient(db, dir, () => {}, fake.impl);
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

  it('logs in with phone + SMS code, seals tokens, masks the phone', async () => {
    await expect(xyz.login('13812345678', '000000')).rejects.toThrow('验证码错误');
    await xyz.sendCode('+86 138-1234-5678');
    const v = await xyz.login('13812345678', '123456');
    expect(v).toMatchObject({ loggedIn: true, phone: '138****5678', nickname: '杰克' });
    const raw = db.getSettingRaw('xyz_account')!;
    expect(raw).not.toContain(ACCESS1);
    expect(raw).not.toContain(REFRESH);
    expect(raw).not.toContain('13812345678');
    const login = fake.calls.filter((c) => c.url.endsWith('/v1/auth/login-with-sms')).at(-1)!;
    expect(login.headers['User-Agent']).toMatch(/^Xiaoyuzhou\//);
    expect(login.body).toEqual({ areaCode: '+86', mobilePhoneNumber: '13812345678', verifyCode: '123456' });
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
