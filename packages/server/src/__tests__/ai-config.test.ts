import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type AppContext } from '../app.js';
import { AiConfigStore, maskSecret, redactSecrets } from '../ai/config-store.js';
import { AppDatabase } from '../db/index.js';

const KEY = 'sk-live-ABCDEFGHIJKLMNOP1234wxyz';
const TAVILY = 'tvly-dev-0123456789abcdefQRST';

describe('AI config store (ADR-008)', () => {
  let dir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xa-aicfg-'));
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('masks first/last 4 for long keys and hides short ones', () => {
    expect(maskSecret(KEY)).toBe('sk-l••••••wxyz');
    expect(maskSecret('abcdefghij')).toBe('••••••ij');
    expect(maskSecret('abc')).toBe('••••••');
  });

  it('imports env once, encrypts keys at rest, and never exposes plaintext in the view', () => {
    const db = new AppDatabase(path.join(dir, 'a.db'));
    const store = new AiConfigStore(db, dir);
    expect(store.importFromEnv({ AI_BASE_URL: 'http://gw:3425/v1/', AI_API_KEY: KEY, TAVILY_API_KEY: TAVILY })).toBe('imported');
    expect(store.importFromEnv({ AI_BASE_URL: 'http://other/v1', AI_API_KEY: 'x'.repeat(20) })).toBe('env-ignored');

    const raw = db.getSettingRaw('ai_config')!;
    expect(raw).not.toContain(KEY);
    expect(raw).not.toContain(TAVILY);
    expect(fs.statSync(path.join(dir, 'secret.key')).mode & 0o777).toBe(0o600);

    const view = store.view();
    expect(JSON.stringify(view)).not.toContain(KEY);
    expect(view.apiKey).toEqual({ set: true, masked: 'sk-l••••••wxyz' });
    expect(view.baseUrl).toBe('http://gw:3425/v1');
    expect(store.get()).toMatchObject({ apiKey: KEY, tavilyApiKey: TAVILY });

    // empty key input keeps the old one; clear removes it
    store.update({ apiKey: '   ', model: 'm2' });
    expect(store.get()).toMatchObject({ apiKey: KEY, model: 'm2' });
    store.update({ clearTavilyKey: true });
    expect(store.get()!.tavilyApiKey).toBeNull();
    db.close();
  });

  it('reports undecryptable keys when secret.key is gone (backup restored without it)', () => {
    const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'xa-aicfg2-'));
    fs.copyFileSync(path.join(dir, 'a.db'), path.join(d2, 'a.db'));
    const db = new AppDatabase(path.join(d2, 'a.db'));
    const store = new AiConfigStore(db, d2);
    expect(store.get()).toBeNull();
    expect(store.view().error).toMatch(/无法解密/);
    store.update({ apiKey: KEY });
    expect(store.get()!.apiKey).toBe(KEY);
    db.close();
    fs.rmSync(d2, { recursive: true, force: true });
  });

  it('redacts known secrets and bearer tokens from log lines', () => {
    expect(redactSecrets(`AI HTTP 401 bad key ${KEY}`, [KEY])).toBe('AI HTTP 401 bad key sk-l••••••wxyz');
    expect(redactSecrets('Authorization: Bearer abcdefghijklmnop', [])).toBe('Authorization: Bearer ••••••');
  });
});

