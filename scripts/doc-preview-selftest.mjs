#!/usr/bin/env node
/**
 * doc-preview:selftest — 文档预览（pdf / docx / doc / html）离线自测。
 *
 * 覆盖范围（不启动 Electron，纯 Node）：
 *   1. src/shared/docPreview.ts —— 可预览扩展名白名单、显式 MIME 表、
 *      inline 处置策略（主进程与渲染层共用同一份，杜绝三份 copies 漂移）。
 *   2. src/main/docPreviewTokens.ts —— 预览根目录 capability token 的签发/复用/
 *      过期/伪造/清理（token 是唯一权限边界，目录不再由调用方指定）。
 *   3. src/main/docPreviewUrl.ts —— `mir-doc://local/__vdoc/<token>/<rel>` URL 构造，
 *      以及**路径穿越 + realpath symlink 逃逸拦截**（403 / 400 / 404）。
 *   4. 夹具：把多资源 HTML（相对 style.css / logo.svg / img/pic.png）、内联样式
 *      HTML、会改 DOM 的脚本页、尝试 `parent.document` 逃逸的攻击页、最小 PDF /
 *      DOCX 落到 FIXTURE_DIR，供 CDP 端到端验证复用。
 *
 * 运行：npm run doc-preview:selftest
 * 夹具目录默认 /tmp/html-preview-test，可用 MIR_DOC_PREVIEW_FIXTURES 覆盖。
 *
 * 夹具里会临时建一个 `escape-passwd -> /etc/passwd` 的 symlink（用于验证 realpath
 * 校验），**跑完默认删除**，不把悬空链接留在磁盘上；端到端浏览器实测需要它
 * 时设 MIR_DOC_PREVIEW_KEEP_ESCAPE_SYMLINK=1 保留。
 *
 * 说明：浏览器层行为（相对资源是否真的 200、sandbox 是否真的阻断脚本逃逸）
 * 无法在纯 Node 里断言，由 CDP 端到端脚本（见报告）覆盖；本脚本负责把最容易
 * 悄悄退化的纯逻辑部分钉死。
 */
import {
  existsSync,
  mkdirSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import {
  PREVIEW_DOC_KIND_MAP,
  PREVIEW_MIME_BY_EXTENSION,
  getDocumentPreviewKind,
  getPreviewMimeType,
  isFramePreviewKind,
  isPreviewableDocument,
  shouldServeInline
} from '../src/shared/docPreview.ts'
import {
  DOC_PREVIEW_SCHEME,
  VDOC_URL_PREFIX,
  buildFilePreviewUrl,
  resolveVirtualDocTarget
} from '../src/main/docPreviewUrl.ts'
import {
  clearDocRootTokens,
  docRootTokenCount,
  issueDocRootToken,
  lookupDocRootToken
} from '../src/main/docPreviewTokens.ts'

let passed = 0
const failures = []
// resolveVirtualDocTarget() is async (it realpaths the target), so its cases are
// collected here and awaited after the synchronous suite has run.
const asyncChecks = []

function check(name, fn) {
  try {
    fn()
    passed++
  } catch (err) {
    failures.push(`${name}: ${err.message}`)
  }
}

function checkAsync(name, fn) {
  asyncChecks.push([name, fn])
}

function eq(actual, expected, what = '') {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) throw new Error(`${what} expected ${e}, got ${a}`)
}

function ok(value, what = '') {
  if (!value) throw new Error(`${what} expected truthy, got ${JSON.stringify(value)}`)
}

// ---------------------------------------------------------------------------
// 1. 白名单 / MIME / inline 策略
// ---------------------------------------------------------------------------
check('kind: 五种可预览类型 + 扩展名映射', () => {
  eq(getDocumentPreviewKind('/a/b/doc.pdf'), 'pdf')
  eq(getDocumentPreviewKind('/a/b/doc.docx'), 'docx')
  eq(getDocumentPreviewKind('/a/b/doc.doc'), 'doc')
  eq(getDocumentPreviewKind('/a/b/page.html'), 'html')
  eq(getDocumentPreviewKind('/a/b/page.htm'), 'html')
  eq(getDocumentPreviewKind('/a/b/PAGE.HTML'), 'html', '大小写不敏感')
  eq(getDocumentPreviewKind('/a/b/vector.svg'), 'svg')
  eq(getDocumentPreviewKind('/a/b/VECTOR.SVG'), 'svg', 'SVG 大小写不敏感')
  eq(Object.keys(PREVIEW_DOC_KIND_MAP).sort(), ['.doc', '.docx', '.htm', '.html', '.pdf', '.svg'])
})

