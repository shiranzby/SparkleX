# Prismline

> 原名 **SparkleX**，蓝调磨砂玻璃三棱镜品牌正式启用（主图标与托盘参考归档于 `docs/brand/`）。

基于 **Rust + Tauri v2 + React 19 + TypeScript + Mihomo** 的 Windows 桌面端按应用分流、链式代理、多端口干净 IP 代理池与网络诊断工作台。

## 16 大核心模块

| 模块 | 页面文件 | 主要能力 |
| --- | --- | --- |
| **外部资源** | `src/pages/Resources.tsx` | Proxy Providers / Rule Providers 可视化查看、单条与批量更新、健康检查、本地 Geo 数据库资产扫描及 GeoData / GeoX-URL 加速预设 |
| **概览** | `src/pages/Dashboard.tsx` | Bento 布局、全路由静态直连（零 `React.lazy`/`<Suspense>` 缓冲闪屏）+ 交错启动 SWR 缓存预热（`runtimeWarmCache.ts`）、停/启内核自动切换 `all_physical`/`proxy` 实时速率平滑曲线（`30秒`/`5分钟`/`1小时`/`今天` + 网卡选择器）、14 项内置与自定义出口/AI 服务探测（含 `@container` 左右分栏矩形地图与 Gemini `SG` 确定性判定）、`TUN` 快捷开关、`GLOBAL` 模式速切、仿 CF Monitor 半透明悬浮拖拽与零回弹锁存（`usePointerReorder`） |
| **代理组** | `src/pages/Proxies.tsx` | 1:1 复刻 Sparkle 分组头部右侧图标序列、手风琴折叠与虚拟滚动网格、非阻塞并发测速、**全站 49 国离线矢量 SVG 国旗**、**8 分区自定义排版工作台**（`NodeCardLayoutStudio.tsx` 实时拖拽与显隐 + 中文 IP 标签 + 完整地区 + 满宽纯净度条 + 悬停自动探测开关 & 选中恒测速探测）、**链式首跳活跃节点归因**与级联失效、全局搜索自动展开与 `GLOBAL` 管控 |
| **节点监控** | `src/pages/NodeMonitor.tsx` | 独立节点与自有 VPS 监控工作台（`node_monitor.rs`）、排行榜/延迟/抖动/丢包/隔离带宽（`<= 8 MiB / 6s`）与 IPPure 汇总、迷你历史折线、临时首跳 `_sx_mon_hop_<id>`（零污染 `chains.json`）、SSRF 防护 VPS TCP 探测及带滞回阈值/冷却期的自动切换审计日志 |
| **链式代理** | `src/pages/Chains.tsx` | 可视化前置跳板 → 落地节点双跳编排（双栏胶囊实时解析并展示 `<组> → <活跃节点>` 与离线 SVG 国旗）、`⛓ ` 重名碰撞隔离与原生节点区分、统一原位拓扑回环校验、隔离探针首跳 `Selector` 选择重放/自动测速组预热/未选中默认死链自动自愈、单链 IPPure 出口探测、落地节点延迟探测、删除确认弹窗及订阅原生链克隆 |
| **多端口代理池** | `src/pages/ProxyPool.tsx` | 独立连续端口（`20101+`）映射节点、零新依赖 HTTP→SOCKS5 探测桥接、按策略组排序与来源组筛选、关键词搜索、未分配优先 `+ 添加端口`、行内端口/备注编辑、两行分区工具栏、`flushPendingRiskAndSaves` 防竞态、JSON（含 `remark`）及凭据安全复制 |
| **链路聚合** | `src/pages/LinkAggregation.tsx` | 原生 Rust `HypoMux` 级多路径聚合引擎（`multipath_mux.rs`）、SOCKS5/HTTP 双协议汇聚多物理网卡（WinSock `IP_UNICAST_IF`/`IPV6_UNICAST_IF`）或代理节点（`_sx_mux_leg_*`）、`64 KiB` 大象流防撞、`1/(2*N)` 抗饥饿底线、3 失败隔离故障切换、8 线程回环并发自检可视化与 `_sx_multipath_mux` 出口 |
| **异地组网** | `src/pages/OverlayMesh.tsx` | `EasyTier` + `Tailscale` 双模共存工作台（`overlay_mesh.rs`）、无损探测网卡/进程与只读 `tailscale status --json`、Mode B（外部虚拟网卡共存推荐）防覆写 DNS/直连规则注入、Mode A（免网卡 `--no-tun --socks5 <port>`）纯端口安全告警与 `--network-secret ***` 脱敏预览、虚拟 CIDR/域名/MagicDNS 编辑、受限网段 TCP 测速与 `_sx_overlay_easytier` 出口 |
| **按应用分流** | `src/pages/AppProxy.tsx` | 已安装应用/运行中进程/快捷方式拖拽扫描、5 级父进程图标关联、三模式分流与子进程继承、总带宽限速与 Antlane 选项、失效路由目标告警横幅与一键修复（`inspectRouteTargetHealth`）、排序选择器（默认/命中次数/运行中）、删除确认弹窗与跨页连接定位 |
| **订阅配置** | `src/pages/Profiles.tsx` | 响应头自动解析与配额进度条、全站离线 SVG 国旗、离线 SVG 二维码、`prismline://`/`clash://`/`mihomo://`/`sparklex://` 深链接解包与复制分享、本地 `.yaml`/`.yml` 选择/拖拽导入与绝对路径安全导出、一键克隆副本、仿 CF Monitor 半透明悬浮拖拽与零回弹锁存乐观排序（日期切换/操作按钮隔离，失败自动回滚）、单卡刷新保留 `use_proxy` 并展示节点/策略组/规则增量 toast、`Ctrl+S` 保存 YAML、独立标题激活按钮与删除确认弹窗 |
| **实时连接** | `src/pages/Connections.tsx` | Mihomo 活跃连接与 Win32 IPHelper 网卡级直连套接字双视图、64 位 `GetIfTable2` + 双栈 TCP EStats 字节/时长/速率统计（无管理员权限自动降级物理网卡速率与累计）、RFC3339 纳秒归一化与秒级时钟心跳、详情弹窗实时联动与字段（Host/接收 IP/进程路径）一键复制、多维度排序（最新/速率/用量/时长 + `aria-sort` + 进程分组时长排序）、独立 `Direct=`/`Proxied=`/`Blocked=`/`NAT=` 筛选按钮、严格 IPv4/IPv6 `IP-CIDR`/`IP-CIDR6` 快捷规则与跨页跳转 |
| **流量统计** | `src/pages/TrafficStats.tsx` | 小时级 `traffic-stats.json` 持久化（65 天保留）、代理/物理网卡/合并去重多口径切换、PC 网卡选择器（`全部物理网卡` / `全部网卡（含虚拟 / TUN）` / 指定单网卡，自动过滤历史断开零流量与 `本地连接*` 伪适配器，虚拟网卡不污染物理总计）、可点击网卡徽标与原生行内 `<button>`、`spawn_blocking` 非阻塞落盘、动态刻度堆叠柱状图、明细行键盘跳转关联规则/连接/节点与清空确认弹窗 |
| **分流规则** | `src/pages/Rules.tsx` | Rust `spawn_blocking` 规则解析、零 YAML 可视化覆写规则（补齐 `SRC-IP-CIDR`、行内编辑与 `no-resolve` 切换、仅手柄拖拽排序）、纯副作用跨页/刷新持久化草稿与保存防瞬时回退、支持类型严格的订阅规则一键「覆写」、`Ctrl+S` 热重载及兼容 Mihomo 驼峰规则与带引号 payload 检索 |
| **网络工具箱** | `src/pages/Toolbox.tsx` | 对称 6:6 Bento 布局、启动自动预热基线体检与 UWP 回环豁免（SWR 缓存零闪跳切入，失败显式红底横幅与 toast）、启动及切节点/切模式自动触发真实出口 IP 与海外站点实测矩阵（保留手动重试与错误冷却守卫）、完整交互式 IPPure OSM 地图与 `SegmentedTabs` 代理/直连双通道切换（含脱敏联动）、DNS/DoH/STUN/QUIC/PMTU/UWP 六维并发探测、回车触发探测、WPAD 检测修复与带注册表快照回滚、一键代理终端与共享剪贴板复制 |
| **运行日志** | `src/pages/Logs.tsx` | 内核实时日志与应用启动日志双 Tab、分 Tab 首屏基准（避免切页误标历史日志）、工具栏内联 `内核日志级别` 下拉（`silent`/`error`/`warning`/`info`/`debug`）、脱敏复制与导出诊断包、共享 `STARTUP_LOG_LOCK` 原地安全清空应用日志 |
| **系统设置** | `src/pages/Settings.tsx` | 无边框自定义顶栏与隐藏侧栏滚动条、ClearType 友好字体与缩放、全量 `0–100` 壁纸/卡片/侧栏顶栏渗透度与毛玻璃模糊度调节（含 `实色默认`/`清透穿透`/`磨砂毛玻璃`/`深度亚克力` 4 组预设）、全浮层/地图/粘性表头防透底、开机启动与动态快捷控制托盘（含「切换订阅配置」与「主策略组」代际防错子菜单及可见错误提示）、HTTPS WebDAV 同步与带原子回滚的全量备份导出/导入、恢复默认与 WebDAV 恢复二次确认弹窗 |