describe('AI config API (ADR-008)', () => {
  let ctx: AppContext;
  let tmp: string;
  let cookie = '';
  const PW = 'admin-pass-123';

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xa-aiapi-'));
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
      },
      { dbPath: path.join(tmp, 'db.sqlite'), startSources: false }
    );
    const login = await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: PW } });
    cookie = String(login.headers['set-cookie']).split(';')[0];
  });
  afterAll(async () => {
    await ctx?.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const put = (payload: object) =>
    ctx.app.inject({ method: 'PUT', url: '/api/ai/config', headers: { cookie }, payload });

  it('requires login', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/api/ai/config' });
    expect(r.statusCode).toBe(401);
  });

  it('requires the admin password to set a key or change the base URL', async () => {
    expect((await put({ baseUrl: 'http://gw/v1', apiKey: KEY, enabled: true })).statusCode).toBe(403);
    expect((await put({ baseUrl: 'http://gw/v1', apiKey: KEY, enabled: true, password: 'wrong' })).statusCode).toBe(403);
    const ok = await put({ baseUrl: 'http://gw/v1', apiKey: KEY, enabled: true, password: PW });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).not.toContain(KEY);
    expect(ok.json().config).toMatchObject({ active: true, apiKey: { set: true, masked: 'sk-l••••••wxyz' } });

    // non-secret fields need no password
    expect((await put({ model: 'fast', triggerPrefix: '请' })).statusCode).toBe(200);
    // pointing the stored key at another host does
    expect((await put({ baseUrl: 'http://evil.example/v1' })).statusCode).toBe(403);
  });

  it('never returns the key on read', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/api/ai/config', headers: { cookie } });
    expect(r.body).not.toContain(KEY);
    expect(r.json().config.model).toBe('fast');
  });

  it('rejects non-JSON writes (CSRF via form posts)', async () => {
    const r = await ctx.app.inject({
      method: 'PUT',
      url: '/api/ai/config',
      headers: { cookie, 'content-type': 'text/plain' },
      payload: JSON.stringify({ enabled: false }),
    });
    expect(r.statusCode).toBe(415);
  });

  it('refuses to test the stored key against a different base URL', async () => {
    const r = await ctx.app.inject({ method: 'POST', url: '/api/ai/test', headers: { cookie }, payload: { baseUrl: 'http://evil.example/v1' } });
    expect(r.statusCode).toBe(400);
  });

  it('role name is configurable without the password and validated', async () => {
    expect((await ctx.app.inject({ method: 'GET', url: '/api/ai/config', headers: { cookie } })).json().config.roleName).toBe('花卷');
    const r = await put({ roleName: ' 豆包 ' });
    expect(r.statusCode).toBe(200);
    expect(r.json().config.roleName).toBe('豆包');
    expect((await put({ roleName: '' })).statusCode).toBe(400);
    expect((await put({ roleName: '一二三四五六七八九十一二三' })).statusCode).toBe(400);
    expect((await put({ roleName: '花「卷」' })).statusCode).toBe(400);
  });

  it('小宇宙 QR login: web login + JSON required, no admin password (ADR-011)', async () => {
    const r1 = await ctx.app.inject({ method: 'POST', url: '/api/xiaoyuzhou/qr/start', headers: { cookie, 'content-type': 'text/plain' }, payload: '{}' });
    expect(r1.statusCode).toBe(415);
    const r3 = await ctx.app.inject({ method: 'POST', url: '/api/xiaoyuzhou/qr/poll', headers: { cookie, 'content-type': 'text/plain' }, payload: '{}' });
    expect(r3.statusCode).toBe(415);
    const r4 = await ctx.app.inject({ method: 'POST', url: '/api/xiaoyuzhou/qr/poll', headers: { cookie }, payload: { sessionId: 'nope' } });
    expect(r4.json()).toEqual({ status: 'EXPIRED' });
    expect((await ctx.app.inject({ method: 'GET', url: '/api/xiaoyuzhou/account', headers: { cookie } })).json().account).toMatchObject({ loggedIn: false });
    expect((await ctx.app.inject({ method: 'GET', url: '/api/xiaoyuzhou/search?q=x', headers: { cookie } })).statusCode).toBe(401);
    expect((await ctx.app.inject({ method: 'POST', url: '/api/xiaoyuzhou/qr/start', payload: {} })).statusCode).toBe(401);
  });

  it('app tokens (ADR-012): Bearer access, cookie exchange, revocation', async () => {
    const created = await ctx.app.inject({ method: 'POST', url: '/api/app-tokens', headers: { cookie }, payload: { name: 'MacBook' } });
    expect(created.statusCode).toBe(200);
    const { id, token } = created.json();
    expect(token).toMatch(/^xa_app_/);
    const bearer = { authorization: `Bearer ${token}` };
    expect((await ctx.app.inject({ method: 'GET', url: '/api/ai/config', headers: bearer })).statusCode).toBe(200);
    // the listing never returns the token
    const list = await ctx.app.inject({ method: 'GET', url: '/api/app-tokens', headers: bearer });
    expect(list.body).not.toContain(token);
    expect(list.json().tokens[0]).toMatchObject({ id, name: 'MacBook' });
    // exchange for a web-view session cookie
    const ex = await ctx.app.inject({ method: 'POST', url: '/api/auth/app-session', headers: bearer });
    expect(ex.statusCode).toBe(200);
    expect(ex.json().cookieName).toBe('xa_session');
    expect((await ctx.app.inject({ method: 'GET', url: '/api/ai/config', headers: { cookie: `xa_session=${ex.json().cookieValue}` } })).statusCode).toBe(200);
    // garbage / wrong prefix / revoked tokens fail
    expect((await ctx.app.inject({ method: 'GET', url: '/api/ai/config', headers: { authorization: 'Bearer xa_app_nope_nope_nope_nope_nope' } })).statusCode).toBe(401);
    expect((await ctx.app.inject({ method: 'POST', url: '/api/auth/app-session', headers: { authorization: 'Bearer abc' } })).statusCode).toBe(401);
    expect((await ctx.app.inject({ method: 'DELETE', url: `/api/app-tokens/${id}`, headers: { cookie } })).statusCode).toBe(200);
    expect((await ctx.app.inject({ method: 'GET', url: '/api/ai/config', headers: bearer })).statusCode).toBe(401);
  });

  it('lyrics route requires login + JSON + a track (ADR-014)', async () => {
    expect((await ctx.app.inject({ method: 'POST', url: '/api/lyrics', payload: { track: {} } })).statusCode).toBe(401);
    expect((await ctx.app.inject({ method: 'POST', url: '/api/lyrics', headers: { cookie }, payload: {} })).statusCode).toBe(400);
    const r = await ctx.app.inject({ method: 'POST', url: '/api/lyrics', headers: { cookie }, payload: { track: { id: 'e', platform: 'audio', title: 'x', artist: '' } } });
    expect(r.json()).toEqual({ lyric: null });
  });

  it('发现 routes validate platform / id and require login (ADR-013)', async () => {
    expect((await ctx.app.inject({ method: 'GET', url: '/api/discover/wy/charts' })).statusCode).toBe(401);
    expect((await ctx.app.inject({ method: 'GET', url: '/api/discover/kg/charts', headers: { cookie } })).statusCode).toBe(404);
    expect((await ctx.app.inject({ method: 'GET', url: '/api/discover/wy/charts/abc', headers: { cookie } })).statusCode).toBe(404);
    expect((await ctx.app.inject({ method: 'GET', url: '/api/discover/tx/playlists/1;drop', headers: { cookie } })).statusCode).toBe(404);
  });

  it('can disable AI without the password', async () => {
    const r = await put({ enabled: false });
    expect(r.json().config.active).toBe(false);
  });
});
