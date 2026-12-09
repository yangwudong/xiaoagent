import type { LoopMode, VoiceIntentType, VoiceRuleRecord } from '@xiaoagent/shared';
import { DEFAULT_LOOSE_BLACKLIST } from '../db/index.js';

export interface ParsedVoiceCommand {
  intent: VoiceIntentType;
  arg: string;
  requiresActive: boolean;
  isLoose?: boolean;
  loopMode?: LoopMode;
  normalized: string;
}

export interface ParseVoiceOptions {
  activeControl: boolean;
  /** ADR-007: utterances starting with this prefix (after the wake word) go to the AI. Unset = AI off. */
  aiPrefix?: string;
  looseMode?: boolean;
  looseBlacklist?: string[];
  customRules?: VoiceRuleRecord[];
}

const CONTROL_INTENTS = new Set<VoiceIntentType>([
  'next',
  'prev',
  'pause',
  'resume',
  'stop',
  'loop_mode',
  'favorite',
]);

const LOOP_MODE_MAP: Record<string, LoopMode> = {
  单曲循环: 'single',
  列表循环: 'list',
  全部循环: 'list',
  随机播放: 'random',
  顺序播放: 'order',
};

/**
 * Strips NFKC + leading wake word ("小爱同学" / "小爱") + trailing punctuation (ADR-004 §2.1).
 */
export function stripWakeWord(raw: string): string {
  return raw
    .normalize('NFKC')
    .trim()
    .replace(/^(?:小爱同学|小爱)[\s\p{P}\p{S}]*/u, '')
    .trim();
}

export function normalizeForControl(raw: string): string {
  const noWake = stripWakeWord(raw);
  const noPunct = noWake.replace(/[\p{P}\p{S}\s]+/gu, '');
  return noPunct.replace(/(?:一下|吧|啊|呀|哦|了)+$/u, '');
}

