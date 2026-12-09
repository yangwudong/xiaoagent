import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Quality, ResolvedStream, TrackCandidate } from '@xiaoagent/shared';
import { assertOutboundUrlAllowed } from '../net/ssrf.js';
import type { AudioFileCache, CachedAudioFile } from './cache.js';

export interface StreamTokenRecord {
  token: string;
  deviceId: string;
  audioId: string;
  track: TrackCandidate;
  stream: ResolvedStream | null;
  localFilePath: string | null;
  createdAt: number;
  expiresAt: number;
  // Probed / pinned upstream identity for Range consistency (ADR-003 §5.2)
  probed: boolean;
  supportsRange: boolean;
  contentLength: number | null;
  contentType: string;
  etag: string | null;
  cachedFile: CachedAudioFile | null;
  maxByteServed: number;
  readToEndEmitted: boolean;
  invalidated: boolean;
}

export interface StreamProxyDeps {
  cache: AudioFileCache;
  allowPrivateNetwork: () => boolean;
  reResolveSameSource: (
    track: TrackCandidate,
    lock: { sourceId: string; quality: Quality }
  ) => Promise<ResolvedStream>;
  onReadToEnd?: (deviceId: string, audioId: string, token: string) => void;
}

const DEFAULT_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

export function parseRangeHeader(
  header: string | undefined,
  totalLength: number
): { start: number; end: number } | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!m) return null;
  const [, startStr, endStr] = m;
  let start: number;
  let end: number;

  if (startStr === '' && endStr !== '') {
    const suffix = Number.parseInt(endStr, 10);
    if (Number.isNaN(suffix) || suffix <= 0) return null;
    start = Math.max(0, totalLength - suffix);
    end = totalLength - 1;
  } else {
    start = Number.parseInt(startStr, 10);
    end = endStr ? Number.parseInt(endStr, 10) : totalLength - 1;
  }

  if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= totalLength) {
    return null;
  }
  end = Math.min(end, totalLength - 1);
  if (end < start) return null;
  return { start, end };
}

function inferTranscodeMode(
  url: string,
  contentType: string,
  quality: Quality
): 'none' | 'hls_remux' | 'transcode_mp3' | 'resample_flac16' {
  const lowerUrl = url.toLowerCase();
  const lowerCt = contentType.toLowerCase();
  if (
    lowerUrl.includes('.m3u8') ||
    lowerCt.includes('mpegurl') ||
    lowerCt.includes('application/vnd.apple')
  ) {
    return 'hls_remux';
  }
  if (quality === 'flac24bit') {
    return 'resample_flac16';
  }
  if (
    lowerUrl.includes('.ogg') ||
    lowerUrl.includes('.opus') ||
    lowerUrl.includes('.ape') ||
    lowerCt.includes('ogg') ||
    lowerCt.includes('opus') ||
    lowerCt.includes('ape')
  ) {
    return 'transcode_mp3';
  }
  return 'none';
}

export class StreamProxy {
  private tokens = new Map<string, StreamTokenRecord>();

  constructor(private readonly deps: StreamProxyDeps) {}

  createStreamToken(params: {
    deviceId: string;
    audioId: string;
    track: TrackCandidate;
    stream: ResolvedStream;
  }): StreamTokenRecord {
    this.purgeExpired();
    const token = crypto.randomBytes(24).toString('base64url'); // 192 bits >= 128 bits
    const durationMs = (params.track.durationSec ?? 300) * 1000;
    const now = Date.now();
    const record: StreamTokenRecord = {
      token,
      deviceId: params.deviceId,
      audioId: params.audioId,
      track: params.track,
      stream: params.stream,
      localFilePath: null,
      createdAt: now,
      expiresAt: now + durationMs + 30 * 60 * 1000,
      probed: false,
      supportsRange: false,
      contentLength: null,
      contentType: 'audio/mpeg',
      etag: null,
      cachedFile: null,
      maxByteServed: -1,
      readToEndEmitted: false,
      invalidated: false,
    };
    this.tokens.set(token, record);
    return record;
  }

