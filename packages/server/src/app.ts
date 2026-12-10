import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { WebSocketServer, type WebSocket } from 'ws';
import type {
  AppSettings,
  InterruptLevel,
  LoopMode,
  Quality,
  TrackCandidate,
  VoiceIntentType,
  WebWsEvent,
} from '@xiaoagent/shared';
import { AuthService, parseCookieHeader, SESSION_COOKIE_NAME } from './auth/index.js';
import type { ServerConfig } from './config.js';
import { AppDatabase } from './db/index.js';
import { DeviceGateway } from './device/gateway.js';
import { createLogger, type Logger } from './logger.js';
import { PlayerManager } from './player/manager.js';
import { CircuitBreakerManager } from './resolver/circuit-breaker.js';
import { MusicResolver } from './resolver/index.js';
import { CoverResolver } from './resolver/cover.js';
import { type AiConfig } from './ai/huajuan.js';
import { AiConfigStore, patchTouchesSecrets, redactSecrets, type AiConfigPatch } from './ai/config-store.js';
import { testAiConnection } from './ai/probe.js';
import https from 'node:https';
import { PairError, PairingSession, scanSubnet } from './pairing/client.js';
import { loadOrCreateServerTls } from './pairing/tls.js';
import { SpectrumAnalyzer } from './stream/spectrum.js';
import { DiscoverService, type DiscoverPlatform } from './search/discover.js';
import { LyricsService } from './search/lyrics.js';
import { MediaLibrary } from './media/library.js';
import { LocalMusicIndex } from './media/local-music.js';
import { AudioLibrary } from './media/audio-library.js';
import { PodcastService } from './media/podcasts.js';
import QRCode from 'qrcode';
import { XiaoyuzhouClient, XyzError } from './media/xiaoyuzhou.js';
import type { DirectMedia } from './player/session.js';
import type { AudioCategory, AudioAlbumKind } from '@xiaoagent/shared';
import { SourceHost } from './sources/host.js';
import { AudioFileCache } from './stream/cache.js';
import { StreamProxy } from './stream/proxy.js';

export interface AppContext {
  app: FastifyInstance;
  logger: Logger;
  db: AppDatabase;
  auth: AuthService;
  gateway: DeviceGateway;
  sourceHost: SourceHost;
  resolver: MusicResolver;
  streamProxy: StreamProxy;
  playerManager: PlayerManager;
  audioCache: AudioFileCache;
  media: MediaLibrary;
  audio: AudioLibrary;
  podcasts: PodcastService;
  generatedInitialPassword: string | null;
  shutdown: () => Promise<void>;
}

