# ADR-001：系统整体架构与技术栈选型

- **状态**：Proposed（v2，已按评审修订，待确认）
- **日期**：2026-12-07

## 背景（Context）

项目目标是在家庭局域网内搭建一套自托管音乐服务，接管已刷机的小爱音箱，实现「语音口令拦截 → 从用户自行导入的音源搜歌解析 → 音箱流畅播放」，并提供 Web 管理界面和歌单能力。

核心约束与用户需求：
1. **零内置音源**：软件本身不提供、不分发任何在线音乐播放源，用户自行搜索并导入音源脚本/扩展（兼容洛雪自定义源与 any-listen 扩展）。
2. **目标硬件**：两台已刷补丁固件（`open-xiaoai` 补丁，固化 SSH、`/data/init.sh`）的小爱音箱 Pro（LX06，内核 aarch64，ROM `1.94.13`），一台 128MB 内存（剩余可用约 41MB），一台 256MB 内存。两台音箱**完全独立**，各听各的、各放各的，不做多房间同步。
3. **部署环境**：Synology x86_64 NAS（Intel N100），Docker 部署。
4. **体验目标**：响应快、不误打断非音乐对话、能真正暂停/恢复/切歌、音箱端低开销不折腾，避免 Songloft 需要「宿主 + miot 插件 + 社区洛雪插件」多层绕路的复杂度。

## 决策（Decision）

### 1. Monorepo 与技术栈

采用 `pnpm` workspace + Rust 混合仓库，服务端全部运行在**单个 Docker 容器**内（容器内为「主进程 + 每个音源一个受限子进程」，见 §3 与 ADR-003）：

| 模块 | 路径 | 技术栈 | 职责 |
|---|---|---|---|
| 服务端 | `packages/server` | Node.js 26 LTS + TypeScript + Fastify + `ws` | 音箱网关、语音路由、独立播放器状态机、音源宿主、Range 流代理、REST/WS API、鉴权 |
| Web 管理端 | `packages/web` | Vue 3 + Vite + TypeScript + Tailwind CSS | 设备状态、音源导入与测试、搜索点播、播放控制、歌单管理（构建为静态资源由 Fastify 托管） |
| 前后端共享 | `packages/shared` | TypeScript | 前后端共享的数据模型与 API 类型 |
| Agent 协议 | `packages/protocol` | JSON Schema（唯一事实源）→ 生成 TS / Rust 类型 | 服务端 ↔ 音箱 Agent 的 WS 协议定义，详见 ADR-002 |
| 音箱端 Agent | `packages/speaker-agent` | Rust（musl 静态编译，目标三元组见 ADR-002） | 极简常驻守护进程，详见 ADR-002 |

选型理由：
- **Node.js 26 LTS + TS**：
  - 音源生态（洛雪自定义源、any-listen 扩展）均为 JavaScript，`node:vm` 直接运行，无需嵌入式 JS 引擎胶水层；I/O 密集型场景（WS 长连、并发搜歌、HTTP Range 流代理）在 N100 上绰绰有余。
  - 版本选择：Node 22 已于 2025-10 进入 Maintenance、2027-04-30 EOL，不适合新项目；Node 26 于 2026-10-28 进入 Active LTS、2029-04-30 EOL。
  - Node 26 的 Permission Model 在开启 `--permission` 后**默认禁止网络**（`--allow-net` 自 v25 引入，Node 24 无法限制网络），这是音源子进程隔离方案（ADR-003 §1）的前提；已在本机 v26.14.0 实测：受限子进程的 `fetch`/`child_process`/`fs` 读写均返回 `ERR_ACCESS_DENIED`，`process.send` IPC 正常。
- **Fastify + `ws`**：低开销 HTTP/WS 框架，流式转发性能优于 Express/Koa。
- **SQLite（`better-sqlite3`）**：单文件持久化（设备配置、音源、歌单、收藏、播放历史、URL 缓存），零外部数据库依赖；v13 支持 Node ≥22，已在 Node 26 实测可用（如目标平台缺少预编译包，在多阶段 Docker 构建中编译）。`node:sqlite` 在 Node 26 为 Release Candidate（Stability 1.2），稳定后可替换以去掉原生依赖。
- **Vue 3**：已确认，不更换。

### 2. 分层架构

