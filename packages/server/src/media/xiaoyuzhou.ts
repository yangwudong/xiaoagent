/**
 * Optional 小宇宙 account (ADR-011). Content calls use the app API (as in xiaoyuzhou-desktop, MIT);
 * login uses 小宇宙's own web QR flow (accounts.xiaoyuzhoufm.com): the user scans with the app.
 * SMS login was dropped: it now requires an Aliyun slider captcha that only a browser can solve.
 * Off until the user logs in; tokens sealed with data/secret.key.
 */
import crypto from 'node:crypto';
import type { AppDatabase } from '../db/index.js';
import { seal, unseal } from '../secrets.js';

const API = 'https://api.xiaoyuzhoufm.com';
const WEB_API = 'https://web-api.xiaoyuzhoufm.com';
const ACCOUNTS = 'https://accounts.xiaoyuzhoufm.com';
const WEB_CLIENT_ID = 'xyz-web';
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const QR_TTL_MS = 3 * 60_000;
const SETTING_KEY = 'xyz_account';
const PAGE_DELAY_MS = 300;
const MAX_PAGES = 60;

const APP_HEADERS: Record<string, string> = {
  Accept: '*/*',
  'Accept-Language': 'zh-Hans-CN,zh-Hant-TW;q=0.9,en;q=0.8',
  'App-BuildNo': '1576',
  'App-Version': '2.57.1',
  BundleID: 'app.podcast.cosmos',
  'Content-Type': 'application/json',
  Market: 'AppStore',
  Manufacturer: 'Apple',
  Model: 'iPhone14,2',
  OS: 'ios',
  'OS-Version': '17.4.1',
  'User-Agent': 'Xiaoyuzhou/2.57.1 (build:1576; iOS 17.4.1)',
  WifiConnected: 'true',
};

interface StoredAccount {
  /** kept for older records; QR login stores null */
  phoneMasked: string | null;
  nickname: string | null;
  accessEnc: string;
  refreshEnc: string;
  deviceId: string;
  loggedInAt: number;
  /** set when refresh failed: the user must log in again */
  expired: boolean;
}

export type XyzQrStatus = 'WAITTING' | 'SCANNED' | 'CONFIRMED' | 'USED' | 'EXPIRED';

interface QrSession {
  id: string;
  qrId: string;
  url: string;
  cookies: Map<string, string>;
  createdAt: number;
}

export interface XyzAccountView {
  loggedIn: boolean;
  expired: boolean;
  phone: string | null;
  nickname: string | null;
  loggedInAt: number | null;
}

export interface XyzPodcast {
  pid: string;
  title: string;
  author: string | null;
  imageUrl: string | null;
  description: string | null;
  episodeCount: number | null;
  subscriptionCount: number | null;
}

export interface XyzEpisode {
  eid: string;
  title: string;
  pubTs: number | null;
  url: string;
  durationSec: number | null;
}

export class XyzError extends Error {
  constructor(
    message: string,
    readonly status = 0
  ) {
    super(message);
  }
}

/** Merge Set-Cookie headers into a jar (name → value). */
function absorbCookies(jar: Map<string, string>, res: Response): void {
  const list = typeof (res.headers as any).getSetCookie === 'function' ? (res.headers as any).getSetCookie() as string[] : [];
  for (const c of list) {
    const m = /^\s*([^=;\s]+)=([^;]*)/.exec(c);
    if (m) jar.set(m[1], decodeURIComponent(m[2]));
  }
}
const cookieHeader = (jar: Map<string, string>) => [...jar].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ');

const AAD = (f: string) => `xiaoagent:xyz:${f}`;

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const tokenFrom = (body: any, res: Response, kind: 'access' | 'refresh'): string | null =>
  str(body?.data?.[`${kind}Token`]) ??
  str(body?.data?.[`${kind}_token`]) ??
  str(body?.data?.[`x-jike-${kind}-token`]) ??
  str(res.headers.get(`x-jike-${kind}-token`));

/** pid from 小宇宙 web links and Apple-directory audio URLs (dts-api.xiaoyuzhoufm.com/track/<pid>/…). */
export function xyzPidFromUrl(url: string): string | null {
  const m =
    /xiaoyuzhoufm\.com\/podcast\/([0-9a-f]{24})/i.exec(url) ??
    /dts-api\.xiaoyuzhoufm\.com\/track\/([0-9a-f]{24})\//i.exec(url) ??
    /media\.xyzcdn\.net\/([0-9a-f]{24})\//i.exec(url);
  return m ? m[1].toLowerCase() : null;
}

