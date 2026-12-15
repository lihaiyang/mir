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
 * 本脚本把修复后的判据钉成断言：**3 档 × 24 主题 = 72 格**，每格 5 项：
 *   A. 主信号 ΔE(CIEDE2000) ≥ 12 —— 含行 hover（`--bg-hover`）与选中行
 *      （`--accent-soft` over `--bg-secondary`）两种工况；
 *   B. 文字 WCAG 对比度 ≥ 4.5:1（压在块上就按块算，压在行底上就按行底算）；
 *   C. 图形线索（圆点 / 图标 / 描边 / 竖条）对**相邻底色** ≥ 3:1；
 *   D. 灰度 ΔL* ≥ 10，或存在独立的形状 / 墨量差异（实心圆 vs 空心环等）；
 *   E. reduced-motion（关掉全部动画）后仍有 ≥ 2 条独立静态线索。
 *
 * 数据来源全部是**仓库真实源文件**：`themes.css` 的 24 个主题块、`StatusBadge.vue`
 * 的 CSS/脚本/模板、`statusColors.ts` 的 tone→变量映射、`RemotePanel.vue` 的竖条规则。
 *
 * ── 数值层怎么算（2026-12 返工：从「手写常量」改成「解析真实声明后求值」）──────
 * 上一版的数值层只解析了 mix 百分比 / ring 百分比 / 竖条变量名 / 字重 / 圆点尺寸，
 * 而**色块本身是硬编码的**：`activeBg = mixSrgb(textAccent, ctx.mix, bgPrimary)`、
 * `inactiveBg = surface`、dotText 的 `activeText = textAccent`。于是把
 * `color-mix(…, var(--bg-primary))` 的第二参数换成 `var(--bg-secondary)`（真实文字
 * 对比会掉到 4.48/4.39，破 4.5）或给圆点加一条静态 `opacity: .45`（图形对比压到
 * ~2），本脚本依然全绿 —— 数值层对「真实 CSS 声明」失明。
 *
 * 现在：
 *   - `.sb--capsule.sb--tone-active` 的 `background`（`color-mix()` 两个颜色参数 +
 *     百分比，百分比经 `var(--sb-capsule-mix)` 解析）与 `box-shadow` 的
 *     `inset … color-mix()`、`.sb--capsule.sb--tone-inactive` 的 `background` /
 *     `box-shadow` 全部**解析后求值**（`evalColorExpr` 实现 `color-mix()` 的预乘混合）；
 *   - 文字色走迷你级联：按源码顺序取「前缀只含 `.sb` / `.sb--{mode}` /
 *     `.sb--tone-{tone}` 的 `… .sb-txt` 规则」最后一条，没有则继承同档位块；
 *   - 圆点 / 图标的**静态 `opacity`** 会被解析并真的乘进图形对比度（半透明圆点不再
 *     按满对比度算），另有硬断言禁止任何规则把它们的 opacity 压到 1 以下；
 *   - `shapeDiff`（判据 D 的「独立形状差」豁免）不再是恒真常量：由模板是否真的渲染
 *     `.sb-dot`、`showDot` 是否覆盖该档、`dotShape` 的状态映射，以及 `.sb-dot--*`
 *     规则的墨量剖面（fill / hollow + border / clip-path / height / rotate）**真算**。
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
/* 1. 颜色工具：解析 / 合成 / color-mix 求值 / CIELAB / CIEDE2000 / WCAG / ΔL*   */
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
  if (/^transparent$/i.test(s)) return { r: 0, g: 0, b: 0, a: 0 }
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

/** 预乘混合（CSS `color-mix(in srgb, …)` 语义）：百分比之和 <100% 时结果 alpha 按比例衰减 */
function mixColor(c1, p1, c2, p2) {
  let a = p1
  let b = p2
  if (a == null && b == null) {
    a = 0.5
    b = 0.5
  } else if (a == null) a = 1 - b
  else if (b == null) b = 1 - a
  const sum = a + b
  const scale = sum > 1 ? 1 / sum : 1
  const q1 = a * scale
  const q2 = b * scale
  const alpha = q1 * c1.a + q2 * c2.a
  if (alpha === 0) return { r: 0, g: 0, b: 0, a: 0 }
  const chan = (k) => (q1 * c1[k] * c1.a + q2 * c2[k] * c2.a) / alpha
  return {
    r: chan('r'),
    g: chan('g'),
    b: chan('b'),
    a: sum < 1 ? alpha * sum : alpha
  }
}

/** 旧实现（修复前基线）用的近似混合：叠到不透明底上再线性插值 */
function mixSrgb(src, p, dst) {
  const base = compositeOver(dst, { r: 0, g: 0, b: 0, a: 1 })
  const mixed = {
    r: src.r * p + base.r * (1 - p),
    g: src.g * p + base.g * (1 - p),
    b: src.b * p + base.b * (1 - p),
    a: src.a * p + base.a * (1 - p)
  }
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
/* 2. CSS 解析：注释 / 规则树 / 声明 / 自定义属性求值 / color-mix 求值           */
/* -------------------------------------------------------------------------- */

/** 去掉注释：选择器匹配与声明扫描都要求干净的文本 */
function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '')
}

/** 顶层切分（忽略括号内的分隔符），用于 `color-mix(a, b)` 与 `arg p%` */
function splitTopLevel(s, sepRe) {
  const out = []
  let depth = 0
  let cur = ''
  for (const ch of s) {
    if (ch === '(') depth++
    else if (ch === ')') depth--
    if (depth === 0 && sepRe.test(ch)) {
      out.push(cur)
      cur = ''
      continue
    }
    cur += ch
  }
  out.push(cur)
  return out.map((x) => x.trim()).filter(Boolean)
}

/** 按空白切分（忽略括号内空白）：`var(--x) var(--y)` → ['var(--x)', 'var(--y)'] */
function splitWs(s) {
  return splitTopLevel(s, /\s/)
}

/** 从 `name(` 的 `(` 处读出配对的括号内文本 */
function readCallBody(s, openIndex) {
  let depth = 0
  for (let i = openIndex; i < s.length; i++) {
    if (s[i] === '(') depth++
    else if (s[i] === ')') {
      depth--
      if (depth === 0) return s.slice(openIndex + 1, i)
    }
  }
  throw new Error(`括号不闭合: ${s}`)
}

/** 把一段声明体解析成 `{ prop: value }`（含非自定义属性） */
function parseAllDecls(body) {
  /** @type {Record<string,string>} */
  const out = {}
  for (const raw of splitTopLevel(stripComments(body), /;/)) {
    const idx = raw.indexOf(':')
    if (idx <= 0) continue
    out[raw.slice(0, idx).trim()] = raw.slice(idx + 1).trim()
  }
  return out
}

/** 只取自定义属性（主题 token 表用） */
function parseDecls(body) {
  /** @type {Record<string,string>} */
  const out = {}
  for (const [k, v] of Object.entries(parseAllDecls(body))) if (k.startsWith('--')) out[k] = v
  return out
}

/**
 * 把一段样式摊平成 `[{ ctx, selector, decls, raw }]`。
 * 需要嵌套感知：`@media` / `@container` 里还有规则，不能靠单层正则。
 */
