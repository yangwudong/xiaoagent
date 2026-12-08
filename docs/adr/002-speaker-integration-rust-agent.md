# ADR-002：音箱端接入方案与自研极简 Rust Agent 协议

- **状态**：Proposed（v2，已按评审修订，待确认）
- **日期**：2026-12-07

## 背景（Context）

两台目标音箱为已刷机的小爱音箱 Pro（LX06，128MB 与 256MB 版本）。在 128MB 实机（Linux 4.9.61 aarch64 内核 + 32 位 armhf 用户态，ROM `1.94.13`，可用内存 ~41MB，`/data` 剩余 8.8MB）上对 `open-xiaoai` 现有实现与系统底层能力做了全面实测，发现以下事实。

### 现有 `open-xiaoai/client` 的实测问题
1. **CPU 与日志风暴**：连上服务端后，`PlayingMonitor` 每 10ms 执行一次 `mphelper mute_stat`（shell 脚本内部调用 `ubus` + `jshn`）。实测 5 秒触发 **726 次进程 fork**，整机 4 核 CPU 从空闲 ~20% 升至 **~47%**，并持续向 `/var/log/messages` 写入查询日志（每 ~3.5 小时轮转一包）。`instruction.log` 的 `FileMonitor` 同样是 10ms 轮询。
2. **播放控制不完整**：`open-xiaoai` 使用 `player_play_url {"type":1}`，`mediaplayer` 将其归为 TTS/闹钟通道（`cur_track_type: 1`），导致暂停变成 `cancel_tts` 停播、无法恢复、不支持进度跳转（返回 `code: 125`）。
3. **打断过于暴力**：仅支持 `/etc/init.d/mico_aivs_lab restart`，每次重启有 1~2 秒服务空窗且断开云端连接。
4. **服务端与协议限制**：示例服务端（Neon）同一时间只允许单设备连接；WebSocket 握手里不含设备标识；无鉴权但暴露任意 `run_shell`（等同局域网免密 root）；命令以字符串模板拼接（`COMMAND.replace("%s", text)`），存在注入；`/data/init.sh` 启动前强依赖 `ping baidu.com`。
5. **功能冗余**：自带麦克风录音、PCM 流播放、kws 监听，听歌场景完全用不到。
6. **SSH 默认口令公开**：补丁固件的 root 口令在上游文档中公开（可在自制固件时修改），且 dropbear 对局域网开放。不处理这一点，「禁用 `run_shell`」带来的安全收益有限。

### 次卧 LX06 实测验证的底层能力
1. **事件推送免轮询**：`ubus listen` 原生实时推送 `{ "play_status_broadcast_event": {"status": 0|1|2} }`，零轮询、零 fork、零日志污染。**注意：事件只有 `status`，不含曲目标识与触发来源**，归因需另行设计（见 §2.3 与 ADR-004 §4）。
2. **完整音乐播放接口**：`ubus call mediaplayer player_play_music`（`audio_type: "MUSIC"`）支持：
   - 真正的暂停/恢复（`status: 1 → 2 → 1`）；
   - `player_set_positon` 毫秒级进度跳转（触发 HTTP `Range` 请求）；
   - `audio_items` 原生队列自动切歌与 `player_set_loop` 循环模式；
   - `player_set_volume` / `get_media_volume` 音量控制。
3. **原生解码格式**：底层为 `libvlc + libffmpeg`，实测 **MP3、M4A、16-bit/44.1kHz FLAC 均能直接解码出声**（已人耳确认）；24bit / 高采样率 FLAC **未验证**。`libvlc` 强依赖 HTTP `Range`（206）响应。
4. **日志截断特性**：`/tmp/mico_aivs_lab/instruction.log` 每次新对话会被重写截断。

### 候选方案对比

| 方案 | 结论 | 原因 |
|---|---|---|
| 小米云 MiNA 轮询 | 否决 | 1~2s 延迟、抢话明显、需维护账号登录/风控、纯计时切歌不准 |
| 直接复用 `open-xiaoai/client` | 否决 | 10ms 轮询吃满一个核并狂刷日志，无鉴权且暴露 `run_shell` |
| NAS 免装 SSH 长连 | 备选但非首选 | 依赖 dropbear 长期稳定、断连易留孤儿进程、截断日志追踪较脆弱 |
| **自研极简 Rust Agent** | **采纳** | 静态单二进制、纯事件驱动零轮询、白名单结构化指令、两台通用 |

## 决策（Decision）

### 1. 音箱端 Agent 设计（`packages/speaker-agent`）