export async function buildApp(
  config: ServerConfig,
  opts: { dbPath?: string; startSources?: boolean; logger?: boolean; ai?: AiConfig | null; mediaScanSchedule?: boolean } = {}
): Promise<AppContext> {
  let aiStoreRef: AiConfigStore | null = null;
  let xyzRef: XiaoyuzhouClient | null = null;
  const logger = createLogger({
    enabled: opts.logger ?? false,
    redact: (m) => redactSecrets(m, [...(aiStoreRef?.secrets() ?? []), ...(xyzRef?.secrets() ?? [])]).replace(/xa_app_[A-Za-z0-9_-]{8,}/g, 'xa_app_••••••'),
  });
  const dbPath = opts.dbPath ?? path.join(config.dataDir, 'xiaoagent.db');
  const db = new AppDatabase(dbPath);
  const auth = new AuthService(db);
  const { generatedPassword } = auth.ensureInitialized(config.adminPasswordEnv);

  // Persist initial defaults if not set
  const initialSettings = db.getSettings({
    allowPrivateNetwork: config.allowPrivateNetworkDefault,
    maxSources: config.maxSources,
    cacheMaxMb: config.cacheMaxMb,
  });

  const circuitBreaker = new CircuitBreakerManager(2);
  const sourceHost = new SourceHost(
    db,
    circuitBreaker,
    () => db.getSettings().maxSources,
    () => db.getSettings().allowPrivateNetwork
  );
  const resolver = new MusicResolver(db, sourceHost, circuitBreaker);
  const coverResolver = new CoverResolver(db);
  // ADR-008: AI config lives in the DB (keys encrypted with data/secret.key), edited in the Web UI.
  const aiStore = new AiConfigStore(db, config.dataDir);
  aiStoreRef = aiStore;
  if (opts.ai !== undefined) {
    if (opts.ai) {
      aiStore.update({
        enabled: true,
        baseUrl: opts.ai.baseUrl,
        apiKey: opts.ai.apiKey,
        model: opts.ai.model,
        fallbackModel: opts.ai.fallbackModel,
        triggerPrefix: opts.ai.triggerPrefix,
        ...(opts.ai.roleName ? { roleName: opts.ai.roleName } : {}),
        ...(opts.ai.tavilyApiKey ? { tavilyKey: opts.ai.tavilyApiKey } : {}),
      });
    }
  } else {
    const imported = aiStore.importFromEnv();
    if (imported === 'imported') logger.info('ai', 'imported AI_* / TAVILY_API_KEY from environment into the database (encrypted); you can now remove them from .env');
    if (imported === 'env-ignored') logger.info('ai', 'AI config is managed in the Web UI; AI_* environment variables are ignored');
  }
  const spectrumAnalyzer = new SpectrumAnalyzer();
  // ADR-009: local media library (read-only roots)
  const media = new MediaLibrary(db, config.mediaRoots ?? [], (m) => logger.info('media', m));
  if (opts.mediaScanSchedule ?? opts.startSources !== false) media.startSchedule();
  // ADR-009 M2: local songs join search; ADR-010: 有声 albums + podcasts
  const localMusic = new LocalMusicIndex(media);
  resolver.setLocalSearcher((q, mode, limit) => localMusic.search(q, mode, limit));
  const podcasts = new PodcastService(db, (m) => logger.info('media', m), () => db.getSettings().allowPrivateNetwork);
  // ADR-011: optional 小宇宙 account
  const xyz = new XiaoyuzhouClient(db, config.dataDir, (m) => logger.info('media', m));
  xyzRef = xyz;
  podcasts.setXiaoyuzhou(xyz);
  if (opts.startSources !== false) podcasts.startSchedule();
  const audioLib = new AudioLibrary(db, media, podcasts, (m) => logger.info('media', m));
  const directMedia: DirectMedia = {
    resolve(track) {
      const meta = track.rawMeta as { fileId?: string; url?: string };
      if (track.platform === 'local') {
        const p = localMusic.resolvePath(String(meta.fileId ?? track.id));
        return p ? { kind: 'file', path: p } : null;
      }
      if (track.platform === 'audio') {
        const f = audioLib.episodeFile(String(meta.fileId ?? track.id));
        return f && media.isOnline(f.rootId) ? { kind: 'file', path: f.path } : null;
      }
      if (track.platform === 'podcast') {
        const url = typeof meta.url === 'string' ? meta.url : podcasts.getEpisode(track.id)?.url;
        return url ? { kind: 'url', url } : null;
      }
      return null;
    },
    unavailableReason(track) {
      if (track.platform === 'audio') return '有声书所在的存储暂时连不上';
      if (track.platform === 'podcast') return '这期播客已失效';
      return '本地文件不存在';
    },
  };

  const audioCache = new AudioFileCache(
    path.join(config.dataDir, 'cache'),
    () => db.getSettings().cacheMaxMb * 1024 * 1024
  );

  let playerManagerRef: PlayerManager | null = null;
  const streamProxy = new StreamProxy({
    cache: audioCache,
    allowPrivateNetwork: () => db.getSettings().allowPrivateNetwork,
    reResolveSameSource: (track, lock) =>
      resolver.resolveTrack(track, {
        qualityPref: [lock.quality],
        strictLock: lock,
        bypassCache: true,
        timeoutMs: 5000,
      }),
    onReadToEnd: (deviceId, audioId) => {
      if (deviceId === 'web') return; // in-browser player
      playerManagerRef?.notifyStreamReadToEnd(deviceId, audioId);
    },
  });

  const app = Fastify({
    logger: false,
    bodyLimit: 12 * 1024 * 1024, // 12MB for .alix uploads
  });

  app.addHook('onResponse', async (req, reply) => {
    const urlPath = req.url.split('?')[0];
    const ms = reply.elapsedTime.toFixed(1);
    const line = `${req.method} ${urlPath} ${reply.statusCode} ${ms}ms`;
    if (urlPath === '/healthz') {
      logger.debug('http', line);
    } else if (reply.statusCode >= 500) {
      logger.error('http', line);
    } else if (reply.statusCode >= 400) {
      logger.warn('http', line);
    } else {
      logger.info('http', line);
    }
  });

  app.addHook('onError', async (req, _reply, err) => {
    logger.error('http', `${req.method} ${req.url}: ${err.message}`);
  });

  const log = {
    info: (m: string) => logger.info('gateway', m),
    warn: (m: string) => logger.warn('gateway', m),
  };

  // Web UI real-time WebSocket hub
  const webWss = new WebSocketServer({ noServer: true });
  const hasWebSubscribers = () => webWss.clients.size > 0;

  const gateway = new DeviceGateway(db, log);
  const playerManager = new PlayerManager(
    db,
    gateway,
    resolver,
    streamProxy,
    config.publicBaseUrl,
    hasWebSubscribers,
    () => aiStore.get(),
    (m) => logger.info('ai', m),
    { directMedia, audio: audioLib }
  );
  playerManagerRef = playerManager;
  const logAiState = (cfg: AiConfig | null) =>
    logger.info(
      'ai',
      cfg
        ? `AI enabled: role=「${cfg.roleName}」 model=${cfg.model} fallback=${cfg.fallbackModel ?? '-'} prefix=「${cfg.triggerPrefix}」 search=${cfg.tavilyApiKey ? 'tavily' : 'off'}`
        : `AI disabled${aiStore.view().error ? ` (${aiStore.view().error})` : ' (configure it in Web UI → 设置 → AI 设置)'}`
    );
  logAiState(aiStore.get());
  aiStore.onChange(logAiState);

  const broadcastWeb = (event: WebWsEvent) => {
    const payload = JSON.stringify(event);
    for (const client of webWss.clients) {
      if (client.readyState === 1) {
        try {
          client.send(payload);
        } catch {
          // ignore
        }
      }
    }
  };

  playerManager.onPlayerUpdate((deviceId, player) => {
    broadcastWeb({ type: 'player_update', deviceId, player });
  });
  playerManager.onVoiceLog((voiceLog) => {
    logger.info(
      'voice',
      `[${voiceLog.deviceName}] "${voiceLog.rawText}" -> ${voiceLog.matchedIntent ? `${voiceLog.matchedIntent}(${voiceLog.arg ?? ''})` : 'pass-through'}`
    );
    broadcastWeb({ type: 'voice_log', log: voiceLog });
  });
  sourceHost.onSourceChange((source) => {
    logger.info('source', `${source.name} (${source.type}) health=${source.health}${source.lastError ? ` err=${source.lastError}` : ''}`);
    broadcastWeb({ type: 'source_update', source });
  });

  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: 10 * 1024 * 1024, files: 1 } });

  // Upgrade routing: /agent/ws (device Bearer token) and /api/ws (admin session cookie + Origin)
  app.server.on('upgrade', (req, socket, head) => {
    const urlPath = (req.url ?? '').split('?')[0];
    if (urlPath === '/agent/ws') {
      gateway.handleUpgrade(req, socket, head);
      return;
    }
    if (urlPath === '/api/ws') {
      const cookies = parseCookieHeader(req.headers.cookie);
      const validSession =
        auth.validateCookieToken(cookies[SESSION_COOKIE_NAME]) || auth.validateAppTokenHeader(req.headers.authorization);
      const validOrigin = auth.isOriginAllowed(req.headers.origin, req.headers.host);
      if (!validSession || !validOrigin) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      webWss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
        const snapshot: WebWsEvent = {
          type: 'snapshot',
          devices: playerManager.listDevicesWithPlayers(),
          sources: sourceHost.listSummaries(),
        };
        ws.send(JSON.stringify(snapshot));
      });
      return;
    }
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
  });

  // ---- ADR-006: pinned-TLS listener for agents (wss) ----
  const agentTls = loadOrCreateServerTls(config.dataDir);
  let agentTlsServer: https.Server | null = null;
  if (config.agentTlsPort && config.agentTlsPort > 0) {
    agentTlsServer = https.createServer({ key: agentTls.keyPem, cert: agentTls.certPem, minVersion: 'TLSv1.3' }, (_req, res) => {
      res.writeHead(404).end();
    });
    agentTlsServer.on('upgrade', (req, socket, head) => {
      if ((req.url ?? '').split('?')[0] === '/agent/ws') {
        gateway.handleUpgrade(req, socket, head, true);
        return;
      }
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
    });
    agentTlsServer.on('tlsClientError', () => {
      /* scanners / wrong pins */
    });
    await new Promise<void>((resolve, reject) => {
      agentTlsServer!.once('error', reject);
      agentTlsServer!.listen(config.agentTlsPort, config.host, () => resolve());
    });
    const addr = agentTlsServer.address();
    logger.info('server', `agent wss listener on :${typeof addr === 'object' && addr ? addr.port : config.agentTlsPort} (cert sha256 ${agentTls.fingerprint.slice(0, 16)}…)`);
  }
  const agentWssUrl = () => {
    const host = new URL(config.publicBaseUrl).hostname;
    const addr = agentTlsServer?.address();
    const listenPort = typeof addr === 'object' && addr ? addr.port : config.agentTlsPort;
    const port = config.agentTlsPublicPort || listenPort;
    return `wss://${host}:${port}/agent/ws`;
  };

  // ---- ADR-006: LAN scan + PAKE pairing ----
  const pairingSessions = new Map<string, { session: PairingSession; createdAt: number }>();
  const PAIRING_TTL_MS = 120_000;
  const purgePairing = () => {
    for (const [id, p] of pairingSessions) {
      if (Date.now() - p.createdAt > PAIRING_TTL_MS) {
        p.session.close();
        pairingSessions.delete(id);
      }
    }
  };
  const defaultScanSubnet = () => {
    const host = new URL(config.publicBaseUrl).hostname;
    const m = /^(\d+)\.(\d+)\.(\d+)\.\d+$/.exec(host);
    return m ? `${m[1]}.${m[2]}.${m[3]}.0/24` : null;
  };

  // ---- Exempt public endpoints (ADR-001 §3) ----

  app.get('/healthz', async () => ({
    ok: true,
    devicesOnline: playerManager.listDevicesWithPlayers().filter((d) => d.player.online).length,
    time: Date.now(),
  }));

  app.route<{ Params: { token: string } }>({
    method: ['GET', 'HEAD'],
    url: '/s/:token',
    handler: async (req, reply) => {
      await streamProxy.handleRequest(req, reply);
      return reply;
    },
  });

  // ---- Auth routes ----

  app.get('/api/auth/status', async (req) => ({
    authenticated: auth.isAuthenticatedRequest(req),
    mustChangePassword: auth.mustChangePassword(),
  }));

  app.post<{ Body: { password?: string } }>('/api/auth/login', async (req, reply) => {
    const password = req.body?.password ?? '';
    if (!auth.verifyPassword(password)) {
      return reply.code(401).send({ error: '密码错误' });
    }
    const { cookieToken } = auth.createSession();
    auth.setSessionCookie(reply, cookieToken);
    return {
      authenticated: true,
      mustChangePassword: auth.mustChangePassword(),
    };
  });

  // ADR-012: native app → browser session for its embedded web view (Bearer app token in, cookie out).
  app.post('/api/auth/app-session', async (req, reply) => {
    if (!auth.validateAppTokenHeader(req.headers.authorization)) return reply.code(401).send({ error: '应用令牌无效或已吊销' });
    const { cookieToken, expiresAt } = auth.createSession();
    auth.setSessionCookie(reply, cookieToken);
    return { cookieName: SESSION_COOKIE_NAME, cookieValue: cookieToken, expiresAt, mustChangePassword: auth.mustChangePassword() };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    auth.revokeCookieToken(req.cookies?.[SESSION_COOKIE_NAME]);
    auth.clearSessionCookie(reply);
    return { ok: true };
  });

  app.post<{ Body: { oldPassword?: string; newPassword?: string } }>(
    '/api/auth/change-password',
    async (req, reply) => {
      if (!auth.isAuthenticatedRequest(req)) {
        return reply.code(401).send({ error: '未登录' });
      }
      const res = auth.changePassword(req.body?.oldPassword ?? '', req.body?.newPassword ?? '');
      if (!res.ok) return reply.code(400).send({ error: res.error });
      return { ok: true, mustChangePassword: false };
    }
  );

  // ---- Mandatory Auth Guard for all other /api/* routes (ADR-001 §3) ----

  app.addHook('preHandler', async (req, reply) => {
    const urlPath = req.url.split('?')[0];
    if (!urlPath.startsWith('/api/')) return;
    if (urlPath.startsWith('/api/auth/')) return;

    if (!auth.isAuthenticatedRequest(req)) {
      return reply.code(401).send({ error: '需要管理员登录' });
    }
    if (auth.mustChangePassword()) {
      return reply.code(428).send({ error: '请先修改随机生成的初始管理员密码' });
    }
  });

  // ---- Devices API ----

  app.get('/api/devices', async () => ({
    devices: playerManager.listDevicesWithPlayers(),
  }));

  app.post<{ Body: { name?: string } }>('/api/devices', async (req, reply) => {
    const settings = db.getSettings();
    const { device, plaintextToken } = db.createDevice(
      req.body?.name ?? '小爱音箱',
      settings.defaultQualityPref
    );
    const session = playerManager.ensureSession(device.id);
    const full = session!.getDeviceWithPlayer();
    broadcastWeb({ type: 'device_update', device: full });

    const wsUrl = config.publicBaseUrl.replace(/^http/, 'ws') + '/agent/ws';
    return reply.code(201).send({
      device: full,
      token: plaintextToken,
      agentConfig: {
        server_url: wsUrl,
        token: plaintextToken,
        public_base_url: config.publicBaseUrl,
        allow_restart_aivs: false,
      },
    });
  });

  app.patch<{
    Params: { deviceId: string };
    Body: Partial<{
      name: string;
      qualityPref: Quality[];
      interruptLevel: InterruptLevel;
      looseMode: boolean;
      autoAppendArtist: boolean;
      loopMode: LoopMode;
    }>;
  }>('/api/devices/:deviceId', async (req, reply) => {
    const updated = db.updateDeviceConfig(req.params.deviceId, req.body ?? {});
    if (!updated) return reply.code(404).send({ error: '设备不存在' });
    const session = playerManager.ensureSession(updated.id);
    session?.refreshDeviceConfig(updated);
    if (req.body?.loopMode) {
      await session?.setLoopMode(req.body.loopMode);
    }
    const full = session!.getDeviceWithPlayer();
    broadcastWeb({ type: 'device_update', device: full });
    return { device: full };
  });

  app.post<{ Params: { deviceId: string } }>(
    '/api/devices/:deviceId/rotate-token',
    async (req, reply) => {
      const token = db.rotateDeviceToken(req.params.deviceId);
      if (!token) return reply.code(404).send({ error: '设备不存在' });
      const wsUrl = config.publicBaseUrl.replace(/^http/, 'ws') + '/agent/ws';
      return {
        token,
        agentConfig: {
          server_url: wsUrl,
          token,
          public_base_url: config.publicBaseUrl,
          allow_restart_aivs: false,
        },
      };
    }
  );

  app.delete<{ Params: { deviceId: string } }>('/api/devices/:deviceId', async (req, reply) => {
    // ADR-006: an online agent forgets its pairing and returns to pairing mode (best effort).
    const adapter = gateway.getAdapter(req.params.deviceId);
    let unpaired = false;
    if (adapter?.isOnline()) {
      unpaired = await adapter.unpair().then(
        () => true,
        (e: Error) => {
          logger.warn("pairing", `unpair ${req.params.deviceId} failed: ${e.message}`);
          return false;
        }
      );
    }
    playerManager.removeSession(req.params.deviceId);
    const deleted = db.deleteDevice(req.params.deviceId);
    if (!deleted) return reply.code(404).send({ error: '设备不存在' });
    return { ok: true, unpaired };
  });

  // ---- Playback & Queue API ----

  app.post<{ Body: { deviceId?: string; keyword?: string; track?: TrackCandidate } }>(
    '/api/play',
    async (req, reply) => {
      const deviceId = req.body?.deviceId;
      if (!deviceId) return reply.code(400).send({ error: '缺少 deviceId' });
      const session = playerManager.getSession(deviceId);
      if (!session) return reply.code(404).send({ error: '设备不存在' });

      if (req.body.track) {
        await session.playTracks([req.body.track], 0);
        return { ok: true, track: req.body.track, player: session.getSnapshot() };
      }
      if (req.body.keyword) {
        try {
          const track = await session.playKeyword(req.body.keyword);
          return { ok: true, track, player: session.getSnapshot() };
        } catch (e) {
          return reply.code(404).send({ error: (e as Error).message });
        }
      }
      return reply.code(400).send({ error: '缺少 keyword 或 track' });
    }
  );

  app.post<{
    Params: { deviceId: string };
    Body: { keyword?: string; track?: TrackCandidate; tracks?: TrackCandidate[]; startIndex?: number };
  }>('/api/devices/:deviceId/play', async (req, reply) => {
    const session = playerManager.getSession(req.params.deviceId);
    if (!session) return reply.code(404).send({ error: '设备不存在' });
    try {
      if (req.body?.tracks && req.body.tracks.length > 0) {
        await session.playTracks(req.body.tracks, req.body.startIndex ?? 0);
        return { ok: true, player: session.getSnapshot() };
      }
      if (req.body?.track) {
        await session.playTracks([req.body.track], 0);
        return { ok: true, player: session.getSnapshot() };
      }
      if (req.body?.keyword) {
        const track = await session.playKeyword(req.body.keyword);
        return { ok: true, track, player: session.getSnapshot() };
      }
      return reply.code(400).send({ error: '缺少 keyword / track / tracks' });
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  app.post<{ Params: { deviceId: string }; Body: { filename?: string } }>(
    '/api/devices/:deviceId/play-local',
    async (req, reply) => {
      if (!config.localTestAudioDir) {
        return reply.code(404).send({ error: 'LOCAL_TEST_AUDIO_DIR 未配置' });
      }
      const session = playerManager.getSession(req.params.deviceId);
      if (!session) return reply.code(404).send({ error: '设备不存在' });
      const filename = req.body?.filename ?? '';
      const resolved = path.resolve(config.localTestAudioDir, filename);
      if (!resolved.startsWith(config.localTestAudioDir + path.sep)) {
        return reply.code(400).send({ error: '非法路径' });
      }
      try {
        await session.playLocalTestFile(resolved, path.basename(resolved));
        return { ok: true };
      } catch (e) {
        return reply.code(400).send({ error: (e as Error).message });
      }
    }
  );

  app.post<{
    Params: { deviceId: string };
    Body: {
      action: 'pause' | 'resume' | 'stop' | 'next' | 'prev' | 'seek' | 'volume' | 'loop_mode' | 'ping';
      positionMs?: number;
      volume?: number;
      loopMode?: LoopMode;
    };
  }>('/api/devices/:deviceId/control', async (req, reply) => {
    const session = playerManager.getSession(req.params.deviceId);
    if (!session) return reply.code(404).send({ error: '设备不存在' });
    const { action } = req.body ?? {};
    switch (action) {
      case 'pause':
        await session.pause();
        break;
      case 'resume':
        await session.resume();
        break;
      case 'stop':
        await session.stop();
        break;
      case 'next':
        await session.next();
        break;
      case 'prev':
        await session.prev();
        break;
      case 'seek':
        await session.seek(req.body.positionMs ?? 0);
        break;
      case 'volume':
        await session.setVolume(req.body.volume ?? 25);
        break;
      case 'loop_mode':
        if (req.body.loopMode) await session.setLoopMode(req.body.loopMode);
        break;
      case 'ping':
        await session.ping();
        break;
      default:
        return reply.code(400).send({ error: '未知控制指令' });
    }
    return { ok: true, player: session.getSnapshot() };
  });

  app.post<{
    Params: { deviceId: string };
    Body: {
      op: 'append' | 'remove' | 'select' | 'clear';
      tracks?: TrackCandidate[];
      queueId?: string;
      index?: number;
    };
  }>('/api/devices/:deviceId/queue', async (req, reply) => {
    const session = playerManager.getSession(req.params.deviceId);
    if (!session) return reply.code(404).send({ error: '设备不存在' });
    const { op } = req.body ?? {};
    if (op === 'append' && req.body.tracks) await session.appendTracks(req.body.tracks);
    else if (op === 'remove' && req.body.queueId) await session.removeQueueItem(req.body.queueId);
    else if (op === 'select' && typeof req.body.index === 'number') await session.selectIndex(req.body.index);
    else if (op === 'clear') await session.clearQueue();
    else return reply.code(400).send({ error: '无效队列操作' });
    return { ok: true, player: session.getSnapshot() };
  });

  async function sendSpectrum(reply: import('fastify').FastifyReply, deviceId: string, audioId: string) {
    const rec = streamProxy.findByAudio(deviceId, audioId);
    if (!rec) return reply.code(404).send({ error: '当前播放不是 XiaoAgent 推送的音频' });
    const key = rec.stream
      ? `${rec.stream.sourceId}:${rec.track.platform}:${rec.track.id}:${rec.stream.quality}`
      : `local:${rec.localFilePath ?? rec.token}`;
    try {
      const res = await spectrumAnalyzer.get(key, () => streamProxy.openForAnalysis(rec));
      const header = Buffer.alloc(8);
      header.writeUInt8(1, 0);
      header.writeUInt8(res.bands, 1);
      header.writeUInt8(res.fps, 2);
      header.writeUInt32LE(res.frames, 4);
      reply
        .header('Content-Type', 'application/octet-stream')
        .header('Cache-Control', 'private, max-age=3600')
        .header('X-Audio-Id', audioId);
      return reply.send(Buffer.concat([header, Buffer.from(res.data.buffer, res.data.byteOffset, res.data.byteLength)]));
    } catch (e) {
      return reply.code(502).send({ error: `频谱分析失败：${(e as Error).message}` });
    }
  }

  // Winamp-style spectrum: precomputed band energies for the currently playing track.
  // Binary layout: [u8 version=1][u8 bands][u8 fps][u8 reserved][u32le frames][frames*bands u8]
  app.get<{ Params: { deviceId: string }; Querystring: { audioId?: string } }>(
    '/api/devices/:deviceId/spectrum',
    async (req, reply) => {
      const session = playerManager.getSession(req.params.deviceId);
      if (!session) return reply.code(404).send({ error: '设备不存在' });
      const audioId = req.query.audioId || session.getSnapshot().currentAudioId;
      if (!audioId) return reply.code(404).send({ error: '当前没有播放' });
      return sendSpectrum(reply, req.params.deviceId, audioId);
    }
  );


  // ---- Pairing API (ADR-006) — admin-auth guarded like all /api/* ----

  app.get('/api/pairing/info', async () => ({
    defaultSubnet: defaultScanSubnet(),
    certSha256: agentTls.fingerprint,
    certNotAfter: agentTls.notAfter,
    wssUrl: agentTlsServer ? agentWssUrl() : null,
  }));

  app.post<{ Body: { subnet?: string } }>('/api/pairing/scan', async (req, reply) => {
    const subnet = (req.body?.subnet ?? defaultScanSubnet() ?? '').trim();
    if (!subnet) return reply.code(400).send({ error: '无法推断网段，请手动填写（如 192.168.1.0/24）' });
    try {
      const t0 = Date.now();
      const found = await scanSubnet(subnet, { port: config.pairPort || undefined });
      return { subnet, elapsedMs: Date.now() - t0, speakers: found.map(({ xiaoagent: _x, v: _v, ...rest }) => rest) };
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  app.post<{ Body: { ip?: string } }>('/api/pairing/start', async (req, reply) => {
    purgePairing();
    if (!agentTlsServer) return reply.code(409).send({ error: '未启用 Agent TLS 监听（AGENT_TLS_PORT），无法零接触配对' });
    const ip = (req.body?.ip ?? '').trim();
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return reply.code(400).send({ error: '请输入音箱的 IPv4 地址' });
    if (pairingSessions.size >= 4) return reply.code(429).send({ error: '同时进行的配对过多，请稍后再试' });
    const session = new PairingSession(ip, 'XiaoAgent', config.pairPort || undefined);
    try {
      const hello = await session.open();
      const pairingId = crypto.randomBytes(12).toString('base64url');
      pairingSessions.set(pairingId, { session, createdAt: Date.now() });
      return { pairingId, speaker: { ip, model: hello.model, snTail: hello.snTail, agent: hello.agent, rom: hello.rom } };
    } catch (e) {
      session.close();
      return reply.code(e instanceof PairError && e.code === 'E_UNREACHABLE' ? 404 : 400).send({ error: (e as Error).message });
    }
  });

  app.post<{ Body: { pairingId?: string; code?: string; name?: string } }>('/api/pairing/confirm', async (req, reply) => {
    purgePairing();
    const entry = pairingSessions.get(req.body?.pairingId ?? '');
    if (!entry) return reply.code(410).send({ error: '配对会话已过期，请重新开始' });
    pairingSessions.delete(req.body!.pairingId!); // one code, one attempt
    const name =
      (req.body?.name ?? '').trim().slice(0, 32) ||
      `小爱音箱 ${entry.session.hello?.snTail ?? ''}`.trim();
    const code = (req.body?.code ?? '').replace(/\D/g, '');
    let created: { id: string } | null = null;
    try {
      const result = await entry.session.submitCode(code, () => {
        const { device, plaintextToken } = db.createDevice(name, initialSettings.defaultQualityPref);
        created = { id: device.id };
        playerManager.ensureSession(device.id);
        return {
          server_url: agentWssUrl(),
          public_base_url: config.publicBaseUrl,
          token: plaintextToken,
          cert_sha256: agentTls.fingerprint,
          device_id: device.id,
        };
      });
      logger.info('pairing', `paired ${entry.session.ip} (${result.model}, agent v${result.agent}) as ${created!.id}`);
      return { ok: true, deviceId: created!.id };
    } catch (e) {
      // Bundle may have been built but not acknowledged: drop the half-created device.
      if (created) {
        playerManager.removeSession((created as { id: string }).id);
        db.deleteDevice((created as { id: string }).id);
      }
      const code = e instanceof PairError ? e.code : 'E_PROTOCOL';
      return reply.code(code === 'E_BAD_CODE' ? 403 : 400).send({ error: (e as Error).message, code });
    }
  });

  app.post<{ Body: { pairingId?: string } }>('/api/pairing/cancel', async (req) => {
    const entry = pairingSessions.get(req.body?.pairingId ?? '');
    entry?.session.close();
    if (req.body?.pairingId) pairingSessions.delete(req.body.pairingId);
    return { ok: true };
  });

  // ---- Search API ----

  app.get<{ Querystring: { q?: string; mode?: 'song' | 'artist' } }>(
    '/api/search',
    async (req, reply) => {
      const q = (req.query.q ?? '').trim();
      if (!q) return reply.code(400).send({ error: '缺少搜索关键词 q' });
      const results = await resolver.search(q, {
        mode: req.query.mode ?? 'song',
        budgetMs: 4000,
        earlyReturnOnHighConfidence: false,
      });
      return { results };
    }
  );

  // ---- Lyrics for 本机播放 (ADR-014) ----
  const lyrics = new LyricsService((t) => (t.platform === 'local' ? localMusic.resolvePath(String((t.rawMeta as { fileId?: unknown }).fileId ?? t.id)) : null));

  app.post<{ Body: { track?: TrackCandidate } }>('/api/lyrics', async (req, reply) => {
    if (!requireJson(req)) return reply.code(415).send({ error: '需要 JSON 请求' });
    const t = req.body?.track;
    if (!t || typeof t.title !== 'string' || typeof t.platform !== 'string') return reply.code(400).send({ error: '缺少曲目' });
    reply.header('Cache-Control', 'private, max-age=3600');
    return { lyric: await lyrics.get(t) };
  });

  // ---- 发现 (ADR-013): charts + playlist square, NetEase / QQ ----
  const discover = new DiscoverService();
  const discoverPlatform = (p: string): DiscoverPlatform | null => (p === 'wy' || p === 'tx' ? p : null);
  const discoverFail = (reply: import('fastify').FastifyReply, e: unknown) =>
    reply.code(502).send({ error: `获取失败：${(e as Error).message}` });

  app.get<{ Params: { platform: string } }>('/api/discover/:platform/charts', async (req, reply) => {
    const p = discoverPlatform(req.params.platform);
    if (!p) return reply.code(404).send({ error: '不支持的平台' });
    try {
      return { charts: await discover.charts(p) };
    } catch (e) {
      return discoverFail(reply, e);
    }
  });

  app.get<{ Params: { platform: string; id: string } }>('/api/discover/:platform/charts/:id', async (req, reply) => {
    const p = discoverPlatform(req.params.platform);
    if (!p || !/^\d{1,15}$/.test(req.params.id)) return reply.code(404).send({ error: '榜单不存在' });
    try {
      return { detail: await discover.chart(p, req.params.id) };
    } catch (e) {
      return discoverFail(reply, e);
    }
  });

  app.get<{ Params: { platform: string } }>('/api/discover/:platform/tags', async (req, reply) => {
    const p = discoverPlatform(req.params.platform);
    if (!p) return reply.code(404).send({ error: '不支持的平台' });
    try {
      return { tags: await discover.tags(p) };
    } catch (e) {
      return discoverFail(reply, e);
    }
  });

  app.get<{ Params: { platform: string }; Querystring: { tag?: string; page?: string } }>('/api/discover/:platform/playlists', async (req, reply) => {
    const p = discoverPlatform(req.params.platform);
    if (!p) return reply.code(404).send({ error: '不支持的平台' });
    try {
      return await discover.playlists(p, String(req.query.tag ?? '').slice(0, 40), Number(req.query.page) || 1);
    } catch (e) {
      return discoverFail(reply, e);
    }
  });

  app.get<{ Params: { platform: string; id: string } }>('/api/discover/:platform/playlists/:id', async (req, reply) => {
    const p = discoverPlatform(req.params.platform);
    if (!p || !/^\d{1,20}$/.test(req.params.id)) return reply.code(404).send({ error: '歌单不存在' });
    try {
      return { detail: await discover.playlist(p, req.params.id) };
    } catch (e) {
      return discoverFail(reply, e);
    }
  });

  // Cover art fallback for tracks saved without picUrl (queue / playlists / history)
  app.get<{ Querystring: { title?: string; artist?: string; album?: string } }>(
    '/api/cover',
    async (req, reply) => {
      const title = (req.query.title ?? '').trim().slice(0, 200);
      const artist = (req.query.artist ?? '').trim().slice(0, 200);
      if (!title || !artist) return reply.code(400).send({ error: '缺少 title / artist' });
      const picUrl = await coverResolver.lookup({ title, artist, album: req.query.album?.slice(0, 200) });
      reply.header('Cache-Control', 'private, max-age=3600');
      return { picUrl };
    }
  );

  // ---- Sources API ----

  app.get('/api/sources', async () => ({
    sources: sourceHost.listSummaries(),
  }));

  app.post<{ Body: { script?: string; url?: string } }>('/api/sources/lx', async (req, reply) => {
    try {
      const source = await sourceHost.importLxSource({
        script: req.body?.script,
        url: req.body?.url,
      });
      return reply.code(201).send({ source });
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  app.post('/api/sources/alix', async (req, reply) => {
    try {
      const file = await req.file();
      if (!file) return reply.code(400).send({ error: '请上传 .alix 文件' });
      const buf = await file.toBuffer();
      const source = await sourceHost.importAlixExtension(buf);
      return reply.code(201).send({ source });
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  app.patch<{
    Params: { sourceId: string };
    Body: { enabled?: boolean; priority?: number; configJson?: Record<string, unknown> };
  }>('/api/sources/:sourceId', async (req, reply) => {
    try {
      const source = await sourceHost.patchSource(req.params.sourceId, req.body ?? {});
      return { source };
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  app.post<{ Params: { sourceId: string } }>('/api/sources/:sourceId/reload', async (req, reply) => {
    try {
      const source = await sourceHost.reloadSource(req.params.sourceId);
      return { source };
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  app.post<{ Params: { sourceId: string } }>('/api/sources/:sourceId/update', async (req, reply) => {
    try {
      const source = await sourceHost.updateSourceFromUrl(req.params.sourceId);
      return { source };
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  app.post<{
    Body: { keyword?: string; quality?: Quality };
  }>('/api/sources/test-all', async (req) => {
    const reports = await resolver.testAllSources({
      keyword: req.body?.keyword,
      quality: req.body?.quality,
    });
    return { reports };
  });

  app.post<{
    Params: { sourceId: string };
    Body: { keyword?: string; quality?: Quality };
  }>('/api/sources/:sourceId/test', async (req, reply) => {
    try {
      const report = await resolver.testSource(req.params.sourceId, {
        keyword: req.body?.keyword,
        quality: req.body?.quality,
        probeUrl: true,
      });
      return report;
    } catch (e) {
      return reply.code(400).send({ ok: false, error: (e as Error).message });
    }
  });

  app.delete<{ Params: { sourceId: string } }>('/api/sources/:sourceId', async (req, reply) => {
    const ok = await sourceHost.removeSource(req.params.sourceId);
    if (!ok) return reply.code(404).send({ error: '音源不存在' });
    return { ok: true };
  });

  // ---- Playlists API ----

  app.get('/api/playlists', async () => ({ playlists: db.listPlaylists() }));

  app.post<{ Body: { name?: string } }>('/api/playlists', async (req, reply) => {
    const playlist = db.createPlaylist(req.body?.name ?? '新建歌单');
    return reply.code(201).send({ playlist });
  });

  app.get<{ Params: { playlistId: string } }>('/api/playlists/:playlistId', async (req, reply) => {
    const playlist = db.getPlaylist(req.params.playlistId);
    if (!playlist) return reply.code(404).send({ error: '歌单不存在' });
    return { playlist };
  });

  app.patch<{ Params: { playlistId: string }; Body: { name?: string } }>(
    '/api/playlists/:playlistId',
    async (req, reply) => {
      const playlist = db.renamePlaylist(req.params.playlistId, req.body?.name ?? '');
      if (!playlist) return reply.code(404).send({ error: '歌单不存在' });
      return { playlist };
    }
  );

  app.delete<{ Params: { playlistId: string } }>(
    '/api/playlists/:playlistId',
    async (req, reply) => {
      const ok = db.deletePlaylist(req.params.playlistId);
      if (!ok) return reply.code(400).send({ error: '歌单不存在或为默认收藏不可删除' });
      return { ok: true };
    }
  );

  app.post<{ Params: { playlistId: string }; Body: { track?: TrackCandidate } }>(
    '/api/playlists/:playlistId/tracks',
    async (req, reply) => {
      if (!req.body?.track) return reply.code(400).send({ error: '缺少 track' });
      try {
        const res = db.addTrackToPlaylist(req.params.playlistId, req.body.track);
        return reply.code(201).send(res);
      } catch (e) {
        return reply.code(404).send({ error: (e as Error).message });
      }
    }
  );

  app.delete<{ Params: { playlistId: string; itemId: string } }>(
    '/api/playlists/:playlistId/tracks/:itemId',
    async (req, reply) => {
      const ok = db.removeTrackFromPlaylist(req.params.playlistId, req.params.itemId);
      if (!ok) return reply.code(404).send({ error: '曲目不存在' });
      return { ok: true };
    }
  );

  app.post<{ Params: { playlistId: string; deviceId: string } }>(
    '/api/playlists/:playlistId/play/:deviceId',
    async (req, reply) => {
      const session = playerManager.getSession(req.params.deviceId);
      if (!session) return reply.code(404).send({ error: '设备不存在' });
      try {
        await session.playPlaylistById(req.params.playlistId);
        return { ok: true, player: session.getSnapshot() };
      } catch (e) {
        return reply.code(400).send({ error: (e as Error).message });
      }
    }
  );

  app.get<{ Params: { playlistId: string } }>(
    '/api/playlists/:playlistId/export',
    async (req, reply) => {
      const pl = db.getPlaylist(req.params.playlistId);
      if (!pl) return reply.code(404).send({ error: '歌单不存在' });
      return {
        format: 'xiaoagent-playlist-v1',
        name: pl.name,
        exportedAt: Date.now(),
        tracks: pl.tracks.map((t) => t.track),
      };
    }
  );

  app.post<{ Body: { name?: string; tracks?: TrackCandidate[] } }>(
    '/api/playlists/import',
    async (req, reply) => {
      const name = req.body?.name?.trim() || '导入歌单';
      const tracks = Array.isArray(req.body?.tracks) ? req.body.tracks : [];
      const pl = db.createPlaylist(name);
      for (const t of tracks) {
        if (t && t.id && t.title && t.platform) {
          db.addTrackToPlaylist(pl.id, t);
        }
      }
      return reply.code(201).send({ playlist: db.getPlaylist(pl.id) });
    }
  );

  // ---- Voice Rules, Logs, History & Settings ----

  app.get('/api/voice/rules', async () => ({ rules: db.listVoiceRules() }));

  app.post<{ Body: { intent: VoiceIntentType; pattern: string; priority?: number } }>(
    '/api/voice/rules',
    async (req, reply) => {
      try {
        const rule = db.createVoiceRule(req.body);
        return reply.code(201).send({ rule });
      } catch (e) {
        return reply.code(400).send({ error: `无效规则: ${(e as Error).message}` });
      }
    }
  );

  app.patch<{
    Params: { ruleId: string };
    Body: Partial<{ intent: VoiceIntentType; pattern: string; enabled: boolean; priority: number }>;
  }>('/api/voice/rules/:ruleId', async (req, reply) => {
    try {
      const rule = db.updateVoiceRule(req.params.ruleId, req.body ?? {});
      if (!rule) return reply.code(404).send({ error: '规则不存在' });
      return { rule };
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  app.delete<{ Params: { ruleId: string } }>('/api/voice/rules/:ruleId', async (req, reply) => {
    const ok = db.deleteVoiceRule(req.params.ruleId);
    if (!ok) return reply.code(404).send({ error: '规则不存在' });
    return { ok: true };
  });

  app.get('/api/voice/logs', async () => ({ logs: db.listVoiceLogs(80) }));

  app.get('/api/history', async () => ({ history: db.listPlayHistory(80) }));

  app.get('/api/settings', async () => ({
    settings: db.getSettings(initialSettings),
    cache: await audioCache.getStats(),
    publicBaseUrl: config.publicBaseUrl,
  }));

  app.patch<{ Body: Partial<AppSettings> }>('/api/settings', async (req) => ({
    settings: db.updateSettings(req.body ?? {}),
  }));

  // ---- AI config (ADR-008) ----
  // Changing keys or the base URL (where the stored key is sent) requires the admin password.
  const aiPwFailures: number[] = [];
  const checkAiPassword = (password: unknown): string | null => {
    const now = Date.now();
    while (aiPwFailures.length && now - aiPwFailures[0] > 60_000) aiPwFailures.shift();
    if (aiPwFailures.length >= 5) return '密码错误次数过多，请一分钟后再试';
    if (typeof password !== 'string' || !auth.verifyPassword(password)) {
      aiPwFailures.push(now);
      return '管理员密码不正确';
    }
    return null;
  };
  const requireJson = (req: { headers: Record<string, unknown> }) =>
    String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json');

  app.get('/api/ai/config', async () => ({ config: aiStore.view() }));

  app.put<{ Body: AiConfigPatch & { password?: string } }>('/api/ai/config', async (req, reply) => {
    if (!requireJson(req)) return reply.code(415).send({ error: '需要 JSON 请求' });
    const { password, ...patch } = req.body ?? {};
    if (patchTouchesSecrets(patch, aiStore.view())) {
      const err = checkAiPassword(password);
      if (err) return reply.code(403).send({ error: err, needPassword: true });
    }
    try {
      return { config: aiStore.update(patch) };
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  app.post<{ Body: { baseUrl?: string; apiKey?: string; model?: string } }>('/api/ai/test', async (req, reply) => {
    if (!requireJson(req)) return reply.code(415).send({ error: '需要 JSON 请求' });
    const view = aiStore.view();
    const stored = aiStore.get();
    const baseUrl = (req.body?.baseUrl ?? view.baseUrl).trim().replace(/\/+$/, '');
    const typedKey = req.body?.apiKey?.trim();
    // Never send the stored key to a URL other than the saved one.
    if (!typedKey && baseUrl !== view.baseUrl) {
      return reply.code(400).send({ error: '修改了 Base URL：请同时填写 Key 再测试，或先保存' });
    }
    const apiKey = typedKey || stored?.apiKey;
    if (!baseUrl || !apiKey) return reply.code(400).send({ error: '请先填写 Base URL 和 Key' });
    const result = await testAiConnection({ baseUrl, apiKey, model: (req.body?.model ?? view.model).trim() });
    if (!result.ok) result.error = redactSecrets(result.error ?? '', [apiKey, ...aiStore.secrets()]);
    return result;
  });

  // ---- Local media library (ADR-009) ----
  app.get('/api/media/status', async () => ({ roots: media.listRoots(), scan: media.getProgress() }));

  app.post('/api/media/scan', async () => {
    void media.scanAll().catch((e: Error) => logger.warn('media', `scan failed: ${e.message}`));
    return { scan: media.getProgress() };
  });

  app.get<{ Querystring: { q?: string; kind?: string; limit?: string } }>('/api/media/search', async (req) => {
    const kind = req.query.kind === 'music' || req.query.kind === 'audio' ? req.query.kind : undefined;
    return { files: media.search(req.query.q ?? '', { kind, limit: Number(req.query.limit) || 30 }) };
  });

  // ---- 有声 albums & podcasts (ADR-010) ----
  app.get<{ Querystring: { deviceId?: string; hidden?: string } }>('/api/audio/albums', async (req) => ({
    albums: audioLib.list({ deviceId: req.query.deviceId || null, includeHidden: req.query.hidden === '1' }),
    stats: audioLib.stats(),
    scope: db.getSettings().audioProgressScope,
  }));

  app.get<{ Params: { albumId: string }; Querystring: { deviceId?: string } }>('/api/audio/albums/:albumId', async (req, reply) => {
    const a = audioLib.get(req.params.albumId);
    if (!a) return reply.code(404).send({ error: '专辑不存在' });
    return {
      album: audioLib.toView(a, req.query.deviceId || null),
      episodes: a.episodes.map(({ fileId: _f, url: _u, ...e }) => e),
    };
  });

  app.patch<{ Params: { albumId: string }; Body: { category?: AudioCategory; kind?: AudioAlbumKind; hidden?: boolean } }>(
    '/api/audio/albums/:albumId',
    async (req, reply) => {
      try {
        const album = audioLib.setOverrides(req.params.albumId, req.body ?? {});
        if (!album) return reply.code(404).send({ error: '专辑不存在或不可编辑' });
        return { album };
      } catch (e) {
        return reply.code(400).send({ error: (e as Error).message });
      }
    }
  );

  app.delete<{ Params: { albumId: string } }>('/api/audio/albums/:albumId/progress', async (req) => {
    audioLib.resetProgress(req.params.albumId);
    return { ok: true };
  });

  app.get<{ Params: { albumId: string } }>('/api/audio/albums/:albumId/cover', async (req, reply) => {
    const p = audioLib.coverPath(req.params.albumId);
    if (!p || !fs.existsSync(p)) return reply.code(404).send({ error: 'no cover' });
    reply.header('Cache-Control', 'private, max-age=86400');
    reply.type(p.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg');
    return reply.send(fs.createReadStream(p));
  });

  app.post<{ Params: { albumId: string }; Body: { deviceId?: string; episodeIndex?: number } }>(
    '/api/audio/albums/:albumId/play',
    async (req, reply) => {
      const session = req.body?.deviceId ? playerManager.getSession(req.body.deviceId) : undefined;
      if (!session) return reply.code(400).send({ error: '请选择音箱' });
      try {
        await session.playAudioAlbum(req.params.albumId, {
          episodeIndex: typeof req.body.episodeIndex === 'number' ? req.body.episodeIndex : undefined,
        });
        return { ok: true, player: session.getSnapshot() };
      } catch (e) {
        return reply.code(400).send({ error: (e as Error).message });
      }
    }
  );

  // ---- App tokens for native clients (ADR-012) ----
  app.get('/api/app-tokens', async () => ({ tokens: db.listAppTokens() }));

  app.post<{ Body: { name?: string } }>('/api/app-tokens', async (req, reply) => {
    if (!requireJson(req)) return reply.code(415).send({ error: '需要 JSON 请求' });
    if (db.listAppTokens().length >= 20) return reply.code(400).send({ error: '令牌太多了，先吊销不用的' });
    const { id, token } = auth.createAppToken(req.body?.name ?? 'Mac App');
    logger.info('auth', `app token created: ${id}`);
    return { id, token };
  });

  app.delete<{ Params: { id: string } }>('/api/app-tokens/:id', async (req, reply) => {
    if (!db.deleteAppToken(req.params.id)) return reply.code(404).send({ error: '令牌不存在' });
    logger.info('auth', `app token revoked: ${req.params.id}`);
    return { ok: true };
  });

  // ---- In-browser player (web listening; same /s/:token stream proxy as the speakers) ----
  const WEB_LISTENER = 'web';

  /** Resolve any queue track to a short-lived stream URL the browser can play. */
  app.post<{ Body: { track?: TrackCandidate; albumId?: string; episodeIndex?: number } }>('/api/web-player/stream', async (req, reply) => {
    if (!requireJson(req)) return reply.code(415).send({ error: '需要 JSON 请求' });
    let track = req.body?.track ?? null;
    if (req.body?.albumId && typeof req.body.episodeIndex === 'number') {
      track = audioLib.episodeTrackAt(req.body.albumId, req.body.episodeIndex);
      if (!track) return reply.code(404).send({ error: '这一集不存在' });
    }
    if (!track) return reply.code(400).send({ error: '缺少曲目' });
    const audioId = `web-${crypto.randomBytes(6).toString('hex')}`;
    try {
      if (['local', 'audio', 'podcast'].includes(String(track.platform))) {
        const target = directMedia.resolve(track);
        if (!target) return reply.code(409).send({ error: directMedia.unavailableReason(track) });
        const rec =
          target.kind === 'file'
            ? await streamProxy.createLocalFileToken({ deviceId: WEB_LISTENER, audioId, filePath: target.path, track })
            : streamProxy.createStreamToken({ deviceId: WEB_LISTENER, audioId, track, stream: { url: target.url, quality: '128k', sourceId: 'podcast', headers: {} } });
        return { url: `/s/${rec.token}`, track, audioId };
      }
      const { track: resolved, stream } = await resolver.resolveWithCrossPlatformFallback(track, [], { qualityPref: ['320k', '128k'] });
      const rec = streamProxy.createStreamToken({ deviceId: WEB_LISTENER, audioId, track: resolved, stream });
      return { url: `/s/${rec.token}`, track: resolved, audioId };
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message });
    }
  });

  /** Episode progress from the browser (shared with the speakers, ADR-010 §2). */
  app.post<{ Body: { albumId?: string; episodeIndex?: number; positionMs?: number; completed?: boolean } }>(
    '/api/web-player/progress',
    async (req, reply) => {
      if (!requireJson(req)) return reply.code(415).send({ error: '需要 JSON 请求' });
      const { albumId, episodeIndex, positionMs, completed } = req.body ?? {};
      if (!albumId || typeof episodeIndex !== 'number' || typeof positionMs !== 'number') return reply.code(400).send({ error: '参数不完整' });
      // scope 'device' keeps a separate "web" record; 'home' writes the shared one
      audioLib.saveProgress(albumId, WEB_LISTENER, episodeIndex, positionMs, Boolean(completed));
      return { ok: true };
    }
  );

  /** Where to start an album in the browser (saved progress, like 「继续听」 on a speaker). */
  app.get<{ Params: { albumId: string } }>('/api/web-player/start/:albumId', async (req, reply) => {
    const a = audioLib.get(req.params.albumId);
    if (!a) return reply.code(404).send({ error: '专辑不存在' });
    return audioLib.startPoint(a.id, WEB_LISTENER, null);
  });

  app.post<{ Params: { deviceId: string }; Body: { minutes?: number | null } }>('/api/devices/:deviceId/sleep', async (req, reply) => {
    const session = playerManager.getSession(req.params.deviceId);
    if (!session) return reply.code(404).send({ error: '设备不存在' });
    const m = req.body?.minutes;
    if (m !== null && m !== undefined && (!Number.isFinite(m) || m < 1 || m > 600)) {
      return reply.code(400).send({ error: '定时范围 1–600 分钟' });
    }
    const at = await session.setSleepTimer(m ?? null);
    return { sleepAt: at };
  });

  app.get<{ Querystring: { q?: string } }>('/api/podcasts/search', async (req, reply) => {
    const r = await podcasts.searchAll(req.query.q ?? '');
    if (!r.results.length && r.appleError && (r.xyzError || !xyz.isLoggedIn())) {
      return reply.code(502).send({ error: `播客搜索失败：${r.appleError}` });
    }
    return { ...r, xyzLoggedIn: xyz.isLoggedIn() };
  });

  app.post<{ Body: { xyzPid?: string | null; feedUrl?: string | null; appleId?: string | null; title?: string } }>(
    '/api/podcasts/subscribe-hit',
    async (req, reply) => {
      if (!requireJson(req)) return reply.code(415).send({ error: '需要 JSON 请求' });
      try {
        return { podcast: await podcasts.subscribeHit(req.body ?? {}) };
      } catch (e) {
        return reply.code(400).send({ error: (e as Error).message });
      }
    }
  );

  app.get('/api/podcasts', async () => ({ podcasts: podcasts.list() }));

  // ---- 小宇宙 account (ADR-011) ----
  const xyzFail = (reply: import('fastify').FastifyReply, e: unknown) =>
    reply.code(e instanceof XyzError && e.status === 401 ? 401 : 400).send({ error: (e as Error).message });

  app.get('/api/xiaoyuzhou/account', async () => ({ account: xyz.view() }));

  // QR login (admin session required by the global guard; the phone confirmation is the second factor).
  // The poll only works with the session id the start call returned.
  app.post('/api/xiaoyuzhou/qr/start', async (req, reply) => {
    if (!requireJson(req)) return reply.code(415).send({ error: '需要 JSON 请求' });
    try {
      const r = await xyz.startQrLogin();
      return { sessionId: r.sessionId, expiresAt: r.expiresAt, qrSvg: await QRCode.toString(r.url, { type: 'svg', margin: 1, width: 200 }) };
    } catch (e) {
      return xyzFail(reply, e);
    }
  });

  app.post<{ Body: { sessionId?: string } }>('/api/xiaoyuzhou/qr/poll', async (req, reply) => {
    if (!requireJson(req)) return reply.code(415).send({ error: '需要 JSON 请求' });
    try {
      const r = await xyz.pollQrLogin(String(req.body?.sessionId ?? ''));
      if (r.status === 'CONFIRMED') {
        const probe = await xyz.probe();
        logger.info('media', `xiaoyuzhou: app API with QR token → ${probe.ok ? 'ok' : `HTTP ${probe.status} ${probe.message}`}`);
        return { ...r, apiOk: probe.ok, apiError: probe.ok ? null : probe.message };
      }
      return r;
    } catch (e) {
      return xyzFail(reply, e);
    }
  });

  app.post('/api/xiaoyuzhou/logout', async () => {
    xyz.logout();
    return { account: xyz.view() };
  });

  app.get<{ Querystring: { q?: string } }>('/api/xiaoyuzhou/search', async (req, reply) => {
    try {
      return { results: await xyz.searchPodcasts(req.query.q ?? '') };
    } catch (e) {
      return xyzFail(reply, e);
    }
  });

  app.get('/api/xiaoyuzhou/subscriptions', async (_req, reply) => {
    try {
      const mine = await xyz.listSubscriptions();
      const have = new Set(podcasts.list().map((p) => podcasts.xyzPidFor(p.id, p.feedUrl)));
      return { results: mine.map((p) => ({ ...p, subscribed: have.has(p.pid) })) };
    } catch (e) {
      return xyzFail(reply, e);
    }
  });

  app.post<{ Body: { pid?: string } }>('/api/xiaoyuzhou/subscribe', async (req, reply) => {
    try {
      return { podcast: await podcasts.subscribeXyz(String(req.body?.pid ?? '')) };
    } catch (e) {
      return xyzFail(reply, e);
    }
  });

  app.post<{ Body: { feedUrl?: string; appleId?: string } }>('/api/podcasts', async (req, reply) => {
    try {
      return { podcast: await podcasts.subscribeLogged(req.body ?? {}) };
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  app.post<{ Params: { id: string } }>('/api/podcasts/:id/refresh', async (req, reply) => {
    try {
      await podcasts.refresh(req.params.id);
      return { podcast: podcasts.get(req.params.id) };
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message });
    }
  });

  app.delete<{ Params: { id: string } }>('/api/podcasts/:id', async (req, reply) => {
    if (!podcasts.unsubscribe(req.params.id)) return reply.code(404).send({ error: '播客不存在' });
    audioLib.resetProgress(req.params.id);
    return { ok: true };
  });

  app.post('/api/cache/clear', async () => {
    await audioCache.clear();
    db.purgeExpiredUrlCache();
    return { ok: true, cache: await audioCache.getStats() };
  });

  // ---- Static Web UI SPA hosting ----
  if (config.webDistDir && fs.existsSync(config.webDistDir)) {
    await app.register(fastifyStatic, {
      root: config.webDistDir,
      prefix: '/',
    });
    app.setNotFoundHandler(async (req, reply) => {
      if (req.url.startsWith('/api/') || req.url.startsWith('/s/') || req.url.startsWith('/agent/')) {
        return reply.code(404).send({ error: 'Not Found' });
      }
      return reply.sendFile('index.html');
    });
  }

  if (opts.startSources !== false) {
    await sourceHost.startAll();
  }

  const cleanupTimer = setInterval(() => {
    db.purgeExpiredSessions();
    db.purgeExpiredUrlCache();
    streamProxy.purgeExpired();
  }, 10 * 60 * 1000);
  cleanupTimer.unref();

  const shutdown = async () => {
    for (const p of pairingSessions.values()) p.session.close();
    await new Promise<void>((r) => (agentTlsServer ? agentTlsServer.close(() => r()) : r()));
    clearInterval(cleanupTimer);
    media.stop();
    podcasts.stop();
    playerManager.disposeAll();
    gateway.close();
    for (const c of webWss.clients) c.close();
    webWss.close();
    await sourceHost.stopAll();
    await app.close();
    db.close();
  };

  return {
    app,
    logger,
    db,
    auth,
    gateway,
    sourceHost,
    resolver,
    streamProxy,
    playerManager,
    audioCache,
    media,
    audio: audioLib,
    podcasts,
    generatedInitialPassword: generatedPassword,
    shutdown,
  };
}
