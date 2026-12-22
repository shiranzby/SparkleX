#!/usr/bin/env node
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const DIST_DIR = path.join(ROOT, 'dist')

const PAGES = [
  'dashboard',
  'proxies',
  'connections',
  'apps',
  'rules',
  'resources',
  'chains',
  'traffic',
  'toolbox',
  'proxy-pool',
  'profiles',
  'logs',
  'settings',
  'node-monitor',
  'link-aggregation',
  'overlay-mesh'
]

const PAGE_LABELS = {
  dashboard: '概览',
  proxies: '代理组',
  connections: '实时连接',
  apps: '应用分流',
  rules: '分流规则',
  resources: '外部资源',
  chains: '链式代理',
  traffic: '流量统计',
  toolbox: '网络工具箱',
  'proxy-pool': '多端口代理池',
  profiles: '订阅配置',
  logs: '运行日志',
  settings: '设置',
  'node-monitor': '节点监控',
  'link-aggregation': '链路聚合',
  'overlay-mesh': '异地组网'
}

const VIEWPORTS = [
  { width: 1024, height: 768 },
  { width: 1280, height: 720 },
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
  { width: 2560, height: 1440 }
]

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8'
}

function findChromeBinary() {
  const candidates = [
    process.env.SPARKLEX_CHROME_BIN,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(
      process.env.LOCALAPPDATA || '',
      'ms-playwright',
      'chromium-1248',
      'chrome-win64',
      'chrome.exe'
    )
  ].filter(Boolean)
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin
  }
  throw new Error(`No local Chromium/Chrome binary found. Checked: ${candidates.join(', ')}`)
}