check('kind: 非可预览类型返回 null', () => {
  for (const p of ['/a/b/readme.md', '/a/b/x.txt', '/a/b/x.js', '/a/b/noext', '', '/a.b/file', null]) {
    eq(getDocumentPreviewKind(p), null, String(p))
    eq(isPreviewableDocument(p), false, String(p))
  }
})

check('MIME: 关键扩展名全部显式钉住', () => {
  const required = {
    '.pdf': 'application/pdf',
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf'
  }
  for (const [ext, mime] of Object.entries(required)) {
    eq(PREVIEW_MIME_BY_EXTENSION[ext], mime, `${ext} 表项`)
    eq(getPreviewMimeType(`/x/file${ext}`), mime, `${ext} by path`)
  }
  eq(getPreviewMimeType('/x/file.unknownext'), null, '未命中应透传')
})

check('inline 处置：仅 pdf/html/htm/svg 强制 inline', () => {
  eq(shouldServeInline('/x/doc.pdf'), true)
  eq(shouldServeInline('/x/page.html'), true)
  eq(shouldServeInline('/x/page.htm'), true)
  eq(shouldServeInline('/x/logo.svg'), true)
  eq(shouldServeInline('/x/page.css'), false)
})

check('frame 预览类型：pdf + html + svg', () => {
  eq(isFramePreviewKind('pdf'), true)
  eq(isFramePreviewKind('html'), true)
  eq(isFramePreviewKind('svg'), true)
  eq(isFramePreviewKind('docx'), false)
  eq(isFramePreviewKind('doc'), false)
  eq(isFramePreviewKind(null), false)
})

// ---------------------------------------------------------------------------
// 2. 根目录 capability token（权限边界）
// ---------------------------------------------------------------------------
check('token: 24 字符 base64url，随机且不可预测', () => {
  clearDocRootTokens()
  const t1 = issueDocRootToken('/tmp/a')
  const t2 = issueDocRootToken('/tmp/b')
  ok(/^[A-Za-z0-9_-]{24}$/.test(t1), `token 形状: ${t1}`)
  ok(t1 !== t2, '不同目录 token 必须不同')
  eq(lookupDocRootToken(t1), '/tmp/a')
  eq(lookupDocRootToken(t2), '/tmp/b')
  eq(docRootTokenCount(), 2)
})

check('token: 同目录复用（iframe reload / 重开同一文件不失效）', () => {
  clearDocRootTokens()
  const a1 = issueDocRootToken('/tmp/same')
  const a2 = issueDocRootToken('/tmp/same')
  eq(a1, a2, '同目录应复用 token')
  eq(docRootTokenCount(), 1, '不应无限增长')
})

check('token: 伪造 token 解析为 null', () => {
  clearDocRootTokens()
  issueDocRootToken('/tmp/a')
  eq(lookupDocRootToken('forged-token-0000000000'), null)
  eq(lookupDocRootToken(''), null)
  eq(lookupDocRootToken('__vdoc'), null)
})

check('token: TTL 过期即失效并被顺带清理', () => {
  clearDocRootTokens()
  const t = issueDocRootToken('/tmp/ttl', 5_000)
  ok(lookupDocRootToken(t) !== null, '刚签发应有效')
  eq(lookupDocRootToken(t, Date.now() + 5_000 + 1), null, '过期应失效')
  eq(docRootTokenCount(), 0, '过期条目应被清理')
})

check('token: clearDocRootTokens() 清空（窗口关闭时调用）', () => {
  issueDocRootToken('/tmp/x1')
  issueDocRootToken('/tmp/x2')
  ok(docRootTokenCount() >= 2)
  clearDocRootTokens()
  eq(docRootTokenCount(), 0)
})