## 架构专题文档

- [多网卡链路聚合（HypoMux）与 EasyTier 集成可行性评估](docs/LINK_AGGREGATION_AND_EASYTIER_FEASIBILITY.md)：结合多物理网卡与虚拟组网拓扑，对比连接级多路径分流 vs 包级聚合、单/零额外虚拟网卡 vs Dual-TUN 利弊，并给出 EasyTier `--no-tun --socks5` 与外部共存防环双模式及三阶段演进路线图。
- [Wave 4 竞品对标与架构审计报告](docs/COMPETITOR_BENCHMARK_AND_WAVE4_AUDIT.md)：记录 `R37–R51` 对标 Sparkle / FlClash / Mihomo Party / HypoMux / EasyTier / Tailscale 的已落地架构、安全边界与备份脱敏机制。

## 全局快捷键与无障碍体验

- **`Ctrl/Cmd + K`**：打开全局命令面板（`CommandPalette.tsx`），快速跳转全部 16 个页面、切换代理模式、启停内核、切换主题或复制代理环境变量。
- **`Ctrl/Cmd + F`**：在无模态弹窗遮挡时聚焦当前页主搜索框（覆盖概览以外全部 8 个检索页面：`proxies`/`chains`/`proxy_pool`/`apps`/`connections`/`traffic`/`rules`/`logs`）；在 `CodeEditor` 内唤起内联搜索条（`Escape` 不误关弹窗）。
- **`Ctrl/Cmd + ,`**：快速跳转「设置」页面。
- **`Ctrl/Cmd + B`**：在非文本输入焦点状态下折叠/展开侧边栏。
- **`Ctrl/Cmd + S`**：在「分流规则」草稿已修改时保存并热重载；在「订阅配置」YAML 编辑弹窗中保存校验并生效。
- **弹窗焦点管理**：`Modal` 统一支持首焦进入、`Tab`/`Shift+Tab` 焦点陷阱（顶层 `[aria-modal="true"]` 判定，兼容内嵌 `CSelect`/`OutboundTargetPicker` 弹出层）、IME 组合键安全的 `Escape` 关闭以及关闭后焦点恢复。
- **无边框桌面交互与顺滑拖拽**：采用 `"decorations": false` 无边框窗口与 5 个最小权限无参窗口控制命令（`window_*_cmd`，React 单源拖拽与双击最大化）；`46px` 顶栏右上角三键窗控在最大化与非最大化全态统一为 `54px × 46px` 贴边横矩形与 100% 不透明 `color-mix()` 灰强调悬停/按下反馈；可重排模块与订阅/代理组/导航项统一接入 `usePointerReorder`（半透明悬浮预览克隆、虚线半透占位槽、`previewOrder` 松手锁存防回弹、120ms 归位过渡与 FLIP 同级平滑过渡，遵循 `prefers-reduced-motion`）与 `lastConfirmedSettings` 防污染设置队列；全站 16 页路由均改为静态直连导入，配合 120ms/350ms 交错 SWR 预热消除切页缓冲闪烁。

