# ADR-003：双音源运行时、搜索解析与音频流代理设计

- **状态**：Proposed（v2，已按评审修订，待确认）
- **日期**：2026-12-07

## 背景（Context）

核心原则是「软件本身不内置任何音频播放源，用户自行搜索并导入音源」，同时需要兼容两套主流生态：
1. **洛雪自定义源（LX Music custom source）**：生态最广、可用脚本最多（如社区整理的各类单文件 `.js` 脚本）。
2. **any-listen 扩展（`.alix`）**：新一代架构，扩展通过 manifest 声明能力并自行提供搜索与取链。

两套生态的关键差异（洛雪一侧依据 `lx-music-desktop` 源码；any-listen 一侧依据其公开的扩展契约，即 manifest 字段与 API 名称/签名）：

| 维度 | 洛雪自定义源 | any-listen 扩展 |
|---|---|---|
| 导入形态 | 单个 `.js` 文件（头部注释含 `@name/@version/@author/@description/@homepage`）或远程 URL | `.alix`（tar 包内含 `sig` + `ext.tgz`，解开后含 `manifest.json`） |
| 搜歌能力 | **不提供搜歌**！仅实现 `musicUrl`（及少量 `lyric/pic`），入参依赖平台专属 `musicInfo`（如 `songmid`/`hash`/`copyrightId`） | 扩展自行注册 `musicSearch`、`musicUrl` 等 `ResourceAction` |
| 运行时 API | `globalThis.lx`（`EVENT_NAMES`、`on('request')`、`send('inited')`、`request`、`utils.crypto/buffer/zlib`、`currentScriptInfo`、`version:'2.0.0'`、`env:'desktop'`） | `require('any-listen')`（`registerResourceAction`、`request`、`storage`、`configuration`、`utils` 等），受 `grant` 权限控制（`request` 仅在声明 `internet` grant 时提供） |
| 签名 | 无 | `sig` 文件内**同时包含签名与公钥**，只能证明包未被篡改，**不能证明发布者身份**（本质上都是自签名） |
| 许可证约束 | `lx-music-desktop` 为 Apache-2.0 + 附加协议（允许合规移植搜索 SDK） | AGPL v3.0 + 禁商用（**不得复制源码**，只能独立实现兼容宿主，见 ADR-001 §5） |

此外，在 LX06 实测中确认：
- `320k` MP3 音质已足够（用户确认听不出明显差别）；LX06 也已验证可直接播放 M4A 与 16bit/44.1kHz FLAC，**24bit / 高采样率 FLAC 未验证**。
- `libvlc` 播放强依赖 HTTP `Range`（`206 Partial Content`）。

## 决策（Decision）

### 1. 统一音源抽象与隔离运行

内部统一接口：

```ts
type Quality = '128k' | '320k' | 'flac' | 'flac24bit';

interface TrackCandidate {
  id: string;
  platform: 'kw' | 'tx' | 'wy' | 'kg' | 'mg' | string;
  title: string;
  artist: string;
  album?: string;
  durationSec?: number;
  qualities: Quality[];
  rawMeta: Record<string, unknown>;   // 保留平台字段供取链脚本使用（洛雪为 toOldMusicInfo 结构）
}

interface ResolvedStream {
  url: string;
  quality: Quality;
  headers?: Record<string, string>;
  expiresAt?: number;
  sourceId: string;                   // 产出该链接的脚本/扩展
}
```

**隔离模型**（信任模型见 ADR-001 §3：这是防误伤的「安全带」，不是安全边界）：

- **每个导入的脚本/扩展运行在一个独立子进程中**（`child_process.fork`），通过 IPC 与主进程通信。启动参数：
  - `--permission --allow-fs-read=<宿主引导脚本>`：禁止 fs 读写（脚本源码通过 IPC 传入）、子进程、Worker、原生扩展、WASI、FFI、Inspector；
  - **不加 `--allow-net`**：Node 26 下这会禁止一切直连网络（实测 `fetch` 返回 `ERR_ACCESS_DENIED`），所有网络请求只能经主进程的 `request` 桥接；
  - `--max-old-space-size=64`；`env: {}`（不继承环境变量与任何凭据）。
- 子进程内用 `node:vm` 创建上下文执行脚本，**只注入 `lx` 或 `any-listen` API 及必要的全局对象**，不暴露 `require`、`process`、`Buffer` 以外的宿主对象。
  - vm 只用于构造干净的全局环境，**不承担安全职责**：宿主函数的 `constructor` 可拿到宿主 `Function`，已实测能取回 `process`。
- **`codeGeneration` 保持默认（允许 `eval`/`Function`）**：
  - 大量混淆过的洛雪脚本依赖 `Function('return this')()`；
  - 关闭它只限制 vm 上下文自身，挡不住上面说的逃逸，徒增兼容问题；
  - 因此不做单脚本开关。
