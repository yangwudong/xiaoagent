import { describe, expect, it } from 'vitest';
import { SPECTRUM_BANDS, SPECTRUM_FPS, SPECTRUM_SAMPLE_RATE, SpectrumAccumulator } from '../stream/spectrum.js';

/** Builds s16le mono PCM: alternating segments of the given tone frequencies. */
function tonePcm(segments: Array<{ hz: number; sec: number }>): Buffer {
  const total = segments.reduce((a, s) => a + Math.round(s.sec * SPECTRUM_SAMPLE_RATE), 0);
  const buf = Buffer.alloc(total * 2);
  let i = 0;
  for (const seg of segments) {
    const n = Math.round(seg.sec * SPECTRUM_SAMPLE_RATE);
    for (let k = 0; k < n; k++, i++) {
      const v = seg.hz > 0 ? Math.sin((2 * Math.PI * seg.hz * k) / SPECTRUM_SAMPLE_RATE) * 0.6 : 0;
      buf.writeInt16LE(Math.round(v * 32767), i * 2);
    }
  }
  return buf;
}

function argmaxBand(data: Uint8Array, frame: number): number {
  let best = 0;
  for (let b = 1; b < SPECTRUM_BANDS; b++) {
    if (data[frame * SPECTRUM_BANDS + b] > data[frame * SPECTRUM_BANDS + best]) best = b;
  }
  return best;
}

describe('Spectrum analyzer', () => {
  it('emits FPS frames per second and maps low/high tones to low/high bands', () => {
    const acc = new SpectrumAccumulator();
    const pcm = tonePcm([
      { hz: 80, sec: 2 },
      { hz: 6000, sec: 2 },
      { hz: 0, sec: 1 },
    ]);
    // feed in odd-sized chunks to exercise sample carry-over
    for (let off = 0; off < pcm.length; off += 4097) acc.push(pcm.subarray(off, off + 4097));
    const res = acc.finish();

    expect(res.bands).toBe(SPECTRUM_BANDS);
    expect(res.fps).toBe(SPECTRUM_FPS);
    expect(Math.abs(res.frames - 5 * SPECTRUM_FPS)).toBeLessThanOrEqual(1);
    expect(res.data.length).toBe(res.frames * SPECTRUM_BANDS);

    const lowFrame = Math.round(1.0 * SPECTRUM_FPS);
    const highFrame = Math.round(3.0 * SPECTRUM_FPS);
    expect(argmaxBand(res.data, lowFrame)).toBeLessThanOrEqual(2);
    expect(argmaxBand(res.data, highFrame)).toBeGreaterThanOrEqual(SPECTRUM_BANDS - 4);

    // silence at the end is dark
    const silentFrame = Math.round(4.6 * SPECTRUM_FPS);
    const silentMax = Math.max(...res.data.subarray(silentFrame * SPECTRUM_BANDS, (silentFrame + 1) * SPECTRUM_BANDS));
    expect(silentMax).toBe(0);
  });
});
