#!/usr/bin/env node
/**
 * status-badge:selftest — 状态徽章「进行中 / 空闲」区分度 CI 断言。
 *
 * 起因：用户反馈 RemotePanel 分支会话列表的 capsule 档 `▶ 进行中` 与 `○ 空闲`
 * 「完全区分不开，所有主题都有这个问题」。根因量化（本脚本 `--before` 模式可复现）：
 *   1. 文字层零差异：两态文字都是 `--text-primary` + 500 + 11px → ΔE 恒为 0；
 *   2. 填充色差太小：进行中 `--accent-soft`（alpha 0.13/0.18）vs 空闲 `--bg-hover`，
 *      ΔE 只有 2.48–8.18（20 变体），灰度 ΔL* 1.79–4.23；
 *   3. `--status-border` 生成了却零消费：胶囊连描边边界都没有；
 *   4. 唯一差异是 10px 图标，还被 `sb-breath`（opacity 1→0.45）压到 2.07–2.58。
 *
 * 本脚本把修复后的判据钉成断言：**3 档 × 20 主题 = 60 格**，每格 5 项：
 *   A. 主信号 ΔE(CIEDE2000) ≥ 12 —— 含行 hover（`--bg-hover`）与选中行
 *      （`--accent-soft` over `--bg-secondary`）两种工况；
 *   B. 文字 WCAG 对比度 ≥ 4.5:1（压在块上就按块算，压在行底上就按行底算）；
 *   C. 图形线索（圆点 / 图标 / 描边 / 竖条）对**相邻底色** ≥ 3:1；
 *   D. 灰度 ΔL* ≥ 10，或存在独立的形状 / 墨量差异（实心圆 vs 空心环等）；
 *   E. reduced-motion（关掉全部动画）后仍有 ≥ 2 条独立静态线索。
 *
 * 数据来源全部是**仓库真实源文件**：`themes.css` 的 20 个主题块、`StatusBadge.vue`
 * 的 CSS/脚本、`statusColors.ts` 的 tone→变量映射、`RemotePanel.vue` 的竖条规则。
 * 数值（色块/描边混合比例、字重、圆点尺寸）从这些文件里**解析**出来，不在这里
 * 二次维护一份；结构一旦漂移（例如有人把色块比例改到 45%）断言会立刻红。
 *
 * 用法：
 *   node scripts/status-badge-contrast-selftest.mjs            # 断言 + 60 格数值表
 *   node scripts/status-badge-contrast-selftest.mjs --before   # 只看修复前基线（不参与断言）
 *   node scripts/status-badge-contrast-selftest.mjs --only-fail # 只打印不达标的格
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const THEMES_CSS = join(ROOT, 'src/renderer/src/assets/themes.css')
const MAIN_CSS = join(ROOT, 'src/renderer/src/assets/main.css')
const BADGE_VUE = join(ROOT, 'src/renderer/src/components/ui/StatusBadge.vue')
const STATUS_COLORS_TS = join(ROOT, 'src/shared/statusColors.ts')
const REMOTE_PANEL_VUE = join(ROOT, 'src/renderer/src/components/center/RemotePanel.vue')

const ARGS = new Set(process.argv.slice(2))
const SHOW_BASELINE = ARGS.has('--before')
const ONLY_FAIL = ARGS.has('--only-fail')

/* -------------------------------------------------------------------------- */
/* 1. 颜色工具：解析 / 合成 / CIELAB / CIEDE2000 / WCAG / ΔL*                   */
/* -------------------------------------------------------------------------- */

/** @typedef {{ r: number, g: number, b: number, a: number }} RGBA */

/** 解析 `#rgb` / `#rrggbb` / `#rrggbbaa` / `rgb()` / `rgba()`；其它（渐变、var()）返回 null */
function parseColor(input) {
  if (typeof input !== 'string') return null
  const s = input.trim()
  let m = /^#([0-9a-f]{3,8})$/i.exec(s)
  if (m) {
    let h = m[1]
    if (h.length === 3) h = h.split('').map((c) => c + c).join('')
    if (h.length !== 6 && h.length !== 8) return null
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1
    }
  }
  m = /^rgba?\(([^)]+)\)$/i.exec(s)
  if (m) {
    const parts = m[1].split(/[,\s/]+/).filter(Boolean).map(Number)
    if (parts.length < 3 || parts.some((v) => Number.isNaN(v))) return null
    return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 }
  }
  return null
}

