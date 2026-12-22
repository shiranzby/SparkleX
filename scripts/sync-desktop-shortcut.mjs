import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')

function runChecked(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, {
    cwd: rootDir,
    stdio: 'inherit',
    ...opts
  })
  if (result.error) throw result.error
  if (typeof result.status === 'number' && result.status !== 0) {
    throw new Error(`${cmd} exited with status ${result.status}`)
  }
  if (result.signal) {
    throw new Error(`${cmd} killed by signal ${result.signal}`)
  }
}

function readGitShortCommit() {
  const res = spawnSync('git', ['-C', rootDir, 'rev-parse', '--short', 'HEAD'], {
    encoding: 'utf8'
  })
  if (res.status === 0 && res.stdout.trim()) {
    return res.stdout.trim()
  }
  return 'local'
}

function sha256File(filePath) {
  const hash = createHash('sha256')
  hash.update(readFileSync(filePath))
  return hash.digest('hex').toUpperCase()
}

function cleanupOldBinaries(installDir) {
  for (const name of readdirSync(installDir)) {
    if (!/^(SparkleX|sparklex-service)\.old-\d+\.exe$/i.test(name)) continue
    try {
      unlinkSync(path.join(installDir, name))
    } catch {
      // Previous process may still be exiting and holding the image lock.
    }
  }
}

function swapInstalledBinary(newExePath, installedExe, installDir, baseName = 'SparkleX') {
  if (existsSync(installedExe)) {
    try {
      unlinkSync(installedExe)
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
        const oldExe = path.join(installDir, `${baseName}.old-${Date.now()}.exe`)
        renameSync(installedExe, oldExe)
        console.log(`[sync-desktop] Active instance locked ${installedExe}; moved to ${oldExe}`)
      } else {
        throw err
      }
    }
  }
  renameSync(newExePath, installedExe)
}

