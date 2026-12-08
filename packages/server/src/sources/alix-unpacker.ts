import crypto from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import tar from 'tar-stream';
import type { SourcePlatformCapability } from '@xiaomusic-listen/shared';

const MAX_FILES = 200;
const MAX_TOTAL_BYTES = 10 * 1024 * 1024; // 10MB
const ALLOWED_GRANTS = new Set(['internet', 'player', 'music_list', 'isolate_context']);
const ALLOWED_RESOURCE_ACTIONS = new Set([
  'tipSearch',
  'hotSearch',
  'musicSearch',
  'musicPic',
  'musicLyric',
  'musicUrl',
  'musicComment',
  'songlistSearch',
  'songlist',
  'topSongs',
  'albumSearch',
  'album',
  'singerSearch',
  'singer',
  'musicPicSearch',
  'lyricSearch',
  'lyricDetail',
]);

export interface AlixResourceContribution {
  id: string;
  name: string;
  resource: string[];
}

export interface AlixManifest {
  id: string;
  name: string;
  version: string;
  main: string;
  description?: string;
  author?: string;
  homepage?: string;
  publicKey?: string;
  grant?: string[];
  contributes?: {
    resource?: AlixResourceContribution[];
    settings?: unknown[];
  };
}

export interface UnpackedAlix {
  manifest: AlixManifest;
  files: Record<string, string>; // normalized relative path -> UTF-8 source
  signed: boolean;
  pubkeyPem: string | null;
  pubkeyFingerprint: string | null;
  declaredSources: Record<string, SourcePlatformCapability>;
}

function normalizeSafeRelPath(rawName: string): string {
  if (rawName.includes('\0')) throw new Error(`Null byte in tar path: ${rawName}`);
  const cleaned = rawName.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!cleaned || cleaned.startsWith('/')) {
    throw new Error(`Unsafe absolute path in archive: ${rawName}`);
  }
  const normalized = path.posix.normalize(cleaned);
  if (normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    throw new Error(`Path traversal detected in archive: ${rawName}`);
  }
  return normalized;
}

async function extractTarBuffer(buf: Buffer): Promise<Map<string, Buffer>> {
  const entries = new Map<string, Buffer>();
  let totalBytes = 0;

  return new Promise((resolve, reject) => {
    const extract = tar.extract();
    extract.on('entry', (header, stream, next) => {
      if (header.type === 'symlink' || header.type === 'link') {
        stream.resume();
        return reject(new Error(`Symlinks not allowed in .alix archive: ${header.name}`));
      }
      if (header.type !== 'file') {
        stream.resume();
        next();
        return;
      }
      if (entries.size >= MAX_FILES) {
        stream.resume();
        return reject(new Error(`Archive exceeds max file count (${MAX_FILES})`));
      }

      let safePath: string;
      try {
        safePath = normalizeSafeRelPath(header.name);
      } catch (e) {
        stream.resume();
        return reject(e);
      }

      const chunks: Buffer[] = [];
      stream.on('data', (chunk: unknown) => {
        const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        totalBytes += bufChunk.byteLength;
        if (totalBytes > MAX_TOTAL_BYTES) {
          stream.destroy();
          reject(new Error(`Archive exceeds max unpacked size (${MAX_TOTAL_BYTES} bytes)`));
          return;
        }
        chunks.push(bufChunk);
      });
      stream.on('end', () => {
        entries.set(safePath, Buffer.concat(chunks));
        next();
      });
      stream.on('error', reject);
    });
    extract.on('finish', () => resolve(entries));
    extract.on('error', reject);
    Readable.from(buf).pipe(extract);
  });
}

function fingerprintPubkey(pem: string): string {
  return crypto.createHash('sha256').update(pem.trim()).digest('hex');
}

function parseAndVerifySig(
  sigBuf: Buffer,
  payloadBuf: Buffer,
  manifestPubkey?: string
): { pubkeyPem: string; fingerprint: string } {
  const text = sigBuf.toString('utf8').trim();
  let signatureB64 = '';
  let pubkeyPem = manifestPubkey?.trim() || '';

  // Support either JSON `{ signature, publicKey }` or PEM + signature line formats
  if (text.startsWith('{')) {
    const obj = JSON.parse(text) as { signature?: string; sig?: string; publicKey?: string };
    signatureB64 = obj.signature ?? obj.sig ?? '';
    if (obj.publicKey) pubkeyPem = obj.publicKey.trim();
  } else if (text.includes('-----BEGIN PUBLIC KEY-----')) {
    const endMarker = '-----END PUBLIC KEY-----';
    const idx = text.indexOf(endMarker);
    pubkeyPem = text.slice(0, idx + endMarker.length).trim();
    signatureB64 = text.slice(idx + endMarker.length).trim();
  } else {
    signatureB64 = text;
  }

  if (!pubkeyPem) {
    throw new Error('Archive includes sig but no RSA public key was found');
  }
  if (!signatureB64) {
    throw new Error('Archive sig file is missing signature payload');
  }

  const sigBytes = Buffer.from(signatureB64, 'base64');
  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(payloadBuf);
  verifier.end();
  const valid = verifier.verify(pubkeyPem, sigBytes);
  if (!valid) {
    throw new Error('Archive RSA signature verification failed (package may be tampered)');
  }

  return { pubkeyPem, fingerprint: fingerprintPubkey(pubkeyPem) };
}