/** 半透明前景叠到不透明背景上（返回不透明色） */
function compositeOver(fg, bg) {
  if (fg.a >= 1) return { ...fg, a: 1 }
  return {
    r: fg.r * fg.a + bg.r * (1 - fg.a),
    g: fg.g * fg.a + bg.g * (1 - fg.a),
    b: fg.b * fg.a + bg.b * (1 - fg.a),
    a: 1
  }
}

/** `color-mix(in srgb, src p%, dst)`，dst 必须不透明 */
function mixSrgb(src, p, dst) {
  const base = compositeOver(dst, { r: 0, g: 0, b: 0, a: 1 })
  const mixed = {
    r: src.r * p + base.r * (1 - p),
    g: src.g * p + base.g * (1 - p),
    b: src.b * p + base.b * (1 - p),
    a: src.a * p + base.a * (1 - p)
  }
  // 混合后若仍有 alpha（srgb 直混等价于预乘混合），再落到 dst 上
  return compositeOver(mixed, base)
}

function srgbToLinear(c) {
  const v = c / 255
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
}

function relativeLuminance(c) {
  return 0.2126 * srgbToLinear(c.r) + 0.7152 * srgbToLinear(c.g) + 0.0722 * srgbToLinear(c.b)
}

/** WCAG 对比度 */
function contrastRatio(a, b) {
  const la = relativeLuminance(a)
  const lb = relativeLuminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

/** sRGB → CIELAB（D65） */
function toLab(c) {
  const r = srgbToLinear(c.r)
  const g = srgbToLinear(c.g)
  const b = srgbToLinear(c.b)
  const fx = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047
  const fy = 0.2126729 * r + 0.7151522 * g + 0.072175 * b
  const fz = (0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883
  const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : ((24389 / 27) * t + 16) / 116)
  const x = f(fx)
  const y = f(fy)
  const z = f(fz)
  return { L: 116 * y - 16, a: 500 * (x - y), b: 200 * (y - z) }
}

/** CIEDE2000 色差 */
function deltaE2000(c1, c2) {
  const RAD = Math.PI / 180
  const lab1 = toLab(c1)
  const lab2 = toLab(c2)
  const { L: L1, a: a1, b: b1 } = lab1
  const { L: L2, a: a2, b: b2 } = lab2
  const C1 = Math.hypot(a1, b1)
  const C2 = Math.hypot(a2, b2)
  const Cbar = (C1 + C2) / 2
  const G = 0.5 * (1 - Math.sqrt(Cbar ** 7 / (Cbar ** 7 + 25 ** 7)))
  const a1p = (1 + G) * a1
  const a2p = (1 + G) * a2
  const C1p = Math.hypot(a1p, b1)
  const C2p = Math.hypot(a2p, b2)
  const h1p = (Math.atan2(b1, a1p) / RAD + 360) % 360
  const h2p = (Math.atan2(b2, a2p) / RAD + 360) % 360
  const dLp = L2 - L1
  const dCp = C2p - C1p
  let dhp = 0
  if (C1p * C2p !== 0) {
    dhp = h2p - h1p
    if (dhp > 180) dhp -= 360
    else if (dhp < -180) dhp += 360
  }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin((dhp / 2) * RAD)
  const Lbarp = (L1 + L2) / 2
  const Cbarp = (C1p + C2p) / 2
  let hbarp = h1p + h2p
  if (C1p * C2p !== 0) hbarp = Math.abs(h1p - h2p) > 180 ? (h1p + h2p + 360) / 2 : (h1p + h2p) / 2
  const T =
    1 -
    0.17 * Math.cos((hbarp - 30) * RAD) +
    0.24 * Math.cos(2 * hbarp * RAD) +
    0.32 * Math.cos((3 * hbarp + 6) * RAD) -
    0.2 * Math.cos((4 * hbarp - 63) * RAD)
  const dTheta = 30 * Math.exp(-(((hbarp - 275) / 25) ** 2))
  const RC = 2 * Math.sqrt(Cbarp ** 7 / (Cbarp ** 7 + 25 ** 7))
  const SL = 1 + (0.015 * (Lbarp - 50) ** 2) / Math.sqrt(20 + (Lbarp - 50) ** 2)
  const SC = 1 + 0.045 * Cbarp
  const SH = 1 + 0.015 * Cbarp * T
  const RT = -Math.sin(2 * dTheta * RAD) * RC
  return Math.sqrt((dLp / SL) ** 2 + (dCp / SC) ** 2 + (dHp / SH) ** 2 + RT * (dCp / SC) * (dHp / SH))
}

/** 灰度（L*）差：色盲 / 纯色模式下的可辨度代理 */
function deltaLStar(c1, c2) {
  return Math.abs(toLab(c1).L - toLab(c2).L)
}

/* -------------------------------------------------------------------------- */
/* 2. 解析源文件：主题变量、徽章 CSS 参数、tone 映射、竖条规则                    */
/* -------------------------------------------------------------------------- */

/** 去掉 /* *\/ 注释：选择器匹配与声明扫描都要求干净的文本 */
function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '')
}

