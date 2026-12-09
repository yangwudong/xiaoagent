/**
 * AI assistant config editable from the Web UI (ADR-008).
 *
 * - Stored in the settings table (`ai_config`); API keys encrypted with AES-256-GCM under a
 *   per-install master key in `data/secret.key` (0600, generated on first use).
 * - Keys are write-only over the API: reads return a masked hint, never the plaintext.
 * - First start with an empty store imports AI_* / TAVILY_API_KEY from the environment.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AppDatabase } from '../db/index.js';
import { DEFAULT_FALLBACK_MODEL, DEFAULT_MODEL, DEFAULT_ROLE_NAME, loadAiConfig, type AiConfig } from './huajuan.js';

const SETTING_KEY = 'ai_config';
const ENC_PREFIX = 'v1:';

interface StoredAiConfig {
  enabled: boolean;
  baseUrl: string;
  model: string;
  fallbackModel: string | null;
  triggerPrefix: string;
  roleName?: string;
  apiKeyEnc: string | null;
  tavilyKeyEnc: string | null;
  updatedAt: number;
}

export interface MaskedSecret {
  set: boolean;
  masked: string | null;
}

export interface AiConfigView {
  enabled: boolean;
  baseUrl: string;
  model: string;
  fallbackModel: string | null;
  triggerPrefix: string;
  roleName: string;
  apiKey: MaskedSecret;
  tavilyKey: MaskedSecret;
  /** Effective state: enabled AND base URL AND key present AND decryptable. */
  active: boolean;
  /** Set when stored keys cannot be decrypted (e.g. secret.key missing after a restore). */
  error: string | null;
  updatedAt: number | null;
}

export interface AiConfigPatch {
  enabled?: boolean;
  baseUrl?: string;
  model?: string;
  fallbackModel?: string | null;
  triggerPrefix?: string;
  roleName?: string;
  /** New key; omit to keep the stored one. */
  apiKey?: string;
  clearApiKey?: boolean;
  tavilyKey?: string;
  clearTavilyKey?: boolean;
}

/** `sk-abcd…wxyz`-style hint: first/last 4 for long keys, last 2 for short ones. */
export function maskSecret(secret: string): string {
  const s = secret.trim();
  if (s.length >= 16) return `${s.slice(0, 4)}••••••${s.slice(-4)}`;
  if (s.length >= 8) return `••••••${s.slice(-2)}`;
  return '••••••';
}