## 隔离共存与安全设计

- **独立端口隔离**：默认使用 `:17890`（Mixed 代理）与 `:17897`（Mihomo Controller API），不抢占外部客户端常用的 `:7890` / `:7891`。
- **租约化系统代理（`sysproxy.rs`）**：仅在用户显式启用时接管 WinINet 系统代理并写入 `system-proxy-lease.json`；未持租约或处于 `PRISMLINE_DATA_DIR`（兼容 `SPARKLEX_DATA_DIR`）隔离环境时绝不改动 `HKCU` 注册表，检测到外部接管时停止覆盖；备份恢复失败回滚保留用户原有 `system_proxy_enabled`。
- **非提权完整性（`Medium Mandatory Level`）**：主程序采用 `asInvoker`（无提权 manifest），保留 Windows 资源管理器原生拖拽能力；隔离运行环境下 `startup.log` 记录 `integrity=Medium`。
- **子进程生命周期守护**：通过 Win32 Job Object（`KILL_ON_JOB_CLOSE`）绑定内核进程，启动/退出仅清理严格匹配 `<base>/bin/mihomo.exe` 的自身孤儿进程，避免误杀外部内核。
- **双轨出口探测与脱敏**：移除明文 HTTP IP 探测源，对死代理快速短路，内部 API 强制 `.no_proxy()` 并对网络异常文案脱敏；统一使用 `copyTextWithFallback`，订阅复制失败绝不向 Toast 泄露原始链接或令牌。
- **文件导入导出安全**：深链接仅允许 `http://`/`https://`（4096 字节与控制字符封顶），本地 YAML/JSON 导入拒绝符号链接并通过句柄限额读取（16 MiB / 32 MiB），YAML 与备份导出强制绝对路径/扩展名校验并拒绝符号链接与非常规文件。

