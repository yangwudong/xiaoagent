/**
 * Speaks AI answers on one speaker, sentence by sentence (ADR-007 §2).
 *
 * LX06 facts (measured on the bedroom unit):
 * - `mibrain text_to_speech` returns after cloud synthesis (~0.4–1.2s) while playback continues;
 * - a new TTS call cuts off the one still playing, so sentences must be queued;
 * - end of TTS playback shows up as a `play_status` broadcast with status 0
 *   (player status reads 1 → 3 while the TTS is playing).
 */
import type { DeviceStatus } from '@xiaoagent/protocol';
import type { DeviceAdapter } from '../device/adapter.js';

const PER_CHAR_MS = 260; // ~4 Chinese chars/s spoken + margin; caps the wait if no event arrives
const MIN_WAIT_MS = 1500;
const MAX_WAIT_MS = 20_000;

export class SpeechQueue {
  private queue: string[] = [];
  private running: Promise<void> | null = null;
  private cancelled = false;
  private waiter: (() => void) | null = null;
  private readonly unsub: () => void;

  constructor(private readonly adapter: DeviceAdapter) {
    this.unsub = adapter.onPlayStatus((s: DeviceStatus) => {
      if (s.status === 0 && this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w();
      }
    });
  }

  /** Enqueue one sentence; resolves immediately (playback continues in background). */
  say(sentence: string) {
    if (this.cancelled) return;
    this.queue.push(sentence.slice(0, 200));
    if (!this.running) this.running = this.drain().finally(() => (this.running = null));
  }

  /** Resolves when everything queued so far has been spoken (or cancelled). */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  /** Drop pending sentences (e.g. the user woke XiaoAi again). The current one finishes on its own. */
  cancel() {
    this.cancelled = true;
    this.queue = [];
    this.waiter?.();
    this.waiter = null;
  }

  dispose() {
    this.cancel();
    this.unsub();
  }

  private async drain() {
    while (this.queue.length && !this.cancelled) {
      const text = this.queue.shift()!;
      const budget = Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, text.length * PER_CHAR_MS));
      const done = new Promise<void>((resolve) => {
        const t = setTimeout(resolve, budget);
        this.waiter = () => {
          clearTimeout(t);
          resolve();
        };
      });
      try {
        await this.adapter.tts(text);
      } catch {
        this.waiter = null;
        continue;
      }
      await done;
      this.waiter = null;
    }
  }
}