// ---------------------------------------------------------------------------
// 3. URL 构造 + 穿越 / symlink 拦截（async：需要 realpath）
// ---------------------------------------------------------------------------
check('URL: 只携带 token，URL 中不含目录信息', () => {
  clearDocRootTokens()
  const token = issueDocRootToken('/tmp/html-preview-test')
  const url = buildFilePreviewUrl(token, '/tmp/html-preview-test/multi.html')
  eq(url, `${DOC_PREVIEW_SCHEME.scheme}://local${VDOC_URL_PREFIX}${token}/multi.html`)
  ok(DOC_PREVIEW_SCHEME.scheme === 'mir-doc', '专用 scheme')
  ok(!('corsEnabled' in DOC_PREVIEW_SCHEME.privileges), '不移除 corsEnabled 会导致帧内可读')
  ok(!url.includes('html-preview-test'), 'URL 不应包含目录名')
  ok(!url.includes(Buffer.from('/tmp/html-preview-test').toString('base64url')), '不再 base64 目录')
})

check('URL: 文件名含空格/中文时被正确转义', () => {
  clearDocRootTokens()
  const token = issueDocRootToken('/tmp/a b')
  eq(buildFilePreviewUrl(token, '/tmp/a b/我的 文档.html'),
     `${DOC_PREVIEW_SCHEME.scheme}://local${VDOC_URL_PREFIX}${token}/%E6%88%91%E7%9A%84%20%E6%96%87%E6%A1%A3.html`)
})

// A throw-away root with real files + inward/outward symlinks.
const SANDBOX = mkdtempSync(join(tmpdir(), 'mir-doc-token-'))
const REAL_SANDBOX = realpathSync(SANDBOX)
mkdirSync(join(SANDBOX, 'sub'))
writeFileSync(join(SANDBOX, 'index.html'), '<h1>ok</h1>')
writeFileSync(join(SANDBOX, 'sub', 'style.css'), 'body{}')
writeFileSync(join(SANDBOX, 'img.png'), 'not really an image')
symlinkSync('/etc/passwd', join(SANDBOX, 'escape-passwd')) // file symlink -> outside
symlinkSync('/etc', join(SANDBOX, 'escape-dir')) // dir symlink -> outside
symlinkSync(join(SANDBOX, 'sub'), join(SANDBOX, 'alias-sub')) // dir symlink -> inside

const URL_OF = (token, rest) => `${VDOC_URL_PREFIX}${token}/${rest}`

async function resolveWith(token, rest) {
  return await resolveVirtualDocTarget(URL_OF(token, rest), lookupDocRootToken)
}

checkAsync('解析: 文档本身与相对资源（含子目录）正常返回', async () => {
  clearDocRootTokens()
  const token = issueDocRootToken(SANDBOX)
  eq(await resolveWith(token, 'index.html'), { ok: true, filePath: join(REAL_SANDBOX, 'index.html') })
  eq(await resolveWith(token, 'sub/style.css'), { ok: true, filePath: join(REAL_SANDBOX, 'sub', 'style.css') })
  // 指向目录内部的 symlink 允许（解析到真实路径）
  eq(await resolveWith(token, 'alias-sub/style.css'), {
    ok: true,
    filePath: join(REAL_SANDBOX, 'sub', 'style.css')
  })
})

checkAsync('解析: 伪造 token 一律 403（无法自选根目录）', async () => {
  clearDocRootTokens()
  issueDocRootToken(SANDBOX)
  for (const rest of ['etc/passwd', 'passwd', 'index.html']) {
    eq(await resolveWith('forged-token-abcdefghij', rest), { ok: false, status: 403, message: 'Forbidden' }, rest)
  }
  // 旧设计里攻击者可以 base64 根目录：`__vdoc/<base64url("/")>/etc/passwd`
  const oldStyle = `${VDOC_URL_PREFIX}${Buffer.from('/').toString('base64url')}/etc/passwd`
  eq(await resolveVirtualDocTarget(oldStyle, lookupDocRootToken), {
    ok: false, status: 403, message: 'Forbidden'
  })
})

checkAsync('解析: 真 token 下的百分号编码 ../ 一律 403', async () => {
  clearDocRootTokens()
  const token = issueDocRootToken(SANDBOX)
  const cases = [
    '..%2f..%2f..%2f..%2fetc%2fpasswd',
    'sub/..%2f..%2f..%2f..%2fetc%2fhosts',
    '%2e%2e%2f%2e%2e%2fetc%2fpasswd',
    '%2Fetc%2Fpasswd',
    '/etc/passwd',
    'sub/../../etc/passwd',
    'a/..%2f..%2f..%2fpasswd'
  ]
  for (const rest of cases) {
    eq(await resolveWith(token, rest), { ok: false, status: 403, message: 'Forbidden' }, rest)
  }
})

