import type { TrackCandidate } from '@xiaoagent/shared';

// Common Traditional -> Simplified character pairs frequently seen in C-Pop titles/artists
const TRAD_TO_SIMP: Record<string, string> = {
  愛: '爱', 夢: '梦', 聽: '听', 歌: '歌', 聲: '声', 樂: '乐', 說: '说', 話: '话',
  為: '为', 妳: '你', 誰: '谁', 讓: '让', 錯: '错', 過: '过', 遠: '远', 還: '还',
  會: '会', 傷: '伤', 淚: '泪', 風: '风', 雲: '云', 雨: '雨', 晴: '晴', 國: '国',
  華: '华', 東: '东', 龍: '龙', 飛: '飞', 馬: '马', 鳥: '鸟', 魚: '鱼', 歲: '岁',
  時: '时', 間: '间', 來: '来', 去: '去', 個: '个', 們: '们', 這: '这', 那: '那',
  無: '无', 雙: '双', 節: '节', 奏: '奏', 戀: '恋', 離: '离', 別: '别', 願: '愿',
  見: '见', 親: '亲', 輕: '轻', 塵: '尘', 煙: '烟', 燈: '灯', 紅: '红', 藍: '蓝',
  點: '点', 頭: '头', 髮: '发', 變: '变', 動: '动', 靜: '静', 歡: '欢', 慶: '庆',
  傑: '杰', 倫: '伦', 鄧: '邓', 麗: '丽', 張: '张', 學: '学', 劉: '刘', 德: '德',
  陳: '陈', 奕: '奕', 迅: '迅', 許: '许', 巍: '巍', 趙: '赵', 孫: '孙', 楊: '杨',
  黃: '黄', 謝: '谢', 蔡: '蔡', 蘇: '苏', 葉: '叶', 蕭: '萧', 羅: '罗', 盧: '卢',
  盧廣仲: '卢广仲', 專: '专', 輯: '辑', 現場: '现场', 鋼: '钢', 琴: '琴',
};

const VERSION_KEYWORDS = [
  'live',
  '伴奏',
  '翻唱',
  'dj',
  '铃声',
  '纯音乐',
  'remix',
  'demo',
  'cover',
  '现场',
  '钢琴版',
  '吉他版',
  '片段',
  '试听',
  '卡拉ok',
  'karaoke',
  'instrumental',
  'acoustic',
  '加速版',
  '慢速版',
  '电音版',
];

export interface ParsedMusicQuery {
  raw: string;
  normalized: string;
  titleHint: string;
  artistHint: string;
  requestedVersions: Set<string>;
}