- 主进程对子进程的监管：
  - 单次调用超时（见 §4 的延迟预算），超时则中止对应请求；
  - 子进程无响应 / 内存超限 / 崩溃时 kill 并按退避重启；连续 3 次初始化失败标记为「不健康」；
  - 支持按脚本热重载（重启子进程）、启停、健康探测（测试单曲取链）。
- 资源：每个子进程约 30~50MB RSS。N100 NAS 足够，但设置导入数量上限（默认 10，可调整）。

**主进程 `request` 桥接**（两种运行时共用）：
- 默认拒绝私网/回环/链路本地目标（防 SSRF），可在设置中放行；
- 单请求超时上限 15s、响应体上限 5MB；
- 每个脚本的并发上限为 4；
- 记录每个脚本的请求数与失败率，供熔断使用（§4）。

### 2. `lx-runtime` 与内置元数据搜索（P1）

#### 2.1 内置搜索模块（`builtin-search`）
- 只获取公开曲目元数据（歌名、歌手、时长、平台 ID、可用音质），**不含任何音频直链**。
- 参考 `lx-music-desktop`（Apache-2.0）移植 `kw / tx / wy / kg / mg` 的搜索适配器（保留版权头并标注修改，见 ADR-001 §5），输出与其 `toOldMusicInfo` 兼容的 `musicInfo` 结构（如 `songmid`、`hash`、`albumAudioId`、`strMediaMid`、`copyrightId`、`types`/`_types` 等），确保主流洛雪脚本开箱可用。
- 分批落地：首批 `kw`、`wy`、`tx`，随后补齐 `kg`、`mg`；每个平台独立开关，出故障可单独禁用，不拖慢全局搜索。
- 内置搜索运行在主进程中（属于自有代码，不需要隔离）。

#### 2.2 洛雪脚本运行器（`lx-runtime`）
- 支持导入多个洛雪脚本，用户可排序优先级、启停、按 URL 一键更新。
- 模拟 `globalThis.lx`：`EVENT_NAMES`、`on`、`send`、`request`、`utils.crypto/buffer/zlib`、`currentScriptInfo`、`version: '2.0.0'`、`env: 'desktop'`，以及脚本常用的全局对象 `setTimeout`/`clearTimeout`/`URL`/`atob`/`btoa`/`TextEncoder`/`TextDecoder`/`Buffer`。
- **必须对齐的行为细节**（依据 `lx-music-desktop/src/main/modules/userApi/renderer/preload.js`）：

  | 项 | 原版行为 | 本实现要求 |
  |---|---|---|
  | `request` 底层 | `needle`，**默认不跟随重定向** | 默认不跟随重定向；部分脚本会直接读取 3xx 响应的 `headers.location` |
  | `request` 参数 | `method`/`timeout`/`headers`/`body`/`form`/`formData`；`timeout` 上限 60s | 语义一致（`form` → urlencoded，`formData` → multipart）；对外仍按 §1 的上限截断 |
  | `request` 回调 | `callback(err, { statusCode, statusMessage, headers, bytes, raw, body }, body)`，`body` 会**尝试 JSON 解析**，失败则为字符串；`raw` 为 Buffer | 字段与解析规则一致；返回值是可调用的取消函数 |
  | `send('inited', info)` | 只能调用一次；按 `info.sources[platform]` 声明 `type: 'music'`、`actions`、`qualitys` | 记录每个平台声明的 `actions`/`qualitys`，供 §4 的音质选择使用 |
  | `send('updateAlert')` | 只能调用一次，日志截断到 1024 字 | 在 Web UI 显示「脚本有更新」提示 |
  | `musicUrl` 返回值 | 必须是 `^https?:` 字符串，长度 ≤ 2048，否则判定失败 | 同样校验 |
  | 请求入参 | `{ source, action, info: { type: <quality>, musicInfo } }` | 一致 |
  | 初始化错误 | 捕获 `error` / `unhandledrejection`，在初始化前出现即判定初始化失败 | 一致，初始化超时 10s |

- P1 验收：在本地运行期使用社区常见洛雪脚本（**不入库**）做兼容性回归，确保能稳定初始化并取链；行为细节由 mock 脚本单测覆盖（ADR-001 §6）。

### 3. `al-runtime`（any-listen `.alix` 宿主，P4）