function parseCssRules(css) {
  const src = stripComments(css)
  const rules = []
  const walk = (text, ctx) => {
    let i = 0
    while (i < text.length) {
      const open = text.indexOf('{', i)
      if (open < 0) break
      const prelude = text.slice(i, open).trim().replace(/\s+/g, ' ')
      let depth = 1
      let j = open + 1
      while (j < text.length && depth > 0) {
        if (text[j] === '{') depth++
        else if (text[j] === '}') depth--
        j++
      }
      const inner = text.slice(open + 1, j - 1)
      if (prelude.startsWith('@')) {
        if (/^@(keyframes|-webkit-keyframes)\b/i.test(prelude)) {
          rules.push({ ctx: [...ctx, prelude], selector: prelude, decls: {}, raw: inner })
        } else {
          walk(inner, [...ctx, prelude])
        }
      } else if (prelude) {
        // 逗号分组选择器拆成独立条目（`.a, .b { … }` 对两条选择器都成立），否则
        // `.sb--dotText, .sb--bar { … }` 这种写法会让按选择器查表全部落空
        const decls = parseAllDecls(inner)
        for (const sel of splitTopLevel(prelude, /,/)) rules.push({ ctx, selector: sel, decls, raw: inner })
      }
      i = j
    }
  }
  walk(src, [])
  return rules
}

/** 解析 `var(--x[, fallback])`，可查本地自定义属性表或主题 token 表 */
function resolveValue(raw, tokens, localVars = {}, seen = new Set()) {
  const s = String(raw).trim()
  const m = /^var\(\s*(--[\w-]+)\s*(?:,([\s\S]+))?\)$/.exec(s)
  if (!m) return s
  const name = m[1]
  const fallback = m[2]?.trim()
  if (seen.has(name)) throw new Error(`循环引用: ${[...seen, name].join(' → ')}`)
  if (localVars[name] != null) return resolveValue(localVars[name], tokens, localVars, new Set([...seen, name]))
  if (tokens[name] != null) return resolveValue(tokens[name], tokens, localVars, new Set([...seen, name]))
  if (fallback != null) return resolveValue(fallback, tokens, localVars, seen)
  throw new Error(`未定义的值 ${name}`)
}

/** `40%` / `var(--sb-capsule-mix)` → 0.4；空 → null（交给 color-mix 分配） */
function resolvePercent(tok, tokens, localVars) {
  if (tok == null) return null
  const v = resolveValue(tok, tokens, localVars)
  const m = /^([\d.]+)%$/.exec(v)
  if (!m) throw new Error(`不是百分比: ${tok} → ${v}`)
  return Number(m[1]) / 100
}

/**
 * 求值一段颜色表达式（**只认真实 CSS 声明**，不读任何手写常量）：
 *   - `var(--x)` / 字面色值 / `transparent`
 *   - `color-mix(in srgb, <color> [p%], <color> [p%])`（含 `var()` 形式的分比）
 */
function evalColorExpr(raw, tokens, localVars = {}) {
  const s = stripComments(String(raw)).trim()
  const at = s.indexOf('color-mix(')
  if (at < 0) {
    const v = resolveValue(s, tokens, localVars)
    const c = parseColor(v)
    if (!c) throw new Error(`无法求值的颜色: \`${raw}\` → \`${v}\``)
    return c
  }
  const inner = readCallBody(s, at + 'color-mix'.length)
  const parts = splitTopLevel(inner, /,/)
  const args = /^in\s/i.test(parts[0]) ? parts.slice(1) : parts
  if (args.length !== 2) throw new Error(`color-mix 需要恰好 2 个颜色参数: \`${raw}\``)
  const one = (arg) => {
    const toks = splitWs(arg)
    return {
      color: evalColorExpr(toks[0], tokens, localVars),
      pct: resolvePercent(toks[1], tokens, localVars)
    }
  }
  const c1 = one(args[0])
  const c2 = one(args[1])
  return mixColor(c1.color, c1.pct, c2.color, c2.pct)
}

/** 从 `box-shadow` 值里剥掉 `inset` 与前置偏移/模糊/扩散，取出颜色表达式 */
function shadowColorExpr(value) {
  const s = String(value).replace(/\binset\b/g, '').trim()
  const m = /^(?:-?[\d.]+[a-z]*%?\s+){1,4}/.exec(s)
  return (m ? s.slice(m[0].length) : s).trim()
}

/** 选择器最后一个复合选择器上的类名（`'' `=非纯类选择器） */
function lastCompoundClasses(selector) {
  const parts = selector.split(/\s+/)
  const last = parts[parts.length - 1]
  if (!/^(\.[\w-]+)+$/.test(last)) return null
  return last.split('.').filter(Boolean).map((c) => `.${c}`)
}

/* -------------------------------------------------------------------------- */
/* 3. 主题 token 表                                                            */
/* -------------------------------------------------------------------------- */

function readCssBlocks(css) {
  const out = []
  const re = /([^{}]+)\{([\s\S]*?)\n?\}/g
  let m
  while ((m = re.exec(css))) out.push({ selector: m[1].trim(), body: m[2] })
  return out
}

/** `:root` 默认值（themes.css 的 24 个块只覆盖部分 token） */
function loadRootTokens() {
  const css = readFileSync(MAIN_CSS, 'utf8')
  const block = readCssBlocks(css).find((b) => b.selector.includes(':root'))
  if (!block) throw new Error('main.css 里找不到 :root 变量表')
  return parseDecls(block.body)
}

/** 24 个主题块：`[data-theme-preset='x'][data-theme='dark'|'light']` */
function loadThemes(rootTokens) {
  const css = readFileSync(THEMES_CSS, 'utf8')
  const re = /\[data-theme-preset='([^']+)'\]\[data-theme='([^']+)'\]\s*\{([\s\S]*?)\n\}/g
  const themes = []
  let m
  while ((m = re.exec(css))) {
    themes.push({ preset: m[1], variant: m[2], tokens: { ...rootTokens, ...parseDecls(m[3]) } })
  }
  if (themes.length !== 24) {
    throw new Error(`themes.css 应解析出 24 个主题块，实际 ${themes.length} 个`)
  }
  return themes
}

function resolveColor(tokens, name) {
  const c = parseColor(resolveValue(name.startsWith('--') ? `var(${name})` : name, tokens))
  if (!c) throw new Error(`token ${name} 不是可解析的颜色: ${tokens[name]}`)
  return c
}

/* -------------------------------------------------------------------------- */
/* 4. 徽章源码模型：CSS 规则树 + 模板结构 + 脚本映射                             */
/* -------------------------------------------------------------------------- */