checkAsync('解析: 指向根目录之外的 symlink 一律 403（realpath 校验）', async () => {
  clearDocRootTokens()
  const token = issueDocRootToken(SANDBOX)
  eq(await resolveWith(token, 'escape-passwd'), { ok: false, status: 403, message: 'Forbidden' }, '文件 symlink')
  eq(await resolveWith(token, 'escape-dir/passwd'), { ok: false, status: 403, message: 'Forbidden' }, '目录 symlink')
  eq(await resolveWith(token, 'escape-dir/hosts'), { ok: false, status: 403, message: 'Forbidden' }, '目录 symlink 2')
})

// 该断言运行在「夹具物化」之后（FIXTURE_DIR 已初始化），用的就是磁盘上那个
// escape-passwd -> /etc/passwd，确保夹具与守卫真的一致。
checkAsync('解析: 真实夹具目录里的 escape-passwd symlink 被 403 拦下', async () => {
  const link = join(FIXTURE_DIR, 'escape-passwd')
  if (!existsSync(link) || !lstatSync(link).isSymbolicLink()) {
    console.warn('  ! 夹具 symlink 不存在，跳过该项')
    return
  }
  clearDocRootTokens()
  const token = issueDocRootToken(FIXTURE_DIR)
  eq(await resolveWith(token, 'escape-passwd'), { ok: false, status: 403, message: 'Forbidden' })
  // 同目录内的普通文件仍然可达（证明不是整目录被拒）
  const okFile = await resolveWith(token, 'multi.html')
  eq(okFile.ok, true, '同目录普通文件应可解析')
})

checkAsync('解析: 畸形 / 缺前缀 / 空字节 / 不存在文件', async () => {
  clearDocRootTokens()
  const token = issueDocRootToken(SANDBOX)
  eq(await resolveVirtualDocTarget('/etc/passwd', lookupDocRootToken), { ok: false, status: 404, message: 'File not found' })
  eq(await resolveVirtualDocTarget('/index.html', lookupDocRootToken), { ok: false, status: 404, message: 'File not found' })
  eq(await resolveVirtualDocTarget(VDOC_URL_PREFIX, lookupDocRootToken), { ok: false, status: 400, message: 'Malformed preview URL' })
  eq(await resolveVirtualDocTarget(`${VDOC_URL_PREFIX}onlydir`, lookupDocRootToken), { ok: false, status: 400, message: 'Malformed preview URL' })
  eq(await resolveWith(token, 'a%00b'), { ok: false, status: 400, message: 'Malformed preview URL' })
  eq(await resolveWith(token, 'missing.css'), { ok: false, status: 404, message: 'File not found' })
  // 同级 `..` 归一化后仍落在根目录内 -> 允许
  eq(await resolveWith(token, 'sub/../index.html'), { ok: true, filePath: join(REAL_SANDBOX, 'index.html') })
})

// ---------------------------------------------------------------------------
// 4. 夹具物化（供 CDP 端到端复用）
// ---------------------------------------------------------------------------
const FIXTURE_DIR = process.env.MIR_DOC_PREVIEW_FIXTURES || '/tmp/html-preview-test'