- **独立实现、接口兼容**（见 ADR-001 §5 的约束：不复制、不改写、不逐行对照其源码）。
- 解包：`.alix`（tar）→ `sig` + `ext.tgz` → 解出 `manifest.json` 与代码；解包时防路径穿越、限制总大小与文件数。
- 校验 `manifest.json` 的 `id`/`version`/`main`/`contributes.resource`/`grant`。
- **签名策略：TOFU 公钥固定**（取代原先的「默认验签 + 允许未签名」开关）：
  - 有 `sig`：校验 `ext.tgz` 与签名一致（防篡改），并记录 `sig` 中的公钥；
  - **首次安装时固定该公钥**；后续更新的公钥必须与之一致，否则拒绝并提示「发布者变更」；
  - 无 `sig`：允许安装，但标记为「未签名」，且之后不能用带签名的包覆盖（反之亦然）；
  - Web UI 展示公钥指纹，供用户比对发布者公布的指纹。
- 在子进程 vm 中暴露 `require('any-listen')`，先实现听歌链路所需的最小子集：
  - `registerResourceAction`（`musicSearch`、`musicUrl`、`musicPic`、`musicLyric`）；
  - `request`（仅在声明 `internet` grant 时提供）；
  - `configuration`、`storage`（存于 SQLite，按扩展 ID 隔离，设大小上限）；
  - `utils`（crypto / zlib / iconv）、`logcat`。
- 未实现的 API 调用时抛出明确的「不支持」错误，并在扩展详情页列出。

### 4. 搜索、匹配打分与换源降级策略

#### 4.1 延迟预算（语音点歌）

| 阶段 | 预算 | 说明 |
|---|---|---|
| 并发搜索 | **≤ 1.5s** | 所有已启用的内置平台 + any-listen `musicSearch` 并发查询；高置信度结果（歌名+歌手精确匹配且时长合理）先到就提前返回；单源失败静默忽略 |
| 取链（首选候选） | **≤ 3s/次** | 语音链路的单次取链超时；Web 点播可放宽到 8s |
| 起播 | ≤ 1s | 推送 → libvlc 首个 Range 请求 → `status: 1` |
| **合计目标** | **点歌到出声 2~3.5s** | 搜索与（如启用）打断并行；不达标的环节在 Web 日志中标出 |

#### 4.2 智能打分排序
- 归一化歌名/歌手：去括号与标点、繁简转换、全角半角统一。
- 版本词过滤：除非用户明确说出「Live / 伴奏 / 翻唱 / DJ / 铃声 / 纯音乐」，否则对这类版本强降权。
- 时长合理性：剔除 <30s 的试听片段；多平台同名时，优先与中位时长相差 ±5s 以内的版本。

#### 4.3 解析时机与降级换源
- **当前曲目：推送前必须解析完成**。只把已拿到上游直链的 token 推给音箱，避免 libvlc 在等待懒解析时超时，被误判为「起播失败」。
- **下一首：预取**。当前曲目播放到 50% 时（或剩余 <60s 时）预解析下一首，并在过期前续期。
- **音质选择**：按脚本 `send('inited')` 时为该平台声明的 `qualitys`，与候选曲目自身支持的 `qualitys` 取交集，再按偏好顺序挑选：
  - 默认偏好：`320k → 128k`；
  - 可在 Web 设置中调整全局或单设备偏好（如 `flac → 320k → 128k`）；
  - `flac24bit` 默认不在偏好列表中，P0/P1 实测 LX06 能稳定播放后才可开启；
  - 不请求脚本未声明的音质。
- **换源顺序**：
  1. 同一平台的多个洛雪脚本，按用户设定的优先级依次尝试；
  2. 该平台全部失败后，换到候选列表中下一个跨平台匹配的曲目。
- **熔断与限流**（防止被社区源封禁）：
  - 单脚本近 5 分钟失败率 >50% 且样本 ≥5 次 → 熔断 5 分钟，之后半开试探；
  - 单脚本取链 QPS 上限默认 2；
  - 两台音箱的预取请求共用同一配额，相同 `(platform, trackId, quality)` 的并发请求合并为一次。

#### 4.4 URL 缓存
- SQLite 以 `(sourceId, platform, trackId, quality)` 缓存解析结果。TTL 取脚本返回的过期时间（若 URL 参数可解析），否则默认 15 分钟。
- 遇到上游 `403` / `404` / `410` 时，失效缓存并强制重取一次；重取的约束见 §5.2。

### 5. HTTP 音频流代理（`/s/:token`）

音箱不直接请求第三方 CDN，统一请求 NAS 提供的短地址 `${PUBLIC_BASE_URL}/s/:token`。
- **作用**：避开音箱 URL 长度限制、自动补齐防盗链 `Referer`/`User-Agent`、隐藏上游动态签名、统一监控播放起止与故障重试。
- **token**：≥128bit 随机，绑定 `(deviceId, 队列项, ResolvedStream)`，TTL 为曲目时长 + 30 分钟；同一 token 允许同一设备并发发起多个 Range 请求（libvlc 会这么做）。

