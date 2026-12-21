# SparkleX Wave 4 竞品对标与架构审计报告

> 更新时间：`2026-12-20` ｜ 适用分支：`master` ｜ Wave 4 状态：`R37–R51 全部已落地`

本文档对 Windows 桌面代理、多网卡聚合与异地组网领域的 6 类代表性工具进行工程对标，记录 SparkleX Wave 4（R37–R51）已落地的全部能力与安全基线。

## 1. HypoMux 与多网卡链路聚合（已落地 · R46–R47）

### 传统多网卡轮询的缺陷（Thread Starvation）
- **朴素轮询（Naive Round-Robin）**：将新建 TCP 流依次分发到物理网卡 A / B。当多线程下载（如 8 线程 IDM / aria2 / Steam）同时打开连接时，若 A 链路 RTT 突然升高或瞬时拥塞，后续新建连接仍被盲目分配到 A；或者多条“大象流（Elephant Flow）”恰巧碰撞在同目标的同一出口，导致某一条网卡带宽打满而另一条网卡闲置。
- **连接黑洞与队头阻塞**：若某块网卡（例如移动热点）临时掉线或握手丢包，朴素分发没有健康隔离期，会持续把新请求送进超时黑洞。

### SparkleX `MultipathMuxEngine` 实装（已落地 · R46–R47）
- **原生 Win32 网卡绑定**：使用 `setsockopt` 的 `IP_UNICAST_IF`（IPv4 大端网络字节序 `u32::to_be(if_index)`）与 `IPV6_UNICAST_IF`（IPv6 主机字节序 `if_index`），无需驱动或修改全局路由表即可为每条 TCP 流绑定物理出口网卡，同时支持代理节点分支（`_sx_mux_leg_*`）并由传递 DFS 阻断直接/`GLOBAL`/间接自环。
- **`MuxFlowLease` 重流感知与反饥饿调度**：
  - 使用 RAII 租约自动追踪每条分支的 `active_flows` 与 `in_flight_bytes`。
  - 当单条连接累计传输达 `64 KiB`（含 HTTP 初始字节）时晋升为 `heavy_flows`（同时记入分支全局计数与 `(target_origin, leg)` 计数）。
  - 调度新连接时优先比较 `(heavy_flows_to_target_on_leg, virtual_load / effective_weight_and_bw, ewma_rtt_ms)` 并结合 SWDRR 亏欠平衡，保留 **`1 / (2 * N)` 最小探测流量底线**，在 8 线程隔离回环自检中达成等权 `(4,4)`、`3:1` 权重 `(6,2)` 均衡分布。
- **熔断隔离与首字节前快速故障转移**：单分支连续建连失败 3 次即隔离 `12s`（全分支隔离时放行最早到期分支探测防死锁）；若在向客户端回包前建连失败，立即切换至下一健康分支重试；非毒化 SSRF 拦截避免误隔离直连支路。

## 2. EasyTier 与 Tailscale 异地组网共存（已落地 · R48–R49）

### 痛点分析
- 用户机器常同时开启代理内核与异地组网客户端（如 EasyTier `et_*` 网卡、Tailscale `100.64.0.0/10` + `*.ts.net`）。
- 若两者同时接管系统默认路由或 Mihomo 开启 Fake-IP / TUN 后未排除组网进程与私网网段，会导致：**UDP 打洞流量被误送代理机场、内网 P2P 断联、Fake-IP 污染 MagicDNS、双 TUN 路由环路死机**。

