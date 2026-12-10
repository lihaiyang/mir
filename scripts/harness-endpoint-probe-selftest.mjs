#!/usr/bin/env node
/**
 * Harness 接口连通性测试（`acp:test-harness-endpoint`）的离线自测。
 *
 * 用 esbuild 把 `src/main/acp/harnessProbe.ts` 打成一个临时 ESM 模块，再起本地假接口，
 * 覆盖：成功路径（200 + 延迟）、Bearer 头、候选地址回落（裸域名 → /v1/models）、
 * 401/403 鉴权失败、5xx、404 全部落空、超时（AbortController 生效）、非法地址，
 * 以及「apiKey 绝不出现在返回值里」。
 *
 * 运行：node scripts/harness-endpoint-probe-selftest.mjs
 * 退出码 0 = 全过，1 = 有失败。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const workDir = mkdtempSync(join(tmpdir(), 'harness-endpoint-probe-'))
const bundlePath = join(workDir, 'harnessProbe.mjs')

/**
 * 自测总超时保底（默认 180s，可用 MIR_SELFTEST_WATCHDOG_MS 覆盖）。
 *
 * 本脚本有一条用例在测「AbortController 超时」：若被测实现没有真的中断请求，
 * 该用例会永久等待（验收时已用反事实改造复现），因此必须自带总超时 + 强制退出。
 */
const WATCHDOG_MS = Number(process.env.MIR_SELFTEST_WATCHDOG_MS ?? '180000')
const watchdog = setTimeout(() => {
  console.error(
    `✗ 自测总超时（${WATCHDOG_MS}ms）——被测实现可能没有真的中断请求（AbortController 失效）`
  )
  process.exit(1)
}, WATCHDOG_MS)
watchdog.unref?.()

function bundleModule() {
  execFileSync(
    join(root, 'node_modules', '.bin', 'esbuild'),
    [
      join(root, 'src', 'main', 'acp', 'harnessProbe.ts'),
      '--bundle',
      '--format=esm',
      '--platform=node',
      '--target=node20',
      `--outfile=${bundlePath}`,
      '--log-level=warning'
    ],
    { stdio: 'inherit' }
  )
}

/* ------------------------------- 断言工具 ------------------------------- */

const results = []

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

async function check(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log(`✓ ${name}`)
  } catch (error) {
    results.push({ name, ok: false, error })
    console.log(`✗ ${name}\n    ${error instanceof Error ? error.message : String(error)}`)
  }
}

/* ------------------------------- 假接口工具 ------------------------------ */

function json(res, body, status = 200) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify(body))
}

async function startServer(handler) {
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((error) => {
      res.statusCode = 500
      res.end(String(error))
    })
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((done) => {
        server.closeAllConnections?.()
        server.close(done)
      })
  }
}

/* --------------------------------- 用例 --------------------------------- */