export function mapXyzPodcast(p: any): XyzPodcast | null {
  const pid = str(p?.pid) ?? str(p?.id);
  if (!pid) return null;
  return {
    pid,
    title: str(p?.title) ?? '未命名播客',
    author: str(p?.author) ?? str(p?.podcasters?.[0]?.nickname) ?? null,
    imageUrl: str(p?.image?.picUrl) ?? str(p?.image?.middlePicUrl) ?? str(p?.image?.smallPicUrl) ?? null,
    description: str(p?.brief) ?? str(p?.description) ?? null,
    episodeCount: typeof p?.episodeCount === 'number' ? p.episodeCount : null,
    subscriptionCount: typeof p?.subscriptionCount === 'number' ? p.subscriptionCount : null,
  };
}

export function mapXyzEpisode(e: any): XyzEpisode | null {
  const eid = str(e?.eid) ?? str(e?.id);
  const url = str(e?.media?.source?.url) ?? str(e?.enclosure?.url) ?? str(e?.media?.url);
  if (!eid || !url || !/^https?:\/\//.test(url)) return null;
  const ts = Date.parse(str(e?.pubDate) ?? '');
  const dur = Number(e?.duration ?? e?.media?.duration);
  return {
    eid,
    title: (str(e?.title) ?? '未命名单集').slice(0, 300),
    pubTs: Number.isFinite(ts) ? ts : null,
    url,
    durationSec: Number.isFinite(dur) && dur > 0 ? Math.round(dur) : null,
  };
}

const listOf = (body: any): any[] => {
  const d = body?.data ?? body;
  if (Array.isArray(d)) return d;
  return d?.data ?? d?.list ?? d?.items ?? [];
};
/** Pagination cursor: a string on some endpoints, an object ({direction, pubDate, id}) on episode/list. */
type Cursor = string | Record<string, unknown>;
const cursorOf = (body: any): Cursor | null => {
  for (const v of [body?.loadMoreKey, body?.data?.loadMoreKey, body?.loadNextKey, body?.data?.loadNextKey]) {
    if (typeof v === 'string' && v.trim()) return v;
    if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length) return v as Record<string, unknown>;
  }
  return null;
};
const cursorKey = (c: Cursor) => (typeof c === 'string' ? c : JSON.stringify(c));

export class XiaoyuzhouClient {
  private refreshing: Promise<void> | null = null;

  constructor(
    private readonly db: AppDatabase,
    private readonly dataDir: string,
    private readonly log: (m: string) => void = () => {},
    private readonly fetchImpl: typeof fetch = (...a) => fetch(...a),
    private readonly pageDelayMs = PAGE_DELAY_MS
  ) {}

  // ---- account ----

