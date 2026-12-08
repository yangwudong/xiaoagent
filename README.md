# XiaoAgent

面向已刷机小爱音箱 Pro（LX06）的个人局域网自托管语音音频与智能代理服务（一期：音乐自由播放；后续规划：本地曲库 ID3 刮削、有声书/评书/播客、AI 语音对话与全屋播报）。

- **零内置音源**：本软件不提供、不分发、不存储任何在线音乐播放源或受版权保护的音频内容；用户自行搜索并导入音源脚本/扩展。
- **双音源支持**：
  - **洛雪自定义源（`.js`）** + 内置元数据搜索（`kw / tx / wy / kg / mg`，独立开关）；
  - **any-listen 扩展（`.alix`）**（独立实现、接口兼容，支持 TOFU 公钥固定）。
- **极简音箱端 Rust Agent**：`ubus listen` + `inotify` 零轮询、零日志风暴，静态编译常驻 ~1~2MB 内存（128MB / 256MB LX06 通用），白名单 argv 执行无任意 shell，支持本地超时自动恢复的 `mute_guard`。
- **多音箱独立控制**：每台音箱完全独立的状态机与队列，支持语音拦截防小爱自说自话、真暂停/恢复/切歌/歌单与 Web 控制台。

> **免责声明与非商业定位**：本项目仅供个人非商业学习与自用。使用者自行导入的任何第三方音源所涉及的内容版权及合规责任由使用者自行承担。

## 架构文档

完整架构决策见 [`docs/adr/`](./docs/adr/)：
- [ADR-001：系统整体架构与技术栈选型](./docs/adr/001-system-architecture-and-tech-stack.md)
- [ADR-002：音箱端接入方案与自研极简 Rust Agent 协议](./docs/adr/002-speaker-integration-rust-agent.md)
- [ADR-003：双音源运行时、搜索解析与音频流代理设计](./docs/adr/003-dual-music-source-and-playback-pipeline.md)
- [ADR-004：语音口令拦截、防小爱抢答与独立播放器状态机](./docs/adr/004-voice-control-and-playback-state-machine.md)

## 快速开始（Docker / 群晖 NAS x86_64）

镜像由 GitHub Actions 自动构建并推送到 GHCR：`ghcr.io/yangwudong/xiaoagent:latest`。

1. 下载 `docker-compose.yml`，修改其中的 `PUBLIC_BASE_URL` 为音箱可访问的 NAS 局域网地址（例如 `http://192.168.1.100:3000`）。
2. 启动容器：
   ```bash
   docker compose pull && docker compose up -d
   docker compose logs -f
   ```
3. 首次启动若未设置 `ADMIN_PASSWORD`，容器日志会打印随机初始管理员密码。访问 `http://<NAS_IP>:3000` 登录并修改密码。
4. 在「设备与语音」页添加音箱（如「次卧」「客厅」），获取每台音箱独立的 `token`。
5. 下载或自行编译音箱端 Rust Agent，然后部署到音箱。**必须使用 `aarch64-unknown-linux-musl`**：LX06 虽是 32 位用户态，但内核为 64 位；32 位 musl 构建会触发内核 4.9 不支持的系统调用，刷爆 syslog 并经固件日志轮转持续写闪存（见 ADR-005）：
   ```bash
   # 如需本地编译（也可直接从 GitHub Actions / Releases 下载产物）
   ./scripts/build-agent.sh aarch64-unknown-linux-musl

   ./scripts/deploy-agent.sh \
     --host 192.168.1.50 \
     --bin dist/agent/xiaoagent-speaker-aarch64-unknown-linux-musl \
     --server-url ws://192.168.1.100:3000/agent/ws \
     --public-base-url http://192.168.1.100:3000 \
     --token <该音箱的独立token>
   ```
6. 在「音源管理」页导入你的洛雪 `.js` 脚本或 `.alix` 扩展，点击「一键检测全部音源」验证各平台可用性。

## 本地开发与测试

需要 Node.js 26 LTS、pnpm 10+、Rust 1.80+：

```bash
pnpm install
pnpm protocol:check
pnpm build
pnpm test
cargo test --manifest-path packages/speaker-agent/Cargo.toml
```
