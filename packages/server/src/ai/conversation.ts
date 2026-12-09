/**
 * One AI turn on one speaker (ADR-007): pause our music if playing, stream the answer as
 * TTS sentences, keep a short per-speaker context, resume music afterwards.
 */
import type { DeviceAdapter } from '../device/adapter.js';
import { answer, DEFAULT_ROLE_NAME, type AiConfig, type ChatMessage } from './huajuan.js';
import { SpeechQueue } from './speech-queue.js';

const CONTEXT_TTL_MS = 5 * 60 * 1000;
const CONTEXT_TURNS = 6;

export interface AiTurnHooks {
  isOurMusicPlaying: () => boolean;
  /** While true, play_status events come from our TTS and must not drive the music state machine. */
  setSpeaking: (on: boolean) => void;
  pauseMusic: () => Promise<void>;
  resumeMusic: () => Promise<void>;
  log: (m: string) => void;
}

export class AiConversation {
  private history: ChatMessage[] = [];
  private lastAt = 0;
  private current: { abort: AbortController; speech: SpeechQueue } | null = null;

  constructor(
    private readonly cfg: () => AiConfig | null,
    private readonly adapter: DeviceAdapter,
    private readonly hooks: AiTurnHooks
  ) {}

  /** True once 花卷 has started speaking the current answer (XiaoAi suppression must stop then). */
  get speaking(): boolean {
    return Boolean(this.current?.speech.started);
  }

  /** A new XiaoAi dialog started: stop talking (the user is speaking again). */
  interrupt() {
    if (!this.current) return;
    this.current.abort.abort();
    this.current.speech.cancel();
  }

  async ask(question: string): Promise<void> {
    this.interrupt();
    if (Date.now() - this.lastAt > CONTEXT_TTL_MS) this.history = [];

    const abort = new AbortController();
    const speech = new SpeechQueue(this.adapter);
    this.current = { abort, speech };
    const resumeAfter = this.hooks.isOurMusicPlaying();
    if (resumeAfter) await this.hooks.pauseMusic().catch(() => {});
    this.hooks.setSpeaking(true);

    const t0 = Date.now();
    let firstAt = 0;
    try {
      const cfg = this.cfg();
      if (!cfg) throw new Error('AI disabled');
      const full = await answer(cfg, {
        history: this.history,
        question,
        signal: abort.signal,
        log: this.hooks.log,
        onSentence: (s) => {
          if (!firstAt) {
            firstAt = Date.now();
            this.hooks.log(`ai first sentence after ${firstAt - t0}ms`);
          }
          speech.say(s);
        },
      });
      await speech.idle();
      if (full) {
        this.history.push({ role: 'user', content: question }, { role: 'assistant', content: full });
        this.history = this.history.slice(-CONTEXT_TURNS * 2);
        this.lastAt = Date.now();
      }
    } catch (e) {
      if (!abort.signal.aborted) {
        this.hooks.log(`ai failed: ${(e as Error).message}`);
        speech.say(`${this.cfg()?.roleName || DEFAULT_ROLE_NAME}这会儿脑子短路了，稍后再问我吧。`);
        await speech.idle();
      }
    } finally {
      speech.dispose();
      const stillCurrent = this.current?.abort === abort;
      if (stillCurrent) {
        this.current = null;
        this.hooks.setSpeaking(false);
        // Interrupted by a new utterance: the next handler decides what happens to the music.
        if (resumeAfter && !abort.signal.aborted) await this.hooks.resumeMusic().catch(() => {});
      }
    }
  }
}