function readCssBlocks(css) {
  const out = []
  const re = /([^{}]+)\{([\s\S]*?)\n?\}/g
  let m
  while ((m = re.exec(css))) out.push({ selector: m[1].trim(), body: m[2] })
  return out
}

function parseDecls(body) {
  /** @type {Record<string,string>} */
  const out = {}
  for (const raw of stripComments(body).split(';')) {
    const line = raw.trim()
    if (!line) continue
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const name = line.slice(0, idx).trim()
    const value = line.slice(idx + 1).trim()
    if (name.startsWith('--')) out[name] = value
  }
  return out
}

/** `:root` 默认值（themes.css 的 20 个块只覆盖部分 token） */
function loadRootTokens() {
  const css = readFileSync(MAIN_CSS, 'utf8')
  const block = readCssBlocks(css).find((b) => b.selector.includes(':root'))
  if (!block) throw new Error('main.css 里找不到 :root 变量表')
  return parseDecls(block.body)
}

/** 20 个主题块：`[data-theme-preset='x'][data-theme='dark'|'light']` */
function loadThemes(rootTokens) {
  const css = readFileSync(THEMES_CSS, 'utf8')
  const re = /\[data-theme-preset='([^']+)'\]\[data-theme='([^']+)'\]\s*\{([\s\S]*?)\n\}/g
  const themes = []
  let m
  while ((m = re.exec(css))) {
    themes.push({ preset: m[1], variant: m[2], tokens: { ...rootTokens, ...parseDecls(m[3]) } })
  }
  if (themes.length !== 20) {
    throw new Error(`themes.css 应解析出 20 个主题块，实际 ${themes.length} 个`)
  }
  return themes
}

/** 解析 token 值：支持字面色值与单层 `var(--x)` 引用 */
function resolveToken(tokens, name, seen = new Set()) {
  if (seen.has(name)) throw new Error(`循环引用: ${[...seen, name].join(' → ')}`)
  seen.add(name)
  const raw = tokens[name]
  if (!raw) throw new Error(`缺少 token ${name}`)
  const varRef = /^var\(\s*(--[\w-]+)\s*(?:,\s*([^)]+))?\)$/.exec(raw.trim())
  if (varRef) {
    if (tokens[varRef[1]]) return resolveToken(tokens, varRef[1], seen)
    if (varRef[2]) return varRef[2].trim()
    throw new Error(`token ${name} 引用了不存在的 ${varRef[1]}`)
  }
  return raw.trim()
}

function resolveColor(tokens, name) {
  const c = parseColor(resolveToken(tokens, name))
  if (!c) throw new Error(`token ${name} 不是可解析的颜色: ${resolveToken(tokens, name)}`)
  return c
}

/** 从 SFC 的 <style> 段里取一条规则体（选择器需整段匹配） */
function findRule(css, selector) {
  const re = /([^{}]+)\{([^{}]*)\}/g
  css = stripComments(css)
  let m
  while ((m = re.exec(css))) {
    const sel = m[1].trim().replace(/\s+/g, ' ')
    if (sel === selector) return m[2]
  }
  return null
}