/** True when the patch would change where/with what credentials we call out (needs admin password). */
export function patchTouchesSecrets(patch: AiConfigPatch, current: AiConfigView): boolean {
  return (
    patch.apiKey !== undefined ||
    patch.tavilyKey !== undefined ||
    Boolean(patch.clearApiKey) ||
    Boolean(patch.clearTavilyKey) ||
    (patch.baseUrl !== undefined && normalizeBaseUrl(patch.baseUrl) !== current.baseUrl)
  );
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

export class AiConfigStore {
  private masterKey: Buffer | null = null;
  private cache: { cfg: AiConfig | null; error: string | null } | null = null;
  private listeners = new Set<(cfg: AiConfig | null) => void>();

  constructor(
    private readonly db: AppDatabase,
    private readonly dataDir: string
  ) {}

  /** Import env config once when nothing is stored yet. Returns what happened, for the log. */
  importFromEnv(env: NodeJS.ProcessEnv = process.env): 'imported' | 'env-ignored' | 'none' {
    const fromEnv = loadAiConfig(env);
    if (this.readStored()) return fromEnv ? 'env-ignored' : 'none';
    if (!fromEnv) return 'none';
    this.writeStored({
      enabled: true,
      baseUrl: fromEnv.baseUrl,
      model: fromEnv.model,
      fallbackModel: fromEnv.fallbackModel,
      triggerPrefix: fromEnv.triggerPrefix,
      apiKeyEnc: this.encrypt(fromEnv.apiKey, 'apiKey'),
      tavilyKeyEnc: fromEnv.tavilyApiKey ? this.encrypt(fromEnv.tavilyApiKey, 'tavilyKey') : null,
      updatedAt: Date.now(),
    });
    return 'imported';
  }

  /** Effective runtime config (null = AI off). Cached; refreshed on every update. */
  get(): AiConfig | null {
    if (!this.cache) this.cache = this.resolve();
    return this.cache.cfg;
  }

  onChange(cb: (cfg: AiConfig | null) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  /** Every plaintext secret currently in use, for log redaction. */
  secrets(): string[] {
    const c = this.get();
    return [c?.apiKey, c?.tavilyApiKey].filter((s): s is string => Boolean(s && s.length >= 6));
  }

  view(): AiConfigView {
    const st = this.readStored();
    const resolved = this.cache ?? (this.cache = this.resolve());
    const keyView = (enc: string | null, field: string): MaskedSecret => {
      if (!enc) return { set: false, masked: null };
      const plain = this.tryDecrypt(enc, field);
      return { set: true, masked: plain ? maskSecret(plain) : '（无法解密）' };
    };
    return {
      enabled: st?.enabled ?? false,
      baseUrl: st?.baseUrl ?? '',
      model: st?.model ?? DEFAULT_MODEL,
      fallbackModel: st ? st.fallbackModel : DEFAULT_FALLBACK_MODEL,
      triggerPrefix: st?.triggerPrefix ?? '请',
      roleName: st?.roleName || DEFAULT_ROLE_NAME,
      apiKey: keyView(st?.apiKeyEnc ?? null, 'apiKey'),
      tavilyKey: keyView(st?.tavilyKeyEnc ?? null, 'tavilyKey'),
      active: Boolean(resolved.cfg),
      error: resolved.error,
      updatedAt: st?.updatedAt ?? null,
    };
  }

  update(patch: AiConfigPatch): AiConfigView {
    const cur = this.readStored();
    const baseUrl = patch.baseUrl !== undefined ? normalizeBaseUrl(patch.baseUrl) : (cur?.baseUrl ?? '');
    if (baseUrl) {
      let u: URL;
      try {
        u = new URL(baseUrl);
      } catch {
        throw new Error('Base URL 格式不正确');
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Base URL 必须是 http(s)');
      if (u.username || u.password) throw new Error('Base URL 不能包含用户名或密码');
    }
    const prefix = patch.triggerPrefix !== undefined ? patch.triggerPrefix.trim() : (cur?.triggerPrefix ?? '请');
    if (!prefix || prefix.length > 4) throw new Error('触发前缀需为 1–4 个字');
    const roleName =
      patch.roleName !== undefined ? patch.roleName.trim() : cur?.roleName || DEFAULT_ROLE_NAME;
    if (!roleName || roleName.length > 12 || /[「」"`\n\r]/.test(roleName)) throw new Error('角色名需为 1–12 个字，且不含引号');
    const model = patch.model !== undefined ? patch.model.trim() : (cur?.model ?? DEFAULT_MODEL);
    if (!model) throw new Error('主模型不能为空');
    const fallback =
      patch.fallbackModel !== undefined ? patch.fallbackModel?.trim() || null : (cur?.fallbackModel ?? null);

    const keyField = (newVal: string | undefined, clear: boolean | undefined, old: string | null, field: string) => {
      if (clear) return null;
      if (newVal !== undefined) {
        const v = newVal.trim();
        if (!v) return old; // empty input = keep
        if (v.length > 512 || /\s/.test(v)) throw new Error('Key 格式不正确');
        return this.encrypt(v, field);
      }
      return old;
    };

    this.writeStored({
      enabled: patch.enabled ?? cur?.enabled ?? false,
      baseUrl,
      model,
      fallbackModel: fallback,
      triggerPrefix: prefix,
      roleName,
      apiKeyEnc: keyField(patch.apiKey, patch.clearApiKey, cur?.apiKeyEnc ?? null, 'apiKey'),
      tavilyKeyEnc: keyField(patch.tavilyKey, patch.clearTavilyKey, cur?.tavilyKeyEnc ?? null, 'tavilyKey'),
      updatedAt: Date.now(),
    });
    this.cache = this.resolve();
    for (const cb of this.listeners) cb(this.cache.cfg);
    return this.view();
  }

  // ---- internals ----

  private resolve(): { cfg: AiConfig | null; error: string | null } {
    const st = this.readStored();
    if (!st || !st.enabled || !st.baseUrl || !st.apiKeyEnc) return { cfg: null, error: null };
    const apiKey = this.tryDecrypt(st.apiKeyEnc, 'apiKey');
    if (!apiKey) return { cfg: null, error: '已保存的 Key 无法解密（secret.key 丢失或被替换），请重新填写' };
    const tavily = st.tavilyKeyEnc ? this.tryDecrypt(st.tavilyKeyEnc, 'tavilyKey') : null;
    return {
      cfg: {
        baseUrl: st.baseUrl,
        apiKey,
        model: st.model,
        fallbackModel: st.fallbackModel,
        triggerPrefix: st.triggerPrefix,
        roleName: st.roleName || DEFAULT_ROLE_NAME,
        tavilyApiKey: tavily,
      },
      error: st.tavilyKeyEnc && !tavily ? 'Tavily Key 无法解密，请重新填写' : null,
    };
  }

  private readStored(): StoredAiConfig | null {
    const raw = this.db.getSettingRaw(SETTING_KEY);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as StoredAiConfig;
    } catch {
      return null;
    }
  }

  private writeStored(st: StoredAiConfig) {
    this.db.setSettingRaw(SETTING_KEY, JSON.stringify(st));
  }

  private key(): Buffer {
    if (this.masterKey) return this.masterKey;
    const file = path.join(this.dataDir, 'secret.key');
    if (fs.existsSync(file)) {
      const k = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64');
      if (k.length !== 32) throw new Error(`${file} is not a 32-byte base64 key`);
      this.masterKey = k;
    } else {
      const k = crypto.randomBytes(32);
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(file, k.toString('base64') + '\n', { mode: 0o600, flag: 'wx' });
      this.masterKey = k;
    }
    return this.masterKey;
  }

  private encrypt(plain: string, field: string): string {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', this.key(), iv);
    c.setAAD(Buffer.from(`xiaoagent:ai:${field}`));
    const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return ENC_PREFIX + [iv, c.getAuthTag(), ct].map((b) => b.toString('base64')).join(':');
  }

  private tryDecrypt(enc: string, field: string): string | null {
    try {
      if (!enc.startsWith(ENC_PREFIX)) return null;
      const [iv, tag, ct] = enc.slice(ENC_PREFIX.length).split(':').map((s) => Buffer.from(s, 'base64'));
      const d = crypto.createDecipheriv('aes-256-gcm', this.key(), iv);
      d.setAAD(Buffer.from(`xiaoagent:ai:${field}`));
      d.setAuthTag(tag);
      return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
    } catch {
      return null;
    }
  }
}

/** Replace any known secret (and Bearer tokens) in a log/error line. */
export function redactSecrets(line: string, secrets: string[]): string {
  let out = line;
  for (const s of secrets) out = out.split(s).join(maskSecret(s));
  return out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/g, 'Bearer ••••••');
}
