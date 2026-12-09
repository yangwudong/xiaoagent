import path from 'node:path';

export interface ServerConfig {
  host: string;
  port: number;
  dataDir: string;
  publicBaseUrl: string;
  adminPasswordEnv: string | null;
  maxSources: number;
  cacheMaxMb: number;
  allowPrivateNetworkDefault: boolean;
  webDistDir: string | null;
  localTestAudioDir: string | null;
  /** ADR-006: TLS listener for agent wss (0 disables). Container port; map it in compose. */
  agentTlsPort?: number;
  /** Host-side port agents dial for wss (defaults to agentTlsPort; differs when docker maps ports). */
  agentTlsPublicPort?: number;
  /** Speaker pairing port to scan/dial (ADR-006: 58099; overridable for tests). */
  pairPort?: number;
  /** ADR-009: read-only local media roots, from MEDIA_ROOTS="music:/media/music,audio:/media/audio". */
  mediaRoots?: MediaRootConfig[];
}

export interface MediaRootConfig {
  id: string;
  kind: 'music' | 'audio';
  path: string;
}

export function parseMediaRoots(raw: string | undefined): MediaRootConfig[] {
  if (!raw?.trim()) return [];
  const seen = new Set<string>();
  return raw.split(',').map((entry) => {
    const m = /^\s*(music|audio)\s*:\s*(\/.+?)\s*$/.exec(entry);
    if (!m) throw new Error(`Invalid MEDIA_ROOTS entry "${entry}" (expected music:/abs/path or audio:/abs/path)`);
    const p = path.resolve(m[2]);
    let id = path.basename(p) || m[1];
    while (seen.has(id)) id += '_';
    seen.add(id);
    return { id, kind: m[1] as 'music' | 'audio', path: p };
  });
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const publicBaseUrlRaw = (env.PUBLIC_BASE_URL ?? '').trim();
  if (!publicBaseUrlRaw) {
    throw new Error(
      'PUBLIC_BASE_URL is required (e.g. http://192.168.1.100:3000) per ADR-001 §4; refusing to guess LAN IP.'
    );
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(publicBaseUrlRaw);
  } catch {
    throw new Error(`PUBLIC_BASE_URL is not a valid URL: ${publicBaseUrlRaw}`);
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(`PUBLIC_BASE_URL must use http:// or https://: ${publicBaseUrlRaw}`);
  }

  const port = Number(env.PORT ?? '3000');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT: ${env.PORT}`);
  }

  const maxSources = Number(env.MAX_SOURCES ?? '10');
  const cacheMaxMb = Number(env.CACHE_MAX_MB ?? '2048');

  return {
    host: env.HOST ?? '0.0.0.0',
    port,
    dataDir: path.resolve(env.DATA_DIR ?? './data'),
    publicBaseUrl: publicBaseUrlRaw.replace(/\/+$/, ''),
    adminPasswordEnv: env.ADMIN_PASSWORD?.trim() || null,
    maxSources: Number.isFinite(maxSources) && maxSources > 0 ? maxSources : 10,
    cacheMaxMb: Number.isFinite(cacheMaxMb) && cacheMaxMb > 0 ? cacheMaxMb : 2048,
    allowPrivateNetworkDefault: env.ALLOW_PRIVATE_NETWORK === 'true',
    webDistDir: env.WEB_DIST_DIR ? path.resolve(env.WEB_DIST_DIR) : null,
    localTestAudioDir: env.LOCAL_TEST_AUDIO_DIR ? path.resolve(env.LOCAL_TEST_AUDIO_DIR) : null,
    agentTlsPort: parsePort(env.AGENT_TLS_PORT, 3443),
    agentTlsPublicPort: parsePort(env.AGENT_TLS_PUBLIC_PORT, parsePort(env.AGENT_TLS_PORT, 3443)),
    pairPort: parsePort(env.PAIR_PORT, 58099),
    mediaRoots: parseMediaRoots(env.MEDIA_ROOTS),
  };
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`Invalid port: ${raw}`);
  return n;
}
