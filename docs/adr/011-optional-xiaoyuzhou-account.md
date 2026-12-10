# ADR-011：可选接入小宇宙账号（私有 App 接口）

- **状态**：Accepted（用户在 2026-12-10 明确选择，并接受账号风险）
- **日期**：2026-12-10
- **修改**：ADR-010 §4 原本写的是「不使用任何需要登录的私有接口」，现改为「默认不使用；用户登录小宇宙账号后才启用」。

## 背景（Context）
- 很多中文播客只托管在小宇宙。它的 RSS（`feed.xyzfm.space`）拒绝服务器抓取；Apple 目录最多只给最近 200 期，像「知行小酒馆」280 期就拿不全；还有些节目只在小宇宙上。
- 参考项目 `QWE38qwe/xiaoyuzhou-desktop`（MIT）的做法：以小宇宙 iOS App 的身份调用 `api.xiaoyuzhoufm.com/v1/*`。
  - 登录用手机号 + 短信验证码，拿到 `x-jike-access-token` / `x-jike-refresh-token`；遇到 401 时用 refresh token 刷新。
  - 用到的接口：搜索、节目单集列表（分页 `loadMoreKey`）、我的订阅（分页）。
- 音频本身在 `media.xyzcdn.net` 上，公开可访问，NAS 能正常 206 拉流。

## 决策（Decision）
1. **默认关闭**：没登录时行为完全不变，仍走 RSS → 其他公开 RSS → Apple 目录。
2. **登录（2026-12-10 修订：改为扫码）**：在网页「有声与播客」里点「扫码登录」，用小宇宙 App 扫码并确认。
   - **不再要求输管理员密码**（用户决定）：这个接口本来就要先登录管理后台；而且手机上的「确认登录」本身就是第二重确认，登进来的只是用户自己的小宇宙账号，不涉及服务器上已保存的密钥。这一点和 ADR-008 不同：那边改 Key 或 Base URL 仍然要输管理员密码，因为改了会把服务器上的 Key 发到别处去。
   - **为什么不用短信**：参考项目用的 `podcaster-api…/v1/auth/send-code` 现在返回 404。现网的登录页 `accounts.xiaoyuzhoufm.com` 把登录接口迁到了 `web-api`，而且发短信前必须先通过**阿里云滑块验证码**，服务器端无法完成。
   - **扫码流程**（读小宇宙登录页前端代码整理）：`POST web-api/v1/auth/qrcode/create {clientId:'xyz-web'}`，请求头带 `x-midway-app-id`。这个值每次从登录页的公开脚本里读出来，缓存 6 小时，不写死在代码里。接着每秒轮询一次 `POST /v1/auth/qrcode/login {id}`，状态依次为 WAITTING → SCANNED → CONFIRMED；返回 401 且 `code=21` 表示二维码过期。确认后，凭证在 `Set-Cookie` 的 `x-jike-access-token` / `x-jike-refresh-token` 里。
   - 刷新 token 时，先试 App 的刷新接口，失败再用 `web-api/app_auth_tokens.refresh`（以 Cookie 方式）。登录成功后会用新 token 调一次 App 接口自检，结果写进日志。
   - 登录凭证（access / refresh token、deviceId）用 `data/secret.key` 做 AES-256-GCM 加密后存库，AAD 为 `xiaoagent:xyz:*`。
   - 扫码登录不保存手机号。
   - 退出登录会清除凭证。
3. **请求方式**：内容类接口照参考项目带上 App 请求头，`redirect: 'error'`，只调用固定的几个接口：
   - 刷新 token
   - 搜索 `type=PODCAST`、单集列表、订阅列表
4. **错误处理**：401 时自动刷新一次；刷新失败就标记为「需要重新登录」，并在网页上提示；不会无限重试。
5. **用在哪**：
   - 粘贴 `xiaoyuzhoufm.com/podcast/<pid>` 链接，或在小宇宙里搜索后订阅：拉取完整单集列表（分页，每页间隔 300 ms，最多 60 页）。
   - 已有订阅如果卡在小宇宙 RSS 上：从 Apple 单集地址 `dts-api.xiaoyuzhoufm.com/track/<pid>/…` 反查出 pid；登录后刷新时改用小宇宙的完整列表，结果比 Apple 目录更全。
   - 导入「我的小宇宙订阅」：在网页上逐个订阅，或一键全部导入。
   - **合并搜索**（2026-12-10）：小宇宙登录后，「添加播客」里的搜索同时查 Apple 和小宇宙，同一档节目只显示一条。
     - 判定为同一档：小宇宙 pid 相同（Apple 的 RSS 在 `xyzfm` 上，或单集地址来自 `dts-api`），或者节目名 + 作者相同。
     - 订阅时选最好的来源：先走小宇宙拿完整列表；不行就用公开 RSS，同一档有多个 RSS 时优先非小宇宙的；最后才用 Apple 目录。
     - 「已订阅」的判定：RSS 地址、pid、Apple id、节目名任意一项匹配即可。
   - **分页修正**（同日）：`episode/list` 不管 `limit` 传多少，每页固定返回 15 条，翻页游标 `loadMoreKey` 是个对象（`{direction, pubDate, id}`），不是字符串。之前只拉到了第一页的 15 期，现已修正，「菠萝健康派」实测拉到 144 期。
6. **日志**：logger 会对 token 做脱敏，规则同 ADR-008。

## 后果（Consequences）
- 小宇宙上的节目能拿到完整的单集列表和最新内容，也能导入小宇宙里的订阅。
- **风险（用户已接受）**：
  - 小宇宙 App 升级后私有接口可能失效。
  - 违反用户协议，账号有被封的可能。
  - 应对方式：限制请求频率；接口失效时自动退回 Apple 目录，不影响已经订阅的节目继续播放。