  /**
   * Minimal static local audio file token (for P0 local audio playback & tests).
   */
  async createLocalFileToken(params: {
    deviceId: string;
    audioId: string;
    filePath: string;
    title?: string;
    /** ADR-009/010: the real queue track (local song / audio episode). */
    track?: TrackCandidate;
  }): Promise<StreamTokenRecord> {
    const st = await fsp.stat(params.filePath);
    if (!st.isFile()) throw new Error(`Not a regular file: ${params.filePath}`);
    const ext = params.filePath.toLowerCase();
    const contentType = ext.endsWith('.flac')
      ? 'audio/flac'
      : ext.endsWith('.m4a') || ext.endsWith('.mp4') || ext.endsWith('.m4b') || ext.endsWith('.aac')
        ? 'audio/mp4'
        : 'audio/mpeg';
    const durationMs = (params.track?.durationSec ?? 0) * 1000;
    const token = crypto.randomBytes(24).toString('base64url');
    const now = Date.now();
    const record: StreamTokenRecord = {
      token,
      deviceId: params.deviceId,
      audioId: params.audioId,
      track: params.track ?? {
        id: token,
        platform: 'local',
        title: params.title ?? 'Local Audio',
        artist: '',
        qualities: ['320k'],
        rawMeta: {},
      },
      stream: null,
      localFilePath: params.filePath,
      createdAt: now,
      expiresAt: now + Math.max(60 * 60 * 1000, durationMs + 30 * 60 * 1000),
      probed: true,
      supportsRange: true,
      contentLength: st.size,
      contentType,
      etag: null,
      cachedFile: { filePath: params.filePath, contentType, size: st.size },
      maxByteServed: -1,
      readToEndEmitted: false,
      invalidated: false,
    };
    this.tokens.set(token, record);
    return record;
  }

  getToken(token: string): StreamTokenRecord | undefined {
    const rec = this.tokens.get(token);
    if (!rec) return undefined;
    if (rec.invalidated || Date.now() > rec.expiresAt) {
      this.tokens.delete(token);
      return undefined;
    }
    return rec;
  }

  /** Latest live token for a device+audioId (used by spectrum analysis; never exposed to browsers). */
  findByAudio(deviceId: string, audioId: string): StreamTokenRecord | undefined {
    let found: StreamTokenRecord | undefined;
    for (const rec of this.tokens.values()) {
      if (rec.deviceId !== deviceId || rec.audioId !== audioId) continue;
      if (rec.invalidated || Date.now() > rec.expiresAt) continue;
      if (!found || rec.createdAt > found.createdAt) found = rec;
    }
    return found;
  }

  /**
   * Opens the audio for out-of-band analysis: reuses the materialized cache file when present,
   * otherwise a fresh SSRF-checked upstream GET (does not count toward served bytes / read-to-end).
   */
  async openForAnalysis(
    rec: StreamTokenRecord
  ): Promise<{ kind: 'file'; filePath: string } | { kind: 'stream'; body: ReadableStream<Uint8Array> }> {
    if (rec.cachedFile) return { kind: 'file', filePath: rec.cachedFile.filePath };
    if (rec.localFilePath) return { kind: 'file', filePath: rec.localFilePath };
    if (!rec.stream) throw new Error('no upstream stream');
    const url = await assertOutboundUrlAllowed(rec.stream.url, this.deps.allowPrivateNetwork());
    const res = await fetch(url, {
      headers: { 'User-Agent': DEFAULT_UA, ...(rec.stream.headers ?? {}) },
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`upstream returned HTTP ${res.status}`);
    }
    return { kind: 'stream', body: res.body as ReadableStream<Uint8Array> };
  }

  hasReadToEnd(audioId: string): boolean {
    for (const rec of this.tokens.values()) {
      if (rec.audioId === audioId && rec.readToEndEmitted) return true;
    }
    return false;
  }

  hasServedBytes(token: string): boolean {
    const rec = this.tokens.get(token);
    return Boolean(rec && rec.maxByteServed >= 0);
  }

  purgeExpired(): void {
    const now = Date.now();
    for (const [k, rec] of this.tokens) {
      if (rec.invalidated || now > rec.expiresAt) {
        this.tokens.delete(k);
      }
    }
  }

  async handleRequest(req: FastifyRequest<{ Params: { token: string } }>, reply: FastifyReply): Promise<void> {
    const rec = this.getToken(req.params.token);
    if (!rec) {
      reply.code(404).send({ error: 'stream token invalid or expired' });
      return;
    }

    // Serve from local / cached file if already materialized
    if (rec.cachedFile) {
      await this.serveLocalFile(rec, rec.cachedFile, req, reply);
      return;
    }

    if (!rec.stream) {
      reply.code(502).send({ error: 'no upstream stream' });
      return;
    }

    try {
      await this.ensureProbedOrCached(rec);
    } catch (e) {
      reply.code(502).send({ error: (e as Error).message });
      return;
    }

    if (rec.cachedFile) {
      await this.serveLocalFile(rec, rec.cachedFile, req, reply);
      return;
    }

    await this.serveDirectPassthrough(rec, req, reply);
  }

