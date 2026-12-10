import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TrackCandidate } from '@xiaoagent/shared';
import { isTimedLrc, LyricsService } from '../search/lyrics.js';

const LRC = '[00:01.00]第一句\n[00:05.50]第二句\n[00:09.00]第三句\n';
const track = (p: Partial<TrackCandidate>): TrackCandidate =>
  ({ id: '1', platform: 'kw', title: '晴天', artist: '周杰伦', qualities: ['128k'], rawMeta: {}, ...p }) as TrackCandidate;

afterEach(() => vi.restoreAllMocks());

describe('歌词 (ADR-014)', () => {
  it('isTimedLrc rejects header-only / 纯音乐 lyrics', () => {
    expect(isTimedLrc(LRC)).toBe(true);
    expect(isTimedLrc('[ti:x]\n[ar:y]\n[00:00:00]此歌曲为没有填词的纯音乐，请您欣赏')).toBe(false);
    expect(isTimedLrc(null)).toBe(false);
  });

  it('local: reads <name>.lrc next to the file or in LRC/, strips the BOM, no network', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xa-lrc-'));
    try {
      await fs.mkdir(path.join(dir, 'LRC'));
      await fs.writeFile(path.join(dir, 'LRC', 'A - B.lrc'), `\uFEFF${LRC}`);
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const svc = new LyricsService(() => path.join(dir, 'A - B.mp3'));
      const r = await svc.get(track({ platform: 'local', id: 'f1' }));
      expect(r).toEqual({ lrc: LRC, tlrc: null, source: 'local' });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('NetEase by id, with translation; 有声 / 播客 never look up', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (u) => {
      expect(String(u)).toContain('song/lyric?id=186016');
      return new Response(JSON.stringify({ code: 200, lrc: { lyric: LRC }, tlyric: { lyric: LRC.replace(/句/g, '行') } }));
    });
    const svc = new LyricsService(() => null);
    const r = await svc.get(track({ platform: 'wy', id: '186016', rawMeta: { songmid: 186016 } }));
    expect(r?.source).toBe('wy');
    expect(r?.tlrc).toContain('第一行');
    expect(await svc.get(track({ platform: 'audio', id: 'e1' }))).toBeNull();
    expect(await svc.get(track({ platform: 'podcast', id: 'p1' }))).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await svc.get(track({ platform: 'wy', id: '186016', rawMeta: { songmid: 186016 } })); // cached
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('QQ lyric HTML entities are decoded', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ retcode: 0, lyric: LRC.replace('第一句', 'Don&apos;t &amp; stop'), trans: '' }))
    );
    const r = await new LyricsService(() => null).get(track({ platform: 'tx', id: 'mid1', rawMeta: { songmid: 'mid1' } }));
    expect(r?.lrc).toContain("Don't & stop");
    expect(r?.tlrc).toBeNull();
  });
});