function loadBadgeModel() {
  const vue = readFileSync(BADGE_VUE, 'utf8')
  const styleStart = vue.indexOf('<style')
  const style = vue.slice(styleStart)
  const script = vue.slice(0, styleStart)
  const template = vue.slice(vue.indexOf('<template>'), vue.indexOf('</script>'))

  const rules = parseCssRules(style.replace(/^<style[^>]*>/, '').replace(/<\/style>\s*$/, ''))

  /** 顶层（非 at-rule 内）同选择器的声明体 —— 同选择器可以出现多次，按源码顺序合并（层叠语义） */
  const declsOf = (selector) => {
    let out = null
    for (const r of rules) {
      if (r.ctx.length !== 0 || r.selector !== selector) continue
      out = { ...(out ?? {}), ...r.decls }
    }
    return out
  }
  const ruleOf = (selector) => rules.find((r) => r.ctx.length === 0 && r.selector === selector) ?? null

  /** `.sb` / `.sb--{mode}` 上声明的自定义属性（`--sb-capsule-mix` 等） */
  const localVarsFor = (mode) => {
    const vars = {}
    for (const r of rules) {
      if (r.ctx.length) continue
      if (r.selector !== '.sb' && r.selector !== `.sb--${mode}`) continue
      for (const [k, v] of Object.entries(r.decls)) if (k.startsWith('--')) vars[k] = v
    }
    return vars
  }

  // ---- 脚本：showDot / showIcon / dotShape ----
  const computedBody = (name) =>
    new RegExp(`const ${name} = computed\\(([\\s\\S]*?)\\)\\s*\\n\\s*\\n`).exec(script)?.[1] ??
    new RegExp(`const ${name} = computed\\(([\\s\\S]*?)\\n\\)`).exec(script)?.[1] ??
    ''

  const showDotBody = computedBody('showDot')
  const showIconBody = computedBody('showIcon')
  const dotShapeBody = computedBody('dotShape')

  // showDot 用 `=== 'x' || …` 白名单，showIcon 用 `!== 'x'` 黑名单，两种写法都要认得
  const eqOf = (body) => [...body.matchAll(/===\s*'([\w-]+)'/g)].map((m) => m[1])
  const neOf = (body) => [...body.matchAll(/!==\s*'([\w-]+)'/g)].map((m) => m[1])
  const showDotModes = eqOf(showDotBody)
  const showIconModeExclude = /statusStyle\.value/.test(showIconBody) ? neOf(showIconBody.split('&&')[0]) : []
  const showIconToneExclude = neOf(showIconBody)

  /** `dotShape` 的 状态 → 形状 映射（只看主 `switch (props.status)`，避免撞上 attention 子 switch） */
  const dotShapeMap = {}
  let dotShapeDefault = null
  {
    const at = dotShapeBody.indexOf('switch (props.status)')
    const body = at >= 0 ? dotShapeBody.slice(at) : dotShapeBody
    let pending = []
    let cursor = 0
    for (const line of body.split('\n')) {
      const lineStart = cursor
      cursor += line.length + 1
      const c = /^\s*case\s+'([^']+)'\s*:\s*$/.exec(line)
      if (c) {
        pending.push(c[1])
        continue
      }
      if (/^\s*default\s*:\s*$/.test(line)) {
        pending = []
        const r = /return\s+'([^']+)'/.exec(body.slice(lineStart + line.length))
        dotShapeDefault = r?.[1] ?? null
        continue
      }
      const r = /^\s*return\s+'([^']+)'\s*$/.exec(line)
      if (r) {
        for (const s of pending) dotShapeMap[s] = r[1]
        pending = []
      }
    }
  }

  // ---- 模板：是否真的渲染 `.sb-dot` ----
  const hasDotEl = /<span[^>]*v-if="showDot"[^>]*class="sb-dot"/.test(template)
  const dotUsesShapeClass = /:class="`sb-dot--\$\{dotShape\}`"/.test(template)

  // ---- 每种形状的墨量剖面（从 `.sb-dot--*` 规则解析）----
  const shapeProfiles = {}
  for (const r of rules) {
    const m = /^\.sb-dot--([\w-]+)$/.exec(r.selector)
    if (!m) continue
    const fill = /background:\s*currentColor/.test(r.raw)
      ? 'fill'
      : /background:\s*transparent/.test(r.raw)
        ? 'hollow'
        : 'none'
    const border = /border:\s*([\d.]+)px/.exec(r.raw)?.[1] ?? '0'
    const radius = /border-radius:\s*([^;]+)/.exec(r.raw)?.[1]?.trim() ?? '-'
    const clip = /clip-path/.test(r.raw) ? 'clip' : '-'
    const flat = /height:\s*2px/.test(r.raw) ? 'flat' : '-'
    const rot = /rotate\(/.test(r.raw) ? 'rot' : '-'
    shapeProfiles[m[1]] = `${fill}|border:${border}|radius:${radius}|clip:${clip}|h:${flat}|rot:${rot}`
  }

  // ---- 光环几何：keyframes 里的最大缩放 ----
  const haloKf = rules.find((r) => /@keyframes sb-halo/.test(r.selector))
  const haloScales = [...(haloKf?.raw ?? '').matchAll(/scale\(([\d.]+)\)/g)].map((m) => Number(m[1]))
  const haloMaxScale = haloScales.length ? Math.max(...haloScales) : 1
  const haloInset = Number(/-?[\d.]+px/.exec(rules.find((r) => r.selector.endsWith('.sb-dot::after'))?.decls.inset ?? '')?.[0]?.replace('px', '') ?? 0)

  // ---- 圆点尺寸（每档 / 每尺寸）----
  const dotSize = (selector) => {
    const w = declsOf(selector)?.width
    return w ? Number(/([\d.]+)px/.exec(w)?.[1] ?? 0) : null
  }

  return {
    style,
    script,
    template,
    rules,
    declsOf,
    ruleOf,
    localVarsFor,
    showDotBody,
    showIconBody,
    dotShapeBody,
    showDotModes,
    dotShapeMap,
    dotShapeDefault,
    showIconModeExclude,
    showIconToneExclude,
    hasDotEl,
    dotUsesShapeClass,
    shapeProfiles,
    haloMaxScale,
    haloInset,
    dotSize
  }
}

/**
 * 迷你级联：求某个 (档位, 语义) 下徽章内文字的真实 `color` 表达式。
 * 1. 取所有「最后一个复合选择器是 `.sb-txt`，其余类名 ⊆ {.sb, .sb--{mode}, .sb--tone-{tone}}」
 *    的规则，按源码顺序取最后一条；
 * 2. 没有就继承同档位色块块（`.sb--{mode}.sb--tone-{tone}`）的 `color`；
 * 3. 再退到 `.sb` 的 `color`。
 */
function resolveTextColorExpr(model, mode, toneName) {
  const allowed = new Set(['.sb', `.sb--${mode}`, `.sb--tone-${toneName}`, '.sb--xs', '.sb--sm', '.sb--md'])
  const fits = (sel) => {
    const cls = lastCompoundClasses(sel)
    return cls != null && cls.every((c) => allowed.has(c))
  }
  let hit = null
  for (const r of model.rules) {
    if (r.ctx.length) continue
    if (!r.decls.color) continue
    const parts = r.selector.split(/\s+/)
    if (parts[parts.length - 1] !== '.sb-txt') continue
    const prefix = parts.slice(0, -1)
    if (prefix.length === 0 || prefix.every((p) => fits(p))) hit = { selector: r.selector, color: r.decls.color }
  }
  if (hit) return hit

  for (const sel of [`.sb--${mode}.sb--tone-${toneName}`, '.sb']) {
    const d = model.declsOf(sel)
    if (d?.color) return { selector: sel, color: d.color }
  }
  throw new Error(`求不出 ${mode}/${toneName} 的文字色`)
}

