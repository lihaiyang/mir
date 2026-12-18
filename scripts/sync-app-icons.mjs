#!/usr/bin/env node
/**
 * 把 build/icons 下的 11 色 logo 变体同步到「运行期 / 渲染期可达」的位置。
 *
 * 为什么需要：`build/icons/**` 既不在 electron-builder 的 `files`（只有 out/** 与
 * package.json）里，也不会进热更新包，所以运行期读不到它。本脚本把 256px 变体复制到
 * `out/icons/`，让 dev / 打包 asar / 热更三态统一走 `getActiveOutRoot()/icons/`。
 * 另外把 64px 变体复制进 `src/renderer/src/assets/app-icons/` 供设置页缩略图静态 import
 * （Vite 不允许引用 renderer root 之外的文件）。
 *
 * 绝不触碰通道图标：本脚本只从 `build/icons/**` 读，只往 out/icons 与
 * src/renderer/src/assets/app-icons 写，`build/icon.png|icon-dev.png|icon*.icns` 一律不写。
 *
 * 幂等：内容一致时不重写文件（避免 build 每次都改 mtime / 弄脏 git 工作区）。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SRC_ICON_DIR = join(ROOT, 'build/icons')

/** 运行期（Dock / 窗口图标）目标目录：out/icons（随 out/** 进 asar，也在热更 core 包内） */
const RUNTIME_DIR = join(ROOT, 'out/icons')
/** 设置页缩略图目录（随源码进仓库，Vite 静态 import） */
const THUMB_DIR = join(ROOT, 'src/renderer/src/assets/app-icons')

/**
 * 色名取自 scripts/gen-logo-colors.mjs 的 PALETTE（单一事实源，避免两处漂移）。
 */
function readPaletteNames() {
  const genSrc = readFileSync(join(ROOT, 'scripts/gen-logo-colors.mjs'), 'utf8')
  const start = genSrc.indexOf('const PALETTE = [')
  const end = genSrc.indexOf(']', start)
  if (start < 0 || end < 0) throw new Error('cannot locate PALETTE in scripts/gen-logo-colors.mjs')
  const block = genSrc.slice(start, end)
  const names = [...block.matchAll(/\bname:\s*'([a-z0-9-]+)'/g)].map((m) => m[1])
  if (!names.length) throw new Error('PALETTE has no color names')
  return names
}

function syncOne(src, dest) {
  if (!existsSync(src)) {
    throw new Error(`missing icon variant: ${src} (run node scripts/gen-logo-colors.mjs first)`)
  }
  mkdirSync(dirname(dest), { recursive: true })
  const same =
    existsSync(dest) &&
    statSync(dest).size === statSync(src).size &&
    readFileSync(dest).equals(readFileSync(src))
  if (!same) copyFileSync(src, dest)
  return same
}

const names = readPaletteNames()
let copied = 0
let skipped = 0

for (const name of names) {
  const file = `logo-${name}.png`
  // 256px → out/icons：Dock / BrowserWindow 运行时图标
  if (syncOne(join(SRC_ICON_DIR, '256', file), join(RUNTIME_DIR, file))) skipped++
  else copied++
  // 64px → 渲染层缩略图资产
  if (syncOne(join(SRC_ICON_DIR, '64', file), join(THUMB_DIR, file))) skipped++
  else copied++
}

// 清掉 out/icons 里已不在色表内的陈旧变体（色表改过名时不留垃圾）
const expected = new Set(names.map((n) => `logo-${n}.png`))
for (const entry of readdirSync(RUNTIME_DIR)) {
  if (entry.startsWith('logo-') && !expected.has(entry)) {
    rmSync(join(RUNTIME_DIR, entry))
    console.log(`[app-icons] removed stale ${entry}`)
  }
}

console.log(
  `[app-icons] ${names.length} variants → out/icons (${names.length}) + src/renderer/src/assets/app-icons (${names.length})，新增/更新 ${copied}，跳过 ${skipped}`
)