#### 1.1 构建与目标平台
- > **2026-12-08 修订（ADR-005）**：实测 armv7 musl 构建会因 `clock_gettime64`/`statx` 不被 4.9 内核支持而刷爆 syslog 并间接写闪存，**目标三元组改为 `aarch64-unknown-linux-musl`**；日志改为经 WebSocket 上收服务端，以下原文仅作历史记录。
- **目标三元组待 P0 确认**：内核为 aarch64，但用户态很可能是 32 位 armhf（`open-xiaoai` 的 runtime 文档显示同系列 OH2P 为 aarch64 内核 + armhf glibc 2.25，其 client 以 `armv7-unknown-linux-gnueabihf` 构建）。
  - 首选 `armv7-unknown-linux-musleabihf` 静态链接：与用户态一致，且 32 位二进制 RSS 更小；
  - 若 `file /bin/busybox` 显示用户态为 64 位，再改用 `aarch64-unknown-linux-musl`；
  - 静态 musl 不依赖设备 glibc，两种都应能运行，P0 实测后定型。
- 构建：`cargo-zigbuild`（macOS 本机即可交叉编译）或 Docker 封装；release profile 开 `opt-level="z"`、`lto`、`strip`、`panic="abort"`。
- 依赖从简：tokio（`current_thread`）+ 轻量 WS 客户端 + serde_json；**不引入 TLS**（局域网 `ws://`）。
- 目标体积 < 2MB；RSS < 4MB（含常驻 `ubus listen` 子进程），P0 实测记录。

#### 1.2 安装与进程守护
- 安装路径 `/data/xiaomusic-listen/`：`agent` 二进制 + `config.json`（`server_url`、设备 token；权限 `0600`）。
- 由 `/data/init.sh` 以 **supervise 循环** 拉起：`while true; do agent; sleep 3; done`。只要 Agent 崩溃或在 128MB 机型上被 OOM 杀死，都会自动重启；如 procd 可用，优先使用 procd 的 respawn。
- 去掉 `ping baidu.com` 阻塞，改为等待 `wlan0` 拿到 IPv4 地址（最长等待 60s，之后照常启动并在内部重试连接）。
- **日志**：只写 stderr 并重定向到 `/tmp/xiaomusic-listen.log`（≤256KB 环形截断）；**禁止写 `/data`**（仅剩 8.8MB 且为闪存）。
- **一键部署脚本**（`scripts/deploy-agent.sh`，NAS 或开发机执行）：
  1. 停止并删除旧的 `open-xiaoai/client` 及其在 `init.sh` 中的启动项，否则它的 10ms 轮询仍会继续运行；
  2. 上传二进制与配置，写入新的 `init.sh` 片段（幂等）；
  3. **SSH 加固**：写入公钥到 dropbear 的 `authorized_keys`，确认密钥登录可用后禁用口令登录；如固件不支持，则至少把 root 口令改成随机强口令。具体路径与持久化方式在 P0 确认（`/etc` 可能位于只读 squashfs）；
  4. 启动后校验 `hello` 已到达服务端。

#### 1.3 核心模块（仅保留听歌必需能力，移除录音/PCM/kws）
1. **WS 客户端**：主动连接 `server_url`，请求头 `Authorization: Bearer <设备 token>` 鉴权；指数退避重连（1s → 上限 10s，加 ±20% 抖动）；每 15s Ping/Pong 保活，45s 无 Pong 判定断线。
2. **设备身份上报**：启动时执行一次 `micocfg_sn` / `micocfg_model` / ROM 版本读取并缓存；每次连接后立即发送 `hello`（见 §2）。服务端以 `sn` 作为设备唯一标识。
3. **播放状态监听**：托管一个常驻 `ubus listen` 子进程，逐行解析 `play_status_broadcast_event`。
   - 每收到一次状态变化，**立即补一次 `get_status`**（事件驱动，非轮询），把 `audio_id`/`position`/`duration` 等字段随事件一并上报，供服务端归因（字段名以 P0 实测为准）；
   - 同一状态 100ms 内的重复事件合并；
   - 子进程异常退出时自动重启，并在重启后补发一次当前状态快照。
4. **指令日志监听**（`/tmp/mico_aivs_lab/instruction.log`）：
   - inotify 监控**父目录**（覆盖文件被替换或重建的情况），文件有变化时**整文件重读**（文件很小，每次对话都会被重写）；
   - 按每行 `header.id` 去重：维护最近 256 个已发送 id 的 LRU，只发送新行。这样可以避免「截断后很快又写入、超过旧偏移量」导致的漏读（`open-xiaoai` 用 `current_size < position` 判断截断，存在这个漏洞）；
   - 辅以 500ms 低频补偿检查（只 stat，不 fork）；
   - **不做语义过滤**：只校验是合法 JSON，其余原样转发，由服务端解析。小米协议字段变化时只需改服务端，不必重新部署 Agent；
   - 每行附带 Agent 本地单调时间戳 `t`。
