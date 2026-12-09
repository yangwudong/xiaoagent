import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseVoiceUtterance,
  parseXiaoaiInstruction,
  shouldPreMuteOnPartial,
} from '../voice/parser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe('Voice Utterance Parser (ADR-004 §2.2 table)', () => {
  it('matches all content intents from ADR-004 §2.2', () => {
    expect(parseVoiceUtterance('播放歌曲 周杰伦 晴天！', { activeControl: false })).toMatchObject({
      intent: 'play_song',
      arg: '周杰伦 晴天',
    });
    expect(parseVoiceUtterance('放一首晴天', { activeControl: false })).toMatchObject({
      intent: 'play_song',
      arg: '晴天',
    });
    expect(parseVoiceUtterance('来一首晴天', { activeControl: false })).toMatchObject({
      intent: 'play_song',
      arg: '晴天',
    });
    expect(parseVoiceUtterance('放一首周杰伦的晴天', { activeControl: false })).toMatchObject({
      intent: 'play_song',
      arg: '周杰伦的晴天',
    });

    for (const phrase of [
      '听周杰伦的歌',
      '我想听周杰伦的歌。',
      '放点周杰伦的歌',
      '播放周杰伦的歌',
      '播放周杰伦的歌曲',
      '放一首周杰伦的歌',
      '播放歌手 周杰伦',
    ]) {
      expect(parseVoiceUtterance(phrase, { activeControl: false }), phrase).toMatchObject({
        intent: 'play_artist',
        arg: '周杰伦',
      });
    }

    expect(parseVoiceUtterance('放歌单 睡前', { activeControl: false })).toMatchObject({
      intent: 'play_playlist',
      arg: '睡前',
    });
    expect(parseVoiceUtterance('播放我的收藏', { activeControl: false })).toMatchObject({
      intent: 'play_favorites',
    });
  });

  it('gates control intents by activeControl and strips wake word + modal particles', () => {
    const cases: Array<[string, string]> = [
      ['暂停一下', 'pause'],
      ['下一首吧', 'next'],
      ['小爱同学，继续播放', 'resume'],
      ['关机', 'stop'],
      ['单曲循环啊', 'loop_mode'],
      ['收藏这首歌吧', 'favorite'],
    ];
    for (const [input, expectedIntent] of cases) {
      expect(parseVoiceUtterance(input, { activeControl: true })?.intent, input).toBe(expectedIntent);
      expect(parseVoiceUtterance(input, { activeControl: false }), `inactive:${input}`).toBeNull();
    }
  });

  it('passes through non-music utterances and volume commands untouched', () => {
    const passthrough = [
      '我想听新闻',
      '我想听郭德纲的相声',
      '播放郭德纲的相声',
      '今天天气怎么样',
      '把灯关了',
      '等一下就回家',
      '播放周杰伦的晴天', // strict default passes through
      '声音大一点',
      '音量调到50',
    ];
    for (const phrase of passthrough) {
      expect(parseVoiceUtterance(phrase, { activeControl: true }), phrase).toBeNull();
    }
  });

  it('handles looseMode with blacklist and partial ASR pre-mute', () => {
    expect(
      parseVoiceUtterance('播放周杰伦的晴天', { activeControl: false, looseMode: true })
    ).toMatchObject({
      intent: 'play_song',
      arg: '周杰伦的晴天',
      isLoose: true,
    });
    expect(
      parseVoiceUtterance('小爱同学，播放晴天', { activeControl: false, looseMode: true })
    ).toMatchObject({
      intent: 'play_song',
      arg: '晴天',
      isLoose: true,
    });
    expect(
      parseVoiceUtterance('播放郭德纲的相声', { activeControl: false, looseMode: true })
    ).toBeNull();
    expect(
      parseVoiceUtterance('播放晚间新闻', { activeControl: false, looseMode: true })
    ).toBeNull();

    // Streaming partial ASR pre-mute
    expect(shouldPreMuteOnPartial('小爱同学，播放晴', { looseMode: true })).toBe(true);
    expect(shouldPreMuteOnPartial('播放歌曲周杰', { looseMode: false })).toBe(true);
    expect(shouldPreMuteOnPartial('播放晚间新闻', { looseMode: true })).toBe(false);
    expect(shouldPreMuteOnPartial('今天天气', { looseMode: true })).toBe(false);
  });

  it('parses recorded LX06 instruction.log fixtures accurately', () => {
    const fixturePath = path.resolve(__dirname, '../../../../fixtures/lx06-dialog-and-ubus.json');
    const fx = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
    const parsed = fx.musicRequestDialog.map(parseXiaoaiInstruction);
    expect(parsed[0]?.finalAsrText).toBeUndefined(); // is_final: false ignored
    expect(parsed[1]?.finalAsrText).toBe('小爱同学，播放歌曲 周杰伦 晴天！');
    expect(parsed[2]?.isSpeak).toBe(true);
    expect(parsed[3]?.isCloudPlay).toBe(true);
    expect(parsed[4]?.isDialogFinish).toBe(true);
  });

  it('routes 「请…」 to ai_chat (ADR-007) but keeps music/control first and passes everything else', () => {
    const on = { activeControl: false, aiPrefix: '请' };
    expect(parseVoiceUtterance('小爱同学，请问为什么天空是蓝色的', on)).toMatchObject({
      intent: 'ai_chat',
      arg: '问为什么天空是蓝色的',
    });
    expect(parseVoiceUtterance('请帮我算一下三百乘以四十二', on)).toMatchObject({ intent: 'ai_chat', arg: '帮我算一下三百乘以四十二' });
    // music still wins even with the polite prefix
    expect(parseVoiceUtterance('请播放歌曲晴天', on)).toMatchObject({ intent: 'play_song', arg: '晴天' });
    // no prefix -> native XiaoAi (weather, volume, smart home)
    expect(parseVoiceUtterance('今天天气怎么样', on)).toBeNull();
    expect(parseVoiceUtterance('把音量调到16%', on)).toBeNull();
    // bare prefix / AI disabled -> pass through
    expect(parseVoiceUtterance('请', on)).toBeNull();
    expect(parseVoiceUtterance('请问为什么', { activeControl: false })).toBeNull();
    // partial ASR pre-mute fires on the prefix only when AI is enabled
    expect(shouldPreMuteOnPartial('小爱同学请', { aiPrefix: '请' })).toBe(false);
    expect(shouldPreMuteOnPartial('请问', { aiPrefix: '请' })).toBe(true);
    expect(shouldPreMuteOnPartial('请问', {})).toBe(false);
  });
});
