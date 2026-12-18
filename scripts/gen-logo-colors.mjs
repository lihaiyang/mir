#!/usr/bin/env node
/**
 * 生成 MIR logo 的色彩变体（只换字形填充色，几何与白底圆角底板完全不变）。
 *
 * 背景：
 *   build/icon.png      正式版 —— 白底 + 纯黑字形 (#2C2C2C)
 *   build/icon-dev.png  dev 版  —— 白底 + 蓝紫竖向渐变字形 (#76B0F9 → #7E7DFA)
 * 这两个文件的「通道语义」由 scripts/verify-package.sh 用 sha256 校验，本脚本
 * 绝不改动它们，只把变体写到 build/icons/ 下作为静态资产。
 *
 * 原理（无任何第三方依赖，仅用 Node 内置 zlib 手写 PNG 编解码）：
 *   以 build/icon.png 为几何母版。字形是 #2C2C2C 覆盖在 #FEFEFE 底板上，所以
 *   每个像素的字形覆盖率可反解为
 *       t = (254 - luminance) / (254 - 44)   ∈ [0, 1]
 *   t 同时保留了字形边缘的抗锯齿。输出 = 底板色 × (1 - t) + 渐变(y) × t，
 *   因此除字形填充色之外的一切（尺寸、alpha、圆角、底板色、字形 bbox）逐像素不变。
 *
 * 两个必需的小修正（母版自身的历史噪声，换亮色后才会暴露）：
 *   1. 母版字形内部有少量亮度噪声（黑底上看不出来）→ 把「8 邻域全是字形」的
 *      内部像素覆盖率硬置为 1，否则亮色渐变上会出现麻点。
 *   2. 母版字形内部有 alpha=254 的像素（如 44,44,45,254）→ 不能只处理
 *      alpha===255，否则这些像素会原样保留成黑点。alpha 本身从不修改。
 *
 * 用法：
 *   node scripts/gen-logo-colors.mjs            # 生成 + 断言
 *   node scripts/gen-logo-colors.mjs --check    # 只跑断言（不写文件）
 *
 * 输出：
 *   build/icons/logo-<color>.png          1024×1024 RGBA（16 个）
 *   build/icons/{64,128,256}/logo-<color>.png   多尺寸（需 macOS sips，缺失则跳过）
 *   .gitignore 已用 !build/icons/ + !build/icons/** 放行（只写 !build/icon* 不行）。
 *
 * 不生成 .icns：build/icon.icns / build/icon-dev.icns 承载 stable/dev 通道语义。
 */

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BASE_ICON = path.join(ROOT, 'build/icon.png')
const OUT_DIR = path.join(ROOT, 'build/icons')
const SIZES = [64, 128, 256]
const SIPS = '/usr/bin/sips'
const CHECK_ONLY = process.argv.includes('--check')

/**
 * 变体色板：双 stop 竖向渐变（顶部亮 → 底部深），与 dev 蓝紫图标同风格。
 *
 * 首位 `black` 是常数渐变（top === bottom === #2C2C2C），即 build/icon.png 的纯黑字形：
 * 它同样是走 compose() 正常生成路径产出的，不是拷贝 build/icon.png。
 * 色表顺序 = 设置页顺序（APP_ICON_COLORS 必须逐项一致）；`black` 既是首项也是默认值。
 * 色值按 HSL 手工调过：见 PALETTE 里的 hsl 注释与对比度/ΔE 门禁说明。
 */