### SparkleX 双模共存实装（已落地 · R48–R49）
- **模式 A（`single_tun_userspace` · 单 TUN 托管免网卡共存）**：
  - 由 SparkleX 在 Win32 `JobObject`（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）下托管 `easytier-core --no-tun --socks5 <port>`，不创建第二张 TUN 网卡。
  - **参数与安全约束**（对齐 [LINK_AGGREGATION_AND_EASYTIER_FEASIBILITY.md](file:///F:/WorkSpace/Myproject/02-网络代理与运维/代理工具开发/SparkleX/docs/LINK_AGGREGATION_AND_EASYTIER_FEASIBILITY.md)）：EasyTier 的 `--socks5` 参数**仅接受端口号（不接受 `ip:port`）**且默认无鉴权监听所有接口 `0.0.0.0:<port>`；前端显式提示防火墙风险，后端强制校验字段/前导空白 `-`/控制字符，并在日志与命令预览中将 `--network-secret` 脱敏为 `***`。
  - 在 Mihomo YAML 中剥离订阅内重名节点/策略组后注入 `_sx_overlay_easytier` 回环 SOCKS5 出站，并将 `et.net` / 私有虚拟网段分流至此（Tailscale 网段与 `100.100.100.100/32` 保持 `DIRECT`）。
- **模式 B（`external_coexist` · 外部客户端无损旁路共存）**：
  - 非破坏式发现已运行的 `et_*` / `Tailscale` 网卡、进程与 `tailscale status --json`（3s 超时、1 MiB 限流、`CREATE_NO_WINDOW`、`JobObject`）。
  - 在 `dns_override_protection` 清理块之后注入 `tun.route-exclude-address`、最高优先级 `PROCESS-NAME` `DIRECT`（`easytier-core.exe` / `easytier-gui.exe` / `tailscaled.exe` / `tailscale-ipn.exe`）、`IP-CIDR(...,DIRECT,no-resolve)`、`dns.fake-ip-filter` 与精确后缀匹配的 `dns.nameserver-policy`（`+.ts.net -> 100.100.100.100`）。

## 3. 主流桌面代理客户端横向对比

| 维度 | Sparkle | FlClash | Mihomo Party | SparkleX（Wave 4 收口） |
| --- | --- | --- | --- | --- |
| 按应用/进程树分流 | 基础规则 | 基础规则 | 基础规则 | **已落地**：独立 `应用分流` 工作台 + 持久锁 + 跨目录主程序识别 |
| 链式代理首跳自愈 | 手动配置 | 手动配置 | 基础支持 | **已落地（R35）**：隔离 `ProbeMihomoWorker` 首跳同步 + 死链自愈 + 级联失效 |
| 节点卡片信息密度与排版 | 固定双行延迟 | 固定卡片 | 固定卡片 | **已落地（R38–R39）**：8 分区实时拖拽工作台 + 中文 IP 标签 + 完整地区 + 满宽纯净度 |
| 出口与 AI 探测 | 基础 IP | 基础 IP | 基础 IP | **已落地（R40–R41）**：14 项内置服务 + 品牌 SVG + SSRF 自定义 + Gemini `SG` 确定性判定 |
| 停内核实时网卡监控 | 归零 | 归零 | 归零 | **已落地（R42）**：自动切换 `all_physical`/`proxy` + 60m 实时缓冲 + 网卡选择器 |
| 节点与自建 VPS 监控 | 无 | 无 | 无 | **已落地（R43–R44）**：独立 `节点监控` 页 + 临时首跳 + 隔离带宽测速 + 滞回切换 |
| 多网卡链路聚合 | 无 | 无 | 无 | **已落地（R46–R47）**：原生 Rust `IP_UNICAST_IF` + `MuxFlowLease` 反饥饿重流均衡 |
| EasyTier / Tailscale 共存 | 需手改 YAML | 需手改 YAML | 需手改 YAML | **已落地（R48–R49）**：模式 A/B 自动发现与防双 TUN 规则合成 |

## 4. 安全与工程基线核查（截至 R51）

- **前端控件与令牌规范**：`Round 50` 自动化扫描确认 `src/**/*.{ts,tsx}`（排除 `__tests__`/`vendor`）中 `<select>` / `type="checkbox"` / `type="color"` / `window.confirm` / `alert` / `prompt` 与 4 项无效 CSS 令牌（`--green-soft` / `--red-soft` / `--amber-soft` / `--purple`）均为 **0 命中**。
- **SSRF 防护现状**：所有自定义探测 URL、VPS 主机与带宽测速端点均经前后端双重校验（拦截本机、私网、CGNAT、Fake-IP `198.18.0.0/15`、ULA、链路/站点本地、组播、文档段、IPv4 兼容/映射 IPv6 及 `64:ff9b::/96`）；后端 `net_probes::is_public_unicast_ip` 另行拦截 RFC 8215 本地 NAT64 `64:ff9b:1::/48`。
- **备份脱敏与本地路径保护（已落地 · R50）**：`src-tauri/src/backup_webdav.rs` 将 `node-monitor.json`、`link-aggregation.json`、`overlay-mesh.json` 纳入备份；导出清空 `webdav.password`、`pool.auth_pass` 与 `easytier_network_secret`；外部导入仅在非空网络名与 `easytier_peers` 双匹配时回填 `""`/`"__REDACTED__"` 原密钥，始终保留本地 `easytier_binary_path` 并强制 `managed_easytier_enabled = false`，内部回滚忠实还原原值，并在落盘前显式完成 SSRF/端口冲突/YAML 合成校验。
- **实时环境隔离**：开发与验收过程严格禁止触碰用户既有的 `:7890` 监听、`Sparkle.exe`/`mihomo.exe` 进程、运行中的用户 `SparkleX.exe` 与 `HKCU` 系统代理配置。