```
LX06 (次卧 128M) ──WS(设备 token)──┐
                                   ▼
LX06 (客厅 256M) ──WS(设备 token)──► device-gateway (DeviceAdapter 抽象 / 协议版本协商 / 重连对账)
                                          │
                                    voice-router (归一化 / 口令匹配 / 活跃态门控 / 打断策略)
                                          │
                                    player-manager (每台音箱独立 SpeakerSession，epoch 化状态机)
                                          │
                                    resolver (并发搜索 / 匹配打分 / 降级换源 / URL 缓存 / 熔断限流)
                                          │
                                    source-host (每个脚本/扩展一个 --permission 子进程，IPC 桥接)
                                      ├─ lx-runtime + builtin-search (kw/tx/wy/kg/mg)
                                      └─ al-runtime (any-listen .alix)
                                          │
音箱拉流 ◄──HTTP(206 Range)──── stream-proxy (/s/:token，固定上游 + 直通 / 完整缓存 + ffmpeg 兜底)
                                          │
Web UI (SPA) ◄──REST + WS (会话鉴权)── api + SQLite (设备 / 音源 / 歌单 / 历史)
```

### 3. 安全与信任模型

- **信任模型（明确写出）**：导入音源脚本/扩展 ≈ 在 NAS 上执行第三方代码。`node:vm` 不是安全边界（宿主函数的 `constructor` 即可拿到宿主 `Function`，已实测可取回 `process`）；Node Permission Model 官方定位为「安全带」，同样不防恶意代码。因此：
  - 隔离手段（子进程 + `--permission` + 不暴露 `require`/`process` + 网络经主进程桥接）用于**防误伤与抬高门槛**；
  - **真正的边界是容器**：非 root（`USER node`）、只读 rootfs、`tmpfs /tmp`、仅挂载数据卷、`cap_drop: [ALL]`、`no-new-privileges`、不挂 `docker.sock`；
  - 主进程以 `--disable-sigusr1` 启动，防止同用户子进程经 `process._debugProcess()` 强开主进程 Inspector；
  - Web UI 导入时明确提示「仅导入信任来源的音源」。
  - 待评估（P3）：source-host 以独立 uid 运行，使数据目录（含数据库与凭据）对其不可读。
- **Web 鉴权：强制开启，不可关闭**。存在「导入脚本」接口时，无鉴权等于局域网内任何设备可在 NAS 上执行代码。
  - 单管理员账户；首次启动若未通过 `ADMIN_PASSWORD` 环境变量设置，则生成随机初始密码打印到容器日志，首次登录强制修改。
  - 会话 Cookie：`HttpOnly` + `SameSite=Strict`；Web UI 的 WS 校验会话与 `Origin`。
  - 免会话的端点仅三类：`/s/:token`（≥128bit 随机、绑定设备与曲目、有限 TTL）、`/agent/ws`（设备 token）、`/healthz`。
- **设备鉴权**：每台音箱一个独立 token（Web UI「添加设备」时生成，库内仅存哈希），首次 `hello` 时与 `sn` 绑定，之后 `sn` 不一致即拒绝。局域网内 `ws://` 明文传输视为可接受风险。
- **出站请求防 SSRF**：音源脚本的网络请求经主进程桥接，默认拒绝私网/回环/链路本地地址（可在设置中按需放行）。

### 4. 部署

- 镜像基于 `node:26-bookworm-slim`，预装 `ffmpeg`（兜底转码）；仅构建 `linux/amd64`。
- 默认 **bridge 网络 + 端口映射**（如 `3000:3000`）即可：音箱是主动连 NAS 的 WS 客户端、并主动拉流，无需 `network_mode: host`（host 模式仍可选）。
- **必须配置 `PUBLIC_BASE_URL`**（如 `http://192.168.1.100:3000`），用于生成音箱拉流地址；未配置时启动报错，而不是猜测 IP。
- 数据卷 `/data`（SQLite、导入的音源、转码缓存）；缓存目录有容量上限（默认 2GB，LRU 清理）。

### 5. 合规与开源许可证边界