const PALETTE = [
  // 色相顺序 = 设置页缩略图顺序：无彩（黑 / 石墨灰）→ 蓝紫粉红橙棕黄绿青
  // 全部走 HSL 手工调：饱和度 42–86%、顶部亮度 34–56%，深色底端再压 14% 亮度做渐变。
  // 取值门禁（scripts/app-icon-selftest.mjs 守住）：每个色档顶部 stop 对底板 #FEFEFE
  // 的 WCAG 对比度 ≥ 2.8（避免「浅底浅字」），相邻两档 CIELab ΔE ≥ 12（并排可区分）。
  { name: 'black', top: '#2C2C2C', bottom: '#2C2C2C' }, // 纯黑：母版字形原色（常数渐变），默认值
  { name: 'graphite', top: '#67738E', bottom: '#474F66' }, // hsl(222,16%,48%) → hsl(224,18%,34%)
  { name: 'blue', top: '#2A79DF', bottom: '#1B45A7' }, // hsl(214,74%,52%) → hsl(222,72%,38%)
  { name: 'indigo', top: '#5C49D4', bottom: '#432BA1' }, // hsl(248,62%,56%) → hsl(252,58%,40%)
  { name: 'violet', top: '#A051C8', bottom: '#793091' }, // hsl(280,52%,55%) → hsl(285,50%,38%)
  { name: 'magenta', top: '#C133A5', bottom: '#89246E' }, // hsl(312,58%,48%) → hsl(316,58%,34%)
  { name: 'rose', top: '#D8316E', bottom: '#981F48' }, // hsl(338,68%,52%) → hsl(340,66%,36%)
  { name: 'red', top: '#DB2A24', bottom: '#9E1A1E' }, // hsl(2,72%,50%) → hsl(358,72%,36%)
  { name: 'orange', top: '#DF6016', bottom: '#9A3C13' }, // hsl(22,82%,48%) → hsl(18,78%,34%)
  { name: 'brown', top: '#98623E', bottom: '#6E442B' }, // hsl(24,42%,42%) → hsl(22,44%,30%)
  { name: 'amber', top: '#CE870D', bottom: '#8E550B' }, // hsl(38,88%,43%) → hsl(34,86%,30%)
  { name: 'gold', top: '#AE930F', bottom: '#7D630C' }, // hsl(50,84%,37%) → hsl(46,82%,27%)
  { name: 'lime', top: '#6D9B27', bottom: '#476B1E' }, // hsl(84,60%,38%) → hsl(88,56%,27%)
  { name: 'green', top: '#2D9F57', bottom: '#216E45' }, // hsl(142,56%,40%) → hsl(148,54%,28%)
  { name: 'teal', top: '#239589', bottom: '#1B6A67' }, // hsl(174,62%,36%) → hsl(178,60%,26%)
  { name: 'cyan', top: '#1898BF', bottom: '#126087' } // hsl(194,78%,42%) → hsl(200,76%,30%)
]

/* ──────────────────────────── PNG 编解码 ──────────────────────────── */

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const CRC_TABLE = (() => {
  const t = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c
  }
  return t
})()

function crc32(buf) {
  let c = -1
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

/** 解码 8-bit PNG 为 RGBA（支持 colorType 0/2/4/6 与调色板）。 */
function decodePNG(file) {
  const buf = fs.readFileSync(file)
  if (!buf.subarray(0, 8).equals(SIGNATURE)) throw new Error(`不是 PNG: ${file}`)
  let pos = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let palette = null
  let trns = null
  const idat = []
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.toString('ascii', pos + 4, pos + 8)
    const data = buf.subarray(pos + 8, pos + 8 + len)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
    } else if (type === 'PLTE') palette = data
    else if (type === 'tRNS') trns = data
    else if (type === 'IDAT') idat.push(data)
    else if (type === 'IEND') break
    pos += 12 + len
  }
  if (bitDepth !== 8) throw new Error(`仅支持 8-bit PNG，实际 ${bitDepth}: ${file}`)
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : colorType === 4 ? 2 : 1
  const stride = width * channels
  const raw = zlib.inflateSync(Buffer.concat(idat))
  const pixels = Buffer.alloc(height * stride)
  let prev = Buffer.alloc(stride)
  let offset = 0
  for (let y = 0; y < height; y++) {
    const filter = raw[offset++]
    const line = Buffer.from(raw.subarray(offset, offset + stride))
    offset += stride
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? line[x - channels] : 0
      const b = prev[x]
      const c = x >= channels ? prev[x - channels] : 0
      let v = line[x]
      if (filter === 1) v = (v + a) & 255
      else if (filter === 2) v = (v + b) & 255
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 255
      else if (filter === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - c)
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255
      }
      line[x] = v
    }
    line.copy(pixels, y * stride)
    prev = line
  }
  const rgba = Buffer.alloc(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    let r, g, bl
    let al = 255
    if (colorType === 6) {
      r = pixels[i * 4]; g = pixels[i * 4 + 1]; bl = pixels[i * 4 + 2]; al = pixels[i * 4 + 3]
    } else if (colorType === 2) {
      r = pixels[i * 3]; g = pixels[i * 3 + 1]; bl = pixels[i * 3 + 2]
    } else if (colorType === 0) {
      r = g = bl = pixels[i]
    } else if (colorType === 4) {
      r = g = bl = pixels[i * 2]; al = pixels[i * 2 + 1]
    } else {
      const pi = pixels[i]
      r = palette[pi * 3]; g = palette[pi * 3 + 1]; bl = palette[pi * 3 + 2]
      if (trns && pi < trns.length) al = trns[pi]
    }
    rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = bl; rgba[i * 4 + 3] = al
  }
  return { width, height, data: rgba }
}