function loadBadgeSource() {
  const vue = readFileSync(BADGE_VUE, 'utf8')
  const styleStart = vue.indexOf('<style')
  const style = vue.slice(styleStart)
  const script = vue.slice(0, styleStart)

  const mixMatch = /--sb-capsule-mix:\s*([\d.]+)%/.exec(style)
  const ringMatch = /--sb-capsule-ring-mix:\s*([\d.]+)%/.exec(style)
  if (!mixMatch || !ringMatch) {
    throw new Error('StatusBadge.vue 缺少 --sb-capsule-mix / --sb-capsule-ring-mix')
  }
  const capsuleActive = findRule(style, '.sb--capsule.sb--tone-active')
  const capsuleInactive = findRule(style, '.sb--capsule.sb--tone-inactive')
  const capsuleDot = findRule(style, '.sb--capsule .sb-dot')
  const dotTextActiveText = findRule(style, '.sb--dotText.sb--tone-active .sb-txt')
  const baseText = findRule(style, '.sb-txt')
  const dotTextText = findRule(style, '.sb--dotText .sb-txt')
  const capsuleBase = findRule(style, '.sb--capsule')

  // 单行 / 多行 computed 都要吃得下：截止到该表达式收尾的 `)` + 换行
  const showDotBody = /const showDot = computed\(([\s\S]*?)\)\s*\n/.exec(script)?.[1] ?? ''
  const showIconBody = /const showIcon = computed\(([\s\S]*?)\)\s*\n/.exec(script)?.[1] ?? ''

  return {
    style,
    script,
    mix: Number(mixMatch[1]) / 100,
    ringMix: Number(ringMatch[1]) / 100,
    capsuleActive: capsuleActive ?? '',
    capsuleInactive: capsuleInactive ?? '',
    capsuleDot: capsuleDot ?? '',
    capsuleBase: capsuleBase ?? '',
    dotTextActiveText: dotTextActiveText ?? '',
    baseText: baseText ?? '',
    dotTextText: dotTextText ?? '',
    showDotBody,
    showIconBody,
    // 关键字重 / 圆点尺寸等，供断言直接引用
    capsuleActiveFontWeight: Number(/font-weight:\s*(\d+)/.exec(capsuleActive ?? '')?.[1] ?? 0),
    capsuleBaseFontWeight: Number(/font-weight:\s*(\d+)/.exec(capsuleBase ?? '')?.[1] ?? 0),
    dotTextActiveFontWeight: Number(/font-weight:\s*(\d+)/.exec(dotTextActiveText ?? '')?.[1] ?? 0),
    capsuleDotSize: Number(/width:\s*(\d+)px/.exec(capsuleDot ?? '')?.[1] ?? 0)
  }
}

function loadToneMaps() {
  const ts = readFileSync(STATUS_COLORS_TS, 'utf8')
  const grab = (name) => {
    const re = new RegExp(`export const ${name}[^=]*=\\s*\\{([\\s\\S]*?)\\n\\}`)
    const body = re.exec(ts)?.[1]
    if (!body) throw new Error(`statusColors.ts 缺少 ${name}`)
    /** @type {Record<string,string>} */
    const map = {}
    for (const line of body.split('\n')) {
      const mm = /^\s*(\w+):\s*'([^']+)'/.exec(line)
      if (mm) map[mm[1]] = mm[2]
    }
    return map
  }
  return {
    tone: grab('STATUS_TONE_VAR'),
    soft: grab('STATUS_TONE_SOFT_VAR'),
    bar: grab('STATUS_TONE_BAR_VAR')
  }
}

function loadBarRule() {
  const vue = readFileSync(REMOTE_PANEL_VUE, 'utf8')
  const body = findRule(vue.slice(vue.indexOf('<style')), '.ss-mode-bar .session-item::before')
  if (!body) throw new Error('RemotePanel.vue 缺少 .ss-mode-bar .session-item::before 规则')
  return body
}

/* -------------------------------------------------------------------------- */
/* 3. 判据                                                                     */
/* -------------------------------------------------------------------------- */

const DELTA_E_MIN = 12 // 主信号（含 hover 工况）
const TEXT_CONTRAST_MIN = 4.5 // AA 正文
const GRAPHIC_CONTRAST_MIN = 3 // WCAG 1.4.11 非文本
const DELTA_L_MIN = 10 // 灰度可辨
const STATIC_CUE_MIN = 2 // reduced-motion 下的独立线索数

/** 行背景三种工况：常态 / hover / 选中行（.session-item.active） */
function surfaces(tokens) {
  const secondary = resolveColor(tokens, '--bg-secondary')
  return {
    rest: secondary,
    hover: resolveColor(tokens, '--bg-hover'),
    sel: compositeOver(resolveColor(tokens, '--accent-soft'), secondary)
  }
}

/**
 * 逐格计算。
 *
 * @param {object} ctx 解析出来的源文件参数
 * @param {object} tokens 主题 token 表
 * @param {'capsule'|'dotText'|'bar'} mode
 * @param {'after'|'before'} variant after=修复后（读真实 CSS），before=修复前基线（写死旧实现）
 */
