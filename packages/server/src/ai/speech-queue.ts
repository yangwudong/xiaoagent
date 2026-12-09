/**
 * Speaks AI answers on one speaker, sentence by sentence (ADR-007 §2).
 *
 * LX06 facts (measured on the bedroom unit, 2026-12-09):
 * - `mibrain text_to_speech` returns after cloud synthesis (~0.4–1.2s) while playback continues;
 * - a new TTS call cuts off the one still playing, so sentences must be queued;
 * - end of TTS playback is broadcast as `play_status` 0, BUT a status 0 is also broadcast when the
 *   firmware restores a previously stashed (paused) music track between TTS items, and our own
 *   `stop` emits one too. A stray 0 early in a sentence would start the next TTS and cut it off.
 *
 * So a sentence counts as finished only when status 0 arrives after a minimum plausible playback
 * time (estimated from text length), or when the per-sentence budget runs out.
 */
import type { DeviceStatus } from '@xiaoagent/protocol';
import type { DeviceAdapter } from '../device/adapter.js';

/** Chinese TTS speaks ~4.5 chars/s; mixed ASCII is faster. */
export function estimateSpeechMs(text: string): number {
  let units = 0;
  for (const ch of text) units += /[\u3400-\u9fff]/.test(ch) ? 1 : /[0-9A-Za-z]/.test(ch) ? 0.45 : 0.3;
  return Math.round(units * 220);
}

const MIN_FRACTION = 0.55; // ignore a status-0 that arrives before ~55% of the estimate
const MAX_FACTOR = 2.2; // give up waiting after 2.2x the estimate
const FLOOR_MS = 700;
const CEIL_MS = 25_000;

export class SpeechQueue {
  private queue: string[] = [];
  private running: Promise<void> | null = null;
  private cancelled = false;
  private onIdle: ((s: DeviceStatus) => void) | null = null;
  /** True once the first sentence of this answer has been sent to the speaker. */
  started = false;
  private readonly unsub: () => void;

  constructor(private readonly adapter: DeviceAdapter) {
    this.unsub = adapter.onPlayStatus((s: DeviceStatus) => this.onIdle?.(s));
  }

  /** Enqueue one sentence; returns immediately (playback continues in background). */
  say(sentence: string) {
    if (this.cancelled) return;
    this.queue.push(sentence.slice(0, 200));
    this.started = true;
    if (!this.running) this.running = this.drain().finally(() => (this.running = null));
  }

  /** Resolves when everything queued so far has been spoken (or cancelled). */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  /** Drop pending sentences (e.g. the user woke XiaoAi again). */
  cancel() {
    this.cancelled = true;
    this.queue = [];
    this.onIdle?.({ status: 0 } as DeviceStatus);
  }

  dispose() {
    this.cancel();
    this.unsub();
  }

  /**
   * After a candidate end-of-speech, ask the speaker: `get_status` reads 1 while a TTS is still
   * playing (measured on LX06). Returns true when it is safe to send the next sentence.
   */
  private async reallyIdle(): Promise<boolean> {
    try {
      const st = await this.adapter.getStatus();
      return st.status !== 1;
    } catch {
      return true;
    }
  }

  private async drain() {
    while (this.queue.length && !this.cancelled) {
      const text = this.queue.shift()!;
      const est = estimateSpeechMs(text);
      const minMs = Math.max(FLOOR_MS, est * MIN_FRACTION);
      const maxMs = Math.min(CEIL_MS, Math.max(FLOOR_MS * 2, est * MAX_FACTOR));
      try {
        await this.adapter.tts(text);
      } catch {
        continue;
      }
      const startedAt = Date.now();
      // Wait for a plausible end: a status-0 event after minMs (confirmed by get_status), or maxMs.
      for (;;) {
        const elapsed = Date.now() - startedAt;
        if (this.cancelled || elapsed >= maxMs) break;
        const gotZero = await new Promise<boolean>((resolve) => {
          const t = setTimeout(() => resolve(false), Math.min(maxMs - elapsed, Math.max(400, minMs - elapsed)));
          this.onIdle = (st) => {
            if (this.cancelled || st.status === 0) {
              clearTimeout(t);
              resolve(true);
            }
          };
        });
        this.onIdle = null;
        if (this.cancelled) break;
        if (Date.now() - startedAt < minMs) continue; // stray 0 (stash restore / our stop): ignore
        if (gotZero || Date.now() - startedAt >= minMs) {
          if (await this.reallyIdle()) break;
          // still speaking: poll again shortly
          await new Promise((r) => setTimeout(r, 300));
        }
      }
      this.onIdle = null;
    }
  }
}
