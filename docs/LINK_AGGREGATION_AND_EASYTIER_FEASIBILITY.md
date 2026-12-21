# 多网卡链路聚合（HypoMux）与 EasyTier 集成可行性评估

> 评估日期：`2026-12-20` ｜ 适用版本：`SparkleX`（`b9ec674` 基线）｜ 约束前提：不破坏现有 `:7890` 代理共存、保持 `Medium` 非提权主进程、优先复用现有 Mihomo 内核与单/零额外虚拟网卡架构。

## 1. 调研背景与本机实测拓扑

通过 Win32 `GetIfTable2`、`netsh` 与本地目录只读探测，当前开发机的真实网络拓扑包含以下关键要素：

- **双物理出口网卡**：`WLAN`（Wi-Fi）与 `以太网`（有线），均处于活动状态，具备天然的多路径分流验证条件。
- **活跃虚拟网卡**：
  - `et_mesh0`（EasyTier Wintun，`InterfaceIndex = 40`，`MTU = 1360`，`connected`）；
  - `VMware Network Adapter VMnet1` / `VMnet8`（宿主机虚拟交换机）。
- **本地安装组件**：`<EasyTier 安装目录>\` 内含 `easytier-gui.exe`、`wintun.dll`、`WinDivert64.sys` 与 `Packet.dll`（未单独放置命令行版 `easytier-core.exe`）。
- **常驻代理环境**：外部 `Sparkle.exe` / `mihomo.exe` 监听 `127.0.0.1:7890` 并接管系统代理；SparkleX 运行在 `:17890` / `:17897` 隔离端口并严格使用 `asInvoker`（`Medium Mandatory Level`）。
- **R27 观测底座已就绪**：`net_monitor.rs` 已通过 `should_include_nic_row` 过滤 9 块历史断开零流量网卡与 3 块零流量 `本地连接*` 伪适配器，并区分 `is_physical` 与虚拟网卡（如 `et_mesh0`），为后续链路监控与选路排错提供准确视角。

---

## 2. 链路聚合（Link Aggregation / Multipath）方案评估

### 2.1 对标 `HypoMux` 与包级聚合方案

| 方案类型 | 代表项目 | 实现机制 | 是否需自建服务端 | 能否直接复用现有机场订阅 | 单条 TCP/下载流提速 | 多连接/并发下载叠加 |
| --- | --- | --- | --- | --- | --- | --- |
| **连接级多路径分流** | [HypoMux](https://github.com/Hypostasis-Cat/HypoMux) | Windows Socket 源 IP 绑定 + `IP_UNICAST_IF` 接口索引绑定，按网卡配对上游 SOCKS5/HTTP 代理（可选单 Wintun + `sing-box` 接管流量） | **否** | **能**（直接绑定到现有节点或每网卡独立代理） | 否（单连接绑定单网卡） | **是**（BT/IDM/多线程下载/多标签并发显著叠加） |
| **包级隧道聚合（Bonding）** | `mqvpn` / `mlvpn-rs` / `erjiang/tuntuntun` | 多链路隧道拆包调度 + 对端重组与乱序缓冲 | **是**（必须在远端 VPS 部署聚合服务端） | **否**（机场不提供聚合端） | 是（但受最慢链路抖动与重组延迟制约） | 是 |

**结论**：对于面向大众机场订阅的 SparkleX，**连接级多路径分流（HypoMux 路线）是唯一具备通用实用价值的方向**。包级聚合仅适合拥有自建双线 VPS 的极少数进阶用户，且会引入显著的乱序延迟、CPU 占用与维护成本，暂不纳入默认主干。

### 2.2 单/零额外虚拟网卡 vs 双虚拟网卡深度对比

| 维度 | 方案 A：零额外虚拟网卡 / 复用单 Mihomo TUN（**强烈推荐**） | 方案 B：双虚拟网卡（Dual-TUN，如额外挂载 Wintun） |
| --- | --- | --- |
| **路由表稳定性** | 仅维护 0 或 1 组 `0.0.0.0/1` 接管路由，完全避免抢占 | 极易与 Mihomo TUN 或 EasyTier `et_*` 产生 Metric 竞争、断流与黑洞路由 |
| **MTU / 分片黑洞** | 仅单层封装（或纯系统代理/规则注入无封装） | 叠加封装导致 `1500 → 1420 → 1360` PMTU 黑洞，TLS 握手与 QUIC 大包丢包 |
| **DNS / Fake-IP** | 单一 `198.18.0.0/15` 映射池，解析一致 | 双份 Fake-IP 池相互覆盖，导致 DNS 污染、连接错配与回环 |
| **权限与用户体验** | 纯出站绑定模式可在 `Medium` 权限运行，无额外驱动与 UAC 弹窗 | 额外 Wintun 安装/销毁需反复提权，易残留失效网卡导致断网 |
| **与现有能力兼容** | 完美复用 `yaml_engine.rs`、`AppProxy`、`Connections` 与 `TrafficStats` | 破坏按进程规则注入、端口代理池及系统代理租约语义 |

**明确架构决策：SparkleX 严禁引入双虚拟网卡（Dual-TUN）。**

### 2.3 SparkleX 推荐落地路径（二选一或渐进叠加）

1. **轻量级 Mihomo 原生多路径（零新组件，最快落地）**
   - 在 `yaml_engine.rs` 中针对用户勾选的多个物理网卡（例如 `WLAN`、`以太网`），为选中节点派生携带 `interface-name: WLAN` / `interface-name: 以太网` 的副本；
   - 自动生成 `type: load-balance`（支持 `consistent-hashing` 保会话一致或 `round-robin` 轮询并发）策略组，供 `AppProxy` 或指定代理组引用；
   - 局限：受限于 Mihomo 内核对动态热插拔网卡与自定义权重的支持粒度。
2. **Rust 内置 `IP_UNICAST_IF` 本地 SOCKS5 多路径分流器（中长期最佳体验）**
   - 参考 HypoMux 核心思路，在 SparkleX 后端实现轻量 `127.0.0.1:<mux-port>` SOCKS5/HTTP 入站分流器；
   - 每条新 TCP/UDP 连接按策略（轮询 / 加权 / 最少连接 / 故障转移）选择物理网卡，出站 socket 调用 Win32 `setsockopt(..., IPPROTO_IP, IP_UNICAST_IF, ...)`（`IP_UNICAST_IF` 需传入网络字节序 `if_index.to_be()`，IPv6 对应的 `IPV6_UNICAST_IF` 使用主机字节序）强制从指定物理网卡发出，再连接对应节点或直连目标；
   - 优势：无需第二块虚拟网卡、无需管理员权限、支持动态网卡上下线探测与健康摘除，同时被 `TrafficStats` R27 物理网卡选择器直观观测各网卡实时占比。

---

## 3. EasyTier 异地组网集成可行性与双模式架构

结合本机已运行的 `easytier-gui`（`et_mesh0`，`MTU 1360`）与 `wintun.dll`/`WinDivert64.sys`，直接将 EasyTier 以默认 TUN 模式塞进 SparkleX 会引发与上述 Dual-TUN 相同的冲突（双 Wintun、P2P UDP 打洞流量被误送代理、虚拟网段路由环路）。为此建议设计 **双模式解耦架构**：

### 3.1 模式 A（推荐首选 · 免 TUN 用户态 SOCKS5 桥接）

- **运行形态**：由用户或 SparkleX 托管无 TUN 参数的 `easytier-core --no-tun --socks5 <et_port>`（注意：EasyTier 的 `--socks5` 参数仅接受端口号而非 `ip:port`；且默认监听全接口且无鉴权，Phase 3 自动托管前必须配合防火墙限制或确认新版配置支持仅绑回环/鉴权。另注意当前本机仅检测到 `easytier-gui.exe`，若做自动托管需用户另行提供或打包 `easytier-core.exe`）。
- **配置编排（复用 `yaml_engine.rs`）**：
  - 自动在生成配置中注入 `EasyTier` SOCKS5 出站节点（`127.0.0.1:<et_port>`，强制绕过系统代理与循环路由）；
  - 当 SparkleX 开启单 Mihomo TUN 时，同样必须在规则顶部注入 `PROCESS-NAME,easytier-core.exe,DIRECT`（以及按需 `easytier-gui.exe`），防止 EasyTier 自身底层 P2P/中继 UDP/TCP 流量被误送代理形成隧道嵌套与打洞失败；
  - 按用户配置的异地组网网段自动前置规则：`IP-CIDR,10.144.144.0/24,EasyTier,no-resolve`（示例网段按实际配置生成）；
  - 支持在「按应用分流」中将串流客户端（如 Moonlight/Sunshine、远程桌面、游戏）一键指向 `EasyTier` 出口，并可在「实时连接」与「流量统计」中直接观测组网流量。
- **核心优势**：**零额外 Wintun 驱动、零 UAC 提权、零路由环路**，彻底规避 `1360` MTU 对普通上网流量的影响，并且与 SparkleX 的单 TUN / 系统代理 / 规则注入模式天然正交。

### 3.2 模式 B（外部 EasyTier Wintun 共存防环模式）

- **适用场景**：用户已经独立运行 `easytier-gui.exe`（创建了 `et_*` Wintun 虚拟网卡，如本机 `et_mesh0`），需要同时开启 SparkleX 代理（含 TUN）。
- **集成动作（改动极小、立刻有收益）**：
  - 在 `net_monitor.rs` 中识别 `alias_lower.starts_with("et_")` 且处于 `connected` 状态的虚拟网卡，读取其 IPv4/IPv6 子网前缀（若用户通过 `--dev-name` 自定义了网卡名，后续可按适配器描述或手动配置兜底）；
  - 当 SparkleX 开启 TUN 模式生成 YAML 时，自动把检测到的 `et_*` 网段加入 `tun.route-exclude-address`，同时在规则顶部注入 `DIRECT` 旁路（含 `PROCESS-NAME,easytier-gui.exe,DIRECT` 与 `PROCESS-NAME,easytier-core.exe,DIRECT` 防止打洞 UDP 与控制通道被代理劫持）；
  - 在「网络工具箱」与「流量统计」中清晰标注 `et_*` 为虚拟组网网卡（R27 已完成虚拟标记与独立可选统计，不污染物理网卡总计）。

---

## 4. 分阶段落地路线图与风险矩阵

| 阶段 | 目标能力 | 主要改动范围 | 权限要求 | 预估工作量 | 主要风险与缓解 |
| --- | --- | --- | --- | --- | --- |
| **Phase 1（建议优先）** | **EasyTier 外部共存防环**：自动检测 `et_*` 网段与进程，写入 `tun.route-exclude-address` + `DIRECT` 旁路 | `net_monitor.rs`、`yaml_engine.rs`、`Toolbox.tsx` | `Medium` | 0.5–1 天 | 仅在检测到 `et_*` 时生效，可通过开关显式覆盖；补充 YAML 单测防止误排除正常网段 |
| **Phase 2（中期）** | **多网卡出站分流（Mihomo `interface-name` + `load-balance`）**：支持勾选多块物理网卡生成负载均衡出口并在 `TrafficStats` 对比各网卡曲线 | `yaml_engine.rs`、`models.rs`、`Proxies.tsx` / `Chains.tsx` | `Medium` | 1–2 天 | `interface-name` 依赖网卡别名稳定与目标节点可达；拔线时配合 `health-check` 自动摘除 |
| **Phase 3（按需进阶）** | **Rust `IP_UNICAST_IF` 本地 SOCKS5 多路径分流器 + EasyTier `--no-tun --socks5` Sidecar 编排** | 新增 `multipath_mux.rs` / `easytier.rs`、`yaml_engine.rs`、设置页 UI | `Medium`（零驱动） | 3–5 天 | 需严控子进程生命周期（复用 JobObject）、防本地代理回环与配置密码脱敏 |

## 5. 总结决策

1. **链路聚合**：采用 **HypoMux 同源的连接级多路径分流**，**绝不引入双虚拟网卡（Dual-TUN）**；短期用 Mihomo `interface-name` + `load-balance`，长期按需演进为 Rust `IP_UNICAST_IF` 零驱动 SOCKS5 分流器。
2. **EasyTier 集成**：短期落地 **Phase 1 外部 `et_*` 共存防环**，长期以 **`--no-tun --socks5` 用户态桥接** 为首选形态，实现异地组网与代理分流零冲突共生。
