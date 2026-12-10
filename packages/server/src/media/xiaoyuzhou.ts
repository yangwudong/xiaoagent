/**
 * Optional 小宇宙 account (ADR-011): the private app API used by xiaoyuzhou-desktop (MIT).
 * Off until the user logs in with phone + SMS code; tokens sealed with data/secret.key.
 */
import crypto from 'node:crypto';
import type { AppDatabase } from '../db/index.js';
import { seal, unseal } from '../secrets.js';

const API = 'https://api.xiaoyuzhoufm.com';
const AUTH = 'https://podcaster-api.xiaoyuzhoufm.com';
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
  phoneMasked: string;
  nickname: string | null;
  accessEnc: string;
  refreshEnc: string;
  deviceId: string;
  loggedInAt: number;
  /** set when refresh failed: the user must log in again */
  expired: boolean;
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

const maskPhone = (p: string) => (p.length >= 7 ? `${p.slice(0, 3)}****${p.slice(-4)}` : '****');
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
const cursorOf = (body: any): string | null => str(body?.loadMoreKey) ?? str(body?.data?.loadMoreKey) ?? str(body?.loadNextKey) ?? str(body?.data?.loadNextKey);

export class XiaoyuzhouClient {
  private refreshing: Promise<void> | null = null;

  constructor(
    private readonly db: AppDatabase,
    private readonly dataDir: string,
    private readonly log: (m: string) => void = () => {},
    private readonly fetchImpl: typeof fetch = (...a) => fetch(...a)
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

  static normalizePhone(raw: string): string {
    const p = raw.replace(/[\s-]/g, '').replace(/^\+?86/, '');
    if (!/^1\d{10}$/.test(p)) throw new XyzError('请输入 11 位中国大陆手机号');
    return p;
  }

  async sendCode(phone: string): Promise<void> {
    const mobilePhoneNumber = XiaoyuzhouClient.normalizePhone(phone);
    const { res, json } = await this.post(`${AUTH}/v1/auth/send-code`, { areaCode: '+86', mobilePhoneNumber }, { ...APP_HEADERS, Origin: 'https://podcaster.xiaoyuzhoufm.com' });
    if (!res.ok) throw new XyzError(json?.message || json?.msg || `验证码发送失败（HTTP ${res.status}）`, res.status);
  }

  async login(phone: string, code: string): Promise<XyzAccountView> {
    const mobilePhoneNumber = XiaoyuzhouClient.normalizePhone(phone);
    if (!/^\d{4,8}$/.test(code.trim())) throw new XyzError('验证码格式不正确');
    const { res, json } = await this.post(
      `${AUTH}/v1/auth/login-with-sms`,
      { areaCode: '+86', mobilePhoneNumber, verifyCode: code.trim() },
      { ...APP_HEADERS, Origin: 'https://podcaster.xiaoyuzhoufm.com' }
    );
    if (!res.ok) throw new XyzError(json?.message || json?.msg || `登录失败（HTTP ${res.status}）`, res.status);
    const access = tokenFrom(json, res, 'access');
    const refresh = tokenFrom(json, res, 'refresh');
    if (!access || !refresh) throw new XyzError('登录成功但没有收到访问凭证（小宇宙接口可能已变化）');
    const user = json?.data?.user ?? json?.data?.data ?? json?.user ?? null;
    this.write({
      phoneMasked: maskPhone(mobilePhoneNumber),
      nickname: str(user?.nickname),
      accessEnc: seal(this.dataDir, access, AAD('access')),
      refreshEnc: seal(this.dataDir, refresh, AAD('refresh')),
      deviceId: crypto.randomUUID().toUpperCase(),
      loggedInAt: Date.now(),
      expired: false,
    });
    this.log(`xiaoyuzhou: logged in as ${maskPhone(mobilePhoneNumber)}`);
    return this.view();
  }

  private async refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      const t = this.tokens();
      if (!t) throw new XyzError('小宇宙未登录', 401);
      const { res, json } = await this.post(`${API}/app_auth_tokens.refresh`, {}, this.headers(t, { 'x-jike-refresh-token': t.refresh }));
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
    let cursor: string | null = null;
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
      if (!items.length || !cursor || seen.has(cursor)) break;
      seen.add(cursor);
      await new Promise((r) => setTimeout(r, PAGE_DELAY_MS));
    }
    return { podcast, episodes: [...out.values()].sort((a, b) => (b.pubTs ?? 0) - (a.pubTs ?? 0)) };
  }

  /** The account's own subscriptions (paginated). */
  async listSubscriptions(): Promise<XyzPodcast[]> {
    const out = new Map<string, XyzPodcast>();
    let cursor: string | null = null;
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
      if (!items.length || !cursor || seen.has(cursor)) break;
      seen.add(cursor);
      await new Promise((r) => setTimeout(r, PAGE_DELAY_MS));
    }
    return [...out.values()];
  }
}