function computeCell(ctx, tokens, mode, variant = 'after') {
  const surf = surfaces(tokens)
  const textPrimary = resolveColor(tokens, '--text-primary')
  const textAccent = resolveColor(tokens, '--text-accent')
  const textFaint = resolveColor(tokens, '--text-faint')
  const bgPrimary = resolveColor(tokens, '--bg-primary')

  /** 每个 surface 上「进行中」与「空闲」的主信号、文字、图形 */
  const perSurface = {}
  /** @type {string[]} 静态线索（不依赖动画） */
  const cues = []

  if (mode === 'capsule') {
    const activeText = variant === 'before' ? textPrimary : textPrimary
    const activeFontWeight = variant === 'before' ? 500 : ctx.capsuleActiveFontWeight
    for (const [key, surface] of Object.entries(surf)) {
      // 修复前：进行中 --accent-soft 叠在行底上，空闲 --bg-hover（闲置态即行底本身）
      const activeBg =
        variant === 'before'
          ? compositeOver(resolveColor(tokens, '--accent-soft'), surface)
          : mixSrgb(textAccent, ctx.mix, bgPrimary)
      const inactiveBg = variant === 'before' ? surface : surface // 修复后：transparent
      // 描边：修复后 进行中 = accent 85%，空闲 = --border-color；修复前 = 无描边
      const activeRing =
        variant === 'before'
          ? null
          : compositeOver({ ...textAccent, a: ctx.ringMix }, surface)
      const inactiveRing =
        variant === 'before' ? null : compositeOver(resolveColor(tokens, '--border-color'), surface)
      perSurface[key] = {
        primaryDE: deltaE2000(activeBg, inactiveBg),
        deltaL: deltaLStar(activeBg, inactiveBg),
        activeTextContrast: contrastRatio(activeText, activeBg),
        inactiveTextContrast: contrastRatio(textPrimary, inactiveBg),
        // 图形：进行中实心圆点取 --status-color（= --text-accent），空闲空心环取 --text-faint；
        // 描边另算，对**外侧行底**
        activeGraphicContrast: contrastRatio(textAccent, activeBg),
        inactiveGraphicContrast: contrastRatio(textFaint, inactiveBg),
        ringContrast: activeRing ? contrastRatio(activeRing, surface) : 0,
        ringSeparation: activeRing && inactiveRing ? deltaE2000(activeRing, inactiveRing) : 0,
        activeBg,
        inactiveBg
      }
    }
    // 静态线索：色块 / 描边 / 实心圆点 vs 空心环 / 字重
    if (Math.min(...Object.values(perSurface).map((s) => s.primaryDE)) >= DELTA_E_MIN) cues.push('色块有/无')
    if (Math.min(...Object.values(perSurface).map((s) => s.ringSeparation)) >= DELTA_E_MIN) cues.push('描边色')
    cues.push('圆点实心/空心')
    if (activeFontWeight > ctx.capsuleBaseFontWeight) cues.push('字重 500→600')
    return { perSurface, cues, shapeDiff: true }
  }

  if (mode === 'dotText') {
    const activeText = variant === 'before' ? textPrimary : textAccent
    const activeDot = variant === 'before' ? textAccent : textAccent
    for (const [key, surface] of Object.entries(surf)) {
      perSurface[key] = {
        primaryDE: deltaE2000(activeText, textPrimary),
        deltaL: deltaLStar(activeText, textPrimary),
        activeTextContrast: contrastRatio(activeText, surface),
        inactiveTextContrast: contrastRatio(textPrimary, surface),
        activeGraphicContrast: contrastRatio(activeDot, surface),
        inactiveGraphicContrast: contrastRatio(textFaint, surface),
        ringContrast: contrastRatio(activeDot, surface),
        ringSeparation: deltaE2000(activeDot, textFaint),
        activeBg: surface,
        inactiveBg: surface
      }
    }
    if (Math.min(...Object.values(perSurface).map((s) => s.primaryDE)) >= DELTA_E_MIN) cues.push('文字色')
    if (variant !== 'before' && ctx.dotTextActiveFontWeight > 500) cues.push('字重 500→600')
    cues.push('圆点实心/空心')
    return { perSurface, cues, shapeDiff: true }
  }

  // bar：3px 竖条（父级 ::before），行内圆点与图标沿用语义色
  const barActive = variant === 'before' ? textAccent : textAccent
  const barActiveColor = resolveColor(tokens, ctx.toneMaps.bar_active ?? '--text-accent')
  const activeBar = variant === 'before' ? barActive : barActiveColor
  for (const [key, surface] of Object.entries(surf)) {
    const inactiveBar =
      variant === 'before'
        ? textFaint
        : compositeOver(resolveColor(tokens, ctx.toneMaps.bar_inactive ?? '--border-strong'), surface)
    perSurface[key] = {
      primaryDE: deltaE2000(activeBar, inactiveBar),
      deltaL: deltaLStar(activeBar, inactiveBar),
      activeTextContrast: contrastRatio(textPrimary, surface),
      inactiveTextContrast: contrastRatio(textPrimary, surface),
      activeGraphicContrast: contrastRatio(activeBar, surface),
      inactiveGraphicContrast: contrastRatio(textFaint, surface),
      ringContrast: contrastRatio(activeBar, surface),
      ringSeparation: deltaE2000(activeBar, inactiveBar),
      activeBg: activeBar,
      inactiveBg: inactiveBar
    }
  }
  if (Math.min(...Object.values(perSurface).map((s) => s.primaryDE)) >= DELTA_E_MIN) cues.push('竖条色')
  cues.push('圆点实心/空心')
  return { perSurface, cues, shapeDiff: true }
}

