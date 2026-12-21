import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { syncDesktopReleaseAndShortcut } from './sync-desktop-shortcut.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const releaseDir = path.join(rootDir, 'src-tauri', 'target', 'release')
const depsDir = path.join(releaseDir, 'deps')
const exePath = path.join(releaseDir, 'sparklex.exe')

function runCommand(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, {
    cwd: rootDir,
    stdio: 'inherit',
    ...opts
  })
  if (result.error) {
    throw result.error
  }
  if (typeof result.status === 'number' && result.status !== 0) {
    process.exit(result.status)
  }
  if (result.signal) {
    console.error(`[build:desktop] command killed by signal ${result.signal}`)
    process.exit(1)
  }
}

if (process.platform === 'win32') {
  runCommand('cmd.exe', ['/d', '/s', '/c', 'pnpm tauri build --no-bundle'])
} else {
  runCommand('pnpm', ['tauri', 'build', '--no-bundle'])
}

if (process.platform === 'win32') {
  if (existsSync(releaseDir)) {
    runCommand('icacls', [releaseDir, '/setintegritylevel', '(OI)(CI)medium'])
  }
  if (existsSync(depsDir)) {
    runCommand('icacls', [depsDir, '/setintegritylevel', '(OI)(CI)medium'])
  }
  if (!existsSync(exePath)) {
    console.error(`[build:desktop] expected binary not found: ${exePath}`)
    process.exit(1)
  }
  runCommand('icacls', [exePath, '/setintegritylevel', 'medium'])
  console.log(`[build:desktop] Verified Medium Mandatory Level on ${exePath}:`)
  runCommand('icacls', [exePath])
  syncDesktopReleaseAndShortcut()
}
