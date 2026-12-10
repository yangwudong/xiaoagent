# ADR-013：「发现」——网易云 / QQ 音乐排行榜与歌单广场

- **状态**：Accepted
- **日期**：2026-12-10

## 背景（Context）
- 本机播放和音箱都缺一个「随便听听」的入口。洛雪和 AnyListen 都有排行榜、歌单广场、发现页。
- 这些列表不是音源脚本提供的：
  - 洛雪内置了各平台的 `musicSdk/*/leaderboard.js` 和 `songList.js`，直接调平台的公开接口拿元数据；
  - AnyListen 把它定义成扩展动作（`topSongs` / `songlist`），由扩展自己实现。
- 真正播放时，每首歌仍交给音源脚本解析地址，和搜歌的流程完全一样。
- 我们的五个平台搜索接口本来就是从洛雪移植来的（Apache-2.0，见 NOTICE）。

## 决策（Decision）
1. **范围**：只做**网易云（wy）和 QQ 音乐（tx）**，内容是**排行榜和歌单广场**。热搜、外链歌单导入、其他平台先不做，用一段时间再说。
2. **实现**：`packages/server/src/search/discover.ts`，接口参照洛雪的 `leaderboard` / `songList` 模块，但只用**不加密的 Web 接口**：
   - 网易云：`/api/toplist`；`/api/v6/playlist/detail`，只带了一部分曲目的榜单或歌单，用 `/api/v3/song/detail` 补齐，最多 500 首；`/api/playlist/hottags`、`/api/playlist/catalogue`；`/api/playlist/list`。榜单本身就是歌单。
   - QQ：`musicu.fcg`，参数以 GET `data=` 的形式传，用到 `ToplistInfoServer.GetAll` / `GetDetail`、`PlaylistAllCategoriesServer`、`PlayListCategoryServer`、`PlaylistSquare.GetRecommendWhole`、`srfDissInfo.aiDissInfo`。
3. **曲目格式**：歌曲映射复用搜索的 `mapWySong` / `mapTxSong`（从搜索适配器里抽出来的，行为没变），保证榜单和歌单里的歌和搜索结果格式完全一样，导入的洛雪音源能直接解析。
4. **缓存**：内存缓存。榜单列表 6 小时，分类 24 小时，歌单广场和详情 30 分钟。请求失败的结果不缓存。
5. **接口**：`/api/discover/:platform/{charts, charts/:id, tags, playlists?tag&page, playlists/:id}`，需要登录，平台和 id 都做了格式校验。
6. **界面**：新增「发现」tab，在搜歌后面。
   - 可以切换平台，可以在排行榜和歌单广场之间切换。
   - 详情页支持「全部播放到…」、单首播放或加入队列、「收藏为我的歌单」。收藏后的歌单可以在歌单页播放，也能用语音「播放歌单X」。
   - 「播放到」可以选本机或某台音箱，Mac App 里走原生播放器。

## 后果（Consequences）
- 本机和音箱多了现成的听歌入口，不用每首都去搜。
- 依赖两个平台的非公开 Web 接口，平台改了就可能失效。失效时只影响发现页，搜歌和播放不受影响。
- 一个榜单或歌单最多取 500 首，播放时按队列逐首解析地址，不会一次性把整单都解析掉。