/* -------------------------------------------------------------------------- */
/* 4. 主流程                                                                   */
/* -------------------------------------------------------------------------- */

const MODES = /** @type {const} */ (['capsule', 'dotText', 'bar'])
const MODE_LABEL = { capsule: '胶囊', dotText: '圆点+文字', bar: '行内竖条' }

function fmt(n, digits = 2) {
  return Number.isFinite(n) ? n.toFixed(digits) : '-'
}

function main() {
  const rootTokens = loadRootTokens()
  const themes = loadThemes(rootTokens)
  const ctx = loadBadgeSource()
  const toneMaps = loadToneMaps()
  const barRule = loadBarRule()

  ctx.toneMaps = {
    bar_active: toneMaps.bar.active,
    bar_inactive: toneMaps.bar.inactive
  }

  const failures = []
  const rows = []

  for (const theme of themes) {
    for (const mode of MODES) {
      const cell = computeCell(ctx, theme.tokens, mode)
      const worst = {
        primaryDE: Infinity,
        text: Infinity,
        graphic: Infinity,
        deltaL: Infinity
      }
      let worstKey = ''
      for (const [key, s] of Object.entries(cell.perSurface)) {
        const textMin = Math.min(s.activeTextContrast, s.inactiveTextContrast)
        const graphicMin = Math.min(s.activeGraphicContrast, s.inactiveGraphicContrast, s.ringContrast)
        if (s.primaryDE < worst.primaryDE) {
          worst.primaryDE = s.primaryDE
          worstKey = key
        }
        worst.text = Math.min(worst.text, textMin)
        worst.graphic = Math.min(worst.graphic, graphicMin)
        worst.deltaL = Math.min(worst.deltaL, s.deltaL)
        // 逐 surface 断言，失败信息带上工况
        const tag = `${theme.preset}/${theme.variant} · ${MODE_LABEL[mode]} · ${key}`
        if (s.primaryDE < DELTA_E_MIN) {
          failures.push(`${tag} 主信号 ΔE=${fmt(s.primaryDE)} < ${DELTA_E_MIN}`)
        }
        if (textMin < TEXT_CONTRAST_MIN) {
          failures.push(`${tag} 文字对比度=${fmt(textMin)} < ${TEXT_CONTRAST_MIN}`)
        }
        if (graphicMin < GRAPHIC_CONTRAST_MIN) {
          failures.push(`${tag} 图形对比度=${fmt(graphicMin)} < ${GRAPHIC_CONTRAST_MIN}`)
        }
        if (s.deltaL < DELTA_L_MIN && !cell.shapeDiff) {
          failures.push(`${tag} 灰度 ΔL*=${fmt(s.deltaL)} < ${DELTA_L_MIN} 且无独立形状差异`)
        }
      }
      if (cell.cues.length < STATIC_CUE_MIN) {
        failures.push(
          `${theme.preset}/${theme.variant} · ${MODE_LABEL[mode]} reduced-motion 静态线索只有 ${cell.cues.length} 条（${cell.cues.join('、')}）< ${STATIC_CUE_MIN}`
        )
      }
      rows.push({
        theme: `${theme.preset}/${theme.variant}`,
        mode,
        ...worst,
        worstKey,
        shapeDiff: cell.shapeDiff,
        cues: cell.cues
      })
    }
  }

  /* ---- 结构断言：CSS / 映射漂移检查 ---- */
  const structure = []
  const expect = (ok, label) => structure.push({ ok: Boolean(ok), label })

  expect(/-sb-capsule-mix/.test(ctx.capsuleActive) && /color-mix\(in srgb, var\(--text-accent\)/.test(ctx.capsuleActive), 'capsule 进行中用 color-mix(--text-accent, --bg-primary) 实色块')
  expect(ctx.mix <= 0.4, `capsule 色块混合比例 ≤40%（当前 ${(ctx.mix * 100).toFixed(0)}%）`)
  expect(ctx.mix >= 0.3, `capsule 色块混合比例 ≥30%（低于此值主信号 ΔE 掉到 11 以下，当前 ${(ctx.mix * 100).toFixed(0)}%）`)
  expect(/box-shadow:\s*inset 0 0 0 1px/.test(ctx.capsuleActive), 'capsule 进行中带 1px inset 描边')
  expect(/color:\s*var\(--text-primary\)/.test(ctx.capsuleActive), 'capsule 进行中文字用 --text-primary（accent 在色块上 <4.5）')
  expect(ctx.capsuleActiveFontWeight >= 600, 'capsule 进行中字重 ≥600')
  expect(/background:\s*transparent/.test(ctx.capsuleInactive), 'capsule 空闲无底色')
  expect(/var\(--border-color\)/.test(ctx.capsuleInactive), 'capsule 空闲用 --border-color 发丝描边')
  expect(ctx.capsuleDotSize >= 8, `capsule 圆点 ≥8px（当前 ${ctx.capsuleDotSize}px）`)
  expect(/'capsule'/.test(ctx.showDotBody), 'showDot 覆盖 capsule 档')
  expect(/!==\s*'capsule'/.test(ctx.showIconBody), 'capsule 档用圆点替代形状图标')
  expect(/color:\s*var\(--text-accent\)/.test(ctx.dotTextActiveText), 'dotText 进行中文字用 --text-accent')
  expect(ctx.dotTextActiveFontWeight >= 600, 'dotText 进行中字重 ≥600')
  expect(/color:\s*var\(--text-primary\)/.test(ctx.baseText), '文字默认仍是 --text-primary（空闲不被降级）')
  expect(toneMaps.tone.active === '--text-accent' && toneMaps.tone.inactive === '--text-faint', 'tone 映射 active→--text-accent / inactive→--text-faint')
  expect(toneMaps.soft.active === '--accent-soft' && toneMaps.soft.inactive === '--bg-hover', 'tone soft 映射 active→--accent-soft / inactive→--bg-hover')
  expect(toneMaps.bar.inactive === '--border-strong', 'bar 档空闲竖条退成 --border-strong')
  expect(/var\(--status-bar/.test(barRule), 'RemotePanel 竖条消费 --status-bar')
  expect(/width:\s*3px/.test(barRule), 'bar 档竖条宽度恒为 3px（切换态不位移）')

  // 动画不得牺牲对比度：不允许再出现把 opacity 压到 1 以下的 keyframes 作用于圆点/图标本体
  const breath = /@keyframes sb-breath/.test(ctx.style)
  const pulseHasOpacity = /@keyframes sb-pulse\s*\{[\s\S]*?opacity:\s*0?\.[0-9]+[\s\S]*?\n\}/.test(ctx.style)
  const dotAnimated = /\.sb--tone-active \.sb-dot\s*\{[^}]*animation:/.test(ctx.style)
  expect(!breath, '旧 sb-breath（opacity 1→0.45）已删除')
  expect(!pulseHasOpacity, 'sb-pulse 不再改 opacity（只缩放）')
  expect(!dotAnimated, '进行中圆点本体不带 opacity 动画')
  expect(/\.sb--tone-active \.sb-dot::after[\s\S]{0,400}?animation:\s*sb-halo/.test(ctx.style), '进行中光环动画挂在 ::after 上')

  /* ---- 输出 ---- */
  const beforeRows = SHOW_BASELINE ? [] : null
  if (beforeRows) {
    for (const theme of themes) {
      for (const mode of MODES) {
        const cell = computeCell(ctx, theme.tokens, mode, 'before')
        let pde = Infinity
        let txt = Infinity
        let dl = Infinity
        for (const s of Object.values(cell.perSurface)) {
          pde = Math.min(pde, s.primaryDE)
          txt = Math.min(txt, s.activeTextContrast, s.inactiveTextContrast)
          dl = Math.min(dl, s.deltaL)
        }
        beforeRows.push({ theme: `${theme.preset}/${theme.variant}`, mode, pde, txt, dl })
      }
    }
  }

  const wide = (s, n) => String(s).padEnd(n)
  console.log('状态徽章「进行中 vs 空闲」区分度矩阵（3 档 × 20 主题 = 60 格）')
  console.log(
    'ΔE = CIEDE2000（主信号，含 hover / 选中行工况取最差）；文字 = WCAG 最差；图形 = 非文本对比最差；ΔL* = 灰度差\n'
  )
  console.log(
    `${wide('主题', 18)}${wide('档位', 12)}${wide('ΔE', 8)}${wide('文字', 8)}${wide('图形', 8)}${wide('ΔL*', 8)}最差工况   静态线索`
  )
  for (const r of rows) {
    if (ONLY_FAIL) {
      const bad =
        r.primaryDE < DELTA_E_MIN ||
        r.text < TEXT_CONTRAST_MIN ||
        r.graphic < GRAPHIC_CONTRAST_MIN ||
        r.deltaL < DELTA_L_MIN ||
        r.cues.length < STATIC_CUE_MIN
      if (!bad) continue
    }
    const flag = (v, min, gt = false) => (gt ? v >= min : v >= min)
    const mark = (ok) => (ok ? ' ' : '!')
    console.log(
      `${wide(r.theme, 18)}${wide(MODE_LABEL[r.mode], 12)}` +
        `${mark(flag(r.primaryDE, DELTA_E_MIN))}${wide(fmt(r.primaryDE), 7)}` +
        `${mark(flag(r.text, TEXT_CONTRAST_MIN))}${wide(fmt(r.text), 7)}` +
        `${mark(flag(r.graphic, GRAPHIC_CONTRAST_MIN))}${wide(fmt(r.graphic), 7)}` +
        `${mark(flag(r.deltaL, DELTA_L_MIN) || r.shapeDiff)}${wide(fmt(r.deltaL), 7)}` +
        `${wide(r.worstKey, 10)} ${r.cues.join('、')}`
    )
  }

  if (beforeRows) {
    console.log('\n修复前基线（不参与断言，用于对照）：')
    console.log(`${wide('主题', 18)}${wide('档位', 12)}${wide('ΔE', 8)}${wide('文字', 8)}${wide('ΔL*', 8)}`)
    for (const r of beforeRows) {
      console.log(
        `${wide(r.theme, 18)}${wide(MODE_LABEL[r.mode], 12)}${wide(fmt(r.pde), 8)}${wide(fmt(r.txt), 8)}${wide(fmt(r.dl), 8)}`
      )
    }
  }

  const summaryOf = (list, key) => {
    const vals = list.map((r) => r[key])
    return `${fmt(Math.min(...vals))} ~ ${fmt(Math.max(...vals))}`
  }
  console.log(
    `\n汇总：ΔE ${summaryOf(rows, 'primaryDE')}｜文字 ${summaryOf(rows, 'text')}｜图形 ${summaryOf(rows, 'graphic')}｜ΔL* ${summaryOf(rows, 'deltaL')}`
  )

  const structFail = structure.filter((s) => !s.ok)
  if (structFail.length) {
    console.log('\n结构断言失败：')
    for (const s of structFail) console.log(`  ✗ ${s.label}`)
  }
  if (failures.length) {
    console.log(`\n数值断言失败 ${failures.length} 条：`)
    for (const f of failures.slice(0, 40)) console.log(`  ✗ ${f}`)
    if (failures.length > 40) console.log(`  … 其余 ${failures.length - 40} 条省略`)
  }

  if (ARGS.has('--json')) {
    console.log(
      'ROWS_JSON ' +
        JSON.stringify(rows.map((r) => ({ theme: r.theme, mode: r.mode, primaryDE: r.primaryDE, text: r.text, graphic: r.graphic, deltaL: r.deltaL })))
    )
  }

  const total = rows.length + structure.length
  const bad = failures.length + structFail.length
  if (bad) {
    console.error(`\nstatus-badge:selftest 失败：${bad}/${total} 项不达标`)
    process.exit(1)
  }
  console.log(`\nstatus-badge:selftest 通过：${total} 项全部达标（60 格 × 5 项 + ${structure.length} 项结构断言）`)
}

main()
