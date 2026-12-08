import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

export interface CachedAudioFile {
  filePath: string;
  contentType: string;
  size: number;
}

/**
 * Full-download / ffmpeg transcode disk cache with LRU eviction (ADR-003 §5.3 & §5.4).
 * Never serves partial/forged Content-Length: file is atomically finalized before serving 206 Range.
 */
export class AudioFileCache {
  private inFlight = new Map<string, Promise<CachedAudioFile>>();

  constructor(
    private readonly cacheDir: string,
    private readonly getMaxBytes: () => number
  ) {
    fs.mkdirSync(cacheDir, { recursive: true });
  }

  getCacheDir(): string {
    return this.cacheDir;
  }

  async getStats(): Promise<{ files: number; totalBytes: number }> {
    const entries = await fsp.readdir(this.cacheDir).catch(() => [] as string[]);
    let totalBytes = 0;
    let files = 0;
    for (const name of entries) {
      if (name.endsWith('.tmp')) continue;
      const st = await fsp.stat(path.join(this.cacheDir, name)).catch(() => null);
      if (st?.isFile()) {
        totalBytes += st.size;
        files += 1;
      }
    }
    return { files, totalBytes };
  }

  async clear(): Promise<void> {
    const entries = await fsp.readdir(this.cacheDir).catch(() => [] as string[]);
    await Promise.all(
      entries.map((name) => fsp.rm(path.join(this.cacheDir, name), { force: true }))
    );
  }

  async evictIfNeeded(): Promise<void> {
    const maxBytes = this.getMaxBytes();
    const entries = await fsp.readdir(this.cacheDir).catch(() => [] as string[]);
    const stats: Array<{ filePath: string; size: number; atimeMs: number }> = [];
    let total = 0;

    for (const name of entries) {
      if (name.endsWith('.tmp')) continue;
      const fp = path.join(this.cacheDir, name);
      const st = await fsp.stat(fp).catch(() => null);
      if (st?.isFile()) {
        stats.push({ filePath: fp, size: st.size, atimeMs: st.atimeMs || st.mtimeMs });
        total += st.size;
      }
    }

    if (total <= maxBytes) return;
    stats.sort((a, b) => a.atimeMs - b.atimeMs);
    for (const item of stats) {
      if (total <= maxBytes * 0.85) break;
      await fsp.rm(item.filePath, { force: true });
      total -= item.size;
    }
  }

