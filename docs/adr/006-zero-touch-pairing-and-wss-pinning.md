# ADR-006：音箱零接触配对（PAKE 配对码）与 wss 证书钉扎

- **状态**：Accepted
- **日期**：2026-12-09
- **修订**：ADR-001 §3（设备鉴权）、ADR-002 §1.2（部署）、ADR-005（长连接）

## 背景（Context）

现在添加音箱的流程是：Web UI 生成一次性 Token，用户复制 `config.json`，再用 SSH 或部署脚本写到音箱上。
这个流程有三个问题：

1. **太麻烦**：Token 要经用户的手；部署脚本还要求开发机上有 SSH 与公钥。
2. **明文传输**：Agent ↔ NAS 走 `ws://`。局域网中可以嗅探 Token（可冒充音箱）、语音识别文本（隐私）和下发命令（可篡改）。
3. **不通用**：NAS 地址必须预先写进音箱。

约束：
- NAS 容器在 Docker **bridge** 网络里，**收不到组播**，所以 mDNS/Bonjour 发现不可用；改 host 网络会影响现有端口映射和 DSM 反代。
- 音箱没有屏幕和键盘，但**有扬声器**：可以调用 `mibrain text_to_speech`，实测可用；依赖小米云 TTS。
- 必须遵守 ADR-005：运行时不写闪存，只有**配对成功那一刻**一次性写入 `/data/xiaoagent/config.json`。

候选方案：
| 方案 | 结论 | 原因 |
|---|---|---|
| 音箱发 mDNS 广播 | 否决 | bridge 容器收不到组播 |
| 固件内置共享根证书（15 年） | 否决 | 通用固件意味着 CA 私钥要随代码公开，任何人都能签出假证书；泄露后只能重刷所有音箱；证书还要绑定 NAS 地址 |
| 音箱主动连接写死的 NAS 地址 | 否决 | 不通用 |
| **NAS 主动扫描 + 音箱语音播报配对码 + CPace PAKE + 证书钉扎（TOFU-by-PAKE）** | **采纳** | 零 Token 手工、自动发现、抗中间人、每套安装各自生成密钥 |

## 决策（Decision）

### 1. 角色与端口
- 音箱在**未配对**（没有 `config.json`，或配置里没有 `server_url`）时进入**配对模式**：只监听 TCP **`58099`**，**不执行任何播放 RPC**，也不连接任何服务端。
- 配对成功后关闭 `58099`，以 `wss://` 主动连回 NAS（ADR-005 的长连接语义不变）。
- 服务端新增 TLS 监听 **`58443`**，供 Agent 的 `wss` 使用（证书见 §4）；`58092`（http/ws）保留，用于：
  - 浏览器（经 DSM 反代）；
  - 音频流 `/s/:token`（固件播放器拉流，不支持自定义证书；内容只是音乐，链接一次性，保持 http）；
  - 旧版 Agent 的 `ws://` 兼容；可在设置里关闭。

### 2. 发现：扫描局域网（不靠 MAC、不靠组播）
- 网段默认取 `PUBLIC_BASE_URL` 主机所在的 `/24`，可在设置中修改；也支持手动输入 IP。
- 对每个 IP 的 `58099` 发起 TCP 连接（超时 400ms，32 并发）。连上后读取 Agent 的 **`hello`** 帧，这是一行 JSON：`{"xiaoagent":"pair","v":1,"model":"LX06","snTail":"52271","agent":"0.3.0","rom":"1.94.13"}`。
- 只有能按这个格式应答的设备才列为候选。**扫描结果不带来任何信任**，信任完全由下面的配对码建立。

### 3. 配对握手（同一条 TCP 连接，按行分隔的 JSON）
```
NAS (A, 发起方)                                  音箱 (B, 应答方)
  ── TCP connect :58099 ───────────────────────►
  ◄──────────────── hello {model, snTail, ...}
  ── start {sid(16B), serverName} ────────────►  生成 6 位随机码 code（0..999999）
                                                 TTS 播报「XiaoAgent 配对码 4 8 2，9 1 3」
  （Web UI 提示用户输入听到的配对码）
  用户输入 code'
  A: g=G(PRS=code', CI, sid); Ya=ya·g
  ── msgA {Ya} ────────────────────────────────►  B: g=G(PRS=code, CI, sid); Yb=yb·g
  ◄──────────────────────────────── msgB {Yb}     ISK_B = H(lv(DSI_ISK,sid,K)||lv(Ya,ADa)||lv(Yb,ADb))
  ISK_A = …
  k_conf = HKDF(ISK, "xiaoagent pair confirm"), k_enc = HKDF(ISK, "xiaoagent pair enc")
  ── confirmA {macA = HMAC(k_conf, "A"||transcript)} ►  B 校验 macA（常数时间比较）
  ◄────────────── confirmB {macB = HMAC(k_conf, "B"||transcript)}   A 校验 macB
  ── provision {nonce, ct=ChaCha20-Poly1305(k_enc, {server_url, cert_sha256, token, device_id})} ►
                                                 B 解密 → 一次性写 config.json(0600) → 关闭 :58099
  ◄─────────────────────────────── done {ok}     → 以 wss 连 NAS，严格校验证书指纹
```
- **CPace 参数**：套件 `CPACE-RISTR255-SHA512`（draft-irtf-cfrg-cpace-14 §7.3）。`PRS = code`（6 位十进制 ASCII）；`CI = lv_cat("xiaoagent-pair-v1", helloLine)`：把本次连接上音箱发出的 `hello` 原始字节（型号、SN 后 5 位、版本）整行绑进 CI，hello 被篡改或中继改写都会使 PAKE 失败；完整 SN 不出音箱；`sid` 由 NAS 随机生成 16 字节；`ADa = serverName`，`ADb = model||agentVersion`。Rust 与 TS 两端都用草案 Appendix B.3 的测试向量做单元测试。
- **抗暴力破解**：
  - CPace 每次连接只能在线猜一次（成功概率 1e-6），无法离线字典攻击；
  - 音箱每个配对码只接受**一次**尝试：确认失败就作废，下一次 `start` 生成新码并重新播报；
  - 每 IP 连续失败 3 次后锁定 60 秒，全局每分钟最多 5 次 `start`，防止被人反复触发语音骚扰。
