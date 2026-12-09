import { describe, expect, it } from 'vitest';
import type { DeviceStatus } from '@xiaoagent/protocol';
import type { DeviceAdapter } from '../device/adapter.js';
import { estimateSpeechMs, SpeechQueue } from '../ai/speech-queue.js';

/**
 * Regression for the 2026-12-09 "冷笑话被打断" bug on the bedroom LX06: the firmware broadcast a
 * stray play_status 0 (stash-restore of the paused song) 1s into a sentence, the queue sent the
 * next TTS immediately and LX06 cancelled the one still playing.
 */
function fakeSpeaker(opts: { strayZeroAtMs?: number; speaking: () => boolean }) {
  const listeners = new Set<(s: DeviceStatus) => void>();
  const ttsAt: Array<{ text: string; at: number }> = [];
  const t0 = Date.now();
  const adapter = {
    tts: async (text: string) => {
      ttsAt.push({ text, at: Date.now() - t0 });
      if (opts.strayZeroAtMs !== undefined && ttsAt.length === 1) {
        setTimeout(() => listeners.forEach((l) => l({ status: 0 } as DeviceStatus)), opts.strayZeroAtMs);
      }
      // real end-of-speech event
      setTimeout(() => listeners.forEach((l) => l({ status: 0 } as DeviceStatus)), Math.round(estimateSpeechMs(text) * 0.9));
    },
    getStatus: async () => ({ status: opts.speaking() ? 1 : 0 }) as DeviceStatus,
    onPlayStatus: (cb: (s: DeviceStatus) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  } as unknown as DeviceAdapter;
  return { adapter, ttsAt };
}

describe('SpeechQueue (LX06 TTS sequencing)', () => {
  it('estimates roughly 4.5 Chinese chars per second', () => {
    expect(estimateSpeechMs('冰箱里的鸡蛋对西红柿说')).toBeGreaterThan(2000);
    expect(estimateSpeechMs('冰箱里的鸡蛋对西红柿说')).toBeLessThan(3000);
  });

  it('does not start the next sentence on a stray status-0 early in the current one', async () => {
    const first = '冰箱里的鸡蛋对西红柿说，你脸怎么这么红？';
    let speakingUntil = 0;
    const { adapter, ttsAt } = fakeSpeaker({ strayZeroAtMs: 300, speaking: () => Date.now() < speakingUntil });
    const q = new SpeechQueue(adapter);
    speakingUntil = Date.now() + estimateSpeechMs(first) * 0.9;
    q.say(first);
    q.say('西红柿说，我害羞。');
    await q.idle();
    q.dispose();
    expect(ttsAt.map((t) => t.text)).toEqual([first, '西红柿说，我害羞。']);
    // second TTS must not start before the first sentence plausibly ended
    expect(ttsAt[1].at).toBeGreaterThanOrEqual(estimateSpeechMs(first) * 0.55);
  }, 15_000);

  it('cancel() drops pending sentences', async () => {
    const { adapter, ttsAt } = fakeSpeaker({ speaking: () => false });
    const q = new SpeechQueue(adapter);
    q.say('第一句。');
    q.say('第二句。');
    q.cancel();
    await q.idle();
    q.dispose();
    expect(ttsAt.length).toBeLessThanOrEqual(1);
  });
});