export function syncDesktopReleaseAndShortcut() {
  if (process.platform !== 'win32') {
    console.log('[sync-desktop] Skipped on non-Windows platform')
    return null
  }

  const releaseExe = path.join(rootDir, 'src-tauri', 'target', 'release', 'sparklex.exe')
  const releaseServiceExe = path.join(rootDir, 'src-tauri', 'target', 'release', 'sparklex-service.exe')
  if (!existsSync(releaseExe)) {
    throw new Error(`[sync-desktop] release binary not found: ${releaseExe}`)
  }

  const tauriConfPath = path.join(rootDir, 'src-tauri', 'tauri.conf.json')
  const tauriConf = JSON.parse(readFileSync(tauriConfPath, 'utf8'))
  const productName = tauriConf.productName || 'SparkleX'
  const version = tauriConf.version || '0.0.0'
  const commit = readGitShortCommit()

  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  const installDir = path.join(localAppData, 'Programs', productName)
  const installedExe = path.join(installDir, `${productName}.exe`)
  const newExePath = path.join(installDir, `${productName}.new.exe`)
  const installedServiceExe = path.join(installDir, 'sparklex-service.exe')
  const newServiceExePath = path.join(installDir, 'sparklex-service.new.exe')
  const srcIconPath = path.join(rootDir, 'src-tauri', 'icons', 'icon.ico')
  const dstIconPath = path.join(installDir, 'icon.ico')

  mkdirSync(installDir, { recursive: true })
  cleanupOldBinaries(installDir)

  copyFileSync(releaseExe, newExePath)
  if (existsSync(srcIconPath)) {
    copyFileSync(srcIconPath, dstIconPath)
  }

  runChecked('icacls', [installDir, '/setintegritylevel', '(OI)(CI)medium'], { stdio: 'pipe' })
  runChecked('icacls', [newExePath, '/setintegritylevel', 'medium'], { stdio: 'pipe' })

  swapInstalledBinary(newExePath, installedExe, installDir, productName)
  if (!existsSync(releaseServiceExe)) {
    throw new Error(`[sync-desktop] release service binary not found: ${releaseServiceExe}`)
  }
  copyFileSync(releaseServiceExe, newServiceExePath)
  runChecked('icacls', [newServiceExePath, '/setintegritylevel', 'medium'], { stdio: 'pipe' })
  swapInstalledBinary(newServiceExePath, installedServiceExe, installDir, 'sparklex-service')
  const serviceSha256 = sha256File(installedServiceExe)

  const sizeBytes = statSync(installedExe).size
  const sha256 = sha256File(installedExe)
  const syncedAt = new Date().toISOString()
  const metaPath = path.join(installDir, 'release-meta.json')
  writeFileSync(
    metaPath,
    JSON.stringify({ productName, version, commit, syncedAt, sizeBytes, sha256, serviceSha256 }, null, 2) + '\n',
    'utf8'
  )

  const desc = `${productName} v${version} (${commit})`
  const targetDirMarker = path.join(rootDir, 'src-tauri', 'target')
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "$desktop = [Environment]::GetFolderPath('Desktop')",
    '$ws = New-Object -ComObject WScript.Shell',
    '$canonicalName = "$($env:SX_PRODUCT).lnk"',
    '$installPrefix = $env:SX_INSTALL_DIR.TrimEnd("\\") + "\\"',
    '$targetPrefix = $env:SX_TARGET_DIR.TrimEnd("\\") + "\\"',
    'Get-ChildItem -Path $desktop -Filter "$($env:SX_PRODUCT)*.lnk" -File -ErrorAction SilentlyContinue | ForEach-Object {',
    '  if ($_.Name -ieq $canonicalName) { return }',
    '  $existing = $ws.CreateShortcut($_.FullName)',
    '  $tp = [string]$existing.TargetPath',
    '  if ($tp.StartsWith($installPrefix, [StringComparison]::OrdinalIgnoreCase) -or $tp.StartsWith($targetPrefix, [StringComparison]::OrdinalIgnoreCase)) {',
    '    Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue',
    '    Write-Output ("REMOVED_STALE=" + $_.FullName)',
    '  }',
    '}',
    '$lnkPath = Join-Path $desktop $canonicalName',
    '$sc = $ws.CreateShortcut($lnkPath)',
    '$sc.TargetPath = $env:SX_INSTALLED_EXE',
    '$sc.WorkingDirectory = $env:SX_INSTALL_DIR',
    '$sc.IconLocation = "$($env:SX_INSTALLED_EXE),0"',
    '$sc.Description = $env:SX_DESC',
    '$sc.Save()',
    "$runKeyPath = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'",
    'if (Test-Path $runKeyPath) {',
    '  $curRun = Get-ItemProperty -Path $runKeyPath -Name $env:SX_PRODUCT -ErrorAction SilentlyContinue',
    '  if ($null -ne $curRun) {',
    '    $quoted = \'"\' + $env:SX_INSTALLED_EXE + \'"\'',
    '    Set-ItemProperty -Path $runKeyPath -Name $env:SX_PRODUCT -Value $quoted',
    '    Write-Output ("UPDATED_RUN_KEY=" + $quoted)',
    '  }',
    '}',
    'Write-Output ("SHORTCUT_PATH=" + $lnkPath)'
  ].join('\n')

  const psRes = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        SX_PRODUCT: productName,
        SX_INSTALL_DIR: installDir,
        SX_INSTALLED_EXE: installedExe,
        SX_TARGET_DIR: targetDirMarker,
        SX_DESC: desc
      }
    }
  )
  if (psRes.error) throw psRes.error
  if (psRes.status !== 0) {
    throw new Error(
      `[sync-desktop] shortcut sync failed (${psRes.status}): ${psRes.stderr || psRes.stdout}`
    )
  }

  const outLines = (psRes.stdout || '').trim().split(/\r?\n/).filter(Boolean)
  const shortcutLine = outLines.find((l) => l.startsWith('SHORTCUT_PATH='))
  const shortcutPath = shortcutLine ? shortcutLine.slice('SHORTCUT_PATH='.length) : ''
  console.log(`[sync-desktop] Installed: ${installedExe} (${sizeBytes} bytes, SHA256=${sha256})`)
  console.log(`[sync-desktop] Metadata:  ${metaPath} (${desc})`)
  for (const line of outLines) {
    console.log(`[sync-desktop] ${line}`)
  }

  return { installedExe, installDir, shortcutPath, metaPath, sizeBytes, sha256, version, commit }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isDirectRun) {
  syncDesktopReleaseAndShortcut()
}
