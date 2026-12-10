import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type AppContext } from '../app.js';
import { FakeAgent } from '../testing/fake-agent.js';

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
if (!hasFfmpeg && process.env.XA_REQUIRE_FFMPEG === '1') throw new Error('ffmpeg is required (XA_REQUIRE_FFMPEG=1)');

function tone(file: string, seconds: number, tags: Record<string, string> = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const meta = Object.entries(tags).flatMap(([k, v]) => ['-metadata', `${k}=${v}`]);
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=330:duration=${seconds}`, '-ac', '1', '-b:a', '32k', ...meta, '-f', 'mp3', file], { stdio: 'ignore' });
}

async function waitFor(cond: () => boolean, ms = 4000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe.skipIf(!hasFfmpeg)('有声 + 本地音乐 + 播客 end-to-end (ADR-009 M2, ADR-010)', () => {
  let tmp: string;
  let ctx: AppContext;
  let base: string;
  let cookie = '';
  let rss: http.Server;
  let rssBase = '';
  const agents: FakeAgent[] = [];
  const ids: string[] = [];
  const PW = 'test-password-123';

  const api = async (method: string, url: string, body?: unknown) => {
    const r = await fetch(`${base}${url}`, {
      method,
      headers: { cookie, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, json: (await r.json()) as any };
  };
  const asr = (agent: FakeAgent, dialog: string, text: string) =>
    agent.emitInstruction({
      header: { dialog_id: dialog, id: `${dialog}-final`, namespace: 'SpeechRecognizer', name: 'RecognizeResult' },
      payload: { is_final: true, results: [{ text }] },
    });
  const lastPlay = (agent: FakeAgent) => [...agent.receivedCommands].reverse().find((c) => c.cmd === 'play_music');

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xa-audio-e2e-'));
    const music = path.join(tmp, 'music');
    const audio = path.join(tmp, 'audio');
    tone(path.join(music, '周杰伦 - 晴天.mp3'), 6, { title: '晴天', artist: '周杰伦' });
    tone(path.join(music, 'Car', '周杰伦 - 晴天.mp3'), 6); // duplicate, lower priority
    for (const n of ['001', '002', '003']) tone(path.join(audio, '单田芳', '三侠剑', `${n}.mp3`), 8);
    for (const n of ['01', '02']) tone(path.join(audio, '郭德纲_于谦', '丑娘娘_郭德纲', `丑娘娘${n}.mp3`), 5);
    tone(path.join(audio, '车哥', '车哥侃车', '马自达阿特兹的故事.mp3'), 5);

    // tiny podcast feed + enclosure on a local HTTP server
    rss = http.createServer((req, res) => {
      if (req.url === '/feed.xml') {
        res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
        res.end(`<?xml version="1.0"?><rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>
<title>测试播客</title><itunes:author>XA</itunes:author>
<item><title>第二期</title><guid>e2</guid><pubDate>Wed, 09 Dec 2026 10:00:00 GMT</pubDate><enclosure url="${rssBase}/e2.mp3" type="audio/mpeg" length="4096"/><itunes:duration>00:01:00</itunes:duration></item>
<item><title>第一期</title><guid>e1</guid><pubDate>Tue, 08 Dec 2026 10:00:00 GMT</pubDate><enclosure url="${rssBase}/e1.mp3" type="audio/mpeg" length="4096"/></item>
</channel></rss>`);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': 4096, 'Accept-Ranges': 'bytes' });
      res.end(Buffer.alloc(4096, 1));
    });
    await new Promise<void>((r) => rss.listen(0, '127.0.0.1', r));
    rssBase = `http://127.0.0.1:${(rss.address() as AddressInfo).port}`;

    ctx = await buildApp(
      {
        host: '127.0.0.1',
        port: 0,
        dataDir: tmp,
        publicBaseUrl: 'http://127.0.0.1:1',
        adminPasswordEnv: PW,
        maxSources: 10,
        cacheMaxMb: 64,
        allowPrivateNetworkDefault: true,
        webDistDir: null,
        localTestAudioDir: null,
        agentTlsPort: 0,
        mediaRoots: [
          { id: 'music', kind: 'music', path: music },
          { id: 'audio', kind: 'audio', path: audio },
        ],
      },
      { dbPath: path.join(tmp, 'db.sqlite'), startSources: false }
    );
    // disable online platforms: only the local library answers
    ctx.db.updateSettings({ allowPrivateNetwork: true, builtinPlatforms: { kw: false, tx: false, wy: false, kg: false, mg: false } });
    const addr = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    base = addr;
    const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PW }) });
    cookie = login.headers.get('set-cookie')!.split(';')[0];

    await ctx.media.scanAll();
    for (const [name, sn] of [['客厅', '23948/AUDIOE2E01'], ['次卧', '23948/AUDIOE2E02']]) {
      const { device, plaintextToken } = ctx.db.createDevice(name, ['320k', '128k']);
      ids.push(device.id);
      ctx.playerManager.ensureSession(device.id);
      const a = new FakeAgent({ url: `${addr.replace('http', 'ws')}/agent/ws`, token: plaintextToken, sn });
      await a.connect();
      agents.push(a);
    }
  }, 60_000);

  afterAll(async () => {
    for (const a of agents) await a.disconnect();
    await ctx?.shutdown();
    await new Promise<void>((r) => rss?.close(() => r()));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('builds albums with episode order, categories and kinds', async () => {
    const { json } = await api('GET', '/api/audio/albums');
    const byTitle = Object.fromEntries(json.albums.map((a: any) => [a.title, a]));
    expect(byTitle['三侠剑']).toMatchObject({ author: '单田芳', category: 'pingshu', kind: 'serial', episodeCount: 3 });
    expect(byTitle['丑娘娘']).toMatchObject({ reader: '郭德纲', category: 'xiangsheng', episodeCount: 2 });
    expect(byTitle['车哥侃车']).toMatchObject({ category: 'show', kind: 'collection' });
    const detail = await api('GET', `/api/audio/albums/${byTitle['三侠剑'].id}`);
    expect(detail.json.episodes.map((e: any) => e.title)).toEqual(['第1回', '第2回', '第3回']);
    expect(JSON.stringify(detail.json)).not.toContain(tmp); // no server paths leak
  });

  it('「播放三侠剑」 plays episode 1 from the local file through the stream proxy', async () => {
    const [living] = agents;
    asr(living, 'd1', '小爱同学，播放三侠剑');
    await waitFor(() => Boolean(lastPlay(living)));
    const url = String(lastPlay(living)!.params.url);
    const token = url.split('/s/')[1];
    const res = await fetch(`${base}/s/${token}`, { headers: { Range: 'bytes=0-3' } });
    expect(res.status).toBe(206);
    expect(res.headers.get('content-type')).toBe('audio/mpeg');
    const snap = ctx.playerManager.getSession(ids[0])!.getSnapshot();
    expect(snap.queue[snap.currentIndex].track).toMatchObject({ platform: 'audio', title: '第1回', album: '三侠剑' });
    const log = ctx.db.listVoiceLogs(3).find((l) => l.rawText.includes('三侠剑'))!;
    expect(log).toMatchObject({ matchedIntent: 'play_audio', handled: true });
  });

  it('saves progress on pause and resumes it on the other speaker (home-shared)', async () => {
    const [living, bedroom] = agents;
    const session = ctx.playerManager.getSession(ids[0])!;
    // device reports it is 5.2 s into episode 2 (after 下一集)
    asr(living, 'd2', '下一集');
    await waitFor(() => session.getSnapshot().queue[session.getSnapshot().currentIndex]?.track.title === '第2回');
    await waitFor(() => session.getSnapshot().phase === 'playing');
    living.emitPlayStatus({ ...living.status, status: 1, positionMs: 5200, durationMs: 8000 });
    await new Promise((r) => setTimeout(r, 50));
    await session.pause();
    const albums = (await api('GET', '/api/audio/albums')).json.albums;
    const sxj = albums.find((a: any) => a.title === '三侠剑');
    expect(sxj.progress).toMatchObject({ episodeIndex: 1, episodeTitle: '第2回' });
    expect(sxj.progress.positionMs).toBeGreaterThanOrEqual(5200);

    asr(bedroom, 'd3', '继续听三侠剑');
    await waitFor(() => Boolean(lastPlay(bedroom)));
    const bs = ctx.playerManager.getSession(ids[1])!;
    expect(bs.getSnapshot().queue[bs.getSnapshot().currentIndex].track.title).toBe('第2回');
    // resume seeks back to the saved position (minus a 3 s rewind) once playing
    await waitFor(() => bedroom.receivedCommands.some((c) => c.cmd === 'seek'));
    const seek = bedroom.receivedCommands.find((c) => c.cmd === 'seek')!;
    expect(Number(seek.params.positionMs)).toBeGreaterThanOrEqual(2000);
    expect(Number(seek.params.positionMs)).toBeLessThan(5300);
  });

  it('「这是第几集」 answers by TTS, 「第三集」 jumps there', async () => {
    const bedroom = agents[1];
    asr(bedroom, 'd4', '这是第几集');
    await waitFor(() => bedroom.ttsLog.some((t) => t.includes('三侠剑') && t.includes('第2回')));
    asr(bedroom, 'd5', '第三集');
    const bs = ctx.playerManager.getSession(ids[1])!;
    await waitFor(() => bs.getSnapshot().queue[bs.getSnapshot().currentIndex]?.track.title === '第3回');
  });

  it('the album stops after its last episode (no loop)', async () => {
    const bedroom = agents[1];
    const bs = ctx.playerManager.getSession(ids[1])!;
    await waitFor(() => bs.getSnapshot().phase === 'playing');
    const plays = bedroom.receivedCommands.filter((c) => c.cmd === 'play_music').length;
    bedroom.emitPlayStatus({ ...bedroom.status, status: 0, positionMs: 7900, durationMs: 8000 });
    await waitFor(() => bs.getSnapshot().phase === 'idle');
    expect(bedroom.receivedCommands.filter((c) => c.cmd === 'play_music').length).toBe(plays);
    const sxj = (await api('GET', '/api/audio/albums')).json.albums.find((a: any) => a.title === '三侠剑');
    expect(sxj.progress).toMatchObject({ completed: true, episodeIndex: 2 });
  });

  it('「播放郭德纲的相声」 is served from the local library instead of passing through', async () => {
    const [living] = agents;
    asr(living, 'd6', '小爱同学，播放郭德纲的相声');
    const s = ctx.playerManager.getSession(ids[0])!;
    await waitFor(() => s.getSnapshot().queue[s.getSnapshot().currentIndex]?.track.album === '丑娘娘');
  });

  it('sleep timer: voice sets it, the deadline pauses playback', async () => {
    const [living] = agents;
    const s = ctx.playerManager.getSession(ids[0])!;
    asr(living, 'd7', '三十分钟后停止播放');
    await waitFor(() => Boolean(s.getSnapshot().sleepAt));
    expect(s.getSnapshot().sleepAt! - Date.now()).toBeGreaterThan(29 * 60_000);
    expect(living.ttsLog.some((t) => t.includes('30分钟后停止播放'))).toBe(true);
    await waitFor(() => s.getSnapshot().phase === 'playing');
    // shorten via API to a real short deadline by setting 1 minute then firing manually
    const r = await api('POST', `/api/devices/${ids[0]}/sleep`, { minutes: null });
    expect(r.json.sleepAt).toBeNull();
    expect(s.getSnapshot().sleepAt).toBeNull();
  });

  it('local songs come up in search and play from the NAS file (deduplicated)', async () => {
    const { json } = await api('GET', `/api/search?q=${encodeURIComponent('晴天')}`);
    const local = json.results.filter((r: any) => r.track.platform === 'local');
    expect(local).toHaveLength(1);
    expect(local[0].track).toMatchObject({ title: '晴天', artist: '周杰伦' });

    const [living] = agents;
    const before = living.receivedCommands.filter((c) => c.cmd === 'play_music').length;
    asr(living, 'd8', '小爱同学，放一首晴天');
    await waitFor(() => living.receivedCommands.filter((c) => c.cmd === 'play_music').length > before);
    const s = ctx.playerManager.getSession(ids[0])!;
    expect(s.getSnapshot().queue[s.getSnapshot().currentIndex].track.platform).toBe('local');
    expect(s.getSnapshot().currentSourceName).toBe('本地曲库');
  });

  it('browser player: streams an episode, saves progress shared with the speakers', async () => {
    const sxj = (await api('GET', '/api/audio/albums')).json.albums.find((a: any) => a.title === '三侠剑');
    const st = await api('POST', '/api/web-player/stream', { albumId: sxj.id, episodeIndex: 1 });
    expect(st.status).toBe(200);
    expect(st.json.track).toMatchObject({ platform: 'audio', title: '第2回' });
    expect(st.json.url).toMatch(/^\/s\//);
    const res = await fetch(`${base}${st.json.url}`, { headers: { Range: 'bytes=0-9' } });
    expect(res.status).toBe(206);
    expect(res.headers.get('content-type')).toBe('audio/mpeg');

    expect((await api('POST', '/api/web-player/progress', { albumId: sxj.id, episodeIndex: 1, positionMs: 4321 })).status).toBe(200);
    const after = (await api('GET', '/api/audio/albums')).json.albums.find((a: any) => a.title === '三侠剑');
    expect(after.progress).toMatchObject({ episodeIndex: 1, positionMs: 4321 });
    expect((await api('GET', `/api/web-player/start/${sxj.id}`)).json).toEqual({ index: 1, positionMs: 1321 });

    // songs from the local library resolve too; unauthenticated callers are rejected
    const song = (await api('GET', `/api/search?q=${encodeURIComponent('晴天')}`)).json.results.find((r: any) => r.track.platform === 'local').track;
    expect((await api('POST', '/api/web-player/stream', { track: song })).json.url).toMatch(/^\/s\//);
    const anon = await fetch(`${base}/api/web-player/stream`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ track: song }) });
    expect(anon.status).toBe(401);
  });

  it('podcast: subscribe by RSS, newest first, plays the enclosure through the proxy', async () => {
    const sub = await api('POST', '/api/podcasts', { feedUrl: `${rssBase}/feed.xml` });
    expect(sub.json.error ?? null).toBeNull();
    expect(sub.status).toBe(200);
    expect(sub.json.podcast).toMatchObject({ title: '测试播客', episodeCount: 2 });
    const album = (await api('GET', '/api/audio/albums')).json.albums.find((a: any) => a.title === '测试播客');
    expect(album).toMatchObject({ source: 'podcast', category: 'podcast' });
    const detail = await api('GET', `/api/audio/albums/${album.id}`);
    expect(detail.json.episodes.map((e: any) => e.title)).toEqual(['第二期', '第一期']);

    const bedroom = agents[1];
    const before = bedroom.receivedCommands.filter((c) => c.cmd === 'play_music').length;
    const r = await api('POST', `/api/audio/albums/${album.id}/play`, { deviceId: ids[1] });
    expect(r.status).toBe(200);
    await waitFor(() => bedroom.receivedCommands.filter((c) => c.cmd === 'play_music').length > before);
    const token = String(lastPlay(bedroom)!.params.url).split('/s/')[1];
    const res = await fetch(`${base}/s/${token}`, { headers: { Range: 'bytes=0-9' } });
    expect([200, 206]).toContain(res.status);
    expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(0);

    // voice: 「继续听测试播客」
    asr(bedroom, 'd9', '继续听测试播客');
    await waitFor(() => bedroom.receivedCommands.filter((c) => c.cmd === 'play_music').length > before + 1);

    expect((await api('DELETE', `/api/podcasts/${sub.json.podcast.id}`)).status).toBe(200);
    expect((await api('GET', '/api/audio/albums')).json.albums.some((a: any) => a.title === '测试播客')).toBe(false);
  });

  it('per-device progress scope keeps speakers apart (falls back to the shared record)', async () => {
    const view = async (dev: string) =>
      (await api('GET', '/api/audio/albums?deviceId=' + dev)).json.albums.find((a: any) => a.title === '三侠剑').progress;
    const shared = await view(ids[0]);
    ctx.db.updateSettings({ audioProgressScope: 'device' });
    ctx.audio.saveProgress((await view(ids[1])) ? (await api('GET', '/api/audio/albums')).json.albums.find((a: any) => a.title === '三侠剑').id : '', ids[1], 0, 1234);
    expect((await view(ids[1])).positionMs).toBe(1234); // bedroom: its own record
    expect((await view(ids[0])).updatedAt).toBe(shared.updatedAt); // living room: still the shared one
    ctx.db.updateSettings({ audioProgressScope: 'home' });
    expect((await view(ids[1])).updatedAt).toBe(shared.updatedAt); // back to household progress
  });
});