  /**
   * Downloads (and optionally transcodes) an upstream audio resource completely to disk.
   */
  async prepareFile(params: {
    key: string;
    upstreamUrl: string;
    headers?: Record<string, string>;
    mode: 'download' | 'hls_remux' | 'transcode_mp3' | 'resample_flac16';
    contentTypeHint?: string;
  }): Promise<CachedAudioFile> {
    const hash = crypto.createHash('sha256').update(`${params.key}:${params.mode}`).digest('hex').slice(0, 32);
    const ext =
      params.mode === 'hls_remux'
        ? 'm4a'
        : params.mode === 'transcode_mp3'
          ? 'mp3'
          : params.mode === 'resample_flac16'
            ? 'flac'
            : extFromContentType(params.contentTypeHint);
    const contentType =
      ext === 'm4a'
        ? 'audio/mp4'
        : ext === 'flac'
          ? 'audio/flac'
          : 'audio/mpeg';
    const finalPath = path.join(this.cacheDir, `${hash}.${ext}`);

    // Reuse existing cached file and bump mtime for LRU
    const existing = await fsp.stat(finalPath).catch(() => null);
    if (existing?.isFile() && existing.size > 0) {
      const now = new Date();
      await fsp.utimes(finalPath, now, now).catch(() => {});
      return { filePath: finalPath, contentType, size: existing.size };
    }

    const inflightKey = `${hash}.${ext}`;
    const existingJob = this.inFlight.get(inflightKey);
    if (existingJob) return existingJob;

    const job = (async (): Promise<CachedAudioFile> => {
      const tmpPath = `${finalPath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      try {
        if (params.mode === 'download') {
          const res = await fetch(params.upstreamUrl, {
            headers: params.headers,
            signal: AbortSignal.timeout(60_000),
          });
          if (!res.ok || !res.body) {
            throw new Error(`Upstream download failed: HTTP ${res.status}`);
          }
          await pipeline(
            Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream),
            fs.createWriteStream(tmpPath)
          );
          await fsp.rename(tmpPath, finalPath);
          const st = await fsp.stat(finalPath);
          void this.evictIfNeeded();
          return { filePath: finalPath, contentType, size: st.size };
        }

        const headerArgs = buildFfmpegHeaderArgs(params.headers);

        if (params.mode === 'hls_remux') {
          // ADR-003 §5.4: prefer lossless remux (-c copy +faststart) to M4A; fallback to MP3
          try {
            await runFfmpeg([
              '-y',
              '-loglevel',
              'error',
              ...headerArgs,
              '-i',
              params.upstreamUrl,
              '-vn',
              '-c:a',
              'copy',
              '-movflags',
              '+faststart',
              '-f',
              'mp4',
              tmpPath,
            ]);
            await fsp.rename(tmpPath, finalPath);
            const st = await fsp.stat(finalPath);
            void this.evictIfNeeded();
            return { filePath: finalPath, contentType: 'audio/mp4', size: st.size };
          } catch {
            await fsp.rm(tmpPath, { force: true });
            const mp3Path = path.join(this.cacheDir, `${hash}.mp3`);
            const mp3Tmp = `${mp3Path}.${crypto.randomBytes(4).toString('hex')}.tmp`;
            await runFfmpeg([
              '-y',
              '-loglevel',
              'error',
              ...headerArgs,
              '-i',
              params.upstreamUrl,
              '-vn',
              '-c:a',
              'libmp3lame',
              '-b:a',
              '320k',
              '-f',
              'mp3',
              mp3Tmp,
            ]);
            await fsp.rename(mp3Tmp, mp3Path);
            const st = await fsp.stat(mp3Path);
            void this.evictIfNeeded();
            return { filePath: mp3Path, contentType: 'audio/mpeg', size: st.size };
          }
        }

        if (params.mode === 'resample_flac16') {
          // ADR-003 §5.4: 24bit/hi-res FLAC -> 16bit/44.1kHz FLAC
          await runFfmpeg([
            '-y',
            '-loglevel',
            'error',
            ...headerArgs,
            '-i',
            params.upstreamUrl,
            '-vn',
            '-ar',
            '44100',
            '-sample_fmt',
            's16',
            '-c:a',
            'flac',
            '-f',
            'flac',
            tmpPath,
          ]);
          await fsp.rename(tmpPath, finalPath);
          const st = await fsp.stat(finalPath);
          void this.evictIfNeeded();
          return { filePath: finalPath, contentType: 'audio/flac', size: st.size };
        }

        // transcode_mp3: cap bitrate at 320k
        await runFfmpeg([
          '-y',
          '-loglevel',
          'error',
          ...headerArgs,
          '-i',
          params.upstreamUrl,
          '-vn',
          '-c:a',
          'libmp3lame',
          '-b:a',
          '320k',
          '-f',
          'mp3',
          tmpPath,
        ]);
        await fsp.rename(tmpPath, finalPath);
        const st = await fsp.stat(finalPath);
        void this.evictIfNeeded();
        return { filePath: finalPath, contentType: 'audio/mpeg', size: st.size };
      } catch (e) {
        await fsp.rm(tmpPath, { force: true }).catch(() => {});
        throw e;
      } finally {
        this.inFlight.delete(inflightKey);
      }
    })();

    this.inFlight.set(inflightKey, job);
    return job;
  }
}

function extFromContentType(ct?: string): string {
  const lower = (ct ?? '').toLowerCase();
  if (lower.includes('flac')) return 'flac';
  if (lower.includes('mp4') || lower.includes('m4a') || lower.includes('aac')) return 'm4a';
  return 'mp3';
}

function buildFfmpegHeaderArgs(headers?: Record<string, string>): string[] {
  if (!headers || Object.keys(headers).length === 0) return [];
  const lines = Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\r\n');
  return ['-headers', `${lines}\r\n`];
}

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr?.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString('utf8')).slice(-1024);
    });
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error('ffmpeg timed out'));
    }, 90_000);
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${code}: ${stderr.trim()}`));
    });
  });
}