  private async ensureProbedOrCached(rec: StreamTokenRecord): Promise<void> {
    if (rec.probed || !rec.stream) return;

    const url = await assertOutboundUrlAllowed(rec.stream.url, this.deps.allowPrivateNetwork());
    const headers: Record<string, string> = {
      'User-Agent': DEFAULT_UA,
      ...(rec.stream.headers ?? {}),
    };

    const quickMode = inferTranscodeMode(rec.stream.url, '', rec.stream.quality);
    if (quickMode !== 'none') {
      rec.cachedFile = await this.deps.cache.prepareFile({
        key: `${rec.stream.sourceId}:${rec.track.platform}:${rec.track.id}:${rec.stream.quality}`,
        upstreamUrl: url.toString(),
        headers,
        mode: quickMode,
      });
      rec.contentLength = rec.cachedFile.size;
      rec.contentType = rec.cachedFile.contentType;
      rec.supportsRange = true;
      rec.probed = true;
      return;
    }

    // Probe upstream via Range: bytes=0-0 (more reliable than HEAD on many CDNs)
    const probeRes = await fetch(url, {
      method: 'GET',
      headers: { ...headers, Range: 'bytes=0-0' },
      signal: AbortSignal.timeout(10_000),
    });
    // Cancel body promptly
    await probeRes.body?.cancel().catch(() => {});

    const ct = probeRes.headers.get('content-type') || 'audio/mpeg';
    const etag = probeRes.headers.get('etag');
    const cr = probeRes.headers.get('content-range');
    let totalLen: number | null = null;
    if (cr) {
      const m = /\/(\d+)$/.exec(cr);
      if (m) totalLen = Number.parseInt(m[1], 10);
    }
    if (totalLen === null) {
      const cl = probeRes.headers.get('content-length');
      if (cl && probeRes.status === 200) totalLen = Number.parseInt(cl, 10);
    }

    const modeAfterProbe = inferTranscodeMode(rec.stream.url, ct, rec.stream.quality);
    const supportsRange = probeRes.status === 206 && totalLen !== null && totalLen > 0;

    if (modeAfterProbe !== 'none' || !supportsRange) {
      // ADR-003 §5.3: full download / transcode before serving 206 Range
      rec.cachedFile = await this.deps.cache.prepareFile({
        key: `${rec.stream.sourceId}:${rec.track.platform}:${rec.track.id}:${rec.stream.quality}`,
        upstreamUrl: url.toString(),
        headers,
        mode: modeAfterProbe === 'none' ? 'download' : modeAfterProbe,
        contentTypeHint: ct,
      });
      rec.contentLength = rec.cachedFile.size;
      rec.contentType = rec.cachedFile.contentType;
      rec.supportsRange = true;
      rec.probed = true;
      return;
    }

    rec.contentLength = totalLen;
    rec.contentType = ct;
    rec.etag = etag;
    rec.supportsRange = true;
    rec.probed = true;
  }

  private async serveDirectPassthrough(
    rec: StreamTokenRecord,
    req: FastifyRequest,
    reply: FastifyReply,
    isRetry = false
  ): Promise<void> {
    if (!rec.stream) {
      reply.code(502).send({ error: 'no upstream stream' });
      return;
    }

    const url = await assertOutboundUrlAllowed(rec.stream.url, this.deps.allowPrivateNetwork());
    const controller = new AbortController();
    req.raw.on('close', () => controller.abort());

    const upstreamHeaders: Record<string, string> = {
      'User-Agent': DEFAULT_UA,
      ...(rec.stream.headers ?? {}),
    };
    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      upstreamHeaders.Range = rangeHeader;
    }

