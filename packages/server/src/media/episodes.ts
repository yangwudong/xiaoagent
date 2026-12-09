/**
 * Pure helpers for 有声 albums (ADR-010 §1): episode numbers, natural order, album titles, categories.
 * Tuned on the real NAS library (94 album dirs, e.g. `001.mp3`, `丑娘娘03.mp3`, `第八集`, `曾国藩)194回`).
 */

import type { AudioAlbumKind as AlbumKind, AudioCategory } from '@xiaoagent/shared';

export type { AlbumKind, AudioCategory };

export const CATEGORY_LABELS: Record<AudioCategory, string> = {
  pingshu: '评书',
  xiangsheng: '相声',
  novel: '小说',
  show: '节目',
  podcast: '播客',
};

const CN_DIGITS: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_UNITS: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };

/** 「三十五」→35, 「一百零二」→102, 「十」→10, 「二〇二」→202. Returns null if not a numeral. */
export function parseChineseNumber(s: string): number | null {
  if (!s || !/^[零〇一二两三四五六七八九十百千]+$/.test(s)) return null;
  if (!/[十百千]/.test(s)) {
    // digit-by-digit (二〇二)
    let n = 0;
    for (const ch of s) n = n * 10 + CN_DIGITS[ch];
    return n;
  }
  let total = 0;
  let cur = 0;
  for (const ch of s) {
    if (ch in CN_DIGITS) cur = CN_DIGITS[ch];
    else {
      const unit = CN_UNITS[ch];
      total += (cur || 1) * unit;
      cur = 0;
    }
  }
  return total + cur;
}

/** Arabic or Chinese numeral → number. */
export function parseNumber(s: string): number | null {
  if (/^\d+$/.test(s)) return Number.parseInt(s, 10);
  return parseChineseNumber(s);
}

const CN_NUM = '[零〇一二两三四五六七八九十百千]+';

/**
 * Episode number from a file name (extension stripped). Order of rules:
 * 1. leading 1–4 digit number (`001_好事上门`, `002 第001集` → 2, `0427期`)
 * 2. `第N集/回/章/期/讲/天`, Arabic or Chinese (`第八集`, `第1000集 …`)
 * 3. first standalone 1–4 digit number anywhere (`丑娘娘03`, `曾国藩)194回`, `嗨历史76`)
 */
export function episodeNumber(fileName: string): number | null {
  const base = fileName.replace(/\.[A-Za-z0-9]{2,4}$/, '').normalize('NFKC').trim();
  let m = /^(\d{1,4})(?!\d)/.exec(base);
  if (m) return Number.parseInt(m[1], 10);
  m = new RegExp(`第\\s*(\\d{1,4}|${CN_NUM})\\s*[集回章期讲天话]`).exec(base);
  if (m) return parseNumber(m[1]);
  m = /(?<!\d)(\d{1,4})(?!\d)/.exec(base);
  if (m) return Number.parseInt(m[1], 10);
  return null;
}

const collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });
export const naturalCompare = (a: string, b: string) => collator.compare(a, b);

export interface EpisodeLike {
  fileName: string;
}

/** Sort episodes by (episode number, natural file name); files without a number go last. */
export function sortEpisodes<T extends EpisodeLike>(eps: T[]): Array<T & { num: number | null }> {
  return eps
    .map((e) => ({ ...e, num: episodeNumber(e.fileName) }))
    .sort((a, b) => {
      const na = a.num ?? Number.POSITIVE_INFINITY;
      const nb = b.num ?? Number.POSITIVE_INFINITY;
      if (na !== nb) return na - nb;
      return naturalCompare(a.fileName, b.fileName);
    });
}

/**
 * ≥80% of files carry an episode number and numbers are (nearly) unique → serial (ordered by number,
 * resumable). Otherwise a collection (e.g. 车哥/袁腾飞/郭德纲相声: independent pieces, natural order).
 */
export function inferKind(fileNames: string[]): AlbumKind {
  if (fileNames.length === 0) return 'collection';
  const nums = fileNames.map((f) => episodeNumber(f)).filter((n): n is number => n !== null);
  if (nums.length / fileNames.length < 0.8) return 'collection';
  const dups = nums.length - new Set(nums).size;
  return dups / fileNames.length <= 0.1 ? 'serial' : 'collection';
}