- 参考项目许可证：`xiaomusic`（MIT）、`open-xiaoai`（MIT + `agreement.md` 用户协议：仅限学术研究/个人测试）、`lx-music-desktop`（Apache-2.0 + README 附加「项目协议」，与 Apache-2.0 冲突时以附加协议为准：非商业、版权数据 24 小时内清除等）、`songloft`（Apache-2.0）、`any-listen`（AGPL v3.0 + 禁止商用附加条款）。
- **本项目定位：非商业、个人自用**，README 中声明不提供任何音源、不接受商业合作。
- **`references/` 不入库**：仓库根 `.gitignore` 已忽略 `references/`（其中含 AGPL 源码，一次 `git add .` 即会违反下述红线）。
- **any-listen：独立实现、接口兼容（非严格净室）**。由于此前已阅读过其源码，不宣称 clean-room；约束为：
  - 不复制、不改写、不逐行对照其任何源码；
  - `al-runtime` 只依据接口契约（manifest 字段、API 名称/签名与可观察行为）编写；
  - 用真实 `.alix` 包做黑盒兼容测试。
- **lx-music-desktop**：移植的搜索 SDK 文件保留原版权头，标注修改，仓库根 `NOTICE` 中注明来源与 Apache-2.0，并引用其附加协议。
- **源码仓库不提交任何第三方音源脚本或 `.alix` 包**；测试用音源仅在本地运行期导入。
- 音箱端依赖 `open-xiaoai` 补丁固件，使用者需自行接受其用户协议；本项目不复制其代码。

### 6. 测试策略

- **真实数据回放**：P0 起录制两台音箱的 `instruction.log` 片段与 `ubus listen` 事件序列（含时间戳），作为 fixtures 入库（脱敏，不含音频与第三方脚本）。
- **Fake Agent**：按 `packages/protocol` 实现的模拟音箱，可回放 fixtures、注入断线/乱序/丢事件，用于 voice-router 与状态机的单元/集成测试。
- 状态机实现为纯函数 reducer（`(state, event) → (state, commands)`），便于穷举测试。
- 音源运行时：用本地 mock 脚本覆盖 `lx`/`any-listen` API 语义；真实社区脚本只在本地手动回归，不进 CI。

### 7. 分阶段实施路线

| 阶段 | 范围 | 验收标准 |
|---|---|---|
| **P0** | Rust Agent + WS 网关 + 协议 Schema + 最小静态 Range 文件服务（推送本地测试音频）+ SSH 加固与一键部署脚本 + 次卧实机联调 + fixtures 录制 | 音箱稳定连上服务端、断线重连后状态对账正确；零轮询上报播放/语音事件；ADR-002/004 的 P0 实机验证项全部有结论 |
| **P1** | 管理员鉴权 + 音源子进程宿主 + 洛雪脚本运行时 + 内置平台搜索 + 匹配换源 + Range 流代理 | 导入真实洛雪源后，`POST /api/play`（需鉴权）或语音点歌可稳定出声 |
| **P2** | 完整语音口令集（点歌/切歌/暂停/继续/停止/模式/收藏）+ 队列自动推进 + 打断策略定型 | 两台 LX06 各自独立通过语音日常听歌，非音乐对话零误拦截 |
| **P3** | Web 管理 UI（设备/音源管理/搜索点播/正在播放/歌单）+ Docker 镜像加固 | Synology N100 一键部署，纯 Web 完成全部配置与使用 |
| **P4** | any-listen `.alix` 扩展运行时 + 歌单导入/导出 + 口令自定义 | 导入 `.alix` 扩展可正常搜索并播歌 |

> 鉴权在 P1 随「导入脚本」接口一同落地，不等到 P3。

## 影响与权衡（Consequences）

- **正面**：单容器 + 极简音箱 Agent，链路直通无插件套娃；`DeviceAdapter` 抽象保留了未来扩展未刷机音箱（小米云 MiNA 扫码登录模式）的可能；协议 Schema 单一事实源避免 TS/Rust 两侧漂移。
- **代价**：
  - 引入 Rust 交叉编译步骤（改动频率低，用 `cargo-zigbuild` 或 Docker 封装）；
  - 协议类型需代码生成（生成物入库，CI 校验与 Schema 一致）；
  - 不提供小米云登录，强依赖音箱已刷机；
  - 音源隔离无法防御恶意脚本，依赖容器边界与用户自律。
- **已确认的评审项**：Web UI 采用 Vue 3；Web 鉴权强制开启。

## 修订记录

- v2（2026-12-07）：Node 22 → 26 LTS；明确信任模型与容器边界；鉴权改为强制并提前到 P1；默认 bridge 网络；any-listen 改为「独立实现、接口兼容」表述并补充 lx-music-desktop 附加协议与 `references/` 忽略；新增 `packages/protocol` 与测试策略；P0 增加最小 Range 服务、SSH 加固与 fixtures 录制。
