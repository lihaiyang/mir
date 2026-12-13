#!/usr/bin/env node
/**
 * 全局网络代理共享模块自动化自测（纯 Node，不启动 Electron）。
 *
 * 覆盖场景：
 *   1. normalizeProxyConfig：默认值、兼容 url 字段、粘贴完整 URL 自动识别协议（http/https/socks5/socks4/socks/socks5h/socks4a）；
 *   2. buildProxyUrl & parseProxyEndpoint：标准输出、IPv6 与端口校验；
 *   3. toElectronProxyConfig：direct / system / custom（含 bypass 规范化）；
 *   4. buildProxyEnv：direct 清环境变量、system 保持宿主机不变、custom 写入 HTTP/HTTPS/ALL/NO_PROXY（过滤 <local>）。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-proxy-selftest-'))
const require = createRequire(import.meta.url)

let passed = 0
let failed = 0

function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`  PASS  ${name}`)
  } else {
    failed++
    console.error(`  FAIL  ${name}${detail ? ` -> ${detail}` : ''}`)
  }
}

try {
  const outFile = join(work, 'proxy.cjs')
  execFileSync(
    join(root, 'node_modules/.bin/esbuild'),
    [
      join(root, 'src/shared/proxy.ts'),
      '--bundle',
      '--platform=node',
      '--format=cjs',
      `--outfile=${outFile}`
    ],
    { cwd: root, stdio: 'pipe' }
  )

  const {
    DEFAULT_NETWORK_PROXY_CONFIG,
    normalizeProxyConfig,
    parseProxyInput,
    parseProxyEndpoint,
    buildProxyUrl,
    toElectronProxyConfig,
    buildProxyEnv
  } = require(outFile)

  // --- 1. 默认值与规范化 ---
  {
    const def = normalizeProxyConfig(undefined)
    check(
      '1a normalizeProxyConfig(undefined) 返回默认 system 配置',
      def.mode === 'system' &&
        def.protocol === 'http' &&
        def.host === '' &&
        def.bypass === DEFAULT_NETWORK_PROXY_CONFIG.bypass,
      JSON.stringify(def)
    )

    const pastedSocks = normalizeProxyConfig({
      mode: 'custom',
      protocol: 'http',
      host: 'socks5://127.0.0.1:7899/'
    })
    check(
      '1b 粘贴 socks5://127.0.0.1:7899/ 自动识别协议为 socks5 并剥离前缀和尾部斜杠',
      pastedSocks.mode === 'custom' &&
        pastedSocks.protocol === 'socks5' &&
        pastedSocks.host === '127.0.0.1:7899',
      JSON.stringify(pastedSocks)
    )

    const pastedSocks5h = parseProxyInput('socks5h://127.0.0.1:1080', 'http')
    check(
      '1c parseProxyInput 识别 socks5h:// 为 socks5',
      pastedSocks5h.protocolDetected === true &&
        pastedSocks5h.protocol === 'socks5' &&
        pastedSocks5h.host === '127.0.0.1:1080',
      JSON.stringify(pastedSocks5h)
    )

    const pastedSocks4 = normalizeProxyConfig({
      mode: 'custom',
      url: 'socks4://10.0.0.2:1080'
    })
    check(
      '1d 兼容 url 字段并识别 socks4 协议',
      pastedSocks4.protocol === 'socks4' && pastedSocks4.host === '10.0.0.2:1080',
      JSON.stringify(pastedSocks4)
    )
  }

  // --- 2. buildProxyUrl & parseProxyEndpoint ---
  {
    const httpUrl = buildProxyUrl({
      mode: 'custom',
      protocol: 'https',
      host: 'proxy.example.com:8443',
      bypass: ''
    })
    check('2a buildProxyUrl 输出 https://proxy.example.com:8443', httpUrl === 'https://proxy.example.com:8443', httpUrl)

    const ep = parseProxyEndpoint({
      mode: 'custom',
      protocol: 'socks5',
      host: '127.0.0.1:7899',
      bypass: ''
    })
    check(
      '2b parseProxyEndpoint 解析 hostname 和 port',
      ep !== null && ep.hostname === '127.0.0.1' && ep.port === 7899 && ep.protocol === 'socks5',
      JSON.stringify(ep)
    )

    const invalidEp = parseProxyEndpoint({
      mode: 'custom',
      protocol: 'http',
      host: '127.0.0.1:99999',
      bypass: ''
    })
    check('2c parseProxyEndpoint 拒绝越界端口 99999', invalidEp === null, JSON.stringify(invalidEp))
  }

  // --- 3. toElectronProxyConfig ---
  {
    const direct = toElectronProxyConfig({
      mode: 'direct',
      protocol: 'http',
      host: '127.0.0.1:7899',
      bypass: 'localhost'
    })
    check('3a direct 模式映射为 { mode: "direct" }', direct.mode === 'direct' && !direct.proxyRules, JSON.stringify(direct))

    const system = toElectronProxyConfig({
      mode: 'system',
      protocol: 'http',
      host: '127.0.0.1:7899',
      bypass: 'localhost'
    })
    check('3b system 模式映射为 { mode: "system" }', system.mode === 'system' && !system.proxyRules, JSON.stringify(system))

    const custom = toElectronProxyConfig({
      mode: 'custom',
      protocol: 'socks5',
      host: '127.0.0.1:7899',
      bypass: 'localhost; 127.0.0.1, <local>'
    })
    check(
      '3c custom 模式映射为 fixed_servers + proxyRules + proxyBypassRules',
      custom.mode === 'fixed_servers' &&
        custom.proxyRules === 'socks5://127.0.0.1:7899' &&
        custom.proxyBypassRules === 'localhost,127.0.0.1,<local>',
      JSON.stringify(custom)
    )
  }

  // --- 4. buildProxyEnv ---
  {
    const baseEnv = {
      PATH: '/usr/bin',
      HTTP_PROXY: 'http://old:8080',
      http_proxy: 'http://old:8080',
      HTTPS_PROXY: 'http://old:8080',
      https_proxy: 'http://old:8080',
      ALL_PROXY: 'socks5://old:1080',
      all_proxy: 'socks5://old:1080',
      NO_PROXY: 'example.com',
      no_proxy: 'example.com'
    }

    const directEnv = buildProxyEnv(
      { mode: 'direct', protocol: 'http', host: '', bypass: '' },
      baseEnv
    )
    check(
      '4a direct 模式显式清除全部代理环境变量且保留 PATH',
      directEnv.PATH === '/usr/bin' &&
        directEnv.HTTP_PROXY === undefined &&
        directEnv.http_proxy === undefined &&
        directEnv.HTTPS_PROXY === undefined &&
        directEnv.https_proxy === undefined &&
        directEnv.ALL_PROXY === undefined &&
        directEnv.all_proxy === undefined &&
        directEnv.NO_PROXY === undefined &&
        directEnv.no_proxy === undefined,
      JSON.stringify(directEnv)
    )

    const systemEnv = buildProxyEnv(
      { mode: 'system', protocol: 'http', host: '', bypass: '' },
      baseEnv
    )
    check(
      '4b system 模式保持宿主机原有环境变量不变',
      systemEnv.HTTP_PROXY === 'http://old:8080' && systemEnv.ALL_PROXY === 'socks5://old:1080',
      JSON.stringify(systemEnv)
    )

    const customHttpEnv = buildProxyEnv(
      { mode: 'custom', protocol: 'http', host: '127.0.0.1:7899', bypass: 'localhost,127.0.0.1,<local>' },
      { PATH: '/usr/bin' }
    )
    check(
      '4c custom http 模式写入 HTTP_PROXY/HTTPS_PROXY/ALL_PROXY 及过滤 <local> 后的 NO_PROXY',
      customHttpEnv.HTTP_PROXY === 'http://127.0.0.1:7899' &&
        customHttpEnv.https_proxy === 'http://127.0.0.1:7899' &&
        customHttpEnv.ALL_PROXY === 'http://127.0.0.1:7899' &&
        customHttpEnv.NO_PROXY === 'localhost,127.0.0.1' &&
        customHttpEnv.no_proxy === 'localhost,127.0.0.1',
      JSON.stringify(customHttpEnv)
    )

    const customSocksEnv = buildProxyEnv(
      { mode: 'custom', protocol: 'socks5', host: '127.0.0.1:7899', bypass: '<local>' },
      { PATH: '/usr/bin' }
    )
    check(
      '4d custom socks5 模式写入 socks5:// 环境变量且绕过仅含 <local> 时不写空 NO_PROXY',
      customSocksEnv.ALL_PROXY === 'socks5://127.0.0.1:7899' &&
        customSocksEnv.HTTP_PROXY === 'socks5://127.0.0.1:7899' &&
        customSocksEnv.HTTPS_PROXY === 'socks5://127.0.0.1:7899' &&
        customSocksEnv.NO_PROXY === undefined,
      JSON.stringify(customSocksEnv)
    )
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}

console.log(`\nSummary: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
