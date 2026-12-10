# XiaoAgent 实施进度与路线图

> 本文件仅记录公开的架构进展与后续规划，不含任何个人内网地址、设备序列号或凭据。

## 已完成（一期：音乐自由播放核心闭环）

- **协议单一事实源**（`packages/protocol`）：JSON Schema → TS / Rust 双向生成与 CI 校验（`proto: 1`）。
- **音箱端极简 Rust Agent**（`packages/speaker-agent`，ARMv7 musl 静态二进制 ~835 KB，常驻 ~1.2 MB RSS）：
  - `ubus listen` + `inotify` 事件驱动，零 10ms 轮询、零 syslog 风暴；
  - 仅白名单 argv 执行 `ubus`（无 `sh -c`），URL 校验、本地超时/断线自动恢复 `mute_guard`；
  - `hello` 上报 `sn / model / rom / bootId / status` 快照，支持断线重连状态对账。
- **服务端与双音源隔离**（`packages/server`，Node 26 LTS + Fastify + `ws` + SQLite）：
  - 强制管理员鉴权（首次随机密码 + 强制改密）、设备独立 Token + SN 绑定、出站 SSRF 防护；
  - 每个音源独立 `--permission` 子进程（禁直连网络、IPC `RequestBridge`、`redirect: 'manual'`）；
  - 支持 **洛雪自定义源（`.js`）** + 5 平台内置元数据搜索（`kw/tx/wy/kg/mg`）与 **any-listen `.alix` 扩展**（TOFU 公钥固定）；
  - 跨平台热度共识选歌、四级自动故障切换、单源/全量检测（含 `Range: bytes=0-0` 音频直链可达探测）、5 分钟熔断 + 2 QPS 限流 + 跨音箱并发合并；
  - HTTP `206 Range` 音频流代理（直通 + Range 一致性校验 + 完整缓存/ffmpeg 兜底）。
- **语音路由与状态机**：
  - 支持流式半句预静音（`播放...` 前缀秒拦截）、宽松模式黑名单、播歌手（含 `的歌曲`）、控制口令活跃态门控；
  - 纯函数 `reducePlayer`、`1 -> 1` 切歌 `getStatus()` 主动起播确认、`streamReadToEnd` 已播时长校验、5 秒 WS 实时进度同步。
- **Web 管理端**（`packages/web`，Vue 3 + Vite + Tailwind）：
  - 音箱控制台（实时进度条拖动、悬停诊断浮层、独立队列与播放模式）、搜索页（官方品牌色平台标签、筛选胶囊、专辑封面、双击直播）、音源管理、歌单/历史、设备与自定义语音规则、系统设置。
- **CI / CD**：GitHub Actions 自动跑 Node 26 + Rust 测试、推送 `ghcr.io/yangwudong/xiaoagent:latest`（`linux/amd64`）、交叉编译 `aarch64` Rust Agent（ADR-005：32 位构建会经内核日志磨损闪存，已弃用）；`main` 分支保护已开启。

## 后续 TODO 与演进规划

### 短期优化（一期收尾）
- [x] **Rust Agent 上报真实局域网 IP**：`hello.localIp`（`wlan0` IPv4），诊断浮层优先展示（ADR-005）。
- [x] **Agent 闪存零写入 + 日志上收服务端 + 长连接双向保活 + inotify 自愈**（ADR-005，Agent v0.2.0）。
- [x] **音箱端多音箱实机接入**：完成所有目标 LX06 设备的纯净 SSH 固件刷写与 Agent 部署。
- [x] **Rust Agent 细节打磨**：改用 `AsyncFd::register_with_interest` 消除 `tokio` 弃用警告。
- [ ] **固件 syslog 降噪（下次重打纯净固件时一并处理）**：原厂 `miio_helper` 每隔几秒轮询 `player_get_play_status` / `player_get_context` / `nightmode status`，每次都写一条 syslog，经 `easy_logcut` 压缩落到 `/data/log`，约 0.5–1 MB/天的闪存写入（原厂行为，与 Agent 无关）。方案：在纯净固件 `/etc/syslog-ng.conf` 中加 filter，丢弃 `miio_helper` 的 `pipe (ubus ...) exited` 类消息（也可评估把 `easy_logcut` 的 `/data/log` 归档改为只留 tmpfs）。
- [~] **长时间暂停释放音箱播放器**：评估后放弃（2026-12-09，见 ADR-004 §4.5）。实测收益仅约 1.5 MB，且固件会忽略暂停态下的 `stop`/`player_reset`，唯一可行的做法（推静音片段替换）复杂度过高。

- [x] **零接触配对 + wss 证书钉扎**（ADR-006，Agent v0.3.0）：扫描局域网 → 音箱播报 6 位配对码 → CPace PAKE → 加密下发 Token / 证书指纹，Token 不经过用户；Agent ↔ NAS 改为 TLS 1.3 + 指纹钉扎。
- [x] **两台 LX06 改走 wss**（2026-12-09）：客厅、次卧都已用 Agent v0.3 重新配对；配对码播报改为全中文并念两遍（v0.3.1，原来的「XiaoAgent」会被 TTS 读歪）。
- [x] **设备改名**：设备卡片点名字即可修改；配对向导先填名字再输配对码；不填时默认「小爱音箱 <SN 尾号>」。
- [ ] **点歌黑名单可在网页编辑**：宽松模式黑名单（新闻/相声/评书…）目前只能用代码里的默认值。等二期有声内容接管相声、评书时一起评估。
- [ ] **预装 Agent 的纯净固件**：把 Agent v0.3 与 `/data/init.sh` 守护打进纯净固件，刷完即进入配对模式（与「固件 syslog 降噪」一起做）。