5. **结构化指令执行器（无任意 shell）**：
   - **不经过 `sh -c`**：一律使用 `Command::new("ubus").args(["call", <obj>, <method>, <json>])` 直接以 argv 执行；`<json>` 由 serde_json 序列化生成，绝不做字符串拼接；
   - 对每个参数做类型与范围校验：`url` 必须以 `PUBLIC_BASE_URL` 为前缀，且不含控制字符；`text` 不超过 200 字；`volume` 在 0..100；`position_ms` ≥ 0；
   - 每条命令设超时（默认 3s），超时则 kill 并返回错误；
   - 白名单：

     | `cmd` | 实际调用 | 备注 |
     |---|---|---|
     | `play_music` | `mediaplayer player_play_music` | `audio_type: "MUSIC"`，参数见 §2 |
     | `play_op` | `mediaplayer player_play_operation` | 仅 `play` / `pause` / `stop`（单曲推送方案下不需要 `next`/`prev`，见 ADR-004） |
     | `set_loop` | `mediaplayer player_set_loop` | 枚举值以 P0 实测为准 |
     | `seek` | `mediaplayer player_set_positon` | 方法名拼写沿用固件原样 |
     | `set_volume` / `get_volume` | `mediaplayer player_set_volume` / `get_media_volume` | |
     | `get_status` | `mediaplayer player_get_play_status` | 方法名以 P0 实测为准 |
     | `tts` | `mibrain text_to_speech` | 用于服务端主动播报，如「没找到这首歌」 |
     | `mute_guard` | 设音量 / 恢复音量 | 打断用的「静音窗口」（ADR-004 §3）；**Agent 本地计时**，超时（默认 8s）或断线时自动恢复原音量 |
     | `restart_aivs` | `/etc/init.d/mico_aivs_lab restart` | 兜底打断手段；默认关闭，由**设备端配置**开关控制，服务端无法远程打开 |

### 2. WebSocket JSON 协议（文本帧）

- **唯一事实源**：`packages/protocol/schema/*.json`（JSON Schema），由它生成 TS 类型（服务端）和 Rust 类型（Agent），生成物入库，CI 校验与 Schema 一致。
- **版本**：`hello.proto` 为整数协议主版本号，服务端不支持该版本时回 `error` 并关闭连接；新增字段一律向后兼容（双方都忽略未知字段）。

#### 2.1 消息定义

```jsonc
// Agent -> Server：握手（连上立即发送）
{ "type": "hello", "proto": 1, "sn": "12345/DEMO00001", "model": "LX06",
  "rom": "1.94.13", "agentVersion": "0.1.0", "bootId": "<每次进程启动随机>",
  "t": 123456,                                   // Agent 单调时钟（ms）
  "status": { "status": 1, "audioId": "...", "positionMs": 12000, "durationMs": 240000, "volume": 40 } }

// Server -> Agent：握手确认
{ "type": "welcome", "proto": 1, "serverTime": 1765100000000 }

// Agent -> Server：实时事件（seq 为本连接内单调递增序号，便于发现丢失与乱序）
{ "type": "event", "seq": 17, "t": 123789, "event": "play_status",
  "data": { "status": 0, "audioId": "...", "positionMs": 239500, "durationMs": 240000 } }
{ "type": "event", "seq": 18, "t": 124001, "event": "instruction", "data": { "raw": "{...原始 JSON 行...}" } }
{ "type": "event", "seq": 19, "t": 124050, "event": "mute_guard_expired", "data": { "restoredVolume": 40 } }

// Server -> Agent：结构化 RPC 请求
{ "type": "req", "id": "uuid", "cmd": "play_music",
  "params": { "audioId": "xl-<epoch>-<n>", "url": "http://192.168.1.100:3000/s/<token>",
              "playBehavior": "REPLACE_ALL" } }

// Agent -> Server：RPC 响应（error 为 { code, message } 或 null）
{ "type": "res", "id": "uuid", "ok": true, "data": { "code": 0 }, "error": null }
```

#### 2.2 约定
- `audioId` 由服务端生成并编码 epoch（见 ADR-004 §4），在 `play_music` 时传给 `mediaplayer`；如果 `get_status` 能回读这个字段，事件就可以精确归因。
- `playBehavior` 默认 `REPLACE_ALL`；`ENQUEUE` 是否可用在 P0 验证（ADR-004 §4）。
- 服务端对每个 `req` 设 5s 超时；断线时所有未完成的请求立即以失败结束，**不在重连后重放**（播放命令具有时效性）。

