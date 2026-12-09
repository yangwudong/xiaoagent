import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseMediaRoots } from '../config.js';
import { AppDatabase } from '../db/index.js';
import { MediaLibrary } from '../media/library.js';

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
if (!hasFfmpeg && process.env.XA_REQUIRE_FFMPEG === '1') {
  throw new Error('ffmpeg is required for media library tests (XA_REQUIRE_FFMPEG=1)');
}

function tone(file: string, seconds: number, tags: Record<string, string> = {}, fmt = 'mp3', extra: string[] = []) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const meta = Object.entries(tags).flatMap(([k, v]) => ['-metadata', `${k}=${v}`]);
  execFileSync(
    'ffmpeg',
    ['-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`, '-ac', '1', '-b:a', '32k', ...meta, ...extra, '-f', fmt === 'm4a' ? 'ipod' : 'mp3', file],
    { stdio: 'ignore' }
  );
}

describe('parseMediaRoots', () => {
  it('parses kind:path lists and rejects junk', () => {
    expect(parseMediaRoots('music:/media/music, audio:/media/audio')).toEqual([
      { id: 'music', kind: 'music', path: '/media/music' },
      { id: 'audio', kind: 'audio', path: '/media/audio' },
    ]);
    expect(parseMediaRoots('')).toEqual([]);
    expect(() => parseMediaRoots('video:/x')).toThrow();
    expect(() => parseMediaRoots('music:relative')).toThrow();
  });
});

