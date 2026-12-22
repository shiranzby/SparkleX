import yaml from 'js-yaml'

export const JS_OVERRIDE_TIMEOUT_MS = 1500
export const MAX_RENDERED_YAML_BYTES = 4 * 1024 * 1024

export interface JsSandboxResult {
  ok: boolean
  yaml?: string
  error?: string
  elapsedMs: number
}

/**
 * Generates an isolated zero-network Blob Web Worker script.
 * Does NOT use `new Function` or `eval`, so it runs cleanly under strict CSP
 * (`script-src 'self'; worker-src blob:;`) with zero `'unsafe-eval'`.
 */
export function buildSandboxedWorkerSource(userScript: string): string {
  return [
    "'use strict';",
    '{',
    '  const BLOCKED = [',
    "    'fetch', 'XMLHttpRequest', 'WebSocket', 'WebTransport', 'EventSource', 'importScripts',",
    "    'navigator', 'caches', 'indexedDB', 'BroadcastChannel', 'Worker',",
    "    'SharedWorker', 'MessageChannel', 'FileReaderSync', 'WebAssembly'",
    '  ];',
    '  const __sxPost = self.postMessage.bind(self);',
    '  const __sxStringify = JSON.stringify.bind(JSON);',
    '  const __sxAdd = self.addEventListener.bind(self);',
    '  // Walk FULL prototype chain (including WorkerGlobalScope.prototype) BEFORE user code runs.',
    '  // Keep __sxPost/__sxStringify/__sxAdd block-scoped so userScript cannot reference or spoof them.',
    '  for (let target = self; target && target !== Object.prototype; target = Object.getPrototypeOf(target)) {',
    "    for (const name of [...BLOCKED, 'postMessage', 'addEventListener', 'removeEventListener', 'onmessage']) {",
    '      try {',
    '        Object.defineProperty(target, name, { value: undefined, writable: false, configurable: false });',
    '      } catch {',
    '        try { target[name] = undefined; } catch {}',
    '      }',
    '    }',
    '  }',
    "  __sxAdd('message', function (ev) {",
    '    try {',
    '      const __sxInput = ev.data && ev.data.config;',
    "      if (typeof __sxRunMain !== 'function') {",
    "        throw new Error('JS 覆写必须声明 function main(config) { return config; }');",
    '      }',
    '      const __sxResult = __sxRunMain(__sxInput);',
    "      if (!__sxResult || typeof __sxResult !== 'object' || Array.isArray(__sxResult)) {",
    "        __sxPost({ ok: false, error: 'main(config) 必须返回配置对象 (Object)' });",
    '        return;',
    '      }',
    '      __sxPost({ ok: true, configJson: __sxStringify(__sxResult) });',
    '    } catch (err) {',
    "      __sxPost({ ok: false, error: err && err.message ? String(err.message) : String(err) });",
    '    }',
    '  });',
    '}',
    'function __sxRunMain(config, fetch, XMLHttpRequest, WebSocket, WebTransport, EventSource, importScripts, navigator, caches, indexedDB, BroadcastChannel, Worker, SharedWorker, MessageChannel, FileReaderSync, WebAssembly, postMessage, addEventListener, removeEventListener, onmessage, self, globalThis) {',
    '  "use strict";',
    userScript,
    '  if (typeof main !== "function") {',
    '    throw new Error("JS 覆写必须声明 function main(config) { return config; }");',
    '  }',
    '  return main(config);',
    '}'
  ].join('\n')
}

/**
 * Computes a deterministic top-level key patch (`changedKey: newVal`, `-deletedKey: true`)
 * so JS overrides merge cleanly via Rust `merge_yaml_values` without clobbering earlier
 * YAML/JS overrides or freezing unchanged subscription proxies.
 */
export function computeConfigPatchObject(
  beforeObj: Record<string, unknown>,
  afterObj: Record<string, unknown>
): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  const beforeKeys = new Set(Object.keys(beforeObj))
  const afterKeys = new Set(Object.keys(afterObj))

  for (const key of beforeKeys) {
    if (!afterKeys.has(key) && !key.startsWith('-')) {
      patch[`-${key}`] = true
    }
  }
  for (const key of afterKeys) {
    const prevJson = JSON.stringify(beforeObj[key])
    const nextJson = JSON.stringify(afterObj[key])
    if (prevJson !== nextJson) {
      patch[key] = afterObj[key]
    }
  }
  return patch
}

