#!/usr/bin/env node
/**
 * doc-preview:selftest — 文档预览（pdf / docx / doc / html）离线自测。
 *
 * 覆盖范围（不启动 Electron，纯 Node）：
 *   1. src/shared/docPreview.ts —— 可预览扩展名白名单、显式 MIME 表、
 *      inline 处置策略（主进程与渲染层共用同一份，杜绝三份 copies 漂移）。
 *   2. src/main/docPreviewUrl.ts —— `mir-file://local/__vdoc/<base64url(dir)>/<rel>`
 *      虚拟前缀 URL 的构造与还原，以及**路径穿越拦截**（403 / 400）。
 *   3. 夹具：把多资源 HTML（相对 style.css / logo.svg / img/pic.png）、内联样式
 *      HTML、会改 DOM 的脚本页、尝试 `parent.document` 逃逸的攻击页、最小 PDF
 *      落到 FIXTURE_DIR，供 CDP 端到端验证复用。
 *
 * 运行：npm run doc-preview:selftest
 * 夹具目录默认 /tmp/html-preview-test，可用 MIR_DOC_PREVIEW_FIXTURES 覆盖。
 *
 * 说明：浏览器层行为（相对资源是否真的 200、sandbox 是否真的阻断脚本逃逸）
 * 无法在纯 Node 里断言，由 CDP 端到端脚本（见报告）覆盖；本脚本负责把最容易
 * 悄悄退化的纯逻辑部分钉死。
 */
import { mkdirSync, writeFileSync, existsSync, statSync, readFileSync } from 'node:fs'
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
  VDOC_URL_PREFIX,
  buildFilePreviewUrl,
  fromBase64Url,
  resolveVirtualDocTarget,
  toBase64Url
} from '../src/main/docPreviewUrl.ts'

let passed = 0
const failures = []