describe.skipIf(!hasFfmpeg)('MediaLibrary scan (ADR-009)', () => {
  let tmp: string;
  let music: string;
  let audio: string;
  let db: AppDatabase;
  let lib: MediaLibrary;
  const logs: string[] = [];

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xa-media-'));
    music = path.join(tmp, 'music');
    audio = path.join(tmp, 'audio');
    tone(path.join(music, '汪峰 - 怒放的生命.mp3'), 5, { title: '怒放的生命', artist: '汪峰', album: '北京青年' });
    tone(path.join(music, 'Car', '周杰伦 - 晴天.mp3'), 4);
    tone(path.join(audio, '单田芳', '三侠剑', '001.mp3'), 4, { album: '三侠剑' });
    tone(path.join(audio, '单田芳', '三侠剑', '002.mp3'), 4, { album: '三侠剑' });
    // CBR mp3 without Xing header (real case: 田连元/书剑恩仇录/029.mp3)
    tone(path.join(audio, '田连元', '书剑恩仇录', '029.mp3'), 6, {}, 'mp3', ['-write_xing', '0']);
    // zero-filled "mp3" (real case: Alan Walker - Alone.mp3)
    fs.writeFileSync(path.join(music, 'Alan Walker - Alone.mp3'), Buffer.alloc(64 * 1024));
    tone(path.join(audio, '车哥', '车哥侃车', '马自达阿特兹的故事.m4a'), 4, {}, 'm4a');
    // mp3 without extension (real case: 超品相师/1884.三个赌约)
    tone(path.join(audio, '超品相师', '1884.三个赌约'), 4);
    // junk that must be skipped
    fs.writeFileSync(path.join(audio, '超品相师', '523_原由.mp3'), ''); // 0 bytes
    fs.mkdirSync(path.join(audio, '明朝那些事儿_李冰'), { recursive: true });
    fs.writeFileSync(path.join(audio, '明朝那些事儿_李冰', '001.mp3'), '<div style="width:100%">'.padEnd(8000, 'x')); // HTML as .mp3
    fs.writeFileSync(path.join(audio, '超品相师', 'Downloader.exe'), Buffer.alloc(9000, 1));
    tone(path.join(audio, '单田芳', '三侠剑', '._001.mp3'), 4); // macOS resource fork name
    tone(path.join(audio, '@eaDir', 'x.mp3'), 4);
    tone(path.join(music, 'blip.mp3'), 1); // < 3s

    db = new AppDatabase(path.join(tmp, 'db.sqlite'));
    lib = new MediaLibrary(
      db,
      [
        { id: 'music', kind: 'music', path: music },
        { id: 'audio', kind: 'audio', path: audio },
      ],
      (m) => logs.push(m)
    );
  });

  afterAll(() => {
    db?.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('indexes real audio by content and skips junk', async () => {
    await lib.scanAll();
    const roots = Object.fromEntries(lib.listRoots().map((r) => [r.id, r]));
    expect(roots.music).toMatchObject({ online: true, fileCount: 2, skippedCount: 2 });
    expect(roots.audio).toMatchObject({ online: true, fileCount: 5, skippedCount: 3 });
    const all = db.db.prepare('SELECT rel_path, title, artist, album, duration_sec FROM media_files ORDER BY rel_path').all() as Array<{ rel_path: string }>;
    expect(all.map((r) => r.rel_path)).toEqual([
      'Car/周杰伦 - 晴天.mp3',
      '单田芳/三侠剑/001.mp3',
      '单田芳/三侠剑/002.mp3',
      '汪峰 - 怒放的生命.mp3',
      '田连元/书剑恩仇录/029.mp3',
      '超品相师/1884.三个赌约',
      '车哥/车哥侃车/马自达阿特兹的故事.m4a',
    ]);
    expect(all.find((r) => r.rel_path.startsWith('汪峰'))).toMatchObject({ title: '怒放的生命', artist: '汪峰', album: '北京青年' });
  });

  it('full-text search finds Chinese substrings (trigram) and short terms (LIKE)', () => {
    expect(lib.search('三侠剑', { kind: 'audio' }).map((f) => f.fileName).sort()).toEqual(['001.mp3', '002.mp3']);
    expect(lib.search('怒放的').map((f) => f.artist)).toEqual(['汪峰']);
    expect(lib.search('晴天').map((f) => f.fileName)).toEqual(['周杰伦 - 晴天.mp3']);
    expect(lib.search('三侠剑', { kind: 'music' })).toEqual([]);
  });

  it('rescans incrementally: unchanged files are not re-probed', async () => {
    let probes = 0;
    const counting = new MediaLibrary(db, [{ id: 'audio', kind: 'audio', path: audio }], () => {}, async (p) => {
      probes++;
      return (await import('../media/library.js')).probeAudio(p);
    });
    await counting.scanAll();
    expect(probes).toBe(0);
    tone(path.join(audio, '单田芳', '三侠剑', '003.mp3'), 4);
    fs.rmSync(path.join(audio, '单田芳', '三侠剑', '002.mp3'));
    await counting.scanAll();
    expect(probes).toBe(1);
    expect(counting.getProgress()).toMatchObject({ added: 1, removed: 1 });
  });

  it('keeps the index when a root goes offline (NAS2 down)', async () => {
    const before = (db.db.prepare("SELECT COUNT(*) n FROM media_files WHERE root_id = 'audio'").get() as { n: number }).n;
    const hidden = audio + '.offline';
    fs.renameSync(audio, hidden);
    try {
      await lib.scanAll();
      const st = lib.listRoots().find((r) => r.id === 'audio')!;
      expect(st.online).toBe(false);
      expect(st.lastError).toMatch(/不可访问/);
      expect((db.db.prepare("SELECT COUNT(*) n FROM media_files WHERE root_id = 'audio'").get() as { n: number }).n).toBe(before);
    } finally {
      fs.renameSync(hidden, audio);
    }
    await lib.scanAll();
    expect(lib.listRoots().find((r) => r.id === 'audio')!.online).toBe(true);
  });

  it('resolves files only inside their root', () => {
    const f = lib.search('怒放')[0];
    const got = lib.getFile(f.id)!;
    expect(got.absPath).toBe(path.join(music, '汪峰 - 怒放的生命.mp3'));
    expect(lib.getFile('mf_nope')).toBeNull();
  });
});