#### 5.1 直通模式（首选）
- 首个请求时向上游发 `HEAD`，或带 `Range: bytes=0-` 的 `GET`，记录 `Content-Length`、`Content-Type`、`ETag`/`Last-Modified`，并确认上游支持 `206`。
- 之后把 `Range` 原样转发给上游，将 `206` + `Content-Range` + `Content-Length` 流式回传给音箱。
- 音箱断开连接时立即中止对应的上游请求。

#### 5.2 Range 一致性（关键约束）
- **一个 token 在其整个生命周期内只绑定一个上游资源**：
  - 播放中**不换源**，换源只发生在「起播失败」或「下一首」时，并且总是生成新 token；
  - 上游链接过期（403/410）时，只用**同一脚本、同一平台、同一音质**重新取链，并校验新资源的 `Content-Length`（以及可用的 `ETag`）与原记录一致；不一致则判定该 token 失效，返回 `502`，由状态机按「播放中断」处理（ADR-004 §4）。
- 原因：Range 请求按字节偏移寻址，上游资源一旦变化（不同码率、不同文件），后续请求就会读到错位的数据，导致花音或解码崩溃。

#### 5.3 完整缓存模式（兜底）
- **触发条件**：上游不支持 Range，或不返回 `Content-Length`，或需要转码。
- **处理方式**：先完整下载（需要时再转码）到磁盘缓存，完成后才对外提供标准的 `206 Range` 服务。
  - 不做「边下边播 + 伪造总长度」：转码输出的总长度无法预知；M4A 的 `moov` 在文件尾部时，libvlc 会先请求尾部字节。
- **代价**：起播延迟增加约 1~3s（N100 下载并转码一首 4 分钟的歌约 1~2s，主要受上游带宽影响）。预取下一首时同样提前完成缓存，因此只影响第一首。
- 缓存目录有容量上限，按 LRU 清理（ADR-001 §4）。

#### 5.4 格式与转码
- **零转码优先**：MP3 / M4A / FLAC（16bit/44.1k）直接字节透传。
- HLS（`.m3u8`，通常是 AAC）：优先 `ffmpeg -c copy` 转封装为 M4A（`+faststart`），不重新编码；只有封装失败时才转为 MP3。
- APE / Ogg / Opus 等：转码为 MP3（码率为 `min(源码率, 320k)`，避免虚高码率），或按偏好转为 FLAC。
- 24bit / 高采样率 FLAC：在 P1 实测 LX06 能稳定播放之前，统一用 `ffmpeg` 重采样为 16bit/44.1kHz FLAC。

## 影响与权衡（Consequences）

- **正面**：
  - 软件本身不内置任何音源，同时兼顾洛雪庞大的现成生态与 any-listen 的扩展架构。
  - 子进程 + Permission Model 让脚本无法直连网络、读写文件或起进程，网络出口由主进程集中管控（SSRF 防护、限流、熔断、审计）。
  - Range 一致性约束 + 推送前完成解析，消除「播到一半花音」与「起播超时误判」这两类难查的问题。
  - 直通代理下 N100 CPU 负载接近于零；需要兜底转码时才消耗 CPU。
- **代价与风险**：
  - 内置搜索依赖 5 大平台的公开搜索接口，上游变更时需要偶尔维护（按平台模块化 + 独立开关隔离影响）。
  - 隔离**不能防御恶意脚本**（Node 官方明确 Permission Model 不防恶意代码）。最终边界是容器（ADR-001 §3），Web UI 必须提示「仅导入信任的音源脚本」。
  - 每个脚本一个子进程，内存开销高于 worker_threads（约 30~50MB/个），因此设置数量上限。
  - 完整缓存模式会让首曲起播多 1~3s。
  - 「推送前必须解析完成」使首曲延迟包含取链时间，已计入 §4.1 预算。
- **已确认的评审项**：
  1. 洛雪脚本的动态代码执行：**默认允许**，不做单脚本开关；隔离依靠子进程 + Permission Model + 容器。
  2. 语音点歌匹配：**Top 1 立即播放**；后台把同歌手的热门曲目（去重、排除 Live/伴奏等版本，默认 10 首）追加到队列，不阻塞首曲。用户明确点了单曲时，这一行为可在设置中关闭。

## 修订记录

- v2（2026-12-07）：隔离从 worker_threads + vm 改为「每脚本一个子进程 + `--permission` + 主进程网络桥接」；`codeGeneration` 默认允许；补充洛雪 `request` 等行为细节对照表；`.alix` 签名改为 TOFU 公钥固定；新增延迟预算、熔断限流与请求合并；音质按脚本声明的 `qualitys` 选择，`flac24bit` 默认关闭；当前曲目推送前必须完成解析；新增 Range 一致性约束；兜底改为完整缓存后再服务；HLS 优先 `-c copy` 转封装；记录两个评审确认项的结论。