export function normalizeForContent(raw: string): string {
  const noWake = stripWakeWord(raw);
  return noWake
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parses a final XiaoAi ASR utterance into a music intent or null (pass-through to native XiaoAi).
 * Implements ADR-004 §2.1, §2.2, §2.3, §2.4 verbatim.
 */
export function parseVoiceUtterance(
  rawText: string,
  opts: ParseVoiceOptions
): ParsedVoiceCommand | null {
  const contentNorm = normalizeForContent(rawText);
  const controlNorm = normalizeForControl(rawText);
  if (!contentNorm && !controlNorm) return null;

  // 0. Custom user rules (higher priority first)
  if (opts.customRules && opts.customRules.length > 0) {
    const sorted = [...opts.customRules]
      .filter((r) => r.enabled)
      .sort((a, b) => a.priority - b.priority);
    for (const rule of sorted) {
      let rx: RegExp;
      try {
        rx = new RegExp(rule.pattern);
      } catch {
        continue;
      }
      const isCtrl = CONTROL_INTENTS.has(rule.intent);
      const target = isCtrl ? controlNorm : contentNorm;
      const m = rx.exec(target);
      if (!m) continue;
      if (isCtrl && !opts.activeControl) return null;
      return {
        intent: rule.intent,
        arg: (m[1] ?? '').trim(),
        requiresActive: isCtrl,
        normalized: target,
        loopMode: rule.intent === 'loop_mode' ? LOOP_MODE_MAP[(m[1] ?? target).trim()] : undefined,
      };
    }
  }

  // 1. Control intents (exact full-string match, gated by activeControl; volume NEVER intercepted)
  const ctrlMatch = matchControlIntent(controlNorm);
  if (ctrlMatch) {
    if (!opts.activeControl) return null; // Pass through to native XiaoAi when not active
    return {
      ...ctrlMatch,
      requiresActive: true,
      normalized: controlNorm,
    };
  }

  // ADR-007: a polite prefix in front of a music command is still a music command ("请播放晴天").
  if (opts.aiPrefix && contentNorm.startsWith(opts.aiPrefix)) {
    const rest = contentNorm.slice(opts.aiPrefix.length).trim();
    if (rest) {
      const music = parseVoiceUtterance(rest, { ...opts, aiPrefix: undefined, customRules: undefined });
      if (music && !music.requiresActive) return music;
      return { intent: 'ai_chat', arg: rest, requiresActive: false, normalized: contentNorm };
    }
    return null;
  }

  // 2. Content intents (exact priority order from ADR-004 §2.2)

  // 2.1 播歌单
  let m = /^(?:播放|放)\s*歌单\s*(.+)$/.exec(contentNorm);
  if (m) {
    return {
      intent: 'play_playlist',
      arg: m[1].trim(),
      requiresActive: false,
      normalized: contentNorm,
    };
  }

  // 2.2 播收藏
  if (/^(?:播放|放)\s*(?:我的)?\s*收藏(?:的歌)?$/.test(contentNorm)) {
    return {
      intent: 'play_favorites',
      arg: '',
      requiresActive: false,
      normalized: contentNorm,
    };
  }

  // 2.3 播歌手
  m = /^播放歌手\s*(.+?)(?:的歌曲?)?$/.exec(contentNorm);
  if (m) {
    return {
      intent: 'play_artist',
      arg: m[1].trim(),
      requiresActive: false,
      normalized: contentNorm,
    };
  }

  // 2.4 点歌 (if argument ends with "的歌"/"的歌曲", redirect to play_artist)
  m = /^(?:播放歌曲|放歌曲|点歌|放一首|来一首)\s*(.+)$/.exec(contentNorm);
  if (m) {
    const arg = m[1].trim();
    const artistSuffix = /^(.+?)的歌曲?$/.exec(arg);
    if (artistSuffix && artistSuffix[1].trim().length > 0) {
      return {
        intent: 'play_artist',
        arg: artistSuffix[1].trim(),
        requiresActive: false,
        normalized: contentNorm,
      };
    }
    return {
      intent: 'play_song',
      arg,
      requiresActive: false,
      normalized: contentNorm,
    };
  }

  // 2.5 播歌手（口语：支持「播放周杰伦的歌」「播放周杰伦的歌曲」「听周杰伦的歌」等）
  m = /^(?:我想听|听|播放|放)\s*(?:一些|几首|点)?\s*(.+?)的歌曲?$/.exec(contentNorm);
  if (m) {
    return {
      intent: 'play_artist',
      arg: m[1].trim(),
      requiresActive: false,
      normalized: contentNorm,
    };
  }

  // 2.6 Loose mode (opt-in per device, ADR-004 §2.4)
  if (opts.looseMode) {
    m = /^(?:播放|放)\s*(.+)$/.exec(contentNorm);
    if (m) {
      const arg = m[1].trim();
      const blacklist = opts.looseBlacklist ?? DEFAULT_LOOSE_BLACKLIST;
      const blocked = blacklist.some((kw) => kw && arg.includes(kw));
      if (!blocked && arg.length > 0) {
        return {
          intent: 'play_song',
          arg,
          requiresActive: false,
          isLoose: true,
          normalized: contentNorm,
        };
      }
    }
  }

  return null;
}

function matchControlIntent(
  norm: string
): { intent: VoiceIntentType; arg: string; loopMode?: LoopMode } | null {
  if (/^(?:下一首|换一首|切歌)$/.test(norm)) return { intent: 'next', arg: '' };
  if (/^上一首$/.test(norm)) return { intent: 'prev', arg: '' };
  if (/^(?:暂停|暂停播放)$/.test(norm)) return { intent: 'pause', arg: '' };
  if (/^(?:继续|继续播放|恢复播放)$/.test(norm)) return { intent: 'resume', arg: '' };
  if (/^(?:停止播放|停止|闭嘴|关机|别唱了|退下)$/.test(norm)) return { intent: 'stop', arg: '' };
  const loopMatch = /^(单曲循环|列表循环|全部循环|随机播放|顺序播放)$/.exec(norm);
  if (loopMatch) {
    return { intent: 'loop_mode', arg: loopMatch[1], loopMode: LOOP_MODE_MAP[loopMatch[1]] };
  }
  if (/^(?:收藏这首歌|加入收藏|喜欢这首歌)$/.test(norm)) return { intent: 'favorite', arg: '' };
  return null;
}

/**
 * Extracts ASR final text or dialog events from a raw XiaoAi `instruction.log` JSON object.
 */
export interface ParsedInstruction {
  dialogId: string;
  namespace: string;
  name: string;
  finalAsrText?: string;
  partialAsrText?: string;
  isSpeak?: boolean;
  isCloudPlay?: boolean;
  isDialogFinish?: boolean;
}

/**
 * Checks whether a streaming partial ASR transcript (`is_final: false`) already indicates
 * a music command prefix, allowing early `mute_guard` pre-arming BEFORE XiaoAi cloud starts TTS.
 */
export function shouldPreMuteOnPartial(
  rawPartial: string,
  opts: { looseMode?: boolean; looseBlacklist?: string[]; aiPrefix?: string }
): boolean {
  const norm = normalizeForContent(rawPartial);
  if (!norm) return false;
  // ADR-007: silence XiaoAi's own answer as soon as the AI prefix is heard (needs >=1 char after it).
  if (opts.aiPrefix && norm.startsWith(opts.aiPrefix) && norm.length > opts.aiPrefix.length) {
    return true;
  }
  const blacklist = opts.looseBlacklist ?? DEFAULT_LOOSE_BLACKLIST;
  if (blacklist.some((kw) => kw && norm.includes(kw))) return false;

  if (/^(?:播放歌曲|放歌曲|点歌|放一首|来一首|播放歌手|播放歌单|放歌单)/.test(norm)) {
    return true;
  }
  if (opts.looseMode && /^(?:播放|放)\S+/.test(norm)) {
    return true;
  }
  return false;
}

export function parseXiaoaiInstruction(rawObj: unknown): ParsedInstruction | null {
  if (!rawObj || typeof rawObj !== 'object') return null;
  const obj = rawObj as {
    header?: { dialog_id?: string; namespace?: string; name?: string };
    payload?: Record<string, unknown>;
  };
  const header = obj.header;
  if (!header || typeof header.namespace !== 'string' || typeof header.name !== 'string') {
    return null;
  }
  const dialogId = typeof header.dialog_id === 'string' ? header.dialog_id : '';
  const payload = obj.payload ?? {};

  const out: ParsedInstruction = {
    dialogId,
    namespace: header.namespace,
    name: header.name,
  };

  if (header.namespace === 'SpeechRecognizer' && header.name === 'RecognizeResult') {
    const results = payload.results as Array<{ text?: string }> | undefined;
    const text = results?.[0]?.text;
    if (typeof text === 'string' && text.trim()) {
      if (payload.is_final === true) {
        out.finalAsrText = text.trim();
      } else {
        out.partialAsrText = text.trim();
      }
    }
  } else if (
    header.namespace === 'SpeechSynthesizer' &&
    (header.name === 'Speak' || header.name === 'SpeakStream')
  ) {
    out.isSpeak = true;
  } else if (header.namespace === 'AudioPlayer' && header.name === 'Play') {
    out.isCloudPlay = true;
  } else if (header.namespace === 'Dialog' && header.name === 'Finish') {
    out.isDialogFinish = true;
  }

  return out;
}