    let upRes: Response;
    try {
      upRes = await fetch(url, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers: upstreamHeaders,
        signal: controller.signal,
      });
    } catch (e) {
      if (!reply.sent) reply.code(502).send({ error: (e as Error).message });
      return;
    }

    // ADR-003 §5.2: Range consistency check on upstream expiry (403/410)
    if ((upRes.status === 403 || upRes.status === 410) && !isRetry) {
      await upRes.body?.cancel().catch(() => {});
      const refreshed = await this.tryConsistentRefresh(rec);
      if (!refreshed) {
        rec.invalidated = true;
        reply.code(502).send({ error: 'upstream expired and refreshed stream failed Range consistency check' });
        return;
      }
      await this.serveDirectPassthrough(rec, req, reply, true);
      return;
    }

    if (!upRes.ok && upRes.status !== 206) {
      await upRes.body?.cancel().catch(() => {});
      reply.code(502).send({ error: `upstream returned HTTP ${upRes.status}` });
      return;
    }

    const outHeaders: Record<string, string> = {
      'Content-Type': upRes.headers.get('content-type') || rec.contentType,
      'Accept-Ranges': 'bytes',
    };
    const cl = upRes.headers.get('content-length');
    const cr = upRes.headers.get('content-range');
    if (cl) outHeaders['Content-Length'] = cl;
    if (cr) outHeaders['Content-Range'] = cr;

    reply.hijack();
    reply.raw.writeHead(upRes.status, outHeaders);
    if (req.method === 'HEAD' || !upRes.body) {
      reply.raw.end();
      return;
    }

    const rangeInfo = rec.contentLength ? parseRangeHeader(rangeHeader, rec.contentLength) : null;
    let byteCursor = rangeInfo ? rangeInfo.start : 0;

    try {
      const nodeStream = Readable.fromWeb(
        upRes.body as unknown as import('node:stream/web').ReadableStream
      );
      for await (const chunk of nodeStream) {
        const buf = chunk as Buffer;
        byteCursor += buf.byteLength;
        this.recordServedByte(rec, byteCursor - 1);
        if (!reply.raw.write(buf)) {
          await new Promise<void>((resolve) => reply.raw.once('drain', resolve));
        }
      }
      reply.raw.end();
    } catch {
      if (!reply.raw.writableEnded) reply.raw.destroy();
    }
  }

  /**
   * Re-resolves ONLY via the exact same (sourceId, platform, quality) and validates
   * Content-Length (and ETag if available) match the originally pinned resource.
   */
  private async tryConsistentRefresh(rec: StreamTokenRecord): Promise<boolean> {
    if (!rec.stream) return false;
    try {
      const next = await this.deps.reResolveSameSource(rec.track, {
        sourceId: rec.stream.sourceId,
        quality: rec.stream.quality,
      });
      const url = await assertOutboundUrlAllowed(next.url, this.deps.allowPrivateNetwork());
      const probe = await fetch(url, {
        method: 'GET',
        headers: { 'User-Agent': DEFAULT_UA, ...(next.headers ?? {}), Range: 'bytes=0-0' },
        signal: AbortSignal.timeout(8000),
      });
      await probe.body?.cancel().catch(() => {});

      let newLen: number | null = null;
      const cr = probe.headers.get('content-range');
      if (cr) {
        const m = /\/(\d+)$/.exec(cr);
        if (m) newLen = Number.parseInt(m[1], 10);
      }
      if (newLen === null) {
        const cl = probe.headers.get('content-length');
        if (cl && probe.status === 200) newLen = Number.parseInt(cl, 10);
      }

      if (rec.contentLength !== null && newLen !== rec.contentLength) {
        return false;
      }
      const newEtag = probe.headers.get('etag');
      if (rec.etag && newEtag && rec.etag !== newEtag) {
        return false;
      }

      rec.stream = next;
      return true;
    } catch {
      return false;
    }
  }

  private async serveLocalFile(
    rec: StreamTokenRecord,
    file: CachedAudioFile,
    req: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    const total = file.size;
    const rangeHeader = req.headers.range;
    const parsed = rangeHeader ? parseRangeHeader(rangeHeader, total) : null;

    if (rangeHeader && !parsed) {
      reply.raw.writeHead(416, { 'Content-Range': `bytes */${total}` });
      reply.raw.end();
      return;
    }

    const start = parsed ? parsed.start : 0;
    const end = parsed ? parsed.end : total - 1;
    const chunkLen = end - start + 1;

    const headers: Record<string, string | number> = {
      'Content-Type': file.contentType,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkLen,
    };
    if (parsed) {
      headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
    }

    reply.hijack();
    reply.raw.writeHead(parsed ? 206 : 200, headers);
    if (req.method === 'HEAD') {
      reply.raw.end();
      return;
    }

    await new Promise<void>((resolve) => {
      const stream = fs.createReadStream(file.filePath, { start, end });
      let cursor = start;
      stream.on('data', (chunk: string | Buffer) => {
        const len = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength;
        cursor += len;
        this.recordServedByte(rec, cursor - 1);
      });
      stream.on('error', () => {
        if (!reply.raw.writableEnded) reply.raw.destroy();
        resolve();
      });
      reply.raw.on('close', () => {
        stream.destroy();
        resolve();
      });
      stream.on('end', resolve);
      stream.pipe(reply.raw);
    });
  }

  private recordServedByte(rec: StreamTokenRecord, lastByteIndex: number): void {
    if (lastByteIndex > rec.maxByteServed) {
      rec.maxByteServed = lastByteIndex;
    }
    if (
      !rec.readToEndEmitted &&
      rec.contentLength !== null &&
      rec.contentLength > 0 &&
      rec.maxByteServed >= rec.contentLength - 1
    ) {
      rec.readToEndEmitted = true;
      this.deps.onReadToEnd?.(rec.deviceId, rec.audioId, rec.token);
    }
  }
}