## 前置说明

- **Mihomo 内核**：可在「设置」中选择本地 `mihomo.exe`（自动同步至 `<数据目录>\bin\mihomo.exe`），或直接放置于该目录。
- **全站 16 页零依赖架构**：全路由静态直连（无 `<Suspense>` 闪烁），内置 `CodeEditor`（同步行号/语法高亮/YAML 实时校验）、YAML/零网络 Blob Web Worker JS 覆写（无 `'unsafe-eval'`）、工作区外观预设（`prismline-workspace-preset` 兼容旧版 `sparklex-workspace-preset`）、规则命中模拟器、Mihomo DNS 查询工作台、便携模式（`portable.flag` / `<exe_dir>/data`）与免提权 `HKCU` `prismline://`/`clash://`/`mihomo://` 协议关联。
- **Mihomo 内核校验更新**：强制 HTTPS GitHub 白名单、128 MiB 流式读取、强制 SHA256 校验、纯 Rust ZIP 中央目录防 ZipSlip/炸弹预检、PE `MZ` 校验及 `-v`/`-t` 冒烟自动回滚。
- **可选特权系统服务（`prismline-service.exe`）**：默认零权限「规则置顶注入」无需安装任何服务；按需安装时固定 `%ProgramData%\PrismlineService` + `ADMIN_ONLY_SDDL` + Named Pipe SDDL + 发令牌前 PID 校验。
- **平滑数据迁移与向后兼容（`SparkleX` → `Prismline`）**：首次非隔离/非便携启动时，若 `%LOCALAPPDATA%\Prismline` 尚未初始化且 `%LOCALAPPDATA%\SparkleX` 存在，执行一次性非破坏复制迁移（跳过 `instance.lock`/`webview2`/`cache`/`logs`/`system-proxy-lease.json`/`work` 与符号链接，绝不修改旧目录，仅升级默认 `brand_name: "SparkleX"` 至 `"Prismline"`，保留自定义品牌名与已有 WebDAV `backup_path`）；旧版 `sparklex-backup-*.json`、`sparklex-workspace-preset`、`sparklex://` 深链接、`localStorage` 旧键及 `_sx_*`/`__SX_*` 内部 YAML 路由前缀全部保持向后兼容。

