#!/usr/bin/env node
/**
 * 全局网络代理共享模块自动化自测（纯 Node，不启动 Electron）。
 *
 * 覆盖场景：
 *   1. normalizeProxyConfig：默认值、兼容 url 字段、粘贴完整 URL 自动识别协议（http/https/socks5/socks4/socks/socks5h/socks4a）；
 *   2. buildProxyUrl & parseProxyEndpoint：标准输出、IPv6 与端口校验；
 *   3. toElectronProxyConfig：direct / system / custom（含 bypass 规范化）；
 *   4. buildProxyEnv：direct 清环境变量、system 保持宿主机不变、custom 写入 HTTP/HTTPS/ALL/NO_PROXY（大小写不敏感地过滤 <local>）；
 *   5. parseBypassList / formatBypassList / normalizeBypassString：按行编辑器的多分隔符拆分、
 *      保序去重、空串语义与默认值往返；isValidBypassEntry 宽松白名单校验。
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
    DEFAULT_PROXY_BYPASS,
    normalizeProxyConfig,
    parseProxyInput,
    parseProxyEndpoint,
    parseBypassList,
    formatBypassList,
    normalizeBypassString,
    isValidBypassEntry,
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

    // `<local>` 的剔除必须大小写不敏感：`<LOCAL>` 不能被当普通域名写进 NO_PROXY
    const customUpperLocalEnv = buildProxyEnv(
      { mode: 'custom', protocol: 'http', host: '127.0.0.1:7899', bypass: '<LOCAL>' },
      { PATH: '/usr/bin' }
    )
    const customUpperLocalMixedEnv = buildProxyEnv(
      { mode: 'custom', protocol: 'http', host: '127.0.0.1:7899', bypass: '<LOCAL>,localhost' },
      { PATH: '/usr/bin' }
    )
    check(
      '4e 大写 <LOCAL> 同样被剔除（仅含 <LOCAL> 时不写 NO_PROXY，混写时只保留其它条目）',
      customUpperLocalEnv.NO_PROXY === undefined &&
        customUpperLocalEnv.no_proxy === undefined &&
        customUpperLocalMixedEnv.NO_PROXY === 'localhost' &&
        customUpperLocalMixedEnv.no_proxy === 'localhost',
      JSON.stringify({ customUpperLocalEnv, customUpperLocalMixedEnv })
    )
  }

  // --- 5. 绕过地址规则列表（按行编辑器底层）---
  {
    const newline = parseBypassList('localhost\n127.0.0.1\n<local>')
    check(
      '5a parseBypassList 支持换行分隔（每行一条）',
      JSON.stringify(newline) === JSON.stringify(['localhost', '127.0.0.1', '<local>']),
      JSON.stringify(newline)
    )

    const semicolon = parseBypassList('localhost; 127.0.0.1, <local>')
    check(
      '5b parseBypassList 支持分号 + 逗号混用并去首尾空白',
      JSON.stringify(semicolon) === JSON.stringify(['localhost', '127.0.0.1', '<local>']),
      JSON.stringify(semicolon)
    )

    const repeated = parseBypassList('localhost,127.0.0.1,localhost , 127.0.0.1')
    check(
      '5c parseBypassList 保序去重',
      JSON.stringify(repeated) === JSON.stringify(['localhost', '127.0.0.1']),
      JSON.stringify(repeated)
    )

    const casing = parseBypassList('LocalHost, localhost, EXAMPLE.com')
    check(
      '5d parseBypassList 大小写不敏感去重且保留首次出现的写法',
      JSON.stringify(casing) === JSON.stringify(['LocalHost', 'EXAMPLE.com']),
      JSON.stringify(casing)
    )

    const trailing = parseBypassList('localhost,,127.0.0.1,\n;')
    check(
      '5e parseBypassList 忽略尾随/连续分隔符产生的空项',
      JSON.stringify(trailing) === JSON.stringify(['localhost', '127.0.0.1']),
      JSON.stringify(trailing)
    )

    check('5f parseBypassList("") 为空列表', parseBypassList('').length === 0)
    check('5g formatBypassList 输出英文逗号分隔', formatBypassList(['a', 'b']) === 'a,b')
    check(
      '5h formatBypassList 顺带去重去空',
      formatBypassList(['a', ' a ', '', 'b']) === 'a,b',
      formatBypassList(['a', ' a ', '', 'b'])
    )

    check('5i normalizeBypassString("") 仍为空串（不绕过任何地址）', normalizeBypassString('') === '')
    check(
      '5j normalizeBypassString 把分号/换行写法规范化为英文逗号',
      normalizeBypassString('localhost; 127.0.0.1,\n<local>') === 'localhost,127.0.0.1,<local>',
      normalizeBypassString('localhost; 127.0.0.1,\n<local>')
    )
    check(
      '5k normalizeBypassString(DEFAULT_PROXY_BYPASS) 是不动点',
      normalizeBypassString(DEFAULT_PROXY_BYPASS) === DEFAULT_PROXY_BYPASS,
      normalizeBypassString(DEFAULT_PROXY_BYPASS)
    )
    check(
      '5l <local> 不被拆分/丢失',
      parseBypassList(DEFAULT_PROXY_BYPASS).includes('<local>') &&
        formatBypassList(parseBypassList(DEFAULT_PROXY_BYPASS)) === DEFAULT_PROXY_BYPASS,
      JSON.stringify(parseBypassList(DEFAULT_PROXY_BYPASS))
    )

    const emptyBypass = normalizeProxyConfig({ mode: 'custom', host: '127.0.0.1:7899', bypass: '' })
    check(
      '5m normalizeProxyConfig 保持空 bypass 为空串（不被默认值覆盖）',
      emptyBypass.bypass === '',
      JSON.stringify(emptyBypass)
    )

    const multilineBypass = normalizeProxyConfig({
      mode: 'custom',
      host: '127.0.0.1:7899',
      bypass: 'localhost\n127.0.0.1\n<local>'
    })
    check(
      '5n normalizeProxyConfig 把多行 bypass 规范化为 canonical 逗号串',
      multilineBypass.bypass === 'localhost,127.0.0.1,<local>',
      JSON.stringify(multilineBypass)
    )

    const allowed = ['<local>', 'localhost', '.example.com', '*.example.com', '10.0.0.0/8', '1.2.3.4', '1.2.3.4:8080', '[::1]:8080', '::1', 'fe80::/10']
    const rejected = ['bad host', 'http://example.com', 'example.com/path', '.', '*', 'a b']
    check(
      '5o isValidBypassEntry 放行 <local>/域名/通配/IP/CIDR/端口',
      allowed.every((v) => isValidBypassEntry(v) === true),
      JSON.stringify(allowed.filter((v) => !isValidBypassEntry(v)))
    )
    check(
      '5p isValidBypassEntry 拒绝空格 / :// / 非 CIDR 的斜杠 / 纯点',
      rejected.every((v) => isValidBypassEntry(v) === false),
      JSON.stringify(rejected.filter((v) => isValidBypassEntry(v)))
    )
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}

console.log(`\nSummary: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