  private read(): StoredAccount | null {
    const raw = this.db.getSettingRaw(SETTING_KEY);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as StoredAccount;
    } catch {
      return null;
    }
  }

  private write(a: StoredAccount | null) {
    if (a) this.db.setSettingRaw(SETTING_KEY, JSON.stringify(a));
    else this.db.db.prepare('DELETE FROM settings WHERE key = ?').run(SETTING_KEY);
  }

  private tokens(): { access: string; refresh: string; deviceId: string } | null {
    const a = this.read();
    if (!a || a.expired) return null;
    const access = unseal(this.dataDir, a.accessEnc, AAD('access'));
    const refresh = unseal(this.dataDir, a.refreshEnc, AAD('refresh'));
    return access && refresh ? { access, refresh, deviceId: a.deviceId } : null;
  }

  /** Plain tokens currently held (for log redaction). */
  secrets(): string[] {
    const t = this.tokens();
    return t ? [t.access, t.refresh].filter((s) => s.length >= 8) : [];
  }

  view(): XyzAccountView {
    const a = this.read();
    const usable = Boolean(a && !a.expired && this.tokens());
    return {
      loggedIn: usable,
      expired: Boolean(a && (a.expired || !this.tokens())),
      phone: a?.phoneMasked ?? null,
      nickname: a?.nickname ?? null,
      loggedInAt: a?.loggedInAt ?? null,
    };
  }

  isLoggedIn(): boolean {
    return this.view().loggedIn;
  }

  logout(): void {
    this.write(null);
  }

  private headers(t: { access: string; deviceId: string } | null, extra: Record<string, string> = {}) {
    return {
      ...APP_HEADERS,
      'Local-Time': new Date().toISOString(),
      Timezone: 'Asia/Shanghai',
      ...(t ? { 'x-jike-access-token': t.access, 'x-jike-device-id': t.deviceId } : {}),
      ...extra,
    };
  }

  private async post(url: string, body: unknown, headers: Record<string, string>): Promise<{ res: Response; json: any }> {
    let res: Response;
    try {
      res = await this.fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body ?? {}), redirect: 'error', signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      throw new XyzError(`连不上小宇宙：${(e as Error).message}`);
    }
    const text = await res.text();
    let json: any = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { message: text.slice(0, 200) };
    }
    return { res, json };
  }

  // ---- QR login (web flow of accounts.xiaoyuzhoufm.com) ----

  private qrSessions = new Map<string, QrSession>();
  private webAppId: { value: string; at: number } | null = null;

  /**
   * The web login page sends an app id header with qrcode/create. Read it from 小宇宙's own public
   * login bundle (cached 6 h) instead of hard-coding it, so a rotation is picked up automatically.
   */
  private async loginAppId(): Promise<string> {
    if (this.webAppId && Date.now() - this.webAppId.at < 6 * 3600_000) return this.webAppId.value;
    const get = async (url: string) => {
      const r = await this.fetchImpl(url, { headers: { 'User-Agent': BROWSER_UA }, signal: AbortSignal.timeout(15_000) });
      if (!r.ok) throw new XyzError(`读取小宇宙登录页失败（HTTP ${r.status}）`);
      return r.text();
    };
    const html = await get(`${ACCOUNTS}/login`);
    const js = /src="(\/assets\/index-[^"]+\.js)"/.exec(html)?.[1];
    if (!js) throw new XyzError('小宇宙登录页结构变了（找不到脚本）');
    const bundle = await get(`${ACCOUNTS}${js}`);
    const varName = /"x-midway-app-id":([A-Za-z_$][\w$]*)/.exec(bundle)?.[1];
    const value = varName ? new RegExp(`[,;\\s]${varName.replace(/\$/g, '\\$')}="([^"]{6,})"`).exec(bundle)?.[1] : undefined;
    if (!value) throw new XyzError('小宇宙登录页结构变了（找不到应用标识）');
    this.webAppId = { value, at: Date.now() };
    return value;
  }

  private webHeaders(jar: Map<string, string>, extra: Record<string, string> = {}): Record<string, string> {
    return {
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      'User-Agent': BROWSER_UA,
      Origin: ACCOUNTS,
      Referer: `${ACCOUNTS}/`,
      ...(jar.size ? { Cookie: cookieHeader(jar) } : {}),
      ...extra,
    };
  }

  private purgeQr() {
    for (const [k, v] of this.qrSessions) if (Date.now() - v.createdAt > QR_TTL_MS) this.qrSessions.delete(k);
  }

  /** Starts a QR login; returns our session id and the URL the 小宇宙 app should scan. */
  async startQrLogin(): Promise<{ sessionId: string; url: string; expiresAt: number }> {
    this.purgeQr();
    const appId = await this.loginAppId();
    const jar = new Map<string, string>();
    const { res, json } = await this.post(`${WEB_API}/v1/auth/qrcode/create`, { clientId: WEB_CLIENT_ID }, this.webHeaders(jar, { 'x-midway-app-id': appId }));
    absorbCookies(jar, res);
    const data = json?.data && typeof json.data === 'object' && !Array.isArray(json.data) ? json.data : json;
    const qrId = str(data?.id);
    const url = str(data?.url);
    if (!res.ok || !qrId || !url) {
      this.log(`xiaoyuzhou: qrcode/create HTTP ${res.status} keys=${Object.keys(data ?? {}).join(',')}`);
      throw new XyzError(json?.message || json?.msg || `生成登录二维码失败（HTTP ${res.status}）`, res.status);
    }
    const sessionId = crypto.randomBytes(12).toString('base64url');
    this.qrSessions.set(sessionId, { id: sessionId, qrId, url, cookies: jar, createdAt: Date.now() });
    return { sessionId, url, expiresAt: Date.now() + QR_TTL_MS };
  }

  /** One poll of the QR status; on CONFIRMED the tokens are captured and sealed. */
  async pollQrLogin(sessionId: string): Promise<{ status: XyzQrStatus; account?: XyzAccountView }> {
    const s = this.qrSessions.get(sessionId);
    if (!s || Date.now() - s.createdAt > QR_TTL_MS) {
      this.qrSessions.delete(sessionId);
      return { status: 'EXPIRED' };
    }
    const { res, json } = await this.post(`${WEB_API}/v1/auth/qrcode/login`, { id: s.qrId }, this.webHeaders(s.cookies));
    absorbCookies(s.cookies, res);
    if (res.status === 401 && json?.code === 21) {
      this.qrSessions.delete(sessionId);
      return { status: 'EXPIRED' };
    }
    if (!res.ok) throw new XyzError(json?.message || json?.msg || `查询扫码状态失败（HTTP ${res.status}）`, res.status);
    const data = json?.data && typeof json.data === 'object' && !Array.isArray(json.data) ? json.data : json;
    const status = (str(data?.status) ?? 'WAITTING').toUpperCase() as XyzQrStatus;
    if (status !== 'CONFIRMED' && status !== 'USED') return { status };

    const access = tokenFrom(json, res, 'access') ?? str(data?.accessToken) ?? s.cookies.get('x-jike-access-token') ?? null;
    const refresh = tokenFrom(json, res, 'refresh') ?? str(data?.refreshToken) ?? s.cookies.get('x-jike-refresh-token') ?? null;
    this.qrSessions.delete(sessionId);
    if (!access || !refresh) {
      this.log(`xiaoyuzhou: QR confirmed but no tokens (cookies=${[...s.cookies.keys()].join(',')}; body keys=${Object.keys(data ?? {}).join(',')})`);
      throw new XyzError('扫码已确认，但没有拿到登录凭证（小宇宙接口可能已变化）');
    }
    const nickname = await this.fetchNickname(access, refresh).catch(() => null);
    this.write({
      phoneMasked: null,
      nickname,
      accessEnc: seal(this.dataDir, access, AAD('access')),
      refreshEnc: seal(this.dataDir, refresh, AAD('refresh')),
      deviceId: crypto.randomUUID().toUpperCase(),
      loggedInAt: Date.now(),
      expired: false,
    });
    this.log(`xiaoyuzhou: logged in by QR${nickname ? ` as ${nickname}` : ''}`);
    return { status: 'CONFIRMED', account: this.view() };
  }

  private async fetchNickname(access: string, refresh: string): Promise<string | null> {
    const jar = new Map([
      ['x-jike-access-token', access],
      ['x-jike-refresh-token', refresh],
    ]);
    const r = await this.fetchImpl(`${WEB_API}/web/user/get-me`, { headers: this.webHeaders(jar), signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return null;
    const j = (await r.json()) as any;
    return str(j?.data?.nickname) ?? str(j?.nickname);
  }

  /** Checks the tokens against the app API (the web-issued token may or may not be accepted there). */
  async probe(): Promise<{ ok: boolean; status: number | null; message: string | null }> {
    try {
      await this.api('/v1/subscription/list', { limit: '1', sortOrder: 'desc', sortBy: 'subscribedAt' });
      return { ok: true, status: 200, message: null };
    } catch (e) {
      return { ok: false, status: e instanceof XyzError ? e.status : null, message: (e as Error).message };
    }
  }

  private async refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      const t = this.tokens();
      if (!t) throw new XyzError('小宇宙未登录', 401);
      let { res, json } = await this.post(`${API}/app_auth_tokens.refresh`, {}, this.headers(t, { 'x-jike-refresh-token': t.refresh }));
      if (!res.ok) {
        // QR (web) logins refresh on the web API with cookies
        const jar = new Map([
          ['x-jike-access-token', t.access],
          ['x-jike-refresh-token', t.refresh],
        ]);
        ({ res, json } = await this.post(`${WEB_API}/app_auth_tokens.refresh`, {}, this.webHeaders(jar, { 'x-jike-refresh-token': t.refresh })));
        absorbCookies(jar, res);
        if (res.ok) {
          json = { data: { accessToken: tokenFrom(json, res, 'access') ?? jar.get('x-jike-access-token'), refreshToken: tokenFrom(json, res, 'refresh') ?? jar.get('x-jike-refresh-token') } };
        }
      }
      const a = this.read()!;
      if (!res.ok) {
        this.write({ ...a, expired: true });
        this.log(`xiaoyuzhou: token refresh failed (HTTP ${res.status}); login required`);
        throw new XyzError('小宇宙登录已过期，请重新登录', 401);
      }
      const access = tokenFrom(json, res, 'access') ?? t.access;
      const refresh = tokenFrom(json, res, 'refresh') ?? t.refresh;
      this.write({ ...a, accessEnc: seal(this.dataDir, access, AAD('access')), refreshEnc: seal(this.dataDir, refresh, AAD('refresh')), expired: false });
    })().finally(() => (this.refreshing = null));
    return this.refreshing;
  }

  /** Authenticated API call; refreshes once on 401. */
  private async api(path: string, body: Record<string, unknown>): Promise<any> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const t = this.tokens();
      if (!t) throw new XyzError(this.read() ? '小宇宙登录已过期，请重新登录' : '小宇宙未登录', 401);
      const { res, json } = await this.post(`${API}${path}`, body, this.headers(t));
      if (res.status === 401 && attempt === 0) {
        await this.refresh();
        continue;
      }
      if (!res.ok) throw new XyzError(json?.message || json?.msg || `小宇宙接口错误（HTTP ${res.status}）`, res.status);
      return json;
    }
    throw new XyzError('小宇宙登录已过期，请重新登录', 401);
  }

  // ---- content ----

  async searchPodcasts(keyword: string): Promise<XyzPodcast[]> {
    const k = keyword.trim();
    if (!k) return [];
    const json = await this.api('/v1/search/create', { keyword: k.slice(0, 100), type: 'PODCAST' });
    return listOf(json)
      .map((x: any) => mapXyzPodcast(x?.podcast ?? x))
      .filter((x): x is XyzPodcast => Boolean(x));
  }

  async getPodcast(pid: string): Promise<XyzPodcast | null> {
    // /v1/podcast/get is a GET in the app; fall back to the first episode's embedded podcast
    const first = await this.api('/v1/episode/list', { pid, order: 'desc', limit: 1 });
    const ep = listOf(first)[0];
    return mapXyzPodcast(ep?.podcast ?? { pid });
  }

  /** All episodes, newest first (paginated with loadMoreKey; polite delay between pages). */
  async listEpisodes(pid: string, max = 3000): Promise<{ podcast: XyzPodcast | null; episodes: XyzEpisode[] }> {
    const out = new Map<string, XyzEpisode>();
    let podcast: XyzPodcast | null = null;
    let cursor: Cursor | null = null;
    const seen = new Set<string>();
    for (let page = 0; page < MAX_PAGES && out.size < max; page++) {
      const body: Record<string, unknown> = { pid, order: 'desc', limit: 50 };
      if (cursor) body.loadMoreKey = cursor;
      const json = await this.api('/v1/episode/list', body);
      const items = listOf(json);
      for (const raw of items) {
        if (!podcast && raw?.podcast) podcast = mapXyzPodcast(raw.podcast);
        const ep = mapXyzEpisode(raw);
        if (ep) out.set(ep.eid, ep);
      }
      cursor = cursorOf(json);
      if (!items.length || !cursor || seen.has(cursorKey(cursor))) break;
      seen.add(cursorKey(cursor));
      await new Promise((r) => setTimeout(r, this.pageDelayMs));
    }
    return { podcast, episodes: [...out.values()].sort((a, b) => (b.pubTs ?? 0) - (a.pubTs ?? 0)) };
  }

  /** The account's own subscriptions (paginated). */
  async listSubscriptions(): Promise<XyzPodcast[]> {
    const out = new Map<string, XyzPodcast>();
    let cursor: Cursor | null = null;
    const seen = new Set<string>();
    for (let page = 0; page < MAX_PAGES; page++) {
      const body: Record<string, unknown> = { limit: '20', sortOrder: 'desc', sortBy: 'subscribedAt' };
      if (cursor) body.loadMoreKey = cursor;
      const json = await this.api('/v1/subscription/list', body);
      const items = listOf(json);
      for (const raw of items) {
        const p = mapXyzPodcast(raw?.podcast ?? raw);
        if (p) out.set(p.pid, p);
      }
      cursor = cursorOf(json);
      if (!items.length || !cursor || seen.has(cursorKey(cursor))) break;
      seen.add(cursorKey(cursor));
      await new Promise((r) => setTimeout(r, this.pageDelayMs));
    }
    return [...out.values()];
  }
}