### 二期：本地曲库 + 有声书 / 评书 / 播客 + 全屋播报
- [x] **M1 本地媒体库扫描与索引**（ADR-009）：只读挂载 `/volume1/music` 与 `/volume1/Audio/audio`（NAS2 CIFS），按内容识别音频（跳过 HTML/0 字节/exe 等），指纹增量扫描，FTS5 trigram 中文检索，根目录离线时保留索引；网页「设置 → 本地媒体库」。
- [x] **M2 本地音乐作为音源**：`local` 平台接入点歌，「本地优先」，按「歌手 + 歌名」去重。
- [x] **M3 有声专辑模型**（ADR-010）：集号排序、连载/合集、分类、进度（默认全家共享，可切换为每台音箱各自记录）。
- [x] **M4 有声语音口令**：继续听 / 下一集 / 第 N 集 / 定时关闭；相声评书先查本地，查不到再放行给小爱。
- [x] **M5 播客 RSS（Apple 搜索 + RSS 订阅；小宇宙先找替代 RSS，再退回 Apple 目录）**
- [x] **小宇宙账号（ADR-011，可选）**：扫码登录（短信接口要过滑块验证码，已放弃），凭证加密入库；小宇宙节目拉取完整单集，导入「我的小宇宙订阅」，已有订阅登录后自动升级。
- [x] **合并播客搜索**：Apple + 小宇宙一次搜索，同一节目合并显示，订阅时自动选最佳来源。
- [x] **网页端播放**：「播放到 → 本机（浏览器）」，常驻播放条，倍速 / 定时 / 锁屏控制，进度和音箱共享。
- [x] **Mac App**（ADR-012）：SwiftUI + AVPlayer 原生播放（媒体键 / 控制中心 / AirPods / AirPlay / 倍速 / 定时），嵌入现有网页，菜单栏常驻、关窗后隐藏 Dock；应用令牌登录；ad-hoc 签名，`scripts/build-mac-app.sh --install`。
- [x] **本机播放页**：第一个 tab，大封面 + 选集 / 队列 + 继续听（频谱试过后撤回：播客要等整集分析完才出数据）；浏览器和 Mac App（镜像原生播放器）共用。
- [x] **发现**（ADR-013）：网易云 / QQ 排行榜 + 歌单广场，整单播放到本机或音箱、收藏为我的歌单。
- [x] **本机播放：歌词 + 收藏**（ADR-014）：本地 LRC / 网易云 / QQ 歌词滚动（带翻译），一键收藏到「我喜欢的音乐」。
- [ ] **有声收尾**：跳过片头片尾（按专辑设置秒数）；手动导入 OPML；WebDAV 有声目录（按需）。
- [ ] **全屋通知 / 语音播报 Webhook**：提供鉴权 Webhook（供监控/智能家居调用），支持指定音箱或全屋 TTS 播报（播报后自动恢复原音乐）。

### 三期：豆包式 AI 多轮语音互动
- [x] **单轮 AI 对话「花卷」**（ADR-007）：「小爱同学，请…」前缀路由到 OpenAI 兼容网关，流式按句 TTS 播报，5 分钟短期上下文，Tavily 联网搜索，主备模型自动切换；放歌时自动暂停，答完从原位置续播。
- [x] **AI 按句播报不再被截断**：固件在句与句之间恢复暂停歌曲时会发出一个假的 `play_status 0`，现在要等到最短朗读时长 + `get_status` 确认才发下一句；花卷开口后不再 `stop` 小爱的后续片段。
- [x] **AI 设置在网页端管理**（ADR-008）：Base URL / Key / 主备模型 / 触发前缀 / 角色名（默认「花卷」）；Key 用 `data/secret.key` 做 AES-256-GCM 加密后入库，只写不读（只显示首尾 4 位），改 Key 或 Base URL 需要管理员密码，日志脱敏；`.env` 已整个删除。
- [x] 复用现有 `instruction.log` 获取小米云 ASR 原文（音箱零额外 CPU/内存负担，兼容 128MB LX06）；
- [~] 自定义唤醒词（「花卷花卷」）：暂缓。原厂唤醒模型内嵌在 `libxaudio_engine.so`，不可替换；自建唤醒需要共享麦克风，会破坏原厂回声消除（补丁固件的教训）。
- [ ] 支持特定前缀触发或进入连续对话态：调用 OpenAI 兼容 / 豆包大模型（带上下文记忆与联网搜索）→ 流式切句 TTS 推送 → 播完通过 `pnshelper` 静默续唤醒继续倾听，说「退下 / 好了」退出。
- [ ] 日常听歌小功能：「这首歌叫什么」、单曲拉黑名单（随机播放自动跳过）。
