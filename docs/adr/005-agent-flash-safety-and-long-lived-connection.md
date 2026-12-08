# ADR-005：音箱 Agent 闪存零写入、日志上收服务端与长连接保活

- **状态**：Accepted
- **日期**：2026-12-08
- **修订**：ADR-002 §1.1（目标三元组）、§1.2（日志）、§1.3（保活）

## 背景（Context）

次卧 LX06 线上运行 3 小时后做只读实测，发现 ADR-002 选定的 `armv7-unknown-linux-musleabihf` 构建存在严重问题：

1. **间接写闪存**：32 位 musl 会先尝试 `clock_gettime64`（syscall 403）与 `statx`（397）。LX06 内核 4.9 不支持，调用失败后才回退到旧接口；同时 32 位进程没有 vDSO，取一次时间就得真的进一次内核。系统开着 `exception-trace=1`，每次失败都往 syslog 打一整段寄存器转储，频率约 30 次/秒，`/var/log/messages` 中 87% 的行来自 Agent。
   固件的 `easy_logcut` 每 5 分钟检查一次，超过 1MB 就压缩写入 `/data/log/`（UBI 闪存）。结果是约每 10 分钟写入一个 200KB 的压缩包，相当于每天约 29MB，全写到只有 13MB 的 `/data` 分区，2MB 的日志配额一直被挤满。
   Agent 自身虽然只写 tmpfs，但仍通过内核日志间接磨损闪存。
2. **inotify 实际未生效**：Agent 在开机后约 28 秒启动，此时 `/tmp/mico_aivs_lab` 还没由固件创建（实测 inotify 监听数为 0）；监听只在启动时添加一次，之后一直靠 500ms stat 兜底，语音指令最多延迟 500ms。
3. **服务端无保活判定**：Agent 每 15 秒 ping 一次，但服务端只看 socket 状态。断电或断 WiFi 时没有 FIN，设备会长时间显示「在线」，期间的 RPC 全部超时。
4. 次要问题：握手后被立即拒绝时，退避计数归零，会造成 1Hz 重连风暴；Agent 若在静音窗口内崩溃，新进程不知道原音量，音箱会停在 0；诊断浮层显示的是 docker 网桥 IP。

## 决策（Decision）

### 1. 只发布 aarch64 构建
- LX06 内核是 64 位的，静态 musl 二进制不依赖用户态 libc，因此 `aarch64-unknown-linux-musl` 可以直接运行，并且有 vDSO、不会触发不支持的系统调用。实测：0 条内核转储，RSS 约 0.9MB，可以正常调用 32 位的 `ubus` 和 `micocfg_*`。
- CI 移除 armv7 目标；`deploy-agent.sh` 拒绝部署非 aarch64 二进制，部署完成后自检内核日志中 Agent 的转储条数必须为 0。

### 2. 闪存零写入（硬规则）
- 运行时 Agent 不写 `/data`：只在部署时写一次二进制和 `config.json`。
- **日志上收服务端**：日志不落盘，经已有的 WebSocket 以新增的 `event: "log"` 上报，服务端写入自己的日志；Agent 只在内存里保留最近 200 行，断线期间最多积压 64 行，重连后补发。
- `/tmp/xiaoagent.log`（tmpfs）只在 `kill -USR1 <pid>` 时导出内存中的日志，供现场排查；`supervise.sh` 丢弃 stdio，避免重复写。
- 连接失败只在每轮断线的第一次记录，避免 NAS 长时间宕机时刷日志。
- 静音期间的原音量写入 tmpfs 标记 `/tmp/.xiaoagent-muted`（内存），Agent 启动时检查并恢复，用来应对崩溃或 OOM。

### 3. 长连接是唯一通道，保活由双方共同判定
- 日志、IP 上报、心跳全部复用这一条 WebSocket，不新开 HTTP 请求。
- Agent：每 15 秒 ping 一次，45 秒没收到任何帧就重连；连接必须稳定 30 秒，退避计数才清零；开启 `SO_KEEPALIVE`。
- 服务端：任何入站帧（ping、event、res）都刷新存活时间，45 秒静默就 `terminate()` 并立即标记离线；底层 socket 开启 TCP keepalive（30 秒）作为兜底。
- `hello` 新增可选字段 `localIp`（wlan0 IPv4），服务端优先展示它，缺省时回退到 TCP 对端地址。

### 4. inotify 自愈
- 同时监听 `/tmp`，捕获 `mico_aivs_lab` 目录的创建；目录出现或被重建（`DELETE_SELF`）时重新添加监听；500ms 的 stat 兜底继续保留。
- 改用 `AsyncFd::register_with_interest`（消除 tokio 的弃用警告）。

## 后果（Consequences）

- 协议仍为 `proto: 1`，两个新增字段双方都向后兼容：旧 Agent 不发 `log` 和 `localIp`，旧服务端会忽略未知事件。
- 排查音箱问题改为看 NAS 上的 `docker logs xiaoagent | grep agent:`；断网时可在音箱上执行 `kill -USR1` 后查看 `/tmp/xiaoagent.log`。
- 今后新增任何 Agent 功能都必须遵守：运行时不写 `/data`，不让 syslog 高频出现 Agent 相关内容。
