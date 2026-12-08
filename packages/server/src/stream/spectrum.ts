import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';

/**
 * Winamp-style spectrum precomputation (server-side, on demand).
 *
 * ffmpeg decodes the track to mono s16le @ 22.05 kHz; we run a Hann-windowed 1024-point FFT
 * every 1/FPS seconds and collapse bins into BANDS log-spaced bands (50 Hz – 11 kHz).
 * Output is one byte per band per frame (0–255), frame-major: data[frame * BANDS + band].
 * A 4-minute song is ~6000 frames × 16 bands ≈ 96 KB.
 */
export const SPECTRUM_SAMPLE_RATE = 22050;
export const SPECTRUM_FPS = 25;
export const SPECTRUM_BANDS = 16;
const FFT_SIZE = 2048;
const HOP = Math.round(SPECTRUM_SAMPLE_RATE / SPECTRUM_FPS); // 882 samples
const MIN_FREQ = 40;
const MAX_FREQ = 11000;
/** Minimum dB span per band (prevents near-silent bands from exploding into noise). */
const MIN_SPAN_DB = 18;
/** >1 pushes mid values down so peaks stand out. */
const CURVE = 1.25;
const MAX_FRAMES = SPECTRUM_FPS * 60 * 15; // hard cap: 15 minutes

export interface SpectrumResult {
  fps: number;
  bands: number;
  frames: number;
  data: Uint8Array;
}

// ---------- FFT (iterative radix-2, real input via complex arrays) ----------

const HANN = new Float64Array(FFT_SIZE);
for (let i = 0; i < FFT_SIZE; i++) HANN[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1));

const BIT_REV = new Uint32Array(FFT_SIZE);
{
  const bits = Math.log2(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
    BIT_REV[i] = r;
  }
}
const COS = new Float64Array(FFT_SIZE / 2);
const SIN = new Float64Array(FFT_SIZE / 2);
for (let i = 0; i < FFT_SIZE / 2; i++) {
  COS[i] = Math.cos((2 * Math.PI * i) / FFT_SIZE);
  SIN[i] = -Math.sin((2 * Math.PI * i) / FFT_SIZE);
}

function fftInPlace(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 0; i < n; i++) {
    const j = BIT_REV[i];
    if (j > i) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < half; k++) {
        const wr = COS[k * step];
        const wi = SIN[k * step];
        const a = start + k;
        const b = a + half;
        const xr = re[b] * wr - im[b] * wi;
        const xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
      }
    }
  }
}

/** [startBin, endBin) per band, log-spaced, each band at least one bin wide. */
const BAND_EDGES: Array<[number, number]> = (() => {
  const binHz = SPECTRUM_SAMPLE_RATE / FFT_SIZE;
  const edges: Array<[number, number]> = [];
  let prevEnd = Math.max(1, Math.floor(MIN_FREQ / binHz));
  for (let b = 0; b < SPECTRUM_BANDS; b++) {
    const hi = MIN_FREQ * Math.pow(MAX_FREQ / MIN_FREQ, (b + 1) / SPECTRUM_BANDS);
    const end = Math.max(prevEnd + 1, Math.min(FFT_SIZE / 2, Math.round(hi / binHz)));
    edges.push([prevEnd, end]);
    prevEnd = end;
  }
  return edges;
})();

/**
 * Incremental analyzer: feed s16le mono PCM chunks, then `finish()` to get normalized bytes.
 * Keeps raw band dB values (Float32) until finish so normalization can use whole-song stats.
 */
export class SpectrumAccumulator {
  private ring = new Float64Array(FFT_SIZE);
  private filled = 0;
  private writePos = 0;
  private sinceHop = 0;
  private carry: Buffer | null = null;
  private dbFrames: Float32Array[] = [];
  private re = new Float64Array(FFT_SIZE);
  private im = new Float64Array(FFT_SIZE);

  get frameCount(): number {
    return this.dbFrames.length;
  }

  push(chunk: Buffer): void {
    let buf = chunk;
    if (this.carry) {
      buf = Buffer.concat([this.carry, chunk]);
      this.carry = null;
    }
    const usable = buf.length - (buf.length % 2);
    if (usable < buf.length) this.carry = buf.subarray(usable);
    for (let off = 0; off < usable; off += 2) {
      this.pushSample(buf.readInt16LE(off) / 32768);
    }
  }

  pushSample(s: number): void {
    if (this.dbFrames.length >= MAX_FRAMES) return;
    // circular buffer holding the most recent FFT_SIZE samples
    this.ring[this.writePos] = s;
    this.writePos = (this.writePos + 1) % FFT_SIZE;
    if (this.filled < FFT_SIZE) this.filled += 1;
    this.sinceHop += 1;
    if (this.sinceHop >= HOP) {
      this.sinceHop = 0;
      this.emitFrame();
    }
  }

  private emitFrame(): void {
    const { re, im, ring } = this;
    // oldest sample sits at writePos once the buffer is full; zero-pad the front before that
    const pad = FFT_SIZE - this.filled;
    for (let i = 0; i < FFT_SIZE; i++) {
      re[i] = i < pad ? 0 : ring[(this.writePos + i - pad) % FFT_SIZE] * HANN[i];
      im[i] = 0;
    }
    fftInPlace(re, im);
    const frame = new Float32Array(SPECTRUM_BANDS);
    for (let b = 0; b < SPECTRUM_BANDS; b++) {
      const [s, e] = BAND_EDGES[b];
      let sum = 0;
      for (let k = s; k < e; k++) sum += re[k] * re[k] + im[k] * im[k];
      const peak = sum / (e - s);
      // power -> dB (10*log10), plus +3 dB/octave tilt so highs are visible like classic analyzers
      const octaves = Math.log2(((s + e) / 2) * (SPECTRUM_SAMPLE_RATE / FFT_SIZE) / MIN_FREQ);
      frame[b] = 10 * Math.log10(peak + 1e-12) + octaves * 3;
    }
    this.dbFrames.push(frame);
  }