/** 把 RGBA 编码为 8-bit RGBA PNG（filter 0，zlib level 9）。 */
function encodePNG(width, height, rgba) {
  const stride = width * 4
  const raw = Buffer.alloc(height * (stride + 1))
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // colorType RGBA
  return Buffer.concat([
    SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

/* ──────────────────────────── 颜色工具 ──────────────────────────── */

const hexToRgb = (hex) => {
  const h = hex.replace('#', '')
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
}
const rgbToHex = (c) => '#' + c.map((v) => ('0' + Math.round(v).toString(16)).slice(-2)).join('').toUpperCase()
const luminance = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b

/* ──────────────────────────── 母版解析 ──────────────────────────── */

const PLATE_RGB = [254, 254, 254] // 实测底板色 #FEFEFE
const GLYPH_LUM = 44 // 实测字形色 #2C2C2C 的亮度
const MAX_COVERAGE_DENOM = luminance(...PLATE_RGB) - GLYPH_LUM // 210

const base = decodePNG(BASE_ICON)
const W = base.width
const H = base.height
const PIXELS = W * H

/** 每像素字形覆盖率（0 = 纯底板 / 透明边缘，1 = 纯字形）。 */
const coverage = new Float32Array(PIXELS)
/** 逐像素几何标记：0 = 原样拷贝（透明/半透明/底板），1 = 参与重上色。 */
const recolorable = new Uint8Array(PIXELS)

let glyphTop = H
let glyphBottom = -1
let glyphLeft = W
let glyphRight = -1

// 第一步：用严格条件（完全不透明 + 明显偏暗）求出字形的包围盒。
// 母版底板与字形之间留白 ~140px，所以这个框里除了字形不会有底板边缘。
for (let i = 0; i < PIXELS; i++) {
  if (base.data[i * 4 + 3] < 250) continue
  const lum = luminance(base.data[i * 4], base.data[i * 4 + 1], base.data[i * 4 + 2])
  if (lum >= 200) continue
  const x = i % W
  const y = (i - x) / W
  if (y < glyphTop) glyphTop = y
  if (y > glyphBottom) glyphBottom = y
  if (x < glyphLeft) glyphLeft = x
  if (x > glyphRight) glyphRight = x
}
if (glyphBottom < 0) throw new Error('在 build/icon.png 中找不到字形像素')

// 第二步：框内所有 alpha>=250 且非纯白底的像素都参与重上色。
// 注意不能写 a !== 255：母版字形内部有一批 alpha=254 的噪点像素
// （例如 44,44,45,254），跳过它们就会在亮色渐变里露出黑点。
// alpha 本身不改（compose 只写 RGB），所以透明度/圆角仍与母版逐字节一致。
for (let y = glyphTop; y <= glyphBottom; y++) {
  for (let x = glyphLeft; x <= glyphRight; x++) {
    const i = y * W + x
    if (base.data[i * 4 + 3] < 250) continue
    const lum = luminance(base.data[i * 4], base.data[i * 4 + 1], base.data[i * 4 + 2])
    if (lum >= 250) continue // 纯底板
    const t = Math.min(1, Math.max(0, (luminance(...PLATE_RGB) - lum) / MAX_COVERAGE_DENOM))
    if (t <= 0) continue
    coverage[i] = t
    recolorable[i] = 1
  }
}

// 母版字形内部有少量亮度噪声（44–120 的零星像素，黑底上看不出来）。
// 换成亮色后这些噪声会被「底板混色」放大成可见的麻点，所以把「8 邻域全是字形」
// 的内部像素覆盖率硬置为 1，只保留边缘（真正的抗锯齿）的连续覆盖率。
{
  const core = new Uint8Array(PIXELS)
  for (let i = 0; i < PIXELS; i++) {
    if (base.data[i * 4 + 3] < 250) continue
    if (luminance(base.data[i * 4], base.data[i * 4 + 1], base.data[i * 4 + 2]) < 120) core[i] = 1
  }
  let snapped = 0
  for (let y = glyphTop + 1; y < glyphBottom; y++) {
    for (let x = glyphLeft + 1; x < glyphRight; x++) {
      const i = y * W + x
      if (!core[i]) continue
      let interior = true
      for (let dy = -1; dy <= 1 && interior; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!core[i + dy * W + dx]) { interior = false; break }
        }
      }
      if (interior && coverage[i] < 1) { coverage[i] = 1; snapped++ }
    }
  }
  if (snapped) console.log(`[母版] 内部噪声像素覆盖率置 1：${snapped} 个`)
}

/** 按给定双 stop 上色：返回新的 RGBA buffer。 */
function compose(topHex, bottomHex) {
  const top = hexToRgb(topHex)
  const bottom = hexToRgb(bottomHex)
  const span = Math.max(1, glyphBottom - glyphTop)
  const out = Buffer.from(base.data) // 先整体拷贝：底板 / alpha / 透明边缘逐字节不变
  for (let i = 0; i < PIXELS; i++) {
    if (!recolorable[i]) continue
    const x = i % W
    const y = (i - x) / W
    const u = Math.min(1, Math.max(0, (y - glyphTop) / span))
    const t = coverage[i]
    for (let c = 0; c < 3; c++) {
      const grad = top[c] + (bottom[c] - top[c]) * u
      out[i * 4 + c] = Math.round(PLATE_RGB[c] * (1 - t) + grad * t)
    }
    // alpha 不动：out 是 base.data 的拷贝，透明度/圆角与母版逐字节一致。
  }
  return out
}

/* ──────────────────────────── 生成 ──────────────────────────── */

const targets = PALETTE.map((p) => ({
  ...p,
  file: path.join(OUT_DIR, `logo-${p.name}.png`)
}))

if (!CHECK_ONLY) {
  fs.mkdirSync(OUT_DIR, { recursive: true })
  for (const t of targets) {
    fs.writeFileSync(t.file, encodePNG(W, H, compose(t.top, t.bottom)))
  }
  // 多尺寸导出：仅用系统 sips，缺失则跳过（不引第三方依赖）
  const sipsOk = fs.existsSync(SIPS)
  if (sipsOk) {
    for (const size of SIZES) {
      fs.mkdirSync(path.join(OUT_DIR, String(size)), { recursive: true })
    }
    for (const t of targets) {
      for (const size of SIZES) {
        execFileSync(SIPS, ['-z', String(size), String(size), t.file, '--out',
          path.join(OUT_DIR, String(size), `logo-${t.name}.png`)], { stdio: 'ignore' })
      }
    }
  }
  console.log(sipsOk
    ? `[尺寸导出] sips 可用 → 已生成 ${SIZES.join(' / ')} 三档到 build/icons/<size>/`
    : '[尺寸导出] 未找到 /usr/bin/sips → 跳过 64/128/256 导出（1024 原图不受影响）')
}

/* ──────────────────────────── 断言 ──────────────────────────── */

const results = []
const fail = (msg) => results.push({ ok: false, msg })
const pass = (msg) => results.push({ ok: true, msg })

for (const t of targets) {
  if (!fs.existsSync(t.file)) { fail(`${t.name}: 输出文件缺失 ${path.relative(ROOT, t.file)}`); continue }
  const img = decodePNG(t.file)

  // ① 尺寸 1024×1024
  if (img.width === W && img.height === H && W === 1024 && H === 1024) {
    pass(`${t.name}: ① 尺寸 ${img.width}×${img.height}`)
  } else {
    fail(`${t.name}: ① 尺寸应为 1024×1024，实际 ${img.width}×${img.height}`)
  }

  // ② 字形区域颜色符合目标渐变（顶部采样 ≈ top stop，底部采样 ≈ bottom stop）
  const topRow = glyphTop + 6
  const bottomRow = glyphBottom - 6
  const sampleRow = (y) => {
    const acc = [0, 0, 0]
    let n = 0
    for (let x = 0; x < W; x++) {
      const i = y * W + x
      if (!recolorable[i] || coverage[i] < 0.98) continue
      acc[0] += img.data[i * 4]; acc[1] += img.data[i * 4 + 1]; acc[2] += img.data[i * 4 + 2]; n++
    }
    return n ? { rgb: acc.map((v) => v / n), n } : null
  }
  const sTop = sampleRow(topRow)
  const sBottom = sampleRow(bottomRow)
  const wantTop = hexToRgb(t.top)
  const wantBottom = hexToRgb(t.bottom)
  const maxDiff = (a, b) => Math.max(...a.map((v, k) => Math.abs(v - b[k])))
  if (!sTop || !sBottom) {
    fail(`${t.name}: ② 采样行为空（top y=${topRow} / bottom y=${bottomRow}）`)
  } else {
    // 采样行不是渐变端点，允许按 u 插值后的容差
    const uTop = (topRow - glyphTop) / (glyphBottom - glyphTop)
    const uBottom = (bottomRow - glyphTop) / (glyphBottom - glyphTop)
    const expectTop = wantTop.map((v, k) => v + (wantBottom[k] - v) * uTop)
    const expectBottom = wantTop.map((v, k) => v + (wantBottom[k] - v) * uBottom)
    const dTop = maxDiff(sTop.rgb, expectTop)
    const dBottom = maxDiff(sBottom.rgb, expectBottom)
    const msg = `${t.name}: ② 顶部采样 ${rgbToHex(sTop.rgb)} (期望 ${rgbToHex(expectTop)}, Δ${dTop.toFixed(1)}) / 底部采样 ${rgbToHex(sBottom.rgb)} (期望 ${rgbToHex(expectBottom)}, Δ${dBottom.toFixed(1)})`
    if (dTop <= 2 && dBottom <= 2) pass(msg)
    else fail(msg + ' — 与目标渐变不符')
  }

  // ③ 底板与 alpha 圆角不变：与母版逐字节比对 + 底板仍为近白色 #FEFEFE
  const cornerAlpha = [img.data[3], img.data[(W - 1) * 4 + 3], img.data[((H - 1) * W) * 4 + 3], img.data[(PIXELS - 1) * 4 + 3]]
  const platePoints = [[512, 120], [150, 500], [900, 500], [512, 900]]
  const plateSamples = platePoints.map(([x, y]) => {
    const i = y * W + x
    return [img.data[i * 4], img.data[i * 4 + 1], img.data[i * 4 + 2], img.data[i * 4 + 3]]
  })
  const plateUnchanged = platePoints.every(([x, y]) => {
    const i = (y * W + x) * 4
    return img.data[i] === base.data[i] && img.data[i + 1] === base.data[i + 1] &&
      img.data[i + 2] === base.data[i + 2] && img.data[i + 3] === base.data[i + 3]
  })
  // 底板母版本身不全是 254（有 253/252 的轻微纹理），所以判「近白 + 与母版一致」
  const plateNearWhite = plateSamples.every((p) => p[0] >= 250 && p[1] >= 250 && p[2] >= 250 && p[3] === 255)
  const cornersOk = cornerAlpha.every((a) => a === 0)
  if (plateUnchanged && plateNearWhite && cornersOk) {
    pass(`${t.name}: ③ 底板与母版逐字节一致 ${rgbToHex(plateSamples[0])}（近白）/ 四角 alpha=${cornerAlpha.join(',')}`)
  } else {
    fail(`${t.name}: ③ 底板或圆角 alpha 被改动（unchanged=${plateUnchanged} nearWhite=${plateNearWhite} plate=${JSON.stringify(plateSamples[0])} corners=${cornerAlpha.join(',')}）`)
  }

  // ④ 结构不变（独立反推，不复用 compose 的公式）：
  //    (a) alpha 逐字节相同；
  //    (b) 从输出图像反解字形覆盖率 t_out = (底板亮度 - 输出亮度) / (底板亮度 - 渐变亮度(y))，
  //        再与母版覆盖率 t_base 逐像素对比——相等就说明字形几何没变，变的只有颜色；
  //    (c) 未参与重上色的像素（底板 / 透明 / 圆角 AA）与母版逐字节一致。
  let alphaDiff = 0
  let unchangedDiff = 0
  let maxCoverageDrift = 0
  let coverageDriftCount = 0
  const plateLum = luminance(...PLATE_RGB)
  for (let i = 0; i < PIXELS; i++) {
    if (img.data[i * 4 + 3] !== base.data[i * 4 + 3]) alphaDiff++
    if (!recolorable[i]) {
      for (let c = 0; c < 4; c++) if (img.data[i * 4 + c] !== base.data[i * 4 + c]) unchangedDiff++
      continue
    }
    const x = i % W
    const y = (i - x) / W
    const u = Math.min(1, Math.max(0, (y - glyphTop) / Math.max(1, glyphBottom - glyphTop)))
    const gradLum = luminance(
      wantTop[0] + (wantBottom[0] - wantTop[0]) * u,
      wantTop[1] + (wantBottom[1] - wantTop[1]) * u,
      wantTop[2] + (wantBottom[2] - wantTop[2]) * u
    )
    const denom = plateLum - gradLum
    if (Math.abs(denom) < 1e-6) continue
    const outLum = luminance(img.data[i * 4], img.data[i * 4 + 1], img.data[i * 4 + 2])
    const tOut = Math.min(1, Math.max(0, (plateLum - outLum) / denom))
    const drift = Math.abs(tOut - coverage[i])
    if (drift > maxCoverageDrift) maxCoverageDrift = drift
    if (drift > 0.02) coverageDriftCount++
  }
  if (alphaDiff === 0 && unchangedDiff === 0 && coverageDriftCount === 0) {
    pass(`${t.name}: ④ 结构与母版一致（alpha 差 0 像素 / 非字形像素差 0 像素 / 反推覆盖率最大偏差 ${maxCoverageDrift.toFixed(4)}）`)
  } else {
    fail(`${t.name}: ④ 结构漂移（alpha 差 ${alphaDiff}，非字形像素差 ${unchangedDiff}，覆盖率偏差>0.02 的像素 ${coverageDriftCount}，最大 ${maxCoverageDrift.toFixed(4)}）`)
  }
}

// ⑤ 变体之间必须互相可区分
const topColors = targets.map((t) => t.top)
const uniqueTop = new Set(topColors)
if (uniqueTop.size === targets.length) pass(`⑤ 共 ${targets.length} 个变体，顶部色互不相同`)
else fail(`⑤ 变体颜色重复：${topColors.join(',')}`)

/* ──────────────────────────── 报告 ──────────────────────────── */

const glyphBoxMsg = `母版字形 bbox = x ${glyphLeft}..${glyphRight} / y ${glyphTop}..${glyphBottom}（${W}×${H}）`
const failed = results.filter((r) => !r.ok)
console.log('\n' + glyphBoxMsg)
console.log('─'.repeat(96))
for (const r of results) console.log((r.ok ? '  ok   ' : '  FAIL ') + r.msg)
console.log('─'.repeat(96))

const listing = targets
  .filter((t) => fs.existsSync(t.file))
  .map((t) => `  ${path.relative(ROOT, t.file).padEnd(30)} ${String(fs.statSync(t.file).size).padStart(7)} B  ${t.top} → ${t.bottom}`)
console.log(`\n1024×1024 输出（${listing.length} 个）：`)
console.log(listing.join('\n'))

if (fs.existsSync(path.join(OUT_DIR, '64'))) {
  console.log('\n多尺寸导出：')
  for (const size of SIZES) {
    const dir = path.join(OUT_DIR, String(size))
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.png')).sort()
    const total = files.reduce((s, f) => s + fs.statSync(path.join(dir, f)).size, 0)
    console.log(`  ${size}×${size}: ${files.length} 个文件，合计 ${total} B`)
  }
}

console.log(`\n断言：${results.length - failed.length}/${results.length} 通过`)
if (failed.length) {
  console.error(`\n失败 ${failed.length} 项`)
  process.exit(1)
}
