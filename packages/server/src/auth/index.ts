import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppDatabase, hashToken } from '../db/index.js';

export const SESSION_COOKIE_NAME = 'xa_session';
export const APP_TOKEN_PREFIX = 'xa_app_';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

function scryptHash(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export class AuthService {
  constructor(private readonly db: AppDatabase) {}

  /**
   * Initializes mandatory admin credentials (ADR-001 §3).
   * If ADMIN_PASSWORD env is set and no credentials exist (or env changed on first boot), uses it.
   * Otherwise generates a random initial password, logs it, and forces password change on first login.
   */
  ensureInitialized(adminPasswordEnv: string | null): { generatedPassword: string | null } {
    const existing = this.db.getAdminAuth();
    if (existing) {
      return { generatedPassword: null };
    }
    if (adminPasswordEnv) {
      const salt = crypto.randomBytes(16).toString('hex');
      this.db.setAdminAuth(scryptHash(adminPasswordEnv, salt), salt, false);
      return { generatedPassword: null };
    }
    const generated = crypto.randomBytes(12).toString('base64url');
    const salt = crypto.randomBytes(16).toString('hex');
    this.db.setAdminAuth(scryptHash(generated, salt), salt, true);
    return { generatedPassword: generated };
  }

  verifyPassword(password: string): boolean {
    const auth = this.db.getAdminAuth();
    if (!auth) return false;
    const candidate = scryptHash(password, auth.salt);
    return timingSafeHexEqual(candidate, auth.passwordHash);
  }

  mustChangePassword(): boolean {
    return this.db.getAdminAuth()?.mustChangePassword ?? false;
  }

  changePassword(oldPassword: string, newPassword: string): { ok: true } | { ok: false; error: string } {
    if (!this.verifyPassword(oldPassword)) {
      return { ok: false, error: '当前密码不正确' };
    }
    if (newPassword.length < 8) {
      return { ok: false, error: '新密码长度至少 8 位' };
    }
    const salt = crypto.randomBytes(16).toString('hex');
    this.db.setAdminAuth(scryptHash(newPassword, salt), salt, false);
    return { ok: true };
  }

  createSession(): { cookieToken: string; expiresAt: number } {
    const cookieToken = crypto.randomBytes(32).toString('base64url');
    const expiresAt = Date.now() + SESSION_TTL_MS;
    this.db.createSession(hashToken(cookieToken), expiresAt);
    return { cookieToken, expiresAt };
  }

  validateCookieToken(cookieToken: string | undefined): boolean {
    if (!cookieToken || cookieToken.length < 16) return false;
    return this.db.hasValidSession(hashToken(cookieToken));
  }

  revokeCookieToken(cookieToken: string | undefined): void {
    if (!cookieToken) return;
    this.db.deleteSession(hashToken(cookieToken));
  }

  setSessionCookie(reply: FastifyReply, cookieToken: string): void {
    reply.setCookie(SESSION_COOKIE_NAME, cookieToken, {
      httpOnly: true,
      sameSite: 'strict',
      path: '/',
      maxAge: Math.floor(SESSION_TTL_MS / 1000),
    });
  }

  clearSessionCookie(reply: FastifyReply): void {
    reply.clearCookie(SESSION_COOKIE_NAME, {
      httpOnly: true,
      sameSite: 'strict',
      path: '/',
    });
  }

  isAuthenticatedRequest(req: FastifyRequest): boolean {
    const cookieToken = req.cookies?.[SESSION_COOKIE_NAME];
    return this.validateCookieToken(cookieToken) || this.validateAppTokenHeader(req.headers.authorization);
  }

  // ---- App tokens (ADR-012): `Authorization: Bearer xa_app_…` for native clients ----

  createAppToken(name: string): { id: string; token: string } {
    const id = `apt_${crypto.randomBytes(6).toString('hex')}`;
    const token = `${APP_TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
    this.db.createAppToken(id, name.trim().slice(0, 40) || 'Mac App', hashToken(token));
    return { id, token };
  }

  /** Bearer app token → valid (and marks it used, at most once a minute). */
  validateAppTokenHeader(authorization: string | undefined): boolean {
    const m = /^Bearer\s+(xa_app_[A-Za-z0-9_-]{20,})$/.exec(authorization?.trim() ?? '');
    if (!m) return false;
    const row = this.db.findAppToken(hashToken(m[1]));
    if (!row) return false;
    const now = Date.now();
    if ((this.lastTouch.get(row.id) ?? 0) < now - 60_000) {
      this.lastTouch.set(row.id, now);
      this.db.touchAppToken(row.id);
    }
    return true;
  }

  private lastTouch = new Map<string, number>();

  /**
   * Validates Origin header for WebSocket upgrades to mitigate CSWSH (ADR-001 §3).
   */
  isOriginAllowed(originHeader: string | undefined, hostHeader: string | undefined): boolean {
    if (!originHeader) return true; // Non-browser clients
    if (!hostHeader) return false;
    try {
      const origin = new URL(originHeader);
      return origin.host === hostHeader;
    } catch {
      return false;
    }
  }
}

export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}
