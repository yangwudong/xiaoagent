import { afterEach, describe, expect, it, vi } from 'vitest';
import { DiscoverService } from '../search/discover.js';

/** Minimal recorded shapes of the NetEase / QQ responses used by 发现 (ADR-013). */
const WY_SONG = {
  id: 2158619559,
  name: '敷衍',
  ar: [{ name: 'TC' }],
  al: { id: 1, name: '敷衍', picUrl: 'http://p1.music.126.net/x.jpg' },
  dt: 188285,
  h: { size: 7_500_000 },
  l: { size: 3_000_000 },
  privilege: { maxbr: 320000 },
};
const TX_SONG = {
  mid: '0039MnYb0qxYhV',
  id: 97773,
  name: '晴天',
  singer: [{ name: '周杰伦', mid: '0025NhlN2yWrP4' }],
  album: { name: '叶惠美', mid: '000MkMni19ClKG' },
  interval: 269,
  file: { media_mid: '002T5g0e3nKgJx', size_128mp3: 4_300_000, size_320mp3: 10_700_000, size_flac: 0, size_hires: 0 },
};

function mockFetch(routes: Array<[RegExp, unknown]>) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = decodeURIComponent(String(input));
    const hit = routes.find(([re]) => re.test(url));
    if (!hit) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(hit[1]), { status: 200, headers: { 'content-type': 'application/json' } });
  });
}

afterEach(() => vi.restoreAllMocks());

describe('发现 (ADR-013)', () => {
  it('NetEase charts + chart detail (missing tracks fetched by id) map like search results', async () => {
    const spy = mockFetch([
      [/api\/toplist$/, { code: 200, list: [{ id: 19723756, name: '飙升榜', coverImgUrl: 'http://x/a.jpg', updateFrequency: '刚刚更新' }] }],
      [/playlist\/detail\?id=19723756/, { code: 200, playlist: { id: 19723756, name: '飙升榜', creator: { nickname: '网易云音乐' }, tracks: [WY_SONG], trackIds: [{ id: 2158619559 }, { id: 7 }] } }],
      [/song\/detail/, { code: 200, songs: [{ ...WY_SONG, id: 7, name: '第二首' }] }],
    ]);
    const d = new DiscoverService();
    const charts = await d.charts('wy');
    expect(charts[0]).toMatchObject({ id: '19723756', name: '飙升榜', group: '官方榜', picUrl: 'https://x/a.jpg' });
    const detail = await d.chart('wy', '19723756');
    expect(detail.author).toBeNull(); // chart creator would just repeat the platform name
    expect(detail.tracks.map((t) => t.title)).toEqual(['敷衍', '第二首']);
    expect(detail.tracks[0]).toMatchObject({ platform: 'wy', id: '2158619559', artist: 'TC', durationSec: 188 });
    expect((detail.tracks[0].rawMeta as Record<string, unknown>).songmid).toBe(2158619559);
    // cached: no new requests
    const n = spy.mock.calls.length;
    await d.chart('wy', '19723756');
    expect(spy.mock.calls.length).toBe(n);
  });

  it('QQ charts, playlist square and playlist detail', async () => {
    mockFetch([
      [/ToplistInfoServer.*GetAll/, { code: 0, t: { data: { group: [{ groupName: '巅峰榜', toplist: [{ topId: 26, title: '热歌榜', period: '2026-12-10' }] }] } } }],
      [/ToplistInfoServer.*GetDetail/, { code: 0, t: { data: { data: { title: '热歌榜' }, songInfoList: [TX_SONG] } } }],
      [/PlaylistSquare/, { code: 0, t: { data: { FeedRsp: { List: [{ Playlist: { basic: { tid: 8364642858, title: '热门BGM', play_cnt: 43_0000, song_cnt: 112, creator: { nick: '张大佛爷' }, cover: { default_url: 'http://c/1.jpg' } } } }] } } } }],
      [/uniform_get_Dissinfo/, { code: 0, req_1: { code: 0, data: { dirinfo: { title: '热门BGM', host_nick: '张大佛爷', picurl: 'http://c/1.jpg' }, songlist: [TX_SONG] } } }],
    ]);
    const d = new DiscoverService();
    expect((await d.charts('tx'))[0]).toMatchObject({ id: '26', name: '热歌榜', group: '巅峰榜', updated: '2026-12-10' });
    const chart = await d.chart('tx', '26');
    expect(chart.tracks[0]).toMatchObject({ platform: 'tx', id: '0039MnYb0qxYhV', title: '晴天', artist: '周杰伦', album: '叶惠美' });
    const square = await d.playlists('tx', 'recommend', 1);
    expect(square.list[0]).toMatchObject({ id: '8364642858', name: '热门BGM', trackCount: 112, author: '张大佛爷', picUrl: 'https://c/1.jpg' });
    const pl = await d.playlist('tx', '8364642858');
    expect(pl).toMatchObject({ name: '热门BGM', author: '张大佛爷' });
    expect((pl.tracks[0].rawMeta as Record<string, unknown>).strMediaMid).toBe('002T5g0e3nKgJx');
  });

  it('failures are not cached', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('x', { status: 503 }));
    const d = new DiscoverService();
    await expect(d.charts('wy')).rejects.toThrow('HTTP 503');
    spy.mockResolvedValueOnce(new Response(JSON.stringify({ code: 200, list: [] }), { status: 200 }));
    await expect(d.charts('wy')).resolves.toEqual([]);
  });
});
