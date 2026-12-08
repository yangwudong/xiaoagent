import type { Quality } from '@xiaomusic-listen/shared';

export function formatPlayTime(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '00:00';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function formatSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)}MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(2)}KB`;
  return `${bytes}B`;
}

export function decodeHtmlEntities(str = ''): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

export function extractQualities(types: Array<{ type: string }>): Quality[] {
  const valid: Quality[] = [];
  for (const t of types) {
    if (
      t.type === '128k' ||
      t.type === '320k' ||
      t.type === 'flac' ||
      t.type === 'flac24bit'
    ) {
      if (!valid.includes(t.type)) valid.push(t.type);
    }
  }
  return valid.length > 0 ? valid : ['128k', '320k'];
}