- **防冒充**：
  - 冒充音箱：你自己的音箱不会播报这个会话的配对码，你输入的码与冒充者无关，确认失败；
  - 冒充 NAS：拿不到配对码就无法通过 `confirmA`；
  - 中间人：拿不到配对码就无法同时与两端完成 CPace。
- **密钥派生**：`HKDF-SHA256(ISK, salt=sid)`，分别派生 `k_conf` 和 `k_enc`；`provision` 用 ChaCha20-Poly1305 加密，AAD 为 transcript 哈希。
- **超时**：用户必须在 90 秒内输入配对码，整个配对会话 120 秒，超时即关闭。

### 4. 服务端证书与钉扎
- 服务端首次启动时在 `DATA_DIR/tls/` 生成 **ECDSA P-256** 自签证书，有效期 10 年，私钥权限 0600、不离开 NAS。CN 与 SAN 设为 `xiaoagent`；**SAN 不绑定 IP**，因为校验只看指纹，不看主机名。
- 配对时把 `cert_sha256`（DER 的 SHA-256）作为 `provision` 的一部分下发。Agent 用自定义的 rustls `ServerCertVerifier`，**只接受指纹完全相同的证书**，签名仍按 TLS 1.3 正常校验（证明持有私钥）。
- 证书轮换：Web UI 的「重新生成证书」会让所有音箱失联，需要重新配对。今后可以通过已认证的 wss 通道先下发新指纹再切换（本期不做）。

### 5. Token 生命周期
- Token 由服务端随机生成（192 位），**只在配对加密通道里传输**；库里只存哈希。首次 `hello` 时按 ADR-001 绑定 SN。
- 新增 RPC **`unpair`**：Web UI「解除绑定」后，Agent 删除 `config.json` 并重启进入配对模式；服务端同时作废 Token。

### 6. 兼容与降级
- `config.json` 新增 `cert_sha256`。有这个字段就走 `wss` 加钉扎；没有就沿用 `ws://`，兼容 v0.2 的手动部署。
- Web UI 保留「手动部署（高级）」入口，供 TTS 不可用（外网断开）时使用。
- 部署脚本 `deploy-agent.sh` 新增 `--pairing-mode`：只安装二进制，不写 Token，音箱启动后等待配对。

## 后果（Consequences）

- 添加音箱简化为：在 Web UI 点「扫描」，选中设备，听音箱念出的 6 位码并输入。Token 全程不经过用户。
- Agent ↔ NAS 的控制通道、语音文本和 Token 都经 TLS 1.3 加密，并用指纹防中间人；音频流仍是 http（风险已接受：内容只是音乐，链接一次性）。
- **实测代价（v0.3.0 aarch64 musl release）**：二进制从 0.9MB 增至 **1.64MB**（加入 rustls、ring、curve25519-dalek）；配对模式 RSS 只有 **376KB**（次卧真机）。tokio 首次 spawn 时探测 `pidfd_open` 会产生 1 条内核日志，之后不再出现，与 v0.2 相同。
- **测试**：
  - CPace 的 Rust 与 TS 实现都逐字节通过草案 Appendix B.3 向量；
  - 密钥派生（HKDF/HMAC/ChaCha20-Poly1305）有跨语言固定样例；
  - 自签证书用 Node X509 解析，并完成 TLS 1.3 实际握手；Rust 侧的 `PinnedCertVerifier` 对正确指纹放行、对错误指纹拒绝；
  - 真实 Rust Agent（stub `ubus` 记录 TTS）与真实 Node 服务端的端到端测试覆盖：扫描 → 错码作废 → 正确配对 → 0600 配置 → wss 钉扎上线 → unpair 回到配对模式。
- 播报配对码依赖小米云 TTS；外网断开时只能退回手动部署。
- 今后把 Agent 和开机脚本预装进纯净固件后，就能做到「刷完固件即可配对」（已列入 ROADMAP，与 syslog 降噪一起处理）。
