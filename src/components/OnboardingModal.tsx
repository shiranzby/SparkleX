import { CheckCircle2, ExternalLink, FolderKanban, Settings2, ShieldCheck } from 'lucide-react'
import { Modal } from './Modal'

export interface OnboardingModalProps {
  open: boolean
  onClose: () => void
  onDismissPermanently?: () => void
  hasCoreBinary: boolean
  hasProfiles: boolean
  profileCount: number
  mixedPort: number
  controllerPort: number
  onGoSettingsCore: () => void
  onGoProfiles: () => void
  onOpenMihomoReleases: () => void
}

export function OnboardingModal({
  open,
  onClose,
  onDismissPermanently,
  hasCoreBinary,
  hasProfiles,
  profileCount,
  mixedPort,
  controllerPort,
  onGoSettingsCore,
  onGoProfiles,
  onOpenMihomoReleases
}: OnboardingModalProps) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="欢迎使用 Prismline"
      subtitle="3 步完成首次初始化，默认端口隔离，可与现有代理客户端安全共存。"
      widthClass="max-w-xl"
      footer={
        <div className="flex items-center justify-between gap-3 w-full">
          {onDismissPermanently ? (
            <button
              type="button"
              className="sx-btn text-xs"
              data-testid="onboarding-dismiss-permanently"
              onClick={onDismissPermanently}
            >
              不再提示
            </button>
          ) : (
            <span />
          )}
          <button
            type="button"
            className="sx-btn sx-btn-primary text-xs"
            data-testid="onboarding-start-btn"
            onClick={onClose}
          >
            开始使用
          </button>
        </div>
      }
    >
      <div className="space-y-3" data-testid="onboarding-modal-content">
        <div className="sx-card-subtle p-3.5 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-[var(--ink)]">
              <Settings2 className="w-4 h-4 text-[var(--brand-text)] shrink-0" />
              <span>步骤 1 · 准备 Mihomo 内核</span>
            </div>
            <span
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium shrink-0 ${
                hasCoreBinary
                  ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                  : 'bg-[var(--amber-bg)] text-[var(--amber-ink)]'
              }`}
            >
              {hasCoreBinary && <CheckCircle2 className="w-3 h-3" />}
              {hasCoreBinary ? '已就绪' : '待配置'}
            </span>
          </div>
          <p className="text-xs text-[var(--ink-2)] leading-relaxed">
            {hasCoreBinary
              ? '已检测到可用的 mihomo.exe 内核可执行文件，可在「设置 → 代理与内核」中查看路径或检查版本更新。'
              : '尚未检测到 mihomo.exe。请从 MetaCubeX 官方 Releases 下载 Windows amd64 版本，或前往设置页手动导入内核文件。'}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="sx-btn text-xs"
              onClick={() => {
                onClose()
                onGoSettingsCore()
              }}
            >
              前往设置导入 / 检查更新
            </button>
            <button
              type="button"
              className="sx-btn text-xs"
              onClick={onOpenMihomoReleases}
            >
              <ExternalLink className="w-3.5 h-3.5" />
              打开 Mihomo 官方 Releases
            </button>
          </div>
        </div>

        <div className="sx-card-subtle p-3.5 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-[var(--ink)]">
              <FolderKanban className="w-4 h-4 text-[var(--brand-text)] shrink-0" />
              <span>步骤 2 · 导入首个订阅配置</span>
            </div>
            <span
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium shrink-0 ${
                hasProfiles
                  ? 'bg-[var(--green-bg)] text-[var(--green-ink)]'
                  : 'bg-[var(--amber-bg)] text-[var(--amber-ink)]'
              }`}
            >
              {hasProfiles && <CheckCircle2 className="w-3 h-3" />}
              {hasProfiles ? `已导入 ${profileCount} 份` : '待配置'}
            </span>
          </div>
          <p className="text-xs text-[var(--ink-2)] leading-relaxed">
            支持远程 Clash / Mihomo 订阅链接、本地 YAML 文件拖拽导入或直接粘贴配置内容；导入后会自动经过内核校验并支持回滚。
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="sx-btn text-xs"
              onClick={() => {
                onClose()
                onGoProfiles()
              }}
            >
              前往订阅配置导入
            </button>
          </div>
        </div>

        <div className="sx-card-subtle p-3.5 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-[var(--ink)]">
              <ShieldCheck className="w-4 h-4 text-[var(--green-ink)] shrink-0" />
              <span>步骤 3 · 端口隔离与安全说明</span>
            </div>
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-[var(--brand-soft)] text-[var(--brand-text)] shrink-0">
              默认安全
            </span>
          </div>
          <ul className="text-xs text-[var(--ink-2)] leading-relaxed list-disc pl-4 space-y-1">
            <li>
              默认使用独立隔离端口（Mixed <span className="font-mono num">{mixedPort}</span> / 控制器{' '}
              <span className="font-mono num">{controllerPort}</span>），不会抢占常见的 7890 / 7897 端口。
            </li>
            <li>默认不自动改写 Windows 系统代理或开启 TUN，您可在概览页按需开启。</li>
            <li>当前桌面版以普通用户权限运行以保留文件拖拽能力；启用 TUN 虚拟网卡需要管理员权限，无感提权服务模式正在规划中。</li>
          </ul>
        </div>
      </div>
    </Modal>
  )
}