function check(name, fn) {
  try {
    fn()
    passed++
  } catch (err) {
    failures.push(`${name}: ${err.message}`)
  }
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
check('kind: 四种可预览类型 + 扩展名映射', () => {
  eq(getDocumentPreviewKind('/a/b/doc.pdf'), 'pdf')
  eq(getDocumentPreviewKind('/a/b/doc.docx'), 'docx')
  eq(getDocumentPreviewKind('/a/b/doc.doc'), 'doc')
  eq(getDocumentPreviewKind('/a/b/page.html'), 'html')
  eq(getDocumentPreviewKind('/a/b/page.htm'), 'html')
  eq(getDocumentPreviewKind('/a/b/PAGE.HTML'), 'html', '大小写不敏感')
  eq(Object.keys(PREVIEW_DOC_KIND_MAP).sort(), ['.doc', '.docx', '.htm', '.html', '.pdf'])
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

check('inline 处置：仅 pdf/html/htm 强制 inline', () => {
  eq(shouldServeInline('/x/doc.pdf'), true)
  eq(shouldServeInline('/x/page.html'), true)
  eq(shouldServeInline('/x/page.htm'), true)
  eq(shouldServeInline('/x/page.css'), false)
  eq(shouldServeInline('/x/logo.svg'), false)
})

check('frame 预览类型：pdf + html', () => {
  eq(isFramePreviewKind('pdf'), true)
  eq(isFramePreviewKind('html'), true)
  eq(isFramePreviewKind('docx'), false)
  eq(isFramePreviewKind('doc'), false)
  eq(isFramePreviewKind(null), false)
})

// ---------------------------------------------------------------------------
// 2. 虚拟前缀 URL + 穿越拦截
// ---------------------------------------------------------------------------
check('URL: 形如 mir-file://local/__vdoc/<b64url(dir)>/<basename>', () => {
  const url = buildFilePreviewUrl('/tmp/html-preview-test/multi.html')
  const expected = `mir-file://local${VDOC_URL_PREFIX}${toBase64Url('/tmp/html-preview-test')}/multi.html`
  eq(url, expected, 'URL')
  ok(/^mir-file:\/\/local\/__vdoc\/[A-Za-z0-9_-]+\/multi\.html$/.test(url), `URL 形状: ${url}`)
  // 目录必须 base64url 编码（不含 + / =，因此不会被 URL 解析器改写）
  ok(!/[+/=]/.test(url.slice('mir-file://local/__vdoc/'.length).split('/')[0]), 'base64url 字符集')
})

check('URL: 相对资源解析回原目录（style.css / img/pic.png）', () => {
  const base = buildFilePreviewUrl('/tmp/html-preview-test/multi.html')
  const resolveRel = (rel) => {
    const u = new URL(rel, base)
    return resolveVirtualDocTarget(u.pathname)
  }
  eq(resolveRel('style.css'), { ok: true, filePath: '/tmp/html-preview-test/style.css' })
  eq(resolveRel('logo.svg'), { ok: true, filePath: '/tmp/html-preview-test/logo.svg' })
  eq(resolveRel('img/pic.png'), { ok: true, filePath: '/tmp/html-preview-test/img/pic.png' })
  eq(resolveRel('./sub/child.html'), { ok: true, filePath: '/tmp/html-preview-test/sub/child.html' })
})

check('URL: 含空格/中文/符号的目录可往返', () => {
  for (const dir of ['/tmp/a b', '/tmp/中文 目录', '/tmp/a+b/c', '/tmp/100%/x']) {
    const url = buildFilePreviewUrl(`${dir}/index.html`)
    eq(fromBase64Url(url.split('/')[4]), dir, `dir 往返: ${dir}`)
    eq(resolveVirtualDocTarget(new URL(url).pathname), { ok: true, filePath: `${dir}/index.html` })
    const rel = resolveVirtualDocTarget(new URL('style.css', url).pathname)
    eq(rel, { ok: true, filePath: `${dir}/style.css` }, `相对资源: ${dir}`)
  }
})

check('穿越: 百分号编码的 ../ 被 403 拦截', () => {
  const dir = toBase64Url('/tmp/html-preview-test')
  const cases = [
    `${VDOC_URL_PREFIX}${dir}/..%2f..%2f..%2f..%2f..%2fetc%2fpasswd`,
    `${VDOC_URL_PREFIX}${dir}/sub/..%2f..%2f..%2f..%2f..%2f..%2fetc%2fhosts`,
    `${VDOC_URL_PREFIX}${dir}/%2e%2e%2f%2e%2e%2fetc%2fpasswd`,
    // 绝对路径逃逸
    `${VDOC_URL_PREFIX}${dir}/%2Fetc%2Fpasswd`,
    `${VDOC_URL_PREFIX}${dir}//etc/passwd`,
    // 从别处跳回上级
    `${VDOC_URL_PREFIX}${dir}/a/..%2f..%2f..%2fpasswd`
  ]
  for (const p of cases) {
    const r = resolveVirtualDocTarget(p)
    eq(r.ok, false, `应拒绝: ${p}`)
    eq(r.status, 403, `状态码: ${p} -> ${r.status} ${r.message}`)
  }
})

check('穿越: 前缀缺失/畸形/空字节 被 400 拦截', () => {
  eq(resolveVirtualDocTarget('/etc/passwd'), { ok: false, status: 400, message: 'Malformed preview URL' })
  eq(resolveVirtualDocTarget('/index.html'), { ok: false, status: 400, message: 'Malformed preview URL' })
  eq(resolveVirtualDocTarget(VDOC_URL_PREFIX), { ok: false, status: 400, message: 'Malformed preview URL' })
  eq(resolveVirtualDocTarget(`${VDOC_URL_PREFIX}onlydir`), { ok: false, status: 400, message: 'Malformed preview URL' })
  eq(resolveVirtualDocTarget(`${VDOC_URL_PREFIX}!!!/index.html`), {
    ok: false,
    status: 400,
    message: 'Malformed preview URL'
  })
  eq(resolveVirtualDocTarget(`${VDOC_URL_PREFIX}${toBase64Url('/tmp/x')}/a%00b`), {
    ok: false,
    status: 400,
    message: 'Malformed preview URL'
  })
})

check('穿越: 目录自身/双斜杠不误判 403', () => {
  const dir = toBase64Url('/tmp/x')
  // 指向目录本身：不是 403（由调用方的 stat 判定 Not a file）
  eq(resolveVirtualDocTarget(`${VDOC_URL_PREFIX}${dir}/`).status, 400, '空 relative')
  const ok1 = resolveVirtualDocTarget(`${VDOC_URL_PREFIX}${dir}/a/../b.css`)
  eq(ok1, { ok: true, filePath: '/tmp/x/b.css' }, '同级 .. 归一化')
})

// ---------------------------------------------------------------------------
// 3. 夹具物化（供 CDP 端到端复用）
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
  writeFileSync(join(FIXTURE_DIR, 'img/pic.png'), makePng())
  writeFileSync(join(FIXTURE_DIR, 'doc.pdf'), makePdf())
  writeFileSync(join(FIXTURE_DIR, 'sample.docx'), makeDocx())

  check('夹具: 全部文件存在且非空', () => {
    const names = [...Object.keys(FIXTURES), 'img/pic.png', 'doc.pdf', 'sample.docx']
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

  check('夹具: attack.html 确实尝试篡改 parent', () => {
    const html = readFileSync(join(FIXTURE_DIR, 'attack.html'), 'utf8')
    ok(html.includes("parent.document.body.innerHTML = 'pwned'"), '含逃逸代码')
    ok(html.includes('catch'), '含 catch 分支（用于报告 SecurityError）')
  })
}

// ---------------------------------------------------------------------------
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
