# ADR-012：Mac 客户端（SwiftUI 原生播放 + 嵌入网页）

- **状态**：Accepted
- **日期**：2026-12-10

## 背景（Context）
- 网页端播放已经能用（ADR-010），但浏览器里做不好这几件事：媒体键、控制中心「正在播放」、AirPods 按键、菜单栏迷你播放器、AirPlay 输出、关掉窗口后在后台继续播。
- 用户要一个 Mac App：本地播放更方便，操控更顺手。
- 服务器的访问已经不是问题：用户一直开着 Tailscale，在外面也能连回家里。

候选方案：

| 方案 | 结论 |
|---|---|
| PWA | 不采用：体验不好，媒体键和后台播放都受限 |
| Electron 套壳 | 不采用：体积大，和系统的集成一般 |
| 全部 SwiftUI 重写 | 不采用：网页每加一个功能都要再做一遍 |
| **SwiftUI 外壳 + 原生播放器 + 嵌入现有网页（WKWebView）** | **采纳** |

## 决策（Decision）
1. **工程**：放在 `packages/mac-app`，用 Swift Package（不用 .xcodeproj）。最低支持 macOS 14，Swift 6。`scripts/build-mac-app.sh` 负责组装 `.app`，不需要打开 Xcode。
2. **窗口与菜单栏**：
   - 菜单栏常驻图标，点开是迷你播放器：当前曲目、播放/暂停、上一集/下一集、进度、倍速、打开主窗口、退出。
   - 主窗口打开时在 Dock 显示；**关掉主窗口后从 Dock 消失**，App 留在菜单栏继续播放（`NSApp.setActivationPolicy(.accessory)`）。
3. **原生播放**：
   - 用 AVPlayer。接入 `MPNowPlayingInfoCenter` 和 `MPRemoteCommandCenter`，于是媒体键、控制中心、AirPods 都能控制。
   - 支持倍速、后退 15 秒 / 快进 30 秒、定时关闭，提供 AirPlay 选择器。
   - 播放地址复用服务器的 `/api/web-player/stream`，进度复用 `/api/web-player/progress`，和网页、音箱共用同一份进度。
4. **嵌入网页**：
   - 主窗口里是现有网页。网页检测到 `window.webkit.messageHandlers.xiaoagent` 存在时，就知道自己在 App 里：
     - 「本机」播放改为发消息给原生播放器（消息类型 `playAlbum` / `playTracks` / `appendTracks`）；
     - 网页自己的底部播放条隐藏，下拉框里显示「本机（Mac）」。
   - 选某台音箱播放时，仍然走服务器，和网页端行为一样。
5. **认证：应用令牌**
   - 在网页「设置 → 应用令牌」里生成 `xa_app_…`，令牌只在生成时显示一次，可以随时吊销。服务器只存它的哈希，日志里会脱敏。
   - App 把令牌存进 macOS 钥匙串。原生请求带 `Authorization: Bearer`；嵌入网页需要 Cookie，所以 App 先用令牌换一个会话 Cookie（`POST /api/auth/app-session`），再写入 WebView。
   - 服务器地址由用户填，可以是局域网 IP，也可以是 Tailscale 主机名。
6. **签名与分发**
   - **只用 ad-hoc 签名（`codesign -s -`）。严禁使用本机上的任何公司证书**（Bosch 的 Developer ID / Distribution）。构建脚本把签名身份写死为 `-`。
   - 日常用法：在本机运行 `scripts/build-mac-app.sh --install`，装到 `/Applications`。本机构建的 App 不带隔离标记，可以直接打开。
   - GitHub Actions：用 macOS runner 构建并做 ad-hoc 签名，把 zip 上传为构建产物。这一步主要用来检查能否编译。从 CI 下载的包第一次打开前，需要执行 `xattr -dr com.apple.quarantine`。
7. **第一版不做**：离线下载、App Store / 公证、自动更新。

## 后果（Consequences）
- 管理功能完全复用网页，网页改了 App 里自动跟着变；App 自己只维护播放器、菜单栏和登录这几块。
- 网页和 App 之间的消息约定（`playAlbum` / `playTracks` / `appendTracks`）以后改动时，两边要一起改。
- 没有公证：分发给别人会被 Gatekeeper 拦截。这只是自用，可以接受。

## 修订：本机播放页（2026-12-10）
- 新增「本机播放」页，排在**第一个**（快捷键 `1`）。打开网页的默认落地页仍是「音箱控制台」。
- 页面内容：大封面、Winamp 风格的 32 柱频谱、进度条、倍速按钮、±15/30 秒、定时关闭、音量；右侧是选集列表（有声书 / 播客）或播放队列（歌曲），下面还有一块「继续听」。
- **频谱**：复用服务器的频谱预计算（ADR-003 的 SpectrumAnalyzer），新增接口 `GET /api/web-player/spectrum/:audioId`。浏览器和 Mac App 都按播放位置回放频谱数据，不需要在本地解码音频。
- **Mac App 里的数据流**：
  - 原生播放器节流后把状态推给网页（`window.__xaNativeState`）：状态一变就推，最多每秒 4 次；播放中至少每秒推一次。
  - 网页上的操作通过 `{type:'command', cmd}` 发回原生播放器。支持的命令有 togglePlay / seek / skip / next / prev / rate / volume / sleep / stop / queueIndex / queueRemove。
  - 停留在本机播放页时，原生底部播放条自动隐藏，避免重复显示。