  finish(): SpectrumResult {
    const frames = this.dbFrames.length;
    const data = new Uint8Array(frames * SPECTRUM_BANDS);
    if (frames === 0) return { fps: SPECTRUM_FPS, bands: SPECTRUM_BANDS, frames, data };

    // Per-band percentile normalization: each band spans its own [p15, p99.5] range so bass kicks
    // and hi-hat transients both use the full bar height (classic analyzer "dance").
    const pct = (sorted: Float32Array, q: number) =>
      sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))];
    const stride = Math.max(1, Math.floor(frames / 3000)); // subsample for stats
    const sampleCount = Math.ceil(frames / stride);
    const lo = new Float32Array(SPECTRUM_BANDS);
    const span = new Float32Array(SPECTRUM_BANDS);
    for (let b = 0; b < SPECTRUM_BANDS; b++) {
      const vals = new Float32Array(sampleCount);
      for (let i = 0, f = 0; f < frames; f += stride, i++) vals[i] = this.dbFrames[f][b];
      vals.sort();
      const floor = pct(vals, 0.1);
      const ceil = pct(vals, 0.995);
      lo[b] = floor;
      span[b] = Math.max(MIN_SPAN_DB, ceil - floor);
    }

    for (let f = 0; f < frames; f++) {
      const row = this.dbFrames[f];
      for (let b = 0; b < SPECTRUM_BANDS; b++) {
        const norm = (row[b] - lo[b]) / span[b];
        const clamped = norm <= 0 ? 0 : norm >= 1 ? 1 : norm;
        data[f * SPECTRUM_BANDS + b] = Math.round(Math.pow(clamped, CURVE) * 255);
      }
    }
    this.dbFrames = [];
    return { fps: SPECTRUM_FPS, bands: SPECTRUM_BANDS, frames, data };
  }
}

// ---------- ffmpeg-driven analysis with LRU cache ----------

export type SpectrumInput =
  | { kind: 'file'; filePath: string }
  | { kind: 'stream'; body: ReadableStream<Uint8Array> };

function runAnalysis(input: SpectrumInput, timeoutMs: number): Promise<SpectrumResult> {
  return new Promise((resolve, reject) => {
    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      input.kind === 'file' ? input.filePath : 'pipe:0',
      '-vn',
      '-ac',
      '1',
      '-ar',
      String(SPECTRUM_SAMPLE_RATE),
      '-f',
      's16le',
      'pipe:1',
    ];
    const proc = spawn('ffmpeg', args, {
      stdio: [input.kind === 'stream' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const acc = new SpectrumAccumulator();
    let stderr = '';
    let settled = false;
    const done = (err: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(acc.finish());
    };
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      done(new Error('spectrum analysis timed out'));
    }, timeoutMs);

    proc.stdout?.on('data', (d: Buffer) => acc.push(d));
    proc.stderr?.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString('utf8')).slice(-512);
    });
    proc.on('error', (e) => done(e));
    proc.on('close', (code) => {
      if (code === 0 || acc.frameCount > SPECTRUM_FPS * 10) done(null);
      else done(new Error(`ffmpeg exited with code ${code}: ${stderr.trim()}`));
    });

    if (input.kind === 'stream' && proc.stdin) {
      const src = Readable.fromWeb(input.body as unknown as import('node:stream/web').ReadableStream);
      src.on('error', () => proc.stdin?.end());
      proc.stdin.on('error', () => src.destroy());
      src.pipe(proc.stdin);
    }
  });
}

export class SpectrumAnalyzer {
  private cache = new Map<string, SpectrumResult>();
  private inFlight = new Map<string, Promise<SpectrumResult>>();
  private active = 0;
  private waiters: Array<() => void> = [];

  constructor(
    private readonly maxEntries = 24,
    private readonly maxConcurrent = 1,
    private readonly timeoutMs = 90_000
  ) {}

  peek(key: string): SpectrumResult | undefined {
    const hit = this.cache.get(key);
    if (hit) {
      // refresh LRU position
      this.cache.delete(key);
      this.cache.set(key, hit);
    }
    return hit;
  }

  /** Compute (or reuse) the spectrum for `key`; `open` is only called on cache miss. */
  get(key: string, open: () => Promise<SpectrumInput>): Promise<SpectrumResult> {
    const hit = this.peek(key);
    if (hit) return Promise.resolve(hit);
    const existing = this.inFlight.get(key);
    if (existing) return existing;

    const job = this.withSlot(async () => runAnalysis(await open(), this.timeoutMs))
      .then((res) => {
        this.cache.set(key, res);
        while (this.cache.size > this.maxEntries) {
          const oldest = this.cache.keys().next().value as string;
          this.cache.delete(oldest);
        }
        return res;
      })
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, job);
    return job;
  }

  private async withSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      this.waiters.shift()?.();
    }
  }
}