export function validateAlixManifest(raw: unknown): AlixManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('manifest.json must be an object');
  }
  const m = raw as Record<string, unknown>;
  if (typeof m.id !== 'string' || !/^[\w._-]{1,64}$/.test(m.id)) {
    throw new Error('manifest.id is required and must match [\\w._-]{1,64}');
  }
  if (typeof m.name !== 'string' || !m.name.trim() || m.name.length > 64) {
    throw new Error('manifest.name is required (1..64 chars)');
  }
  if (typeof m.version !== 'string' || !m.version.trim() || m.version.length > 32) {
    throw new Error('manifest.version is required (1..32 chars)');
  }
  if (typeof m.main !== 'string' || !m.main.trim()) {
    throw new Error('manifest.main is required');
  }
  normalizeSafeRelPath(m.main);

  const grants = Array.isArray(m.grant)
    ? m.grant.filter((g): g is string => typeof g === 'string' && ALLOWED_GRANTS.has(g))
    : [];

  const resources: AlixResourceContribution[] = [];
  const rawContributes = m.contributes as { resource?: unknown } | undefined;
  if (rawContributes && Array.isArray(rawContributes.resource)) {
    for (const r of rawContributes.resource) {
      if (!r || typeof r !== 'object') continue;
      const item = r as Record<string, unknown>;
      if (typeof item.id !== 'string' || !/^[\w._-]{1,32}$/.test(item.id)) continue;
      const actions = Array.isArray(item.resource)
        ? item.resource.filter(
            (a): a is string => typeof a === 'string' && ALLOWED_RESOURCE_ACTIONS.has(a)
          )
        : [];
      resources.push({
        id: item.id,
        name: typeof item.name === 'string' ? item.name.slice(0, 48) : item.id,
        resource: actions,
      });
    }
  }

  return {
    id: m.id,
    name: m.name.trim(),
    version: m.version.trim(),
    main: normalizeSafeRelPath(m.main),
    description: typeof m.description === 'string' ? m.description.slice(0, 200) : '',
    author: typeof m.author === 'string' ? m.author.slice(0, 64) : '',
    homepage: typeof m.homepage === 'string' ? m.homepage.slice(0, 1024) : '',
    publicKey: typeof m.publicKey === 'string' ? m.publicKey : undefined,
    grant: grants,
    contributes: {
      resource: resources,
    },
  };
}

/**
 * Unpacks an `.alix` archive (tar containing `ext.tgz` + optional `sig`, or plain tar),
 * validates manifest & paths, and verifies signature if `sig` is present.
 * TOFU pinning against existing DB record is enforced by `checkTofuPinning()`.
 */
export async function unpackAlixArchive(archiveBuf: Buffer): Promise<UnpackedAlix> {
  const outer = await extractTarBuffer(archiveBuf);
  let innerFiles: Map<string, Buffer>;
  let signed = false;
  let pubkeyPem: string | null = null;
  let pubkeyFingerprint: string | null = null;

  const extTgz = outer.get('ext.tgz');
  const sigBuf = outer.get('sig');

  if (extTgz) {
    const gunzipped = zlib.gunzipSync(extTgz, { maxOutputLength: MAX_TOTAL_BYTES });
    innerFiles = await extractTarBuffer(gunzipped);
    if (sigBuf) {
      // Peek manifest for fallback publicKey if sig only contains raw signature
      let manifestPubkey: string | undefined;
      const manifestRaw = innerFiles.get('manifest.json');
      if (manifestRaw) {
        try {
          manifestPubkey = (JSON.parse(manifestRaw.toString('utf8')) as { publicKey?: string })
            .publicKey;
        } catch {
          // handled below
        }
      }
      const verified = parseAndVerifySig(sigBuf, extTgz, manifestPubkey);
      signed = true;
      pubkeyPem = verified.pubkeyPem;
      pubkeyFingerprint = verified.fingerprint;
    }
  } else {
    // Allow plain unsigned tar containing manifest.json directly
    innerFiles = outer;
  }

  const manifestBuf = innerFiles.get('manifest.json');
  if (!manifestBuf) {
    throw new Error('Missing manifest.json in .alix archive');
  }
  const manifest = validateAlixManifest(JSON.parse(manifestBuf.toString('utf8')));
  if (!innerFiles.has(manifest.main)) {
    throw new Error(`manifest.main file not found in archive: ${manifest.main}`);
  }

  const files: Record<string, string> = {};
  for (const [relPath, buf] of innerFiles) {
    if (relPath.endsWith('.js') || relPath.endsWith('.cjs') || relPath.endsWith('.json')) {
      files[relPath] = buf.toString('utf8');
    }
  }

  const declaredSources: Record<string, SourcePlatformCapability> = {};
  for (const res of manifest.contributes?.resource ?? []) {
    declaredSources[res.id] = {
      actions: res.resource,
      qualitys: ['128k', '320k', 'flac'],
    };
  }

  return {
    manifest,
    files,
    signed,
    pubkeyPem,
    pubkeyFingerprint,
    declaredSources,
  };
}

/**
 * Enforces ADR-003 §3 TOFU (Trust On First Use) public key pinning on extension update.
 */
export function assertTofuPinning(
  existing: { signed: boolean; pubkeyFingerprint: string | null } | null,
  incoming: { signed: boolean; pubkeyFingerprint: string | null }
): void {
  if (!existing) return;
  if (existing.signed !== incoming.signed) {
    throw new Error(
      existing.signed
        ? '拒绝更新：已安装版本有签名，不能被未签名扩展覆盖（TOFU 策略）'
        : '拒绝更新：已安装版本未签名，不能直接被签名扩展覆盖（请先卸载再安装）'
    );
  }
  if (existing.signed && existing.pubkeyFingerprint !== incoming.pubkeyFingerprint) {
    throw new Error(
      `拒绝更新：发布者公钥变更（原指纹 ${existing.pubkeyFingerprint?.slice(0, 16)}...，新指纹 ${incoming.pubkeyFingerprint?.slice(0, 16)}...）`
    );
  }
}