/** Episode order for an album kind: serial by number, collection by natural file name. */
export function orderEpisodes<T extends EpisodeLike>(eps: T[], kind: AlbumKind): Array<T & { num: number | null }> {
  if (kind === 'serial') return sortEpisodes(eps);
  return eps
    .map((e) => ({ ...e, num: episodeNumber(e.fileName) }))
    .sort((a, b) => naturalCompare(a.fileName, b.fileName));
}

/** Human title for an episode file: `001.mp3` → 第1回 (评书) / 第1集; otherwise the base name. */
export function episodeTitle(fileName: string, num: number | null, category: AudioCategory): string {
  const base = fileName.replace(/\.[A-Za-z0-9]{2,4}$/, '').trim();
  if (num !== null && /^\d+$/.test(base)) return `第${num}${category === 'pingshu' ? '回' : '集'}`;
  return base;
}

/**
 * Display title + reader from a directory name:
 * `乱世枭雄(485回版)`→乱世枭雄, `童林传300回版`→童林传, `冤鬼路309集`→冤鬼路,
 * `庆余年_秋水雁翎`→庆余年 (reader 秋水雁翎), `贺龙传奇_上` stays (1-char suffix).
 */
export function cleanAlbumTitle(dirName: string): { title: string; reader: string | null } {
  let t = dirName.normalize('NFKC').trim();
  t = t
    .replace(/\s*[(（]\s*\d+\s*[回集章期]\s*版?\s*[)）]\s*$/, '')
    .replace(/\s*\d+\s*[回集]\s*版?\s*$/, '')
    .trim();
  let reader: string | null = null;
  const m = /^(.{2,}?)_([^_]{2,8})$/.exec(t);
  if (m) {
    t = m[1].trim();
    reader = m[2].trim();
  }
  return { title: t || dirName, reader };
}

const PINGSHU = ['单田芳', '袁阔成', '田连元', '刘兰芳', '连丽如', '张少佐', '田战义', '王玥波', '孙一', '评书'];
const XIANGSHENG = ['郭德纲', '于谦', '刘宝瑞', '马三立', '侯宝林', '马季', '姜昆', '岳云鹏', '相声'];
const SHOW = ['车哥', '袁腾飞', '冬吴', '忽左忽右', '矮大紧', '高晓松', '老梁', '梁宏达', '罗辑思维', '脱口秀', '电台'];

/** Category from the album's relative directory (author + album names). Default: 小说. */
export function inferCategory(relDir: string): AudioCategory {
  const s = relDir.normalize('NFKC');
  if (XIANGSHENG.some((k) => s.includes(k))) return 'xiangsheng';
  if (PINGSHU.some((k) => s.includes(k))) return 'pingshu';
  if (SHOW.some((k) => s.includes(k))) return 'show';
  return 'novel';
}

/** Directories that are backups of a sibling (`超品相师/bak`) are hidden by default. */
export function isBackupDir(dirName: string): boolean {
  return /^(?:bak|backup|old|备份|副本|tmp)$/i.test(dirName.trim());
}

/** Compact comparable form for voice matching: NFKC, lowercase, no spaces/punctuation. */
export function voiceKey(s: string): string {
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, '');
}

/** `第35集` / `35回` / `第三十五集` suffix → { rest, episode }. */
export function splitEpisodeSuffix(q: string): { rest: string; episode: number | null } {
  const m = new RegExp(`^(.*?)(?:的)?\\s*第?\\s*(\\d{1,4}|${CN_NUM})\\s*[集回章期讲]$`).exec(q.trim());
  if (m && m[1].trim()) {
    const n = parseNumber(m[2]);
    if (n !== null && n > 0) return { rest: m[1].trim(), episode: n };
  }
  return { rest: q.trim(), episode: null };
}

/** `HH:MM:SS` / `MM:SS` / seconds → seconds. */
export function parseDurationText(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (/^\d+(?:\.\d+)?$/.test(s)) return Math.round(Number(s));
  const parts = s.split(':').map((p) => Number(p));
  if (parts.some((p) => !Number.isFinite(p))) return null;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}
