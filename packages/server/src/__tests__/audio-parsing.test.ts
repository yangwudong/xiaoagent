import { describe, expect, it } from 'vitest';
import {
  cleanAlbumTitle,
  episodeNumber,
  inferCategory,
  inferKind,
  parseChineseNumber,
  sortEpisodes,
  splitEpisodeSuffix,
} from '../media/episodes.js';
import { parseSongFileName } from '../media/local-music.js';
import { feedFromAppleEpisodes, parsePodcastFeed } from '../media/podcasts.js';
import { vi } from 'vitest';
import { parseAudioRequest } from '../voice/parser.js';

describe('episode parsing (real NAS file names)', () => {
  it.each([
    ['001.mp3', 1],
    ['001_好事上门.mp3', 1],
    ['丑娘娘03.mp3', 3],
    ['善恶图1_郭德纲.mp3', 1],
    ['第1000集 长公主留下的难题.mp4', 1000],
    ['第001集_狐女.mp3', 1],
    ['曾国藩)194回.m4a', 194],
    ['大唐惊雷 _100回.m4a', 100],
    ['【致敬传奇系列】第八集.m4a', 8],
    ['50(完).mp3', 50],
    ['002 第001集.mp3', 2],
    ['马自达阿特兹的故事.m4a', null],
  ])('%s → %s', (name, n) => expect(episodeNumber(name)).toBe(n));

  it('parses Chinese numerals', () => {
    expect(parseChineseNumber('三十五')).toBe(35);
    expect(parseChineseNumber('一百零二')).toBe(102);
    expect(parseChineseNumber('十')).toBe(10);
    expect(parseChineseNumber('二〇二')).toBe(202);
  });

  it('orders unpadded numbers numerically', () => {
    const order = sortEpisodes(['刘伶传奇10回.m4a', '刘伶传奇8回.m4a', '刘伶传奇9回.m4a', '刘伶传奇1回.m4a'].map((fileName) => ({ fileName })));
    expect(order.map((e) => e.num)).toEqual([1, 8, 9, 10]);
  });

  it('cleans album titles and readers', () => {
    expect(cleanAlbumTitle('乱世枭雄(485回版)').title).toBe('乱世枭雄');
    expect(cleanAlbumTitle('童林传300回版').title).toBe('童林传');
    expect(cleanAlbumTitle('冤鬼路309集').title).toBe('冤鬼路');
    expect(cleanAlbumTitle('庆余年_秋水雁翎')).toEqual({ title: '庆余年', reader: '秋水雁翎' });
    expect(cleanAlbumTitle('贺龙传奇_上').title).toBe('贺龙传奇_上');
  });

  it('infers kind and category', () => {
    expect(inferKind(['001.mp3', '002.mp3', '003.mp3'])).toBe('serial');
    expect(inferKind(['马自达阿特兹的故事.m4a', 'JEEP汽车简史.mp3', '0427期：丰田篇.mp3'])).toBe('collection');
    expect(inferCategory('单田芳/三侠剑')).toBe('pingshu');
    expect(inferCategory('郭德纲_于谦/丑娘娘_郭德纲')).toBe('xiangsheng');
    expect(inferCategory('车哥/车哥侃车')).toBe('show');
    expect(inferCategory('三体')).toBe('novel');
  });

  it('splits a trailing episode number off a spoken title', () => {
    expect(splitEpisodeSuffix('三侠剑第三十五回')).toEqual({ rest: '三侠剑', episode: 35 });
    expect(splitEpisodeSuffix('三侠剑的第12集')).toEqual({ rest: '三侠剑', episode: 12 });
    expect(splitEpisodeSuffix('三侠剑')).toEqual({ rest: '三侠剑', episode: null });
  });
});

describe('song file names', () => {
  it('takes 「歌手 - 歌名」 from the file name', () => {
    expect(parseSongFileName('周杰伦 - 晴天.mp3')).toEqual({ artist: '周杰伦', title: '晴天' });
    expect(parseSongFileName('ROSÉ、Bruno Mars - APT..mp3')).toEqual({ artist: 'ROSÉ、Bruno Mars', title: 'APT.' });
    expect(parseSongFileName('04. 七歲.mp3')).toEqual({ artist: null, title: '七歲' });
  });
});