/** 某条规则是否可能命中「档位 mode / 语义 tone」下的圆点或图标元素本身 */
function selectorMayHit(selector, mode, toneName) {
  const allowed = new Set(['.sb', '.sb-ico', '.sb-dot', `.sb--${mode}`, `.sb--tone-${toneName}`, '.sb--xs', '.sb--sm', '.sb--md'])
  const parts = selector.split(/\s+/)
  const last = parts[parts.length - 1]
  if (/::?[a-z-]/.test(last.replace(/:has\([^)]*\)/g, '')) && !/::(after|before)/.test(last)) return null
  if (/::(after|before)/.test(last)) return null
  const cls = lastCompoundClasses(last)
  if (!cls) return null
  const target = cls.includes('.sb-dot') ? '.sb-dot' : cls.includes('.sb-ico') ? '.sb-ico' : null
  if (!target) return null
  for (const p of parts.slice(0, -1)) {
    const pc = lastCompoundClasses(p)
    if (!pc) continue
    if (!pc.every((c) => allowed.has(c))) return null
  }
  return target
}

/** 静态 opacity：把可能落在圆点/图标本体上的规则里 `opacity` 的最小值取出来 */
function staticOpacityOf(model, target, mode, toneName) {
  let op = 1
  let by = ''
  for (const r of model.rules) {
    if (r.ctx.some((c) => /prefers-reduced-motion/.test(c))) continue
    if (r.decls.opacity == null) continue
    const hit = selectorMayHit(r.selector, mode, toneName)
    if (hit !== target) continue
    const v = Number(r.decls.opacity)
    if (!Number.isFinite(v)) continue
    if (v < op) {
      op = v
      by = r.selector
    }
  }
  return { value: op, selector: by }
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

function loadRemotePanelVue() {
  return readFileSync(REMOTE_PANEL_VUE, 'utf8')
}

function loadRemotePanelRules() {
  const vue = loadRemotePanelVue()
  const style = vue.slice(vue.indexOf('<style'))
  return parseCssRules(style.replace(/^<style[^>]*>/, '').replace(/<\/style>\s*$/, ''))
}

function loadBarRule(rules) {
  const r = rules.find((x) => x.selector === '.ss-mode-bar .session-item::before')
  if (!r) throw new Error('RemotePanel.vue 缺少 .ss-mode-bar .session-item::before 规则')
  return r
}

/* -------------------------------------------------------------------------- */
/* 5. 判据                                                                     */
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
 * 判据 D 的「独立形状差」豁免：**按 HTML 结构真算**，不再是恒真常量。
 *
 * 成立条件（全部满足）：
 *   1. 模板里真的有 `.sb-dot` 元素，且它的形状类来自 `dotShape`；
 *   2. `showDot` 覆盖该档位；
 *   3. `dotShape` 给「进行中」和「空闲」映射到**不同的形状**；
 *   4. 这两个形状在 `.sb-dot--*` 规则里的**墨量剖面**不同（fill / hollow+border /
 *      clip-path / height / rotate）。
 */
function shapeDiffFor(model, mode) {
  if (!model.hasDotEl || !model.dotUsesShapeClass) return false
  if (!model.showDotModes.includes(mode)) return false
  const activeShape = model.dotShapeMap.running ?? model.dotShapeDefault
  const inactiveShape = model.dotShapeMap.idle ?? model.dotShapeDefault
  if (!activeShape || !inactiveShape || activeShape === inactiveShape) return false
  const a = model.shapeProfiles[activeShape]
  const b = model.shapeProfiles[inactiveShape]
  return Boolean(a && b && a !== b)
}

/**
 * 逐格计算（`after` = 读真实 CSS 求值；`before` = 冻结的修复前基线，仅用于 `--before` 对照表）。
 *
 * @param {object} ctx loadBadgeModel() + toneMaps
 * @param {object} tokens 主题 token 表
 * @param {'capsule'|'dotText'|'bar'} mode
 * @param {'after'|'before'} variant
 */
function computeCell(ctx, tokens, mode, variant = 'after') {
  const model = ctx.model
  const surf = surfaces(tokens)
  const bgPrimary = resolveColor(tokens, '--bg-primary')
  const toneMaps = ctx.toneMaps
  const vars = model.localVarsFor(mode)
  /** 每个 surface 上「进行中」与「空闲」的主信号、文字、图形 */
  const perSurface = {}
  /** @type {string[]} 静态线索（不依赖动画） */
  const cues = []

  // 圆点 / 图标的真实前景色：由 STATUS_TONE_VAR 的变量名解析（不写死 --text-accent）
  const dotColorFor = (toneName) => resolveColor(tokens, toneMaps.tone[toneName] ?? '--text-faint')
  const dotOpacity = variant === 'before' ? 1 : staticOpacityOf(model, '.sb-dot', mode, 'active').value
  const icoOpacity = variant === 'before' ? 1 : staticOpacityOf(model, '.sb-ico', mode, 'active').value
  const graphicOpacity = Math.min(dotOpacity, icoOpacity)
  /** 把静态 opacity 真的算进去：半透明圆点不许按满对比度记账 */
  const fgOver = (color, opacity, bg) => compositeOver({ ...color, a: color.a * opacity }, bg)

  if (mode === 'capsule') {
    if (variant === 'before') {
      const textPrimary = resolveColor(tokens, '--text-primary')
      const textAccent = resolveColor(tokens, '--text-accent')
      const textFaint = resolveColor(tokens, '--text-faint')
      for (const [key, surface] of Object.entries(surf)) {
        const activeBg = compositeOver(resolveColor(tokens, '--accent-soft'), surface)
        perSurface[key] = {
          primaryDE: deltaE2000(activeBg, surface),
          deltaL: deltaLStar(activeBg, surface),
          activeTextContrast: contrastRatio(textPrimary, activeBg),
          inactiveTextContrast: contrastRatio(textPrimary, surface),
          activeGraphicContrast: contrastRatio(textAccent, activeBg),
          inactiveGraphicContrast: contrastRatio(textFaint, surface),
          ringContrast: 0,
          ringSeparation: 0,
          activeBg,
          inactiveBg: surface
        }
      }
      cues.push('字重 500')
      return { perSurface, cues, shapeDiff: false }
    }

    const activeDecls = model.declsOf('.sb--capsule.sb--tone-active') ?? {}
    const inactiveDecls = model.declsOf('.sb--capsule.sb--tone-inactive') ?? {}
    const activeTextExpr = resolveTextColorExpr(model, 'capsule', 'active').color
    const inactiveTextExpr = resolveTextColorExpr(model, 'capsule', 'inactive').color

    for (const [key, surface] of Object.entries(surf)) {
      // 真实声明求值：background / box-shadow 都从 CSS 文本里解析
      const activeBg = compositeOver(evalColorExpr(activeDecls.background ?? 'transparent', tokens, vars), surface)
      const inactiveBg = compositeOver(evalColorExpr(inactiveDecls.background ?? 'transparent', tokens, vars), surface)
      const activeRing = compositeOver(
        evalColorExpr(shadowColorExpr(activeDecls['box-shadow'] ?? 'transparent'), tokens, vars),
        surface
      )
      const inactiveRing = compositeOver(
        evalColorExpr(shadowColorExpr(inactiveDecls['box-shadow'] ?? 'transparent'), tokens, vars),
        surface
      )
      const activeText = evalColorExpr(activeTextExpr, tokens, vars)
      const inactiveText = evalColorExpr(inactiveTextExpr, tokens, vars)
      perSurface[key] = {
        primaryDE: deltaE2000(activeBg, inactiveBg),
        deltaL: deltaLStar(activeBg, inactiveBg),
        activeTextContrast: contrastRatio(activeText, activeBg),
        inactiveTextContrast: contrastRatio(inactiveText, inactiveBg),
        activeGraphicContrast: contrastRatio(fgOver(dotColorFor('active'), graphicOpacity, activeBg), activeBg),
        inactiveGraphicContrast: contrastRatio(fgOver(dotColorFor('inactive'), graphicOpacity, inactiveBg), inactiveBg),
        ringContrast: contrastRatio(activeRing, surface),
        ringSeparation: deltaE2000(activeRing, inactiveRing),
        activeBg,
        inactiveBg
      }
    }
    const mins = (k) => Math.min(...Object.values(perSurface).map((s) => s[k]))
    if (mins('primaryDE') >= DELTA_E_MIN) cues.push('色块有/无')
    if (mins('ringSeparation') >= DELTA_E_MIN) cues.push('描边色')
    if (shapeDiffFor(model, 'capsule')) cues.push('圆点实心/空心')
    const activeFw = Number(/(\d+)/.exec((model.declsOf('.sb--capsule.sb--tone-active') ?? {})['font-weight'] ?? '')?.[1] ?? 0)
    const baseFw = Number(/(\d+)/.exec((model.declsOf('.sb--capsule') ?? {})['font-weight'] ?? '')?.[1] ?? 0)
    if (activeFw > baseFw) cues.push(`字重 ${baseFw}→${activeFw}`)
    return { perSurface, cues, shapeDiff: shapeDiffFor(model, 'capsule') }
  }

  if (mode === 'dotText') {
    if (variant === 'before') {
      const textPrimary = resolveColor(tokens, '--text-primary')
      const textAccent = resolveColor(tokens, '--text-accent')
      const textFaint = resolveColor(tokens, '--text-faint')
      for (const [key, surface] of Object.entries(surf)) {
        perSurface[key] = {
          primaryDE: 0,
          deltaL: 0,
          activeTextContrast: contrastRatio(textPrimary, surface),
          inactiveTextContrast: contrastRatio(textPrimary, surface),
          activeGraphicContrast: contrastRatio(textAccent, surface),
          inactiveGraphicContrast: contrastRatio(textFaint, surface),
          ringContrast: contrastRatio(textAccent, surface),
          ringSeparation: deltaE2000(textAccent, textFaint),
          activeBg: surface,
          inactiveBg: surface
        }
      }
      cues.push('字重 500')
      return { perSurface, cues, shapeDiff: false }
    }

    const activeText = evalColorExpr(resolveTextColorExpr(model, 'dotText', 'active').color, tokens, vars)
    const inactiveText = evalColorExpr(resolveTextColorExpr(model, 'dotText', 'inactive').color, tokens, vars)
    for (const [key, surface] of Object.entries(surf)) {
      perSurface[key] = {
        primaryDE: deltaE2000(activeText, inactiveText),
        deltaL: deltaLStar(activeText, inactiveText),
        activeTextContrast: contrastRatio(activeText, surface),
        inactiveTextContrast: contrastRatio(inactiveText, surface),
        activeGraphicContrast: contrastRatio(fgOver(dotColorFor('active'), graphicOpacity, surface), surface),
        inactiveGraphicContrast: contrastRatio(fgOver(dotColorFor('inactive'), graphicOpacity, surface), surface),
        ringContrast: contrastRatio(fgOver(dotColorFor('active'), graphicOpacity, surface), surface),
        ringSeparation: deltaE2000(dotColorFor('active'), dotColorFor('inactive')),
        activeBg: surface,
        inactiveBg: surface
      }
    }
    const mins = (k) => Math.min(...Object.values(perSurface).map((s) => s[k]))
    if (mins('primaryDE') >= DELTA_E_MIN) cues.push('文字色')
    const activeFw = Number(/(\d+)/.exec((model.declsOf('.sb--dotText.sb--tone-active .sb-txt') ?? {})['font-weight'] ?? '')?.[1] ?? 0)
    const baseFw = Number(/(\d+)/.exec((model.declsOf('.sb--dotText .sb-txt') ?? {})['font-weight'] ?? '')?.[1] ?? 0)
    if (activeFw > baseFw) cues.push(`字重 ${baseFw}→${activeFw}`)
    if (shapeDiffFor(model, 'dotText')) cues.push('圆点实心/空心')
    // dotText 档空闲不渲染形状图标（showIcon 的 `tone !== 'inactive'`），加一条静态线索
    if (model.showIconToneExclude.includes('inactive')) cues.push('图标有/无')
    return { perSurface, cues, shapeDiff: shapeDiffFor(model, 'dotText') }
  }

  // bar：3px 竖条（父级 ::before），行内圆点与图标沿用语义色
  if (variant === 'before') {
    const textPrimary = resolveColor(tokens, '--text-primary')
    const textAccent = resolveColor(tokens, '--text-accent')
    const textFaint = resolveColor(tokens, '--text-faint')
    for (const [key, surface] of Object.entries(surf)) {
      perSurface[key] = {
        primaryDE: deltaE2000(textAccent, textFaint),
        deltaL: deltaLStar(textAccent, textFaint),
        activeTextContrast: contrastRatio(textPrimary, surface),
        inactiveTextContrast: contrastRatio(textPrimary, surface),
        activeGraphicContrast: contrastRatio(textAccent, surface),
        inactiveGraphicContrast: contrastRatio(textFaint, surface),
        ringContrast: contrastRatio(textAccent, surface),
        ringSeparation: deltaE2000(textAccent, textFaint),
        activeBg: textAccent,
        inactiveBg: textFaint
      }
    }
    cues.push('竖条色')
    return { perSurface, cues, shapeDiff: false }
  }

  const activeBar = resolveColor(tokens, toneMaps.bar.active ?? '--text-accent')
  for (const [key, surface] of Object.entries(surf)) {
    const inactiveBar = compositeOver(resolveColor(tokens, toneMaps.bar.inactive ?? '--border-strong'), surface)
    const activeBarOnSurface = compositeOver(activeBar, surface)
    perSurface[key] = {
      primaryDE: deltaE2000(activeBarOnSurface, inactiveBar),
      deltaL: deltaLStar(activeBarOnSurface, inactiveBar),
      activeTextContrast: contrastRatio(evalColorExpr(resolveTextColorExpr(model, 'bar', 'active').color, tokens, vars), surface),
      inactiveTextContrast: contrastRatio(evalColorExpr(resolveTextColorExpr(model, 'bar', 'inactive').color, tokens, vars), surface),
      activeGraphicContrast: contrastRatio(activeBarOnSurface, surface),
      inactiveGraphicContrast: contrastRatio(fgOver(dotColorFor('inactive'), graphicOpacity, surface), surface),
      ringContrast: contrastRatio(activeBarOnSurface, surface),
      ringSeparation: deltaE2000(activeBarOnSurface, inactiveBar),
      activeBg: activeBarOnSurface,
      inactiveBg: inactiveBar
    }
  }
  const minsBar = (k) => Math.min(...Object.values(perSurface).map((s) => s[k]))
  if (minsBar('primaryDE') >= DELTA_E_MIN) cues.push('竖条色')
  if (shapeDiffFor(model, 'bar')) cues.push('圆点实心/空心')
  return { perSurface, cues, shapeDiff: shapeDiffFor(model, 'bar') }
}

/* -------------------------------------------------------------------------- */
/* 6. 主流程                                                                   */
/* -------------------------------------------------------------------------- */

const MODES = /** @type {const} */ (['capsule', 'dotText', 'bar'])
const MODE_LABEL = { capsule: '胶囊', dotText: '圆点+文字', bar: '行内竖条' }

function fmt(n, digits = 2) {
  return Number.isFinite(n) ? n.toFixed(digits) : '-'
}

function main() {
  const rootTokens = loadRootTokens()
  const themes = loadThemes(rootTokens)
  const model = loadBadgeModel()
  const toneMaps = loadToneMaps()
  const rpRules = loadRemotePanelRules()
  const barRule = loadBarRule(rpRules)

  const ctx = { model, toneMaps }

  const failures = []
  const rows = []

  for (const theme of themes) {
    for (const mode of MODES) {
      const cell = computeCell(ctx, theme.tokens, mode)
      const worst = { primaryDE: Infinity, text: Infinity, graphic: Infinity, deltaL: Infinity }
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
        const tag = `${theme.preset}/${theme.variant} · ${MODE_LABEL[mode]} · ${key}`
        if (s.primaryDE < DELTA_E_MIN) failures.push(`${tag} 主信号 ΔE=${fmt(s.primaryDE)} < ${DELTA_E_MIN}`)
        if (textMin < TEXT_CONTRAST_MIN) failures.push(`${tag} 文字对比度=${fmt(textMin)} < ${TEXT_CONTRAST_MIN}`)
        if (graphicMin < GRAPHIC_CONTRAST_MIN) failures.push(`${tag} 图形对比度=${fmt(graphicMin)} < ${GRAPHIC_CONTRAST_MIN}`)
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

  /* ---- 结构断言：CSS / 模板 / 映射漂移检查 ---- */
  const structure = []
  const expect = (ok, label) => structure.push({ ok: Boolean(ok), label })

  const capsuleActive = model.declsOf('.sb--capsule.sb--tone-active') ?? {}
  const capsuleInactive = model.declsOf('.sb--capsule.sb--tone-inactive') ?? {}
  const capVars = model.localVarsFor('capsule')
  const capMix = resolvePercent('var(--sb-capsule-mix)', roleless(rootTokens), capVars)
  const capRingMix = resolvePercent('var(--sb-capsule-ring-mix)', roleless(rootTokens), capVars)

  /** 把一条声明拆成 color-mix 的两个颜色参数原文（用于结构断言） */
  const mixArgs = (value) => {
    const s = stripComments(String(value ?? ''))
    const at = s.indexOf('color-mix(')
    if (at < 0) return null
    const parts = splitTopLevel(readCallBody(s, at + 'color-mix'.length), /,/)
    return /^in\s/i.test(parts[0]) ? parts.slice(1) : parts
  }

  const bgArgs = mixArgs(capsuleActive.background)
  const ringArgs = mixArgs(shadowColorExpr(capsuleActive['box-shadow'] ?? ''))

  expect(Boolean(bgArgs), 'capsule 进行中背景是 color-mix()（数值层直接对它求值）')
  expect(Boolean(bgArgs) && /var\(--text-accent\)/.test(bgArgs[0]), 'capsule 进行中色块第一参数 = var(--text-accent)')
  expect(
    Boolean(bgArgs) && /^var\(--bg-primary\)$/.test(bgArgs[1].trim()),
    `capsule 进行中色块第二参数必须是 var(--bg-primary)（当前 \`${bgArgs?.[1] ?? '-'}\`）—— 换成 bg-secondary 会把文字对比压到 4.5 以下`
  )
  expect(Boolean(ringArgs) && /^transparent$/.test(ringArgs[1].trim()), 'capsule 进行中描边 color-mix 第二参数 = transparent')
  expect(capMix != null && capMix <= 0.4, `capsule 色块混合比例 ≤40%（当前 ${fmt((capMix ?? 0) * 100, 0)}%）`)
  expect(capMix != null && capMix >= 0.3, `capsule 色块混合比例 ≥30%（低于此值主信号 ΔE 掉到 11 以下，当前 ${fmt((capMix ?? 0) * 100, 0)}%）`)
  expect(capRingMix != null && capRingMix >= 0.8, `capsule 描边混合比例 ≥80%（当前 ${fmt((capRingMix ?? 0) * 100, 0)}%）`)
  expect(/^inset\b/.test(capsuleActive['box-shadow'] ?? ''), 'capsule 进行中描边是 inset（不占布局）')
  expect(/inset 0 0 0 1px/.test(capsuleActive['box-shadow'] ?? ''), 'capsule 进行中带 1px inset 描边')
  expect(/^var\(--text-primary\)$/.test((capsuleActive.color ?? '').trim()), 'capsule 进行中文字用 --text-primary（accent 在色块上 <4.5）')
  expect(Number(capsuleActive['font-weight'] ?? 0) >= 600, 'capsule 进行中字重 ≥600')
  expect(/^transparent$/.test((capsuleInactive.background ?? '').trim()), 'capsule 空闲无底色')
  expect(/var\(--border-color\)/.test(capsuleInactive['box-shadow'] ?? ''), 'capsule 空闲用 --border-color 发丝描边')

  const capDotSize = model.dotSize('.sb--capsule .sb-dot')
  expect(capDotSize != null && capDotSize >= 8, `capsule 圆点 ≥8px（当前 ${capDotSize ?? 0}px）`)

  // ---- 模板 / 脚本结构：真的渲染圆点，形状差异来自真实 CSS ----
  expect(model.hasDotEl, '模板真的渲染 `<span v-if="showDot" class="sb-dot">`')
  expect(model.dotUsesShapeClass, '圆点的形状类真的来自 `dotShape`（`sb-dot--${dotShape}`）')
  expect(model.showDotModes.includes('capsule'), 'showDot 覆盖 capsule 档')
  expect(model.showIconModeExclude.includes('capsule'), `capsule 档用圆点替代形状图标（showIcon 的 statusStyle !== 'capsule'，实际排除 ${model.showIconModeExclude.join('/') || '无'}）`)
  expect(model.dotShapeMap.running === 'solid' || model.dotShapeMap.working === 'solid', '进行中圆点映射到实心形状')
  expect((model.dotShapeMap.idle ?? model.dotShapeDefault) === 'ring', '空闲圆点映射到空心环形状')
  expect(
    model.shapeProfiles.solid?.startsWith('fill|') && model.shapeProfiles.ring?.startsWith('hollow|'),
    `实心 / 空心形状的墨量剖面不同（solid=${model.shapeProfiles.solid ?? '-'}；ring=${model.shapeProfiles.ring ?? '-'}）`
  )
  for (const mode of MODES) {
    expect(shapeDiffFor(model, mode), `${MODE_LABEL[mode]} 档的「独立形状差」成立（由模板 + dotShape + CSS 剖面真算）`)
  }

  // ---- 静态 opacity 硬断言：圆点 / 图标本体不许被压暗 ----
  const dotOpacityViolations = model.rules.filter(
    (r) => !r.ctx.some((c) => /prefers-reduced-motion/.test(c)) && r.decls.opacity != null && selectorMayHit(r.selector, 'capsule', 'active') === '.sb-dot'
  )
  const icoOpacityViolations = model.rules.filter(
    (r) => !r.ctx.some((c) => /prefers-reduced-motion/.test(c)) && r.decls.opacity != null && selectorMayHit(r.selector, 'dotText', 'active') === '.sb-ico'
  )
  expect(
    dotOpacityViolations.length === 0,
    `圆点本体不得有静态 opacity < 1（违规：${dotOpacityViolations.map((r) => `${r.selector}{opacity:${r.decls.opacity}}`).join(', ') || '无'}）`
  )
  expect(
    icoOpacityViolations.length === 0,
    `形状图标本体不得有静态 opacity < 1（违规：${icoOpacityViolations.map((r) => `${r.selector}{opacity:${r.decls.opacity}}`).join(', ') || '无'}）`
  )

  // ---- 光环：颜色 + 几何（不被 `.sb` 的 overflow:hidden 剪成半环）----
  const haloAfter = model.declsOf('.sb--capsule.sb--tone-active .sb-dot::after')
  expect(
    /^var\(--text-primary\)$/.test((haloAfter?.['border-color'] ?? '').trim()),
    'capsule 进行中光环 ::after 的 border-color = var(--text-primary)（语义色压在色块上会隐形）'
  )
  /** 光环外径 =（圆点 + 2×inset）× 最大缩放 */
  const haloOuterOf = (dot) => (dot + 2 * Math.abs(model.haloInset)) * model.haloMaxScale
  /** padding-left 可能是简写 `padding: 0 5px` 的第二值 */
  const paddingLeftOf = (decls) => {
    const longhand = /([\d.]+)px/.exec(decls['padding-left'] ?? '')?.[1]
    if (longhand != null) return Number(longhand)
    const parts = (decls.padding ?? '').trim().split(/\s+/)
    if (parts.length === 0) return 0
    const pick = parts.length === 1 ? parts[0] : parts[1]
    return Number(/([\d.]+)px/.exec(pick)?.[1] ?? 0)
  }
  const barDot = model.dotSize('.sb--bar .sb-dot')
  /** 每档 × 每尺寸的圆点直径（bar 档没有尺寸变体，恒为 6px） */
  const modeDots = {}
  for (const mode of MODES) {
    modeDots[mode] = {}
    for (const [size, suffix] of [['sm', ''], ['xs', '.sb--xs'], ['md', '.sb--md']]) {
      modeDots[mode][size] = model.dotSize(`.sb--${mode}${suffix} .sb-dot`) ?? barDot
    }
  }
  for (const mode of MODES) {
    const decls = model.declsOf(`.sb--${mode}`) ?? {}
    const padLeft = paddingLeftOf(decls)
    const marginLeft = Number(/([\d.]+)px/.exec(decls['margin-left'] ?? '')?.[1] ?? 0)
    const sign = (decls['margin-left'] ?? '').trim().startsWith('-') ? -1 : 1
    const needLeft = Math.max(0, ...Object.values(modeDots[mode]).map((d) => (haloOuterOf(d) - d) / 2))
    expect(
      padLeft >= needLeft,
      `.sb--${mode} 左侧留出 ${fmt(needLeft)}px 余量给 ::after 光环（当前 padding-left=${padLeft}px，否则左半边被 overflow:hidden 剪成半环）`
    )
    if (mode !== 'capsule') {
      expect(
        padLeft > 0 && sign * marginLeft === -padLeft,
        `.sb--${mode} 用 margin-left=-${padLeft}px 抵消左侧余量（圆点视觉位置与总占位不变，当前 ${decls['margin-left'] ?? '无'}）`
      )
    }
  }
  // 纵向：光环外径必须装得进徽章固定高度，否则上下被剪平
  const badgeHeights = {
    xs: Number(/([\d.]+)px/.exec(model.declsOf('.sb--xs')?.height ?? '')?.[1] ?? 0),
    sm: Number(/([\d.]+)px/.exec(model.declsOf('.sb')?.height ?? '')?.[1] ?? 0),
    md: Number(/([\d.]+)px/.exec(model.declsOf('.sb--md')?.height ?? '')?.[1] ?? 0)
  }
  const verticalOver = {
    xs: Math.max(...MODES.map((m) => haloOuterOf(modeDots[m].xs))),
    sm: Math.max(...MODES.map((m) => haloOuterOf(modeDots[m].sm))),
    md: Math.max(...MODES.map((m) => haloOuterOf(modeDots[m].md)))
  }
  for (const size of ['xs', 'sm', 'md']) {
    expect(
      verticalOver[size] <= badgeHeights[size],
      `光环外径 ${fmt(verticalOver[size])}px 装得进 ${size} 档徽章高度 ${badgeHeights[size]}px（否则上下被 overflow:hidden 剪平）`
    )
  }

  // ---- 各档文字色：解析出来的必须是预期变量 ----
  const capActiveText = resolveTextColorExpr(model, 'capsule', 'active')
  const capInactiveText = resolveTextColorExpr(model, 'capsule', 'inactive')
  const dtActiveText = resolveTextColorExpr(model, 'dotText', 'active')
  const dtInactiveText = resolveTextColorExpr(model, 'dotText', 'inactive')
  expect(/var\(--text-primary\)/.test(capActiveText.color), `capsule 进行中文字色解析为 --text-primary（来自 ${capActiveText.selector}）`)
  expect(/var\(--text-primary\)/.test(capInactiveText.color), `capsule 空闲文字色解析为 --text-primary（来自 ${capInactiveText.selector}）`)
  expect(/var\(--text-accent\)/.test(dtActiveText.color), `dotText 进行中文字色解析为 --text-accent（来自 ${dtActiveText.selector}）`)
  expect(/var\(--text-primary\)/.test(dtInactiveText.color), `dotText 空闲文字色仍是 --text-primary（不被降级，来自 ${dtInactiveText.selector}）`)
  expect(
    Number((model.declsOf('.sb--dotText.sb--tone-active .sb-txt') ?? {})['font-weight'] ?? 0) >= 600,
    'dotText 进行中字重 ≥600'
  )

  // ---- 语义映射 ----
  expect(toneMaps.tone.active === '--text-accent' && toneMaps.tone.inactive === '--text-faint', 'tone 映射 active→--text-accent / inactive→--text-faint')
  expect(toneMaps.soft.active === '--accent-soft' && toneMaps.soft.inactive === '--bg-hover', 'tone soft 映射 active→--accent-soft / inactive→--bg-hover')
  expect(toneMaps.bar.inactive === '--border-strong', 'bar 档空闲竖条退成 --border-strong')
  expect(/var\(--status-bar/.test(barRule.decls.background ?? ''), 'RemotePanel 竖条消费 --status-bar')
  expect(/^3px$/.test((barRule.decls.width ?? '').trim()), 'bar 档竖条宽度恒为 3px（切换态不位移）')

  // ---- 任务行降级规则必须穿透子组件 scope（`.sb` 是 StatusBadge 的根元素）----
  const taskRowSels = rpRules
    .filter((r) => r.ctx.some((c) => /^@container/.test(c)) && /:has\(\.task-stage-tag\)/.test(r.selector))
    .map((r) => r.selector)
  expect(
    taskRowSels.some((sel) => /:has\(\.task-stage-tag\)\s*:deep\(\.sb\)$/.test(sel)),
    `任务行的 min-width 覆盖写的是 \`:deep(.sb)\`（裸 \`.sb\` 编译成 .sb[本组件 scope]，永不命中子组件根；当前：${taskRowSels.join(' | ') || '无'}）`
  )
  expect(
    !taskRowSels.some((sel) => /:has\(\.task-stage-tag\)\s*\.sb$/.test(sel)),
    '没有裸 `.sb` 的任务行 min-width 规则（它永远不命中，会让徽章白占 4px）'
  )
  const taskSbRule = rpRules.find((r) => /:has\(\.task-stage-tag\)\s*:deep\(\.sb\)$/.test(r.selector))
  expect(
    /min-content/.test(taskSbRule?.decls['min-width'] ?? ''),
    `任务行 min-width 用 min-content（不低于内容宽、但去掉 22px 虚高；当前 ${taskSbRule?.decls['min-width'] ?? '无'}）`
  )

  // ---- 状态文字默认可见：任务行不得再把 `.sb-txt` 抹掉 ----
  //
  // 曾经有一条 `@container (max-width: 460px) .session-item-top:has(.task-stage-tag)
  // :deep(.sb-txt) { display: none }`：它把所有 step 任务行的状态文字隐掉，只给
  // 需求单留字。但 `normalizeStage` 缺省返回 implement → **每个 step 任务行都带
  // stage 标签**，于是「所有 step 行没字、只有需求单有字」；而需求单恰恰更挤
  // （多一行 `.task-rollup-row`）—— 判据选错了对象。现要求：
  //   1. RemotePanel.vue 里不再有任何隐藏 `.sb-txt` 的规则（带 stage 标签的任务行
  //      只允许改宽度）；
  //   2. 文字隐藏的唯一入口是 StatusBadge 自己的 `@container (max-width: 200px)`；
  //   3. 模板侧的 task 徽章不得传 `with-text=false`，且 `.sb-txt` 仍由 showText 渲染。
  const hiddenTextSels = rpRules
    .filter((r) => /\.sb-txt\b/.test(r.selector) && /^none$/i.test((r.decls.display ?? '').trim()))
    .map((r) => r.selector)
  expect(
    hiddenTextSels.length === 0,
    `RemotePanel.vue 不得再隐藏状态徽章文字（带 stage 标签的 step 任务行也必须有字；当前 display:none：${hiddenTextSels.join(' | ') || '无'}）`
  )
  expect(
    !taskRowSels.some((sel) => /sb-txt/.test(sel)),
    `任务行（:has(.task-stage-tag)）只允许改徽章宽度、不得出现 .sb-txt 规则（当前：${taskRowSels.join(' | ') || '无'}）`
  )
  const badgeTextHideCtxs = model.rules
    .filter((r) => /\.sb-txt$/.test(r.selector) && /^none$/i.test((r.decls.display ?? '').trim()))
    .map((r) => r.ctx.join(' '))
  expect(
    badgeTextHideCtxs.length === 1 && /@container \(max-width: 200px\)/.test(badgeTextHideCtxs[0]),
    `文字隐藏唯一入口是 StatusBadge 的 @container (max-width: 200px)（当前 ${badgeTextHideCtxs.length} 条：${badgeTextHideCtxs.join(' | ') || '无'}）`
  )
  const rpVue = loadRemotePanelVue()
  const taskBadgeTags = [...rpVue.matchAll(/<StatusBadge[^>]*kind="task"[^>]*\/>/g)].map((m) => m[0])
  expect(
    taskBadgeTags.length >= 2,
    `任务列表两处分支（运行中 / 已归档）各渲染一个任务徽章（当前 ${taskBadgeTags.length} 处）`
  )
  expect(
    taskBadgeTags.every((tag) => !/with-text/.test(tag)),
    `任务徽章不得传 with-text（文字默认显示；模板里的 with-text：${taskBadgeTags.filter((t) => /with-text/.test(t)).join(' | ') || '无'}）`
  )
  expect(
    /<span[^>]*v-if="showText"[^>]*class="sb-txt"/.test(model.template),
    'StatusBadge 模板仍按 showText 渲染 .sb-txt（文字可见开关不能被硬写成 false）'
  )
  expect(
    /\{\s*size:\s*'sm',\s*withText:\s*true\s*\}/.test(model.script),
    'StatusBadge 的 withText 默认值为 true（任务/会话/定时三类行都默认带字）'
  )

  // ---- 动画不得牺牲对比度 ----
  const breath = /@keyframes sb-breath/.test(model.style)
  const pulseHasOpacity = /@keyframes sb-pulse\s*\{[\s\S]*?opacity:\s*0?\.[0-9]+[\s\S]*?\n\}/.test(model.style)
  const dotAnimated = /\.sb--tone-active \.sb-dot\s*\{[^}]*animation:/.test(model.style)
  expect(!breath, '旧 sb-breath（opacity 1→0.45）已删除')
  expect(!pulseHasOpacity, 'sb-pulse 不再改 opacity（只缩放）')
  expect(!dotAnimated, '进行中圆点本体不带 opacity 动画')
  expect(
    /\.sb--tone-active \.sb-dot::after[\s\S]{0,400}?animation:\s*sb-halo/.test(model.style),
    '进行中光环动画挂在 ::after 上'
  )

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
  console.log(`状态徽章「进行中 vs 空闲」区分度矩阵（${MODES.length} 档 × ${themes.length} 主题 = ${rows.length} 格）`)
  console.log(
    'ΔE = CIEDE2000（主信号，含 hover / 选中行工况取最差）；文字 = WCAG 最差；图形 = 非文本对比最差；ΔL* = 灰度差'
  )
  console.log('数值全部由 StatusBadge.vue 的真实 CSS 声明求值（含 color-mix / 静态 opacity），不含手写常量\n')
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
    const mark = (ok) => (ok ? ' ' : '!')
    console.log(
      `${wide(r.theme, 18)}${wide(MODE_LABEL[r.mode], 12)}` +
        `${mark(r.primaryDE >= DELTA_E_MIN)}${wide(fmt(r.primaryDE), 7)}` +
        `${mark(r.text >= TEXT_CONTRAST_MIN)}${wide(fmt(r.text), 7)}` +
        `${mark(r.graphic >= GRAPHIC_CONTRAST_MIN)}${wide(fmt(r.graphic), 7)}` +
        `${mark(r.deltaL >= DELTA_L_MIN || r.shapeDiff)}${wide(fmt(r.deltaL), 7)}` +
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
        JSON.stringify(
          rows.map((r) => ({
            theme: r.theme,
            mode: r.mode,
            primaryDE: r.primaryDE,
            text: r.text,
            graphic: r.graphic,
            deltaL: r.deltaL
          }))
        )
    )
  }

  const total = rows.length + structure.length
  const bad = failures.length + structFail.length
  if (bad) {
    console.error(`\nstatus-badge:selftest 失败：${bad}/${total} 项不达标`)
    process.exit(1)
  }
  console.log(`\nstatus-badge:selftest 通过：${total} 项全部达标（${rows.length} 格 × 5 项 + ${structure.length} 项结构断言）`)
}

/** 结构断言阶段没有主题上下文：百分比解析只需要本地自定义属性表 */
function roleless() {
  return {}
}

main()