export async function runJsOverrideInSandbox(
  baseYaml: string,
  userScript: string,
  timeoutMs = JS_OVERRIDE_TIMEOUT_MS
): Promise<JsSandboxResult> {
  const startedAt = Date.now()
  if (!userScript.trim()) {
    return { ok: false, error: 'JS 覆写脚本不能为空', elapsedMs: Date.now() - startedAt }
  }
  if (typeof Worker === 'undefined' || typeof Blob === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return {
      ok: false,
      error: '当前运行环境不支持 Web Worker 沙箱（请在桌面端执行 JS 覆写）',
      elapsedMs: Date.now() - startedAt
    }
  }

  let parsedObj: Record<string, unknown>
  try {
    const raw = yaml.load(baseYaml || '{}', { schema: yaml.JSON_SCHEMA })
    parsedObj =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (JSON.parse(JSON.stringify(raw)) as Record<string, unknown>)
        : {}
  } catch (e) {
    return {
      ok: false,
      error: `基础订阅 YAML 解析失败：${String(e)}`,
      elapsedMs: Date.now() - startedAt
    }
  }

  const workerCode = buildSandboxedWorkerSource(userScript)
  const blob = new Blob([workerCode], { type: 'text/javascript' })
  const blobUrl = URL.createObjectURL(blob)

  return new Promise<JsSandboxResult>((resolve) => {
    let settled = false
    let worker: Worker | null = null
    const finish = (res: JsSandboxResult) => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      try {
        worker?.terminate()
      } catch {
        // ignore termination error
      }
      URL.revokeObjectURL(blobUrl)
      resolve(res)
    }

    const timer = setTimeout(() => {
      finish({
        ok: false,
        error: `JS 覆写执行超时（已强制终止，上限 ${timeoutMs}ms）`,
        elapsedMs: Date.now() - startedAt
      })
    }, timeoutMs)

    try {
      worker = new Worker(blobUrl)
    } catch (e) {
      finish({
        ok: false,
        error: `创建 JS 沙箱 Worker 失败：${String(e)}`,
        elapsedMs: Date.now() - startedAt
      })
      return
    }

    worker.onmessage = (ev: MessageEvent<{ ok: boolean; configJson?: string; error?: string }>) => {
      const data = ev.data
      if (!data || !data.ok || typeof data.configJson !== 'string') {
        finish({
          ok: false,
          error: data?.error || 'JS 覆写返回异常',
          elapsedMs: Date.now() - startedAt
        })
        return
      }
      try {
        const nextObj = JSON.parse(data.configJson)
        if (!nextObj || typeof nextObj !== 'object' || Array.isArray(nextObj)) {
          throw new Error('返回值必须是 YAML mapping 对象')
        }
        const patchObj = computeConfigPatchObject(
          parsedObj,
          nextObj as Record<string, unknown>
        )
        const dumped = yaml.dump(patchObj, { lineWidth: 120, noRefs: true })
        const byteLen = new TextEncoder().encode(dumped).byteLength
        if (byteLen > MAX_RENDERED_YAML_BYTES) {
          throw new Error('JS 覆写渲染补丁超过 4 MiB 安全上限')
        }
        finish({ ok: true, yaml: dumped, elapsedMs: Date.now() - startedAt })
      } catch (e) {
        finish({
          ok: false,
          error: `输出 YAML 校验失败：${String(e)}`,
          elapsedMs: Date.now() - startedAt
        })
      }
    }

    worker.onerror = (ev) => {
      finish({
        ok: false,
        error: ev.message || 'JS 沙箱语法或执行错误',
        elapsedMs: Date.now() - startedAt
      })
    }

    try {
      worker.postMessage({ config: parsedObj })
    } catch (e) {
      finish({
        ok: false,
        error: `向沙箱发送配置失败：${String(e)}`,
        elapsedMs: Date.now() - startedAt
      })
    }
  })
}