describe('有声 voice phrasing', () => {
  it.each([
    ['小爱同学，三十分钟后停止播放', { kind: 'sleep', minutes: 30 }],
    ['20分钟后关闭', { kind: 'sleep', minutes: 20 }],
    ['一个小时后停止播放', { kind: 'sleep', minutes: 60 }],
    ['半小时后暂停', { kind: 'sleep', minutes: 30 }],
    ['定时45分钟', { kind: 'sleep', minutes: 45 }],
    ['取消定时', { kind: 'cancel_sleep' }],
    ['这是第几集', { kind: 'which' }],
    ['现在是第几回', { kind: 'which' }],
    ['第三十五集', { kind: 'episode', num: 35 }],
    ['播放第12回', { kind: 'episode', num: 12 }],
    ['继续听三侠剑', { kind: 'play', query: '三侠剑', loose: true }],
    ['继续听', { kind: 'play', query: '', loose: true }],
    ['我想听评书', { kind: 'play', query: '评书', loose: true }],
    ['播放郭德纲的相声', { kind: 'play', query: '郭德纲的相声', loose: false }],
    ['播放单田芳的三侠剑第35回', { kind: 'play', query: '单田芳的三侠剑第35回', loose: false }],
  ])('%s', (text, expected) => expect(parseAudioRequest(text)).toEqual(expected));

  it('leaves plain controls alone', () => {
    expect(parseAudioRequest('继续播放')).toBeNull();
    expect(parseAudioRequest('下一首')).toBeNull();
    expect(parseAudioRequest('今天天气怎么样')).toBeNull();
  });
});

describe('podcast RSS', () => {
  it('parses items with enclosures, itunes durations and HTML entities', () => {
    const feed = parsePodcastFeed(`<?xml version="1.0"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>
<title>忽左忽右</title><itunes:author>JustPod</itunes:author><itunes:image href="https://x/cover.jpg"/>
<item><title>Vol.2 &amp; 李翰祥</title><guid>g2</guid><pubDate>Tue, 10 Nov 2026 04:00:00 GMT</pubDate>
<enclosure url="https://media.example/2.m4a" type="audio/mp4" length="33205762"/><itunes:duration>01:02:03</itunes:duration></item>
<item><title>Vol.1</title><guid>g1</guid><enclosure url="https://media.example/1.mp3" type="audio/mpeg"/><itunes:duration>2051</itunes:duration></item>
<item><title>no audio</title><guid>g0</guid></item>
</channel></rss>`);
    expect(feed).toMatchObject({ title: '忽左忽右', author: 'JustPod', imageUrl: 'https://x/cover.jpg' });
    expect(feed.episodes).toHaveLength(2);
    expect(feed.episodes[0]).toMatchObject({ guid: 'g2', title: 'Vol.2 & 李翰祥', durationSec: 3723, url: 'https://media.example/2.m4a' });
    expect(feed.episodes[1].durationSec).toBe(2051);
  });

  it('rejects non-RSS documents', () => {
    expect(() => parsePodcastFeed('<html><body>403</body></html>')).toThrow(/RSS/);
  });
});

describe('Apple directory fallback (小宇宙-hosted feeds block servers)', () => {
  it('builds episodes from iTunes lookup entity=podcastEpisode', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          results: [
            { wrapperType: 'track', kind: 'podcast', collectionName: '不如进厂', artistName: '智韬', artworkUrl600: 'https://img/x.jpg' },
            {
              wrapperType: 'podcastEpisode',
              trackName: 'vol.30 工厂里的AI课',
              episodeUrl: 'https://dts-api.xiaoyuzhoufm.com/track/a/b/media.xyzcdn.net/a/c.m4a',
              releaseDate: '2026-02-27T03:38:08Z',
              trackTimeMillis: 3501000,
              episodeGuid: '69a10fe8',
              episodeFileExtension: 'm4a',
              episodeContentType: 'audio',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    try {
      const feed = await feedFromAppleEpisodes('1742352077');
      expect(feed).toMatchObject({ title: '不如进厂', author: '智韬', imageUrl: 'https://img/x.jpg' });
      expect(feed.episodes[0]).toMatchObject({ guid: '69a10fe8', title: 'vol.30 工厂里的AI课', durationSec: 3501 });
      expect(String(spy.mock.calls[0][0])).toContain('entity=podcastEpisode');
    } finally {
      spy.mockRestore();
    }
  });
});