## 开源协议与署名要求

本项目基于 **GNU General Public License v3.0 or later (`GPL-3.0-or-later`)** 开源，并依据 **GPL-3.0 第 7(b) 条款** 附带强制署名说明（见 [`NOTICE`](NOTICE)）。

- **作者**：`shiranzby`
- **原始仓库**：<https://github.com/shiranzby/SparkleX>
- **使用 / Fork / 二次开发要求**：无论以源码还是二进制形式分发、修改或二次开发本项目，均须完整保留 [`LICENSE`](LICENSE) 与 [`NOTICE`](NOTICE) 文件、原作者署名（`shiranzby`）、原始仓库链接以及软件内「关于 Prismline 与开源许可」界面署名。
- 第三方组件与外部运行内核（如独立下载的 Mihomo `GPL-3.0-only`）归属见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
- 变更日志、贡献指南与安全披露见 [`CHANGELOG.md`](CHANGELOG.md)、[`CONTRIBUTING.md`](CONTRIBUTING.md)、[`SECURITY.md`](SECURITY.md)。

## 开发、测试与构建

```powershell
# 启动前端开发服务器
pnpm dev

# 类型检查、单元测试与生产分包构建（静态直连 16 个页面消除桌面端切页缓冲闪屏）
pnpm typecheck
pnpm test
pnpm build

# Rust 检查、单元测试与真机内核集成冒烟测试
cargo check --manifest-path src-tauri/Cargo.toml --all-targets
cargo test --manifest-path src-tauri/Cargo.toml --lib
cargo test --manifest-path src-tauri/Cargo.toml --test real_core_smoke
cargo test --manifest-path src-tauri/Cargo.toml --test isolated_full_integration -- --test-threads=1

# 构建桌面端可执行文件（--no-bundle），并自动部署至 %LOCALAPPDATA%\Programs\Prismline\ 且同步桌面快捷方式
pnpm build:desktop

# 无需重编、仅将当前最新发行包同步到安装目录并更新桌面快捷方式
node scripts/sync-desktop-shortcut.mjs
```

> 桌面快捷方式（`Desktop\Prismline.lnk`）固定指向 `%LOCALAPPDATA%\Programs\Prismline\Prismline.exe`，避免运行中锁定 `src-tauri\target\release\prismline.exe` 导致重编失败；每次执行 `pnpm build:desktop` 时都会支持热替换（运行中自动重命名旧映像）并自动清理陈旧版本快捷方式，如已开启开机自启也会同步更新 `HKCU\...\Run\Prismline`。

## 隔离目录冒烟示例（不影响现有代理）

```powershell
$tmp = Join-Path $env:TEMP "prismline-smoke"
$env:PRISMLINE_DATA_DIR = Join-Path $tmp "data"
$env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $tmp "wv2"
.\src-tauri\target\release\prismline.exe
```