export function normalizeText(input: string): string {
  let s = input.normalize('NFKC').toLowerCase();
  let mapped = '';
  for (const ch of s) {
    mapped += TRAD_TO_SIMP[ch] ?? ch;
  }
  s = mapped;
  // Strip bracketed annotations only when comparing core titles separately
  return s
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function stripBrackets(input: string): string {
  return input
    .replace(/\([^)]*\)/g, ' ')
    .replace(/（[^）]*）/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/【[^】]*】/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseMusicQuery(raw: string): ParsedMusicQuery {
  const nfkc = raw.normalize('NFKC').trim();
  const normalized = normalizeText(nfkc);

  const requestedVersions = new Set<string>();
  for (const kw of VERSION_KEYWORDS) {
    if (normalized.includes(kw)) requestedVersions.add(kw);
  }

  // Pattern 1: "周杰伦的晴天" -> artist=周杰伦, title=晴天
  const deMatch = /^(.+?)\s*的\s*(.+)$/.exec(nfkc);
  if (deMatch && deMatch[1].length >= 1 && deMatch[1].length <= 16 && deMatch[2].length >= 1) {
    return {
      raw: nfkc,
      normalized,
      artistHint: normalizeText(deMatch[1]),
      titleHint: normalizeText(deMatch[2]),
      requestedVersions,
    };
  }

  // Pattern 2: "周杰伦 - 晴天" or "周杰伦 晴天"
  const dashParts = nfkc.split(/\s*[-—–]\s*/).filter(Boolean);
  if (dashParts.length === 2) {
    return {
      raw: nfkc,
      normalized,
      artistHint: normalizeText(dashParts[0]),
      titleHint: normalizeText(dashParts[1]),
      requestedVersions,
    };
  }

  const spaceParts = normalized.split(' ').filter(Boolean);
  if (spaceParts.length === 2) {
    return {
      raw: nfkc,
      normalized,
      artistHint: spaceParts[0],
      titleHint: spaceParts[1],
      requestedVersions,
    };
  }

  return {
    raw: nfkc,
    normalized,
    artistHint: '',
    titleHint: normalized,
    requestedVersions,
  };
}

export interface ScoredCandidate {
  track: TrackCandidate;
  score: number;
}

export function scoreAndRankCandidates(
  candidates: TrackCandidate[],
  queryRaw: string,
  mode: 'song' | 'artist' = 'song'
): ScoredCandidate[] {
  const q = parseMusicQuery(queryRaw);
  const validDurations = candidates
    .map((c) => c.durationSec)
    .filter((d): d is number => typeof d === 'number' && d >= 60)
    .sort((a, b) => a - b);
  const medianDuration =
    validDurations.length >= 3 ? validDurations[Math.floor(validDurations.length / 2)] : null;

  // Compute per-platform popularity rank (order returned by each platform) AND cross-platform consensus
  const platformSeenCount = new Map<string, number>();
  const platformRank = new Map<TrackCandidate, number>();
  const consensusPlatforms = new Map<string, Set<string>>();

  for (const track of candidates) {
    const rank = platformSeenCount.get(track.platform) ?? 0;
    platformRank.set(track, rank);
    platformSeenCount.set(track.platform, rank + 1);

    const coreTitle = normalizeText(stripBrackets(track.title));
    const primaryArtist = normalizeText(track.artist.split(/[、,\/&]/)[0] ?? track.artist);
    if (coreTitle && primaryArtist) {
      const key = `${coreTitle}::${primaryArtist}`;
      let set = consensusPlatforms.get(key);
      if (!set) {
        set = new Set();
        consensusPlatforms.set(key, set);
      }
      set.add(track.platform);
    }
  }

  const scored: ScoredCandidate[] = [];

  for (const track of candidates) {
    const fullTitleNorm = normalizeText(track.title);
    const coreTitleNorm = normalizeText(stripBrackets(track.title));
    const artistNorm = normalizeText(track.artist);
    const primaryArtist = normalizeText(track.artist.split(/[、,\/&]/)[0] ?? track.artist);

    let score = 0;

    if (mode === 'artist') {
      const targetArtist = normalizeText(queryRaw);
      if (artistNorm === targetArtist) score += 80;
      else if (artistNorm.includes(targetArtist) || targetArtist.includes(artistNorm)) score += 55;
      else score -= 30;
    } else {
      // Title match
      if (coreTitleNorm === q.titleHint || fullTitleNorm === q.titleHint) {
        score += 65;
      } else if (coreTitleNorm === q.normalized || fullTitleNorm === q.normalized) {
        score += 65;
      } else if (q.titleHint && (coreTitleNorm.includes(q.titleHint) || q.titleHint.includes(coreTitleNorm))) {
        score += 42;
      } else if (q.artistHint && (coreTitleNorm === q.artistHint)) {
        // User may have said "<song> <artist>" reversed
        score += 45;
      } else if (q.normalized && fullTitleNorm.includes(q.normalized)) {
        score += 35;
      }

      // Artist match (also handle reversed "<title> <artist>")
      if (q.artistHint) {
        if (artistNorm === q.artistHint) score += 35;
        else if (artistNorm.includes(q.artistHint) || q.artistHint.includes(artistNorm)) score += 25;
        else if (artistNorm.includes(q.titleHint)) score += 20;
      } else {
        // Single token query: slight boost if artist matches part of query
        const combined = `${artistNorm} ${coreTitleNorm}`;
        if (combined.includes(q.normalized)) score += 10;
      }
    }

    // Platform popularity rank bonus (platforms sort search results by popularity)
    const rank = platformRank.get(track) ?? 99;
    if (rank === 0) score += 12;
    else if (rank === 1) score += 8;
    else if (rank === 2) score += 4;
    else if (rank === 3) score += 2;

    // Cross-platform consensus bonus: popular original tracks appear across multiple platforms
    if (coreTitleNorm && primaryArtist) {
      const count = consensusPlatforms.get(`${coreTitleNorm}::${primaryArtist}`)?.size ?? 1;
      if (count > 1) {
        score += (count - 1) * 18;
      }
    }

    // Penalize unwanted version words unless explicitly requested
    for (const kw of VERSION_KEYWORDS) {
      if (fullTitleNorm.includes(kw) && !q.requestedVersions.has(kw)) {
        score -= 35;
        break;
      }
    }

    // Reject / strongly penalize <30s previews
    if (track.durationSec !== undefined) {
      if (track.durationSec < 30) {
        score -= 80;
      } else if (track.durationSec >= 90 && track.durationSec <= 600) {
        score += 5;
      }
      if (medianDuration !== null && Math.abs(track.durationSec - medianDuration) <= 5) {
        score += 10;
      }
    }

    scored.push({ track, score });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored;
}

export function isHighConfidenceMatch(scored: ScoredCandidate | undefined): boolean {
  if (!scored) return false;
  if (scored.track.durationSec !== undefined && scored.track.durationSec < 30) return false;
  // Exact single-title match ("晴天") scores >= 70; artist+title exact scores 100+.
  return scored.score >= 70;
}

/**
 * Filters and deduplicates tracks by artist for background queue enrichment (ADR-003 Consequences #2).
 */
export function selectArtistQueueTracks(
  candidates: TrackCandidate[],
  artistName: string,
  excludeTitle: string,
  limit = 10
): TrackCandidate[] {
  const ranked = scoreAndRankCandidates(candidates, artistName, 'artist');
  const excludeCore = normalizeText(stripBrackets(excludeTitle));
  const seenTitles = new Set<string>(excludeCore ? [excludeCore] : []);
  const out: TrackCandidate[] = [];

  for (const { track, score } of ranked) {
    if (score < 20) continue;
    if (track.durationSec !== undefined && track.durationSec < 30) continue;
    const fullNorm = normalizeText(track.title);
    if (VERSION_KEYWORDS.some((kw) => fullNorm.includes(kw))) continue;
    const core = normalizeText(stripBrackets(track.title));
    if (!core || seenTitles.has(core)) continue;
    seenTitles.add(core);
    out.push(track);
    if (out.length >= limit) break;
  }

  return out;
}

/** Identity used to treat the same song across platforms as one (core title + primary artist). */
export function trackIdentityKey(track: Pick<TrackCandidate, 'title' | 'artist'>): string | null {
  const coreTitle = normalizeText(stripBrackets(track.title));
  const primaryArtist = normalizeText(track.artist.split(/[、,\/&]/)[0] ?? track.artist);
  return coreTitle && primaryArtist ? `${coreTitle}::${primaryArtist}` : null;
}

/**
 * Cross-platform cover fill: a track without `picUrl` borrows the cover of the same song
 * (same core title + primary artist) found on another platform in the same result set.
 * Prefers covers from the same album name when available. Mutates and returns the input.
 */
export function fillMissingCovers<T extends { track: TrackCandidate }>(items: T[]): T[] {
  const byIdentity = new Map<string, Array<{ picUrl: string; album: string }>>();
  for (const { track } of items) {
    if (!track.picUrl) continue;
    const key = trackIdentityKey(track);
    if (!key) continue;
    const list = byIdentity.get(key) ?? [];
    list.push({ picUrl: track.picUrl, album: normalizeText(track.album ?? '') });
    byIdentity.set(key, list);
  }
  for (const item of items) {
    if (item.track.picUrl) continue;
    const key = trackIdentityKey(item.track);
    const donors = key ? byIdentity.get(key) : undefined;
    if (!donors?.length) continue;
    const album = normalizeText(item.track.album ?? '');
    const donor = (album && donors.find((d) => d.album === album)) || donors[0];
    item.track = { ...item.track, picUrl: donor.picUrl };
  }
  return items;
}