async function main() {
  bundleModule()
  const { testHarnessEndpoint, harnessProbeCandidates } = await import(pathToFileURL(bundlePath).href)

  await check('候选地址推导：/v1 根地址只补 /models，裸域名补 /models 与 /v1/models', async () => {
    const versioned = harnessProbeCandidates('https://api.deepseek.com/v1/')
    const bare = harnessProbeCandidates('https://api.openai.com')
    const already = harnessProbeCandidates('https://x.test/v1/models')
    const empty = harnessProbeCandidates('   ')
    if (JSON.stringify(versioned) !== JSON.stringify(['https://api.deepseek.com/v1/models'])) {
      throw new Error(`versioned: ${JSON.stringify(versioned)}`)
    }
    if (
      JSON.stringify(bare) !==
      JSON.stringify(['https://api.openai.com/models', 'https://api.openai.com/v1/models'])
    ) {
      throw new Error(`bare: ${JSON.stringify(bare)}`)
    }
    if (JSON.stringify(already) !== JSON.stringify(['https://x.test/v1/models'])) {
      throw new Error(`already: ${JSON.stringify(already)}`)
    }
    if (empty.length !== 0) throw new Error(`empty: ${JSON.stringify(empty)}`)
  })

  await check('成功路径：200 → ok + status + latencyMs（且带上 Bearer 头）', async () => {
    let seenAuth = ''
    let seenPath = ''
    const server = await startServer((req, res) => {
      seenAuth = req.headers.authorization ?? ''
      seenPath = req.url ?? ''
      json(res, { object: 'list', data: [{ id: 'alpha' }] })
    })
    try {
      const result = await testHarnessEndpoint({ baseUrl: `${server.url}/v1`, apiKey: 'sk-secret-123' })
      assert(result.ok === true, `expected ok, got ${JSON.stringify(result)}`)
      assert(result.status === 200, `status: ${result.status}`)
      assert(typeof result.latencyMs === 'number' && result.latencyMs >= 0, `latency: ${result.latencyMs}`)
      assert(seenAuth === 'Bearer sk-secret-123', `auth header: ${seenAuth}`)
      assert(seenPath === '/v1/models', `path: ${seenPath}`)
      assert(!JSON.stringify(result).includes('sk-secret-123'), '返回值泄漏了 apiKey')
    } finally {
      await server.close()
    }
  })

  await check('候选回落：裸域名 /models 404 → 自动改试 /v1/models 成功', async () => {
    const seen = []
    const server = await startServer((req, res) => {
      seen.push(req.url)
      if (req.url === '/v1/models') return json(res, { data: [{ id: 'alpha' }] })
      res.statusCode = 404
      res.end('not found')
    })
    try {
      const result = await testHarnessEndpoint({ baseUrl: server.url })
      assert(result.ok === true, `expected ok, got ${JSON.stringify(result)}`)
      assert(result.status === 200, `status: ${result.status}`)
      assert(seen.includes('/models') && seen.includes('/v1/models'), `paths: ${JSON.stringify(seen)}`)
    } finally {
      await server.close()
    }
  })

  await check('鉴权失败：401 → ok:false + status + 可读错误，且不含密钥', async () => {
    const server = await startServer((_req, res) => {
      res.statusCode = 401
      res.end('unauthorized')
    })
    try {
      const result = await testHarnessEndpoint({ baseUrl: `${server.url}/v1`, apiKey: 'sk-leak-me' })
      assert(result.ok === false, `expected failure, got ${JSON.stringify(result)}`)
      assert(result.status === 401, `status: ${result.status}`)
      assert(/401|鉴权/.test(result.error ?? ''), `error: ${result.error}`)
      assert(!JSON.stringify(result).includes('sk-leak-me'), '返回值泄漏了 apiKey')
    } finally {
      await server.close()
    }
  })

  await check('服务端错误：500 → ok:false + 明确错误', async () => {
    const server = await startServer((_req, res) => {
      res.statusCode = 500
      res.end('boom')
    })
    try {
      const result = await testHarnessEndpoint({ baseUrl: `${server.url}/v1` })
      assert(result.ok === false, `expected failure, got ${JSON.stringify(result)}`)
      assert(result.status === 500, `status: ${result.status}`)
      assert(/500|服务端/.test(result.error ?? ''), `error: ${result.error}`)
    } finally {
      await server.close()
    }
  })

  await check('全 404：ok:false + 提示地址可能不对', async () => {
    const server = await startServer((_req, res) => {
      res.statusCode = 404
      res.end('nope')
    })
    try {
      const result = await testHarnessEndpoint({ baseUrl: server.url })
      assert(result.ok === false, `expected failure, got ${JSON.stringify(result)}`)
      assert(/404/.test(result.error ?? ''), `error: ${result.error}`)
    } finally {
      await server.close()
    }
  })

  await check('超时：服务端不回包 → AbortController 生效，按 timeoutMs 返回', async () => {
    const server = await startServer(() => {
      // 故意不响应，让客户端超时
    })
    try {
      const startedAt = Date.now()
      const result = await testHarnessEndpoint({ baseUrl: `${server.url}/v1`, timeoutMs: 1000 })
      const elapsed = Date.now() - startedAt
      assert(result.ok === false, `expected failure, got ${JSON.stringify(result)}`)
      assert(/超时/.test(result.error ?? ''), `error: ${result.error}`)
      assert(elapsed < 5000, `超时没有被及时中断，耗时 ${elapsed}ms`)
      assert(typeof result.latencyMs === 'number' && result.latencyMs >= 900, `latency: ${result.latencyMs}`)
    } finally {
      await server.close()
    }
  })

  await check('非法输入：空地址 / 非 http(s) 直接拒绝（不发请求）', async () => {
    const empty = await testHarnessEndpoint({ baseUrl: '   ' })
    assert(empty.ok === false && /接口地址/.test(empty.error ?? ''), `empty: ${JSON.stringify(empty)}`)
    const ftp = await testHarnessEndpoint({ baseUrl: 'ftp://example.com/v1' })
    assert(ftp.ok === false && /http/.test(ftp.error ?? ''), `ftp: ${JSON.stringify(ftp)}`)
    const missing = await testHarnessEndpoint(undefined)
    assert(missing.ok === false, `undefined payload: ${JSON.stringify(missing)}`)
  })

  await check('连接被拒（端口没人监听）→ ok:false + 传输层错误', async () => {
    const server = await startServer((_req, res) => res.end('x'))
    const url = server.url
    await server.close()
    const result = await testHarnessEndpoint({ baseUrl: `${url}/v1`, timeoutMs: 2000 })
    assert(result.ok === false, `expected failure, got ${JSON.stringify(result)}`)
    assert(Boolean(result.error), '缺少错误信息')
  })

  /* ------------------------------- 汇总 --------------------------------- */
  const failed = results.filter((item) => !item.ok)
  console.log('─'.repeat(60))
  if (failed.length === 0) {
    console.log(`ALL PASS — ${results.length} checks in ${((Date.now() - startedAt) / 1000).toFixed(2)}s`)
  } else {
    console.log(`FAILED — ${failed.length}/${results.length} checks`)
    for (const item of failed) console.log(`  ✗ ${item.name}`)
  }
  return failed.length
}

const startedAt = Date.now()

let exitCode = 1
try {
  const failed = await main()
  exitCode = failed === 0 ? 0 : 1
} catch (error) {
  console.error(error)
  exitCode = 1
} finally {
  clearTimeout(watchdog)
  rmSync(workDir, { recursive: true, force: true })
}

// 强制退出：不让任何残留句柄（未关闭的 server / socket）拖住脚本。
process.exit(exitCode)