const FIXTURES = {
  'inline.html': `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Inline Style Test</title></head>
<body style="margin:0;font-family:-apple-system,'Helvetica Neue',sans-serif;background:#f4f6fb">
  <div style="background:linear-gradient(90deg,#1f6feb,#7b3ff2);color:#fff;padding:28px 36px">
    <h1 style="margin:0;font-size:28px">\u5355\u6587\u4ef6\u5185\u8054\u6837\u5f0f\u6d4b\u8bd5</h1>
    <p style="margin:6px 0 0;opacity:.85">no external assets &middot; all styles inline</p>
  </div>
  <div style="padding:28px 36px">
    <p style="font-size:16px;color:#20242e">\u8fd9\u6bb5\u6587\u5b57\u4e2d\u7684
      <span style="color:#e0006c;font-weight:700">\u5f69\u8272\u52a0\u7c97\u7247\u6bb5</span>
      \u82e5\u663e\u793a\u4e3a\u5f69\u8272\uff0c\u8bf4\u660e\u5185\u8054 style \u751f\u6548\u3002
    </p>
    <div style="display:flex;gap:12px;margin-top:18px">
      <div style="flex:1;background:#fff;border:1px solid #d8dee8;border-radius:8px;padding:14px">CARD A</div>
      <div style="flex:1;background:#eef3ff;border:1px solid #b9cdf7;border-radius:8px;padding:14px">CARD B</div>
    </div>
  </div>
</body>
</html>
`,
  'sample.md': `# Markdown 分屏回归

这段用来验证 markdown 的「源码 + 预览」分屏在本次改动（预览 pane 类名统一为
\`.split-preview-pane\`、新增 HTML 分屏）之后仍然正常。

- 列表项 A
- 列表项 B

\`\`\`js
console.log('code block')
\`\`\`
`,
  'style.css': `/* Served from the same directory as multi.html — must be reachable through
   mir-file://local/__vdoc/<dir>/style.css or the page loses all styling. */
body {
  margin: 0;
  font-family: -apple-system, 'Helvetica Neue', sans-serif;
  background: #0f1116;
  color: #e6e9f0;
}
.multi-header {
  display: flex;
  align-items: center;
  gap: 18px;
  padding: 24px 32px;
  background: linear-gradient(90deg, #0d3b66, #3a0ca3);
}
.multi-header h1 { margin: 0; font-size: 26px; letter-spacing: .01em; }
.logo { width: 56px; height: 56px; flex: 0 0 auto; }
.css-flag {
  display: inline-block;
  margin: 24px 32px 0;
  padding: 8px 16px;
  border-radius: 999px;
  background: rgb(0, 200, 120);
  color: #04231a;
  font-weight: 700;
  font-size: 13px;
  letter-spacing: .06em;
}
.body-grid {
  display: grid;
  grid-template-columns: 220px 1fr;
  gap: 24px;
  align-items: start;
  padding: 24px 32px 40px;
}
.pic-card {
  background: #1a1f2b;
  border: 1px solid #2b3346;
  border-radius: 12px;
  padding: 12px;
}
.pic-card img { display: block; width: 100%; height: auto; border-radius: 8px; }
.note { font-size: 15px; line-height: 1.7; }
.note code { background: #1a1f2b; padding: 2px 6px; border-radius: 4px; color: #9ad7ff; }
`,
  'logo.svg': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" width="120" height="120">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#22d3ee"/>
      <stop offset="1" stop-color="#f472b6"/>
    </linearGradient>
  </defs>
  <circle cx="60" cy="60" r="54" fill="url(#g)"/>
  <circle cx="60" cy="60" r="36" fill="#0f1116"/>
  <text x="60" y="70" font-family="Helvetica, Arial, sans-serif" font-size="26" font-weight="700"
        text-anchor="middle" fill="#22d3ee">SVG</text>
</svg>
`,
  'multi.html': `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>Multi-resource Test</title>
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <div class="multi-header">
    <img class="logo" src="logo.svg" alt="logo">
    <h1>\u591a\u8d44\u6e90\u5f15\u7528\u6d4b\u8bd5 (style.css + logo.svg + img/pic.png)</h1>
  </div>
  <div class="css-flag">style.css LOADED</div>
  <div class="body-grid">
    <div class="pic-card">
      <img src="img/pic.png" alt="pic">
      <div style="margin-top:8px;font-size:12px;color:#8b93a7">img/pic.png</div>
    </div>
    <div class="note">
      <p>\u5982\u679c\u4f60\u770b\u5230\u6df1\u8272\u80cc\u666f\u3001\u6e10\u53d8\u6807\u9898\u680f\u3001\u53f3\u4fa7\u7684\u5f69\u8272 SVG \u5706\u73af\u548c\u5de6\u4e0b\u7684 PNG \u8272\u5757\uff0c
      \u8bf4\u660e <code>href="style.css"</code>\u3001<code>src="logo.svg"</code> \u4e0e
      <code>src="img/pic.png"</code> \u4e09\u4e2a\u76f8\u5bf9\u8def\u5f84\u90fd\u901a\u8fc7\u865a\u62df\u524d\u7f00\u89e3\u6790\u6210\u529f\u4e86\u3002</p>
      <p>\u82e5\u770b\u5230\u7684\u662f\u767d\u5e95\u9ed1\u5b57\u7eaf\u6587\u672c\uff0c\u5219\u6837\u5f0f\u8868 404\uff1b\u82e5\u56fe\u7247\u4f4d\u7f6e\u662f\u7a7a\u767d\u6216\u7834\u56fe\u56fe\u6807\uff0c\u5219\u56fe\u7247 404\u3002</p>
    </div>
  </div>
</body>
</html>
`,
  'scripted.html': `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Script Test</title>
<style>
  body { margin:0; font-family:-apple-system,sans-serif; background:#fffbe6; color:#20242e; padding:32px }
  #out { font-size:24px; font-weight:700 }
  .ok { color:#065f46 }
</style>
</head>
<body>
  <h1>\u811a\u672c\u6267\u884c\u6d4b\u8bd5</h1>
  <div id="out">waiting for script\u2026</div>
  <p id="origin"></p>
  <script>
    var out = document.getElementById('out')
    out.textContent = 'SCRIPT RAN OK (' + new Date().toISOString().slice(11, 19) + ')'
    out.className = 'ok'
    document.body.style.borderTop = '8px solid #10b981'
    document.title = 'Script Test \u2014 DOM PATCHED'
    document.getElementById('origin').textContent =
      'frame origin: ' + (window.origin || 'null') + ' \u00b7 cookie access: ' +
      (function () { try { return String(document.cookie.length) } catch (e) { return e.name } })()
  </script>
</body>
</html>
`,
  'attack.html': `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Sandbox Attack Test</title>
<style>
  body { margin:0; font-family:-apple-system,sans-serif; padding:24px; background:#111 }
  #r { font-size:18px; font-weight:700; color:#fff; padding:14px; border-radius:8px }
</style>
</head>
<body>
  <div id="r">running\u2026</div>
  <script>
    var r = document.getElementById('r')
    var report = []
    try {
      parent.document.body.innerHTML = 'pwned'
      report.push('PWNED: parent.document reachable')
      r.style.background = '#dc2626'
    } catch (e) {
      report.push('BLOCKED parent.document: ' + e.name)
      r.style.background = '#065f46'
    }
    report.push('frame origin = ' + window.origin)
    r.textContent = report.join(' | ')
  </script>
</body>
</html>
`
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf) {
  let c = 0xffffffff
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const typeBuf = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])))
  return Buffer.concat([len, typeBuf, data, crc])
}

function makePng() {
  const w = 160
  const h = 100
  const raw = []
  for (let y = 0; y < h; y++) {
    raw.push(0)
    for (let x = 0; x < w; x++) {
      const inside = x >= 20 && x < 140 && y >= 20 && y < 80
      raw.push(...(inside ? [255, 0, 150] : [0, 180, 200]))
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.from(raw), { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

function makePdf() {
  const content =
    '0.12 0.35 0.85 rg 72 560 240 80 re f\n' +
    'BT /F1 24 Tf 72 700 Td (MIR PDF Preview Regression OK) Tj ET\n' +
    'BT /F1 12 Tf 72 520 Td (served over mir-file:// with explicit application/pdf) Tj ET\n'
  const objs = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 5 0 R>>>>/Contents 4 0 R>>',
    `<</Length ${content.length}>>stream\n${content}endstream`,
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'
  ]
  let out = '%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n'
  const offsets = []
  objs.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'binary'))
    out += `${i + 1} 0 obj\n${body}\nendobj\n`
  })
  const xref = Buffer.byteLength(out, 'binary')
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`
  out += `trailer\n<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'binary')
}

/**
 * Minimal stored (uncompressed) ZIP writer — enough to build a real .docx for
 * the docx-preview regression fixture without pulling in a zip dependency.
 */
function makeDocx() {
  const contentType =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '</Types>'
  const rels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
    '</Relationships>'
  const document =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    '<w:p><w:r><w:t>MIR DOCX Preview Regression OK</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>mammoth converts this paragraph to HTML.</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>docx 回归验证：段落与文本应一致渲染。</w:t></w:r></w:p>' +
    '<w:sectPr/></w:body></w:document>'
  return makeZip([
    { name: '[Content_Types].xml', data: Buffer.from(contentType, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rels, 'utf8') },
    { name: 'word/document.xml', data: Buffer.from(document, 'utf8') }
  ])
}

function makeZip(entries) {
  const localParts = []
  const central = []
  let offset = 0
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const crc = crc32(entry.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(entry.data.length, 18)
    local.writeUInt32LE(entry.data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    localParts.push(local, nameBuf, entry.data)

    const cen = Buffer.alloc(46)
    cen.writeUInt32LE(0x02014b50, 0)
    cen.writeUInt16LE(20, 4)
    cen.writeUInt16LE(20, 6)
    cen.writeUInt32LE(crc, 16)
    cen.writeUInt32LE(entry.data.length, 20)
    cen.writeUInt32LE(entry.data.length, 24)
    cen.writeUInt16LE(nameBuf.length, 28)
    cen.writeUInt32LE(offset, 42)
    central.push(cen, nameBuf)
    offset += local.length + nameBuf.length + entry.data.length
  }
  const centralBuf = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, centralBuf, eocd])
}

check('夹具: 目录可创建且包含相对资源子目录', () => {
  mkdirSync(join(FIXTURE_DIR, 'img'), { recursive: true })
  ok(existsSync(join(FIXTURE_DIR, 'img')), 'img/ 目录')
})

if (failures.length === 0) {
  for (const [name, body] of Object.entries(FIXTURES)) {
    writeFileSync(join(FIXTURE_DIR, name), body, 'utf8')
  }
  // 指向根目录之外的 symlink：用于验证 realpath 校验能拦住帧内读取。
  // 默认在收尾时删除（见文件末尾 cleanup），避免在夹具目录留下悬空链接。
  try {
    rmSync(join(FIXTURE_DIR, 'escape-passwd'), { force: true })
    symlinkSync('/etc/passwd', join(FIXTURE_DIR, 'escape-passwd'))
  } catch (err) {
    console.warn('  ! 无法创建 escape-passwd symlink（跳过该项实测）：' + err.message)
  }
  writeFileSync(join(FIXTURE_DIR, 'img/pic.png'), makePng())
  writeFileSync(join(FIXTURE_DIR, 'doc.pdf'), makePdf())
  writeFileSync(join(FIXTURE_DIR, 'sample.docx'), makeDocx())
  writeFileSync(
    join(FIXTURE_DIR, 'attack-fetch.html'),
    readFileSync(join(import.meta.dirname, 'fixtures/doc-preview/attack-fetch.html'), 'utf8')
  )

  check('夹具: 全部文件存在且非空', () => {
    const names = [...Object.keys(FIXTURES), 'img/pic.png', 'doc.pdf', 'sample.docx', 'attack-fetch.html']
    for (const n of names) {
      const p = join(FIXTURE_DIR, n)
      ok(existsSync(p), `${n} 存在`)
      ok(statSync(p).size > 0, `${n} 非空`)
    }
  })

  check('夹具: DOCX 是合法 ZIP 且含 mammoth 需要的三个部件', () => {
    const buf = readFileSync(join(FIXTURE_DIR, 'sample.docx'))
    eq(buf.subarray(0, 2).toString('ascii'), 'PK', 'ZIP magic')
    const text = buf.toString('latin1')
    for (const part of ['[Content_Types].xml', '_rels/.rels', 'word/document.xml']) {
      ok(text.includes(part), `docx 含 ${part}`)
    }
  })

  check('夹具: PNG / PDF 魔数正确（Chromium 才不会当成纯文本）', () => {
    const png = readFileSync(join(FIXTURE_DIR, 'img/pic.png'))
    eq(png.subarray(1, 4).toString('ascii'), 'PNG', 'PNG magic')
    const pdf = readFileSync(join(FIXTURE_DIR, 'doc.pdf'))
    eq(pdf.subarray(0, 5).toString('ascii'), '%PDF-', 'PDF magic')
  })

  check('夹具: sample.md 可用于 markdown 分屏回归', () => {
    const md = readFileSync(join(FIXTURE_DIR, 'sample.md'), 'utf8')
    ok(md.includes('# Markdown'), '含一级标题')
    ok(md.includes('- 列表项 A'), '含列表')
    ok(md.includes('```js'), '含代码块')
  })

  check('夹具: multi.html 里的三个相对引用确实存在', () => {
    const html = readFileSync(join(FIXTURE_DIR, 'multi.html'), 'utf8')
    for (const [ref, target] of [
      ['href="style.css"', 'style.css'],
      ['src="logo.svg"', 'logo.svg'],
      ['src="img/pic.png"', 'img/pic.png']
    ]) {
      ok(html.includes(ref), `multi.html 含 ${ref}`)
      ok(existsSync(join(FIXTURE_DIR, target)), `${target} 存在`)
    }
  })

  check('夹具: attack-fetch.html 覆盖 7 类文件读取/外传尝试', () => {
    const html = readFileSync(join(FIXTURE_DIR, 'attack-fetch.html'), 'utf8')
    for (const probe of [
      'legacy-query(mir-doc)',
      'legacy-query(mir-file)',
      'base64-root',
      'real-token-plain-dots',
      'real-token-encoded-dots',
      'real-token-absolute',
      'real-token-symlink'
    ]) {
      ok(html.includes(probe), `含探针 ${probe}`)
    }
    ok(html.includes('__probeMatrix'), '结果可被 CDP 读取')
    ok(html.includes('127.0.0.1:8799'), '外传通道指向本地取证服务')
  })

  check('夹具: attack.html 确实尝试篡改 parent', () => {
    const html = readFileSync(join(FIXTURE_DIR, 'attack.html'), 'utf8')
    ok(html.includes("parent.document.body.innerHTML = 'pwned'"), '含逃逸代码')
    ok(html.includes('catch'), '含 catch 分支（用于报告 SecurityError）')
  })
}

// ---------------------------------------------------------------------------
// async 断言执行（依赖上面的临时沙箱目录）
for (const [name, fn] of asyncChecks) {
  try {
    await fn()
    passed++
  } catch (err) {
    failures.push(`${name}: ${err.message}`)
  }
}
try {
  rmSync(SANDBOX, { recursive: true, force: true })
} catch {
  /* ignore */
}

// ---------------------------------------------------------------------------
// 5. 收尾：不在夹具目录留下任何 symlink（含文件级与目录级两类）
// ---------------------------------------------------------------------------
const KEEP_ESCAPE_SYMLINK = process.env.MIR_DOC_PREVIEW_KEEP_ESCAPE_SYMLINK === '1'
if (!KEEP_ESCAPE_SYMLINK) {
  for (const name of ['escape-passwd', 'escape-dir', 'alias-sub']) {
    try {
      rmSync(join(FIXTURE_DIR, name), { force: true, recursive: true })
    } catch {
      /* ignore */
    }
  }
}

check('清理: 夹具目录无 symlink 残留', () => {
  const leftovers = readdirSync(FIXTURE_DIR, { withFileTypes: true })
    .filter((e) => e.isSymbolicLink())
    .map((e) => e.name)
  eq(leftovers, KEEP_ESCAPE_SYMLINK ? ['escape-passwd'] : [], KEEP_ESCAPE_SYMLINK
    ? '（KEEP_ESCAPE_SYMLINK=1，应恰好只剩 escape-passwd）'
    : '无 symlink')
})

const total = passed + failures.length
if (failures.length > 0) {
  console.error(`doc-preview 自测失败：${failures.length}/${total}`)
  for (const f of failures) console.error('  ✗ ' + f)
  process.exit(1)
}
console.log(`doc-preview 自测通过：${passed}/${total} 项`)
console.log(`夹具目录：${FIXTURE_DIR}`)
console.log('  单文件内联样式 : inline.html')
console.log('  相对多资源     : multi.html (+ style.css, logo.svg, img/pic.png)')
console.log('  内联脚本改 DOM : scripted.html')
console.log('  沙箱逃逸尝试   : attack.html')
console.log('  PDF 回归       : doc.pdf')
console.log('  DOCX 回归      : sample.docx')
console.log('  文件读取/外传  : attack-fetch.html')
console.log('  Markdown 分屏  : sample.md')
if (KEEP_ESCAPE_SYMLINK) {
  console.log('  escape-passwd symlink: 按要求保留（MIR_DOC_PREVIEW_KEEP_ESCAPE_SYMLINK=1）')
} else {
  console.log('  escape-passwd symlink: 已清理；浏览器实测需要时设 MIR_DOC_PREVIEW_KEEP_ESCAPE_SYMLINK=1')
}