function startStaticServer(rootDir) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
        const rel = decodeURIComponent(reqUrl.pathname === '/' ? '/index.html' : reqUrl.pathname)
        const target = path.normalize(path.join(rootDir, rel))
        const normalizedRoot = path.normalize(rootDir)
        if (target !== normalizedRoot && !target.startsWith(normalizedRoot + path.sep)) {
          res.writeHead(403)
          res.end('Forbidden')
          return
        }
        let filePath = target
        if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
          filePath = path.join(rootDir, 'index.html')
        }
        const ext = path.extname(filePath).toLowerCase()
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' })
        fs.createReadStream(filePath).pipe(res)
      } catch (err) {
        res.writeHead(500)
        res.end(String(err))
      }
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({ server, port: addr.port })
    })
  })
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl)
    this.nextId = 1
    this.pending = new Map()
    this.handlers = new Map()
    this.opened = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true })
      this.ws.addEventListener('error', reject, { once: true })
    })
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data))
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`))
        else resolve(msg.result)
        return
      }
      if (msg.method && this.handlers.has(msg.method)) {
        for (const fn of this.handlers.get(msg.method)) {
          fn(msg.params)
        }
      }
    })
  }

  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, [])
    this.handlers.get(method).push(fn)
  }

  async send(method, params = {}) {
    await this.opened
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async evaluate(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    })
    if (res.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Runtime error'
      throw new Error(`CDP evaluate failed: ${desc}`)
    }
    return res.result?.value
  }

  close() {
    try {
      this.ws.close()
    } catch {
      // ignore
    }
  }
}

async function waitForDevToolsPort(userDataDir, timeoutMs = 15000) {
  const portFile = path.join(userDataDir, 'DevToolsActivePort')
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(portFile)) {
      const lines = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/)
      const port = Number(lines[0])
      if (Number.isInteger(port) && port > 0) {
        return port
      }
    }
    await sleep(100)
  }
  throw new Error('Timed out waiting for Chromium DevToolsActivePort')
}

async function killProcessTree(pid) {
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true
      })
    } else {
      process.kill(pid, 'SIGKILL')
    }
  } catch {
    // ignore
  }
}

async function waitFrames(cdp, count = 2) {
  await cdp.evaluate(
    `new Promise(resolve => {
      let left = ${count};
      function step() {
        if (--left <= 0) resolve(true);
        else requestAnimationFrame(step);
      }
      requestAnimationFrame(step);
    })`
  )
}

async function clickNavPage(cdp, pageId) {
  const label = PAGE_LABELS[pageId]
  const ok = await cdp.evaluate(`(() => {
    const btn = document.querySelector('[data-nav="${pageId}"] button')
      || document.querySelector('[data-nav-id="${pageId}"]')
      || Array.from(document.querySelectorAll('aside nav button, aside button'))
           .find(el => (el.getAttribute('aria-label') || '').includes(${JSON.stringify(label)})
             || (el.textContent || '').trim() === ${JSON.stringify(label)});
    if (!btn) return false;
    btn.click();
    return true;
  })()`)
  if (!ok) {
    throw new Error(`Could not locate sidebar nav button for page "${pageId}" (${label})`)
  }
  await sleep(450)
  await waitFrames(cdp, 2)
}

async function setThemeVariant(cdp, variant) {
  await cdp.evaluate(`(() => {
    const root = document.documentElement;
    if (${JSON.stringify(variant.mode)} === 'dark') {
      root.setAttribute('data-theme', 'dark');
      root.setAttribute('data-mode', 'dark');
      root.classList.add('dark');
    } else {
      root.setAttribute('data-theme', 'light');
      root.setAttribute('data-mode', 'light');
      root.classList.remove('dark');
    }
    root.style.setProperty('--ui-scale', ${JSON.stringify(String(variant.uiScale))});
    window.dispatchEvent(new Event('resize'));
    return true;
  })()`)

  const isCollapsedNow = await cdp.evaluate(`(() => {
    const aside = document.querySelector('aside');
    return aside ? aside.getBoundingClientRect().width < 120 : false;
  })()`)

  if (variant.collapsed !== isCollapsedNow) {
    const toggled = await cdp.evaluate(`(() => {
      const btn = document.querySelector('button[title="点击展开 / 收起侧边栏"]')
        || document.querySelector('[data-testid="sidebar-collapse-toggle"]')
        || Array.from(document.querySelectorAll('button')).find(el => {
          const al = el.getAttribute('aria-label') || '';
          const t = el.getAttribute('title') || '';
          return /折叠侧边栏|展开侧边栏|收起侧边栏/.test(al + ' ' + t);
        });
      if (!btn) return false;
      btn.click();
      return true;
    })()`)
    if (!toggled) {
      throw new Error('Could not find sidebar collapse toggle button')
    }
    await sleep(220)
    await waitFrames(cdp, 3)
  } else {
    await sleep(100)
    await waitFrames(cdp, 2)
  }
}

async function inspectCurrentPage(cdp, ctx) {
  return cdp.evaluate(`(() => {
    const issues = [];
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const ctx = ${JSON.stringify(ctx)};
    const eps = 1.5;

    // 1. Horizontal overflow
    const docOverflow = document.documentElement.scrollWidth - vw;
    if (docOverflow > 1.5) {
      issues.push(\`doc horizontal overflow: +\${docOverflow.toFixed(1)}px (scrollWidth=\${document.documentElement.scrollWidth}, vw=\${vw})\`);
    }
    const main = document.querySelector('main');
    if (main) {
      const mainOverflow = main.scrollWidth - main.clientWidth;
      if (mainOverflow > 2) {
        issues.push(\`main horizontal overflow: +\${mainOverflow.toFixed(1)}px (scrollWidth=\${main.scrollWidth}, clientWidth=\${main.clientWidth})\`);
      }
    }

    // 2. sb-brand / sx-topbar bottom alignment
    const brand = document.querySelector('.sb-brand');
    const topbar = document.querySelector('.sx-topbar');
    if (brand && topbar) {
      const delta = Math.abs(brand.getBoundingClientRect().bottom - topbar.getBoundingClientRect().bottom);
      if (delta > 1.2) {
        issues.push(\`sb-brand/sx-topbar bottom delta: \${delta.toFixed(2)}px\`);
      }
    }

    // 3. Collapsed sidebar icon X-lock & nav-slider alignment
    if (ctx.variant.collapsed) {
      const aside = document.querySelector('aside');
      if (aside) {
        const ar = aside.getBoundingClientRect();
        const asideCx = ar.left + ar.width / 2;
        const navBtns = Array.from(aside.querySelectorAll('nav button'));
        for (const btn of navBtns) {
          const svg = btn.querySelector('svg');
          if (!svg) continue;
          const sr = svg.getBoundingClientRect();
          if (sr.width === 0) continue;
          const dx = Math.abs((sr.left + sr.width / 2) - asideCx);
          if (dx > 2.5) {
            issues.push(\`collapsed nav icon X-drift: \${dx.toFixed(2)}px on \${(btn.getAttribute('aria-label') || btn.textContent || '').trim()}\`);
            break;
          }
        }
        const activeBtn = aside.querySelector('nav button[aria-current="page"], nav button.active');
        const slider = aside.querySelector('[data-testid="nav-slider"], .nav-slider');
        if (activeBtn && slider) {
          const ab = activeBtn.getBoundingClientRect();
          const sl = slider.getBoundingClientRect();
          const sDelta = Math.abs(ab.top - sl.top);
          if (sDelta > 2.0) {
            issues.push(\`nav-slider top delta: \${sDelta.toFixed(2)}px\`);
          }
        }
      }
    }

    // 4. Right-edge clipping of visible top-level interactive controls
    if (topbar) {
      const tr = topbar.getBoundingClientRect();
      for (const el of topbar.querySelectorAll('button, a, input')) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (r.right > tr.right + eps || r.right > vw + eps) {
          issues.push(\`topbar control clipped right: "\${(el.getAttribute('aria-label') || el.textContent || '').trim()}" right=\${r.right.toFixed(1)} vs \${tr.right.toFixed(1)}\`);
        }
      }
    }

    // 5. Zero-height maps / charts when rendered
    for (const el of document.querySelectorAll('[data-testid="ippure-map"], [data-testid="overview-live-chart"] svg')) {
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      if (style.display !== 'none' && style.visibility !== 'hidden' && r.width > 0 && r.height < 40) {
        issues.push(\`collapsed map/chart height: \${r.height.toFixed(1)}px on \${el.getAttribute('data-testid') || el.tagName}\`);
      }
    }

    // 6. IpPureInspector side-by-side split at 1280x720 on dashboard
    if (ctx.pageId === 'dashboard' && vw >= 1280 && !ctx.variant.collapsed && ctx.variant.uiScale === 1) {
      const split = document.querySelector('[data-testid="ippure-split-layout"]');
      if (split) {
        const cols = getComputedStyle(split).gridTemplateColumns.trim().split(/\\s+/).filter(Boolean);
        if (cols.length < 2) {
          issues.push(\`IpPureInspector not side-by-side at \${vw}x\${vh}: gridTemplateColumns="\${getComputedStyle(split).gridTemplateColumns}"\`);
        }
      }
    }

    // 7. Toolbar button/input height alignment (direct siblings in visible flex toolbars)
    for (const bar of document.querySelectorAll('.sx-card .flex.items-center.gap-2, [data-testid$="-toolbar"]')) {
      const br = bar.getBoundingClientRect();
      if (br.width === 0 || br.height === 0) continue;
      // Skip wrapped multi-row containers
      const directCtrls = Array.from(bar.children).filter(el => {
        if (!['BUTTON', 'INPUT'].includes(el.tagName)) return false;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        // Skip icon-only small toggle/clear buttons (<28px wide)
        if (el.tagName === 'BUTTON' && r.width < 28 && !el.textContent?.trim()) return false;
        return true;
      });
      if (directCtrls.length >= 2) {
        const tops = directCtrls.map(el => el.getBoundingClientRect().top);
        const sameRow = (Math.max(...tops) - Math.min(...tops)) <= 6;
        if (sameRow) {
          const heights = directCtrls.map(el => el.getBoundingClientRect().height);
          const diff = Math.max(...heights) - Math.min(...heights);
          if (diff > 5.5) {
            issues.push(\`toolbar ctrl height mismatch: diff=\${diff.toFixed(1)}px (\${directCtrls.map(e => e.tagName + ':' + Math.round(e.getBoundingClientRect().height)).join(',')})\`);
          }
        }
      }
    }

    // 8. Check Settings Tabs (Tab 1/2/3/4) 2-column grid + no nested sx-card inside sx-card
    if (ctx.pageId.startsWith('settings') && vw >= 1024) {
      const nestedCards = document.querySelectorAll('.sx-card .sx-card');
      if (nestedCards.length > 0) {
        issues.push(\`nested .sx-card inside .sx-card count=\${nestedCards.length}\`);
      }
      const panel = document.querySelector('[role="tabpanel"]');
      if (panel) {
        const cols = getComputedStyle(panel).gridTemplateColumns.trim().split(/\\s+/).filter(Boolean);
        if (cols.length < 2) {
          issues.push(\`Settings tabpanel not 2-col at \${vw}px: "\${getComputedStyle(panel).gridTemplateColumns}"\`);
        }
      }
    }

    return { issues, vw, vh };
  })()`)
}

async function main() {
  if (!fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
    throw new Error(`Missing build output at ${DIST_DIR}. Run pnpm build first.`)
  }
  const chromeBin = findChromeBinary()
  const { server, port } = await startStaticServer(DIST_DIR)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparklex-cdp-audit-'))
  let chrome = null
  let cdp = null

  const runtimeErrors = []
  const findings = []
  let totalChecks = 0

  try {
    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--no-proxy-server',
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-sync',
        '--disable-extensions',
        '--remote-debugging-port=0',
        `--user-data-dir=${tmpDir}`,
        'about:blank'
      ],
      { stdio: 'ignore', windowsHide: true }
    )

    const dbgPort = await waitForDevToolsPort(tmpDir)
    const targetsResp = await fetch(`http://127.0.0.1:${dbgPort}/json/list`)
    const targets = await targetsResp.json()
    const pageTarget = targets.find((t) => t.type === 'page') || targets[0]
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error('Could not find CDP page WebSocket target')
    }

    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl)
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await cdp.send('Network.enable')
    await cdp.send('Fetch.enable', {
      patterns: [{ urlPattern: 'http://*' }, { urlPattern: 'https://*' }]
    })
    cdp.on('Fetch.requestPaused', (params) => {
      const reqUrl = params.request?.url || ''
      const allowedPrefix = `http://127.0.0.1:${port}/`
      if (reqUrl === `http://127.0.0.1:${port}` || reqUrl.startsWith(allowedPrefix)) {
        void cdp.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => undefined)
      } else {
        void cdp.send('Fetch.failRequest', {
          requestId: params.requestId,
          errorReason: 'BlockedByClient'
        }).catch(() => undefined)
      }
    })

    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') {
        const text = (params.args || []).map((a) => a.value ?? a.description ?? '').join(' ')
        // Ignore blocked external HTTPS resource noise from OSM tiles
        if (/ERR_BLOCKED_BY_CLIENT|tile\.openstreetmap\.org|ippure/i.test(text)) return
        runtimeErrors.push(`console.error: ${text}`)
      }
    })
    cdp.on('Runtime.exceptionThrown', (params) => {
      const desc =
        params.exceptionDetails?.exception?.description ||
        params.exceptionDetails?.text ||
        'uncaught exception'
      runtimeErrors.push(`exception: ${desc}`)
    })

    const url = `http://127.0.0.1:${port}/`
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 720,
      deviceScaleFactor: 1,
      mobile: false
    })
    await cdp.send('Page.navigate', { url })
    await sleep(600)
    await waitFrames(cdp, 3)

    // Ensure sidebar nav is visible
    const navReady = await cdp.evaluate(`Boolean(document.querySelector('aside nav button'))`)
    if (!navReady) {
      throw new Error('App sidebar did not render in headless Chromium')
    }

    const variants = [
      { id: 'light-expanded', mode: 'light', collapsed: false, uiScale: 1 },
      { id: 'light-collapsed', mode: 'light', collapsed: true, uiScale: 1 },
      { id: 'dark-expanded', mode: 'dark', collapsed: false, uiScale: 1 },
      { id: 'light-scale125', mode: 'light', collapsed: false, uiScale: 1.25 }
    ]

    for (const variant of variants) {
      await setThemeVariant(cdp, variant)
      for (const vp of VIEWPORTS) {
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: vp.width,
          height: vp.height,
          deviceScaleFactor: 1,
          mobile: false
        })
        await waitFrames(cdp, 2)

        for (const pageId of PAGES) {
          await clickNavPage(cdp, pageId)
          if (pageId === 'settings') {
            for (const tabLabel of ['外观与字体', '界面与模块定制', '代理与内核', '网络与 DNS']) {
              await cdp.evaluate(`(() => {
                const btn = Array.from(document.querySelectorAll('[data-testid="settings-tabs"] button'))
                  .find(el => (el.textContent || '').includes(${JSON.stringify(tabLabel)}));
                if (btn) btn.click();
              })()`)
              await sleep(100)
              await waitFrames(cdp, 2)
              const res = await inspectCurrentPage(cdp, {
                pageId: `settings:${tabLabel}`,
                vp,
                variant
              })
              totalChecks++
              if (res.issues.length > 0) {
                findings.push({
                  page: `settings:${tabLabel}`,
                  viewport: `${vp.width}x${vp.height}`,
                  variant: variant.id,
                  issues: res.issues
                })
              }
            }
          } else {
            const res = await inspectCurrentPage(cdp, { pageId, vp, variant })
            totalChecks++
            if (res.issues.length > 0) {
              findings.push({
                page: pageId,
                viewport: `${vp.width}x${vp.height}`,
                variant: variant.id,
                issues: res.issues
              })
            }
          }
        }
      }
    }

    // Post-pass: key modals, interactive states, and floating widget at 1280x720 (light & dark)
    const postPassCheck = async (label, variantMode, vpLabel, expr) => {
      const issues = await cdp.evaluate(expr)
      totalChecks++
      if (Array.isArray(issues) && issues.length > 0) {
        findings.push({
          page: label,
          viewport: vpLabel,
          variant: `${variantMode}-postpass`,
          issues
        })
      }
    }

    for (const mode of ['light', 'dark']) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 720,
        deviceScaleFactor: 1,
        mobile: false
      })
      await setThemeVariant(cdp, { mode, collapsed: false, uiScale: 1 })
      await clickNavPage(cdp, 'dashboard')

      // 1. CommandPalette (Ctrl+K)
      await cdp.evaluate(`(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
        return true;
      })()`)
      await sleep(150)
      await waitFrames(cdp, 2)
      await postPassCheck('modal:command-palette', mode, '1280x720', `(() => {
        const issues = [];
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const dlg = document.querySelector('[data-testid="command-palette-dialog"]');
        const input = document.querySelector('[data-testid="command-palette-input"]');
        if (!dlg) issues.push('command-palette-dialog missing');
        if (!input) issues.push('command-palette-input missing');
        for (const [name, el] of [['dialog', dlg], ['input', input]]) {
          if (!el) continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) issues.push(\`command-palette \${name} zero rect\`);
          if (r.left < -1.5 || r.top < -1.5 || r.right > vw + 1.5 || r.bottom > vh + 1.5) {
            issues.push(\`command-palette \${name} clipped outside viewport: \${Math.round(r.left)},\${Math.round(r.top)},\${Math.round(r.right)},\${Math.round(r.bottom)}\`);
          }
        }
        const docOverflow = document.documentElement.scrollWidth - vw;
        if (docOverflow > 1.5) issues.push(\`doc horizontal overflow: +\${docOverflow.toFixed(1)}px\`);
        (input || dlg || window).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        return issues;
      })()`)
      await sleep(100)
      await waitFrames(cdp, 2)
      await postPassCheck('modal:command-palette-closed', mode, '1280x720', `(() => {
        return document.querySelector('[data-testid="command-palette-dialog"]')
          ? ['command-palette-dialog remained open after Escape']
          : [];
      })()`)

      // 2. OverridesManagerPanel modal + CodeEditor Ctrl+F
      await clickNavPage(cdp, 'profiles')
      const openedOverride = await cdp.evaluate(`(() => {
        const btn = document.querySelector('[data-testid="overrides-new-yaml-btn"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`)
      await sleep(180)
      await waitFrames(cdp, 2)
      if (openedOverride) {
        await cdp.evaluate(`(() => {
          const ta = document.querySelector('[role="dialog"] textarea');
          if (ta) {
            ta.focus();
            ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
          }
          return Boolean(ta);
        })()`)
        await sleep(120)
        await waitFrames(cdp, 2)
      }
      await postPassCheck('modal:overrides-yaml-editor', mode, '1280x720', `(() => {
        const issues = [];
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        if (!${JSON.stringify(openedOverride)}) {
          issues.push('overrides-new-yaml-btn not found');
          return issues;
        }
        const dlg = document.querySelector('[role="dialog"]');
        const nameInput = document.querySelector('[data-testid="override-name-input"]');
        const searchBar = document.querySelector('[data-testid="code-editor-search-bar"]');
        if (!dlg) issues.push('override modal [role="dialog"] missing');
        if (!nameInput) issues.push('override-name-input missing');
        if (!searchBar) issues.push('code-editor-search-bar missing after Ctrl+F');
        for (const [name, el] of [['dialog', dlg], ['nameInput', nameInput], ['searchBar', searchBar]]) {
          if (!el) continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) issues.push(\`override \${name} zero rect\`);
          if (r.left < -1.5 || r.top < -1.5 || r.right > vw + 1.5 || r.bottom > vh + 1.5) {
            issues.push(\`override \${name} clipped outside viewport: \${Math.round(r.left)},\${Math.round(r.top)},\${Math.round(r.right)},\${Math.round(r.bottom)}\`);
          }
        }
        const docOverflow = document.documentElement.scrollWidth - vw;
        if (docOverflow > 1.5) issues.push(\`doc horizontal overflow: +\${docOverflow.toFixed(1)}px\`);
        const cancelBtn = dlg ? Array.from(dlg.querySelectorAll('button')).find(b => (b.textContent || '').trim() === '取消') : null;
        if (cancelBtn) cancelBtn.click();
        else window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        return issues;
      })()`)
      await sleep(120)
      await waitFrames(cdp, 2)
      await postPassCheck('modal:overrides-yaml-editor-closed', mode, '1280x720', `(() => {
        return document.querySelector('[data-testid="override-name-input"]')
          ? ['override modal remained open after close']
          : [];
      })()`)

      // 3. Profiles YAML editor modal (opened via 更多操作 portal menu)
      const openedProfileYaml = await cdp.evaluate(`(() => {
        const card = document.querySelector('[data-testid^="profile-card-"]');
        if (!card) return false;
        const moreBtn = card.querySelector('button[title="更多操作"]')
          || Array.from(card.querySelectorAll('button')).find(b => (b.getAttribute('aria-label') || '').includes('更多操作'));
        if (!moreBtn) return false;
        moreBtn.click();
        return true;
      })()`)
      let clickedEditYaml = false
      if (openedProfileYaml) {
        await sleep(120)
        await waitFrames(cdp, 2)
        clickedEditYaml = await cdp.evaluate(`(() => {
          const btn = Array.from(document.querySelectorAll('button')).find(b => (b.textContent || '').includes('编辑 YAML'));
          if (!btn) return false;
          btn.click();
          return true;
        })()`)
      }
      await sleep(220)
      await waitFrames(cdp, 2)
      await postPassCheck('modal:profile-yaml-editor', mode, '1280x720', `(() => {
        const issues = [];
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        if (!${JSON.stringify(openedProfileYaml)}) {
          issues.push('profile card 更多操作 button not found');
          return issues;
        }
        if (!${JSON.stringify(clickedEditYaml)}) {
          issues.push('profile portal menu 编辑 YAML button not found');
          return issues;
        }
        const dlg = document.querySelector('[role="dialog"]');
        const editor = document.querySelector('[data-testid="profile-yaml-editor"]');
        if (!dlg) issues.push('profile yaml modal [role="dialog"] missing');
        if (!editor) issues.push('profile-yaml-editor missing');
        for (const [name, el] of [['dialog', dlg], ['editor', editor]]) {
          if (!el) continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) issues.push(\`profile yaml \${name} zero rect\`);
          if (r.left < -1.5 || r.top < -1.5 || r.right > vw + 1.5 || r.bottom > vh + 1.5) {
            issues.push(\`profile yaml \${name} clipped outside viewport: \${Math.round(r.left)},\${Math.round(r.top)},\${Math.round(r.right)},\${Math.round(r.bottom)}\`);
          }
        }
        const docOverflow = document.documentElement.scrollWidth - vw;
        if (docOverflow > 1.5) issues.push(\`doc horizontal overflow: +\${docOverflow.toFixed(1)}px\`);
        const cancelBtn = dlg ? Array.from(dlg.querySelectorAll('button')).find(b => (b.textContent || '').trim() === '取消') : null;
        if (cancelBtn) cancelBtn.click();
        else window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        return issues;
      })()`)
      await sleep(120)
      await waitFrames(cdp, 2)
      await postPassCheck('modal:profile-yaml-editor-closed', mode, '1280x720', `(() => {
        return document.querySelector('[data-testid="profile-yaml-editor"]')
          ? ['profile yaml modal remained open after close']
          : [];
      })()`)

      // 4. Proxies tags modal
      await clickNavPage(cdp, 'proxies')
      const openedTags = await cdp.evaluate(`(() => {
        const btn = document.querySelector('[data-testid="proxies-tags-btn"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`)
      await sleep(180)
      await waitFrames(cdp, 2)
      await postPassCheck('modal:proxies-tags', mode, '1280x720', `(() => {
        const issues = [];
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        if (!${JSON.stringify(openedTags)}) {
          issues.push('proxies-tags-btn not found');
          return issues;
        }
        const modal = document.querySelector('[data-testid="proxies-tags-modal"]');
        const dlg = document.querySelector('[role="dialog"]') || modal;
        if (!modal) issues.push('proxies-tags-modal missing');
        for (const [name, el] of [['dialog', dlg], ['modal', modal]]) {
          if (!el) continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) issues.push(\`proxies-tags \${name} zero rect\`);
          if (r.left < -1.5 || r.top < -1.5 || r.right > vw + 1.5 || r.bottom > vh + 1.5) {
            issues.push(\`proxies-tags \${name} clipped outside viewport: \${Math.round(r.left)},\${Math.round(r.top)},\${Math.round(r.right)},\${Math.round(r.bottom)}\`);
          }
        }
        const docOverflow = document.documentElement.scrollWidth - vw;
        if (docOverflow > 1.5) issues.push(\`doc horizontal overflow: +\${docOverflow.toFixed(1)}px\`);
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        const closeBtn = dlg ? dlg.querySelector('button[aria-label="关闭"], button[aria-label*="关闭"]') : null;
        if (closeBtn) closeBtn.click();
        return issues;
      })()`)
      await sleep(120)
      await waitFrames(cdp, 2)
      await postPassCheck('modal:proxies-tags-closed', mode, '1280x720', `(() => {
        return document.querySelector('[data-testid="proxies-tags-modal"]')
          ? ['proxies-tags-modal remained open after close']
          : [];
      })()`)

      // 5. Logs invalid regex alert
      await clickNavPage(cdp, 'logs')
      await cdp.evaluate(`(() => {
        const toggle = document.querySelector('[data-testid="logs-regex-toggle"]');
        if (toggle && toggle.getAttribute('aria-pressed') !== 'true') toggle.click();
        return Boolean(toggle);
      })()`)
      await sleep(80)
      await waitFrames(cdp, 2)
      await cdp.evaluate(`(() => {
        const input = document.querySelector('main input.sx-input');
        if (!input) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(input, '[unclosed');
        else input.value = '[unclosed';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`)
      await sleep(120)
      await waitFrames(cdp, 2)
      await postPassCheck('state:logs-invalid-regex', mode, '1280x720', `(() => {
        const issues = [];
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const err = document.querySelector('[data-testid="logs-regex-error"]');
        if (!err) {
          issues.push('logs-regex-error missing for invalid regex');
        } else {
          if (err.getAttribute('role') !== 'alert') {
            issues.push(\`logs-regex-error role="\${err.getAttribute('role') || ''}" (expected alert)\`);
          }
          const r = err.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) issues.push('logs-regex-error zero rect');
          if (r.left < -1.5 || r.top < -1.5 || r.right > vw + 1.5 || r.bottom > vh + 1.5) {
            issues.push(\`logs-regex-error clipped outside viewport: \${Math.round(r.left)},\${Math.round(r.top)},\${Math.round(r.right)},\${Math.round(r.bottom)}\`);
          }
        }
        const docOverflow = document.documentElement.scrollWidth - vw;
        if (docOverflow > 1.5) issues.push(\`doc horizontal overflow: +\${docOverflow.toFixed(1)}px\`);
        const input = document.querySelector('main input.sx-input');
        if (input) {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
          if (setter) setter.call(input, '');
          else input.value = '';
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }
        const toggle = document.querySelector('[data-testid="logs-regex-toggle"]');
        if (toggle && toggle.getAttribute('aria-pressed') === 'true') toggle.click();
        return issues;
      })()`)
      await sleep(100)
      await waitFrames(cdp, 2)
    }

    // 6. FloatingWidget (?window=floating-widget) at 340x76 (light & dark)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 340,
      height: 76,
      deviceScaleFactor: 1,
      mobile: false
    })
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/?window=floating-widget` })
    await sleep(450)
    await waitFrames(cdp, 3)
    for (const mode of ['light', 'dark']) {
      await cdp.evaluate(`(() => {
        const root = document.documentElement;
        if (${JSON.stringify(mode)} === 'dark') {
          root.setAttribute('data-theme', 'dark');
          root.setAttribute('data-mode', 'dark');
          root.classList.add('dark');
        } else {
          root.setAttribute('data-theme', 'light');
          root.setAttribute('data-mode', 'light');
          root.classList.remove('dark');
        }
        return true;
      })()`)
      await sleep(100)
      await waitFrames(cdp, 2)
      await postPassCheck('window:floating-widget', mode, '340x76', `(() => {
        const issues = [];
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const required = [
          'floating-widget',
          'floating-widget-mode',
          'floating-widget-sysproxy',
          'floating-widget-open-main',
          'floating-widget-close'
        ];
        for (const id of required) {
          const el = document.querySelector(\`[data-testid="\${id}"]\`);
          if (!el) {
            issues.push(\`missing [data-testid="\${id}"]\`);
            continue;
          }
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) {
            issues.push(\`\${id} zero rect\`);
          }
          if (r.left < -1.5 || r.top < -1.5 || r.right > vw + 1.5 || r.bottom > vh + 1.5) {
            issues.push(\`\${id} clipped outside viewport: \${Math.round(r.left)},\${Math.round(r.top)},\${Math.round(r.right)},\${Math.round(r.bottom)} vs \${vw}x\${vh}\`);
          }
        }
        const docOverflowX = document.documentElement.scrollWidth - vw;
        if (docOverflowX > 1.5) issues.push(\`floating-widget doc X overflow: +\${docOverflowX.toFixed(1)}px\`);
        const docOverflowY = document.documentElement.scrollHeight - vh;
        if (docOverflowY > 1.5) issues.push(\`floating-widget doc Y overflow: +\${docOverflowY.toFixed(1)}px\`);
        return issues;
      })()`)
    }

    const report = {
      ok: runtimeErrors.length === 0 && findings.length === 0,
      chromeBin,
      totalChecks,
      runtimeErrors,
      findingsCount: findings.length,
      findings: findings.slice(0, 80)
    }
    console.log(JSON.stringify(report, null, 2))
    if (!report.ok) {
      process.exitCode = 1
    }
  } finally {
    if (cdp) cdp.close()
    await killProcessTree(chrome?.pid)
    server.close()
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {
      // ignore Windows handle release race
    }
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