#### 2.3 重连与状态对账
- 断线期间的事件会丢失（例如断线时一首歌刚好播完）。Agent 不做离线事件缓存，由服务端负责对账：
  - 收到 `hello` 后，服务端用其中的 `status` 快照，与 `SpeakerSession` 的预期状态比对；
  - 预期正在播放、快照却为 idle：若 `audioId` 一致且 `positionMs` 接近 `durationMs`，按自然播完处理，推进队列；否则按中断处理，转入 `paused` 并在 Web UI 提示（不自动续播，避免半夜突然响起）；
  - 快照显示的曲目不是我们推送的（被原生播放占用）：放弃控制态。
- `bootId` 变化说明 Agent 重启过，`seq` 从 0 重新计数。

#### 2.4 设备标识
- `sn` 中含 `/`（如 `12345/DEMO00001`），**不直接用于 URL 路径**：服务端为每台设备分配内部 `deviceId`（短随机 ID），REST 路由使用 `/api/devices/:deviceId`，`sn` 仅作为绑定与展示用的属性。

### 3. 服务端 `DeviceAdapter` 抽象

服务端业务层只面向 `DeviceAdapter` 接口：

```ts
interface DeviceAdapter {
  playTrack(item: { audioId: string; url: string }, behavior: 'REPLACE_ALL' | 'ENQUEUE'): Promise<void>;
  pause(): Promise<void>; resume(): Promise<void>; stop(): Promise<void>;
  seek(positionMs: number): Promise<void>;
  setVolume(v: number): Promise<void>; getStatus(): Promise<DeviceStatus>;
  tts(text: string): Promise<void>;
  muteGuard(on: boolean, maxMs?: number): Promise<void>;
  interrupt(level: 'stop' | 'restart'): Promise<void>;
  onInstruction(cb: (raw: unknown, t: number) => void): void;
  onPlayStatus(cb: (s: DeviceStatus, t: number) => void): void;
  onConnection(cb: (state: 'online' | 'offline', snapshot?: DeviceStatus) => void): void;
}
```

当前实现 `AgentWsAdapter`；后续如需兼容未刷机音箱，可新增 `MinaCloudAdapter`（能力降级：无 `muteGuard`、状态需轮询），播放与音源模块不受影响。

## 影响与权衡（Consequences）

- **正面**：
  - 音箱空闲 CPU 占用回到基线（省掉约 25% 的整机 CPU 和高频 syslog 写入），128MB 机型长期运行更稳。
  - 真正拥有暂停/恢复/拖进度和实时播放状态事件，消除纯计时切歌的漂移和「暂停关不掉」的顽疾。
  - 安全面收敛的前提是以下三点**同时满足**：不经 shell 的 argv 执行 + 设备 token + SSH 加固；只做到其中一部分并不构成收敛。
  - Agent 不做语义过滤，协议字段由 Schema 管理，降低重新部署 Agent 的频率。
- **代价**：
  - 需维护一个 Rust 守护进程（预估 800~1200 行，包含重连、子进程管理、inotify、去重、静音守卫和测试）和一份交叉编译脚本。
  - 需通过 SSH 一键脚本部署到两台 LX06；SSH 加固脚本必须先验证密钥登录可用再禁用口令，否则可能把自己锁在外面（最坏情况需要重新刷机）。
- **P0 阶段需实机验证项**：
  1. 用户态位数（`file /bin/busybox`），确定目标三元组；实测体积与 RSS。
  2. `player_set_loop` 各枚举值的实际含义，确保单曲播完能准确触发 `status: 0` 而非自动循环。
  3. `get_status` 的方法名与返回字段：是否包含 `audio_id`、`position`、`duration`，以及我们传入的 `audioId` 能否回读。
  4. `player_play_music` 的 `ENQUEUE` 行为是否可用。
  5. dropbear 公钥登录与禁用口令的持久化路径。
  6. 256MB 那台 LX06 的 ROM 版本与 `ubus` 接口是否与次卧一致。
  7. 真人唤醒语音场景下的打断竞态（详见 ADR-004）。

## 修订记录

- v2（2026-12-07）：目标三元组改为 P0 确认（首选 armv7 musl）；补充进程守护、日志位置与旧 client 清理；指令执行改为不经 shell 的 argv + 参数校验；删除 `next`/`prev`，新增 `get_volume`、`mute_guard`；instruction.log 改为整文件重读 + `header.id` 去重，且不做语义过滤；协议增加 `proto`/`seq`/`t`/`bootId`/状态快照、JSON Schema 作为唯一事实源与重连对账；`sn` 不直接进 URL；增加 SSH 加固；Rust 代码量预估上调。
