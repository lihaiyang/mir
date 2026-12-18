/**
 * 运行期应用图标（Dock / 窗口图标）解析与应用。
 *
 * 设计约束（见 `scripts/app-icon-selftest.mjs`）：
 * 1. **绝不改写** `build/icon.png` / `build/icon-dev.png` / `build/icon*.icns`——
 *    它们是发布通道图标，`scripts/verify-package.sh` 会比对 sha256。这里只读不写。
 * 2. 色彩变体只从 `getActiveOutRoot()/icons/logo-<c>.png` 读：热更生效时 out 根会指向
 *    `userData/hot-updates/<version>/out`，写死 `__dirname/../..` 会读不到（热更后图标丢失）。
 * 3. 任何一环失败（文件缺失 / nativeImage 为空）都静默回落 classic，绝不让图标问题影响启动。
 *
 * 平台：macOS 一等公民（`app.dock.setIcon`）；Windows / Linux 尽力而为（`win.setIcon`，
 * 新窗口通过 createWindow 的 `icon` 选项），失败静默忽略。
 */
import { app, BrowserWindow, nativeImage, type NativeImage } from 'electron'
import { existsSync } from 'fs'
import { join } from 'path'
import { getActiveOutRoot } from './hotRuntime'
import { appIconFile, normalizeAppIcon, type AppIconSetting } from '../shared/appIcon'

/**
 * 通道图标（classic）路径候选。保持既有行为：
 * - 未打包 dev：`build/icon-dev.png`（存在时）→ `build/icon.png`
 * - 打包版：bundle 内 `Contents/Resources/icon.icns`（运行时回到 Dock 的原始图标）
 * 另外再按 `app.getAppPath()` 兜一层：热更版主进程的 `__dirname` 落在
 * `userData/hot-updates/<ver>/out/main`，已经不在应用根目录下。
 */
function classicIconCandidates(): string[] {
  const out: string[] = []
  const appRoot = app.getAppPath()
  if (!app.isPackaged) {
    out.push(join(__dirname, '../../build/icon-dev.png'))
    out.push(join(__dirname, '../../build/icon.png'))
    out.push(join(appRoot, 'build/icon-dev.png'))
    out.push(join(appRoot, 'build/icon.png'))
  } else {
    out.push(join(__dirname, '../../build/icon.png'))
    // electron-builder 把 build/icon.icns 打进 Contents/Resources/icon.icns
    try {
      out.push(join(process.resourcesPath, 'icon.icns'))
    } catch {
      /* resourcesPath 不可用时忽略 */
    }
  }
  return out
}

/** existsSync + nativeImage + !isEmpty() 三重保险；任一环失败返回 null。 */
function loadIcon(path: string | null): NativeImage | null {
  if (!path) return null
  try {
    if (!existsSync(path)) return null
    const img = nativeImage.createFromPath(path)
    return img.isEmpty() ? null : img
  } catch {
    return null
  }
}

/** 当前生效的设置（用于新建窗口取 `icon`），由 applyAppIconSetting 维护。 */
let currentSetting: AppIconSetting = 'classic'
/** 幂等短路：同一取值重复应用（每次保存设置都会走一次）时直接返回。 */
let lastAppliedId: string | null = null
/**
 * macOS：Dock 图标是否已被本模块改写过。打包版默认走 bundle 内 .icns（不调用 setIcon），
 * 只有「先选过色彩、又切回 classic」时才需要把 bundle 图标 setIcon 回去。
 */
let dockOverridden = false

/**
 * 把设置值解析成一张真实可用的图标：色彩变体 → out/icons（再回退 build/icons/256），
 * classic → 通道图标；色彩资产缺失时静默回落 classic。
 */
export function resolveAppIconImage(raw: unknown): NativeImage | null {
  const setting = normalizeAppIcon(raw)
  const file = appIconFile(setting)
  if (file) {
    const colorIcon =
      loadIcon(join(getActiveOutRoot(), 'icons', file)) ??
      loadIcon(join(__dirname, '../../build/icons/256', file))
    if (colorIcon) return colorIcon
    // 资产缺失（旧安装包 / 热更包未带 out/icons）：回落 classic，不报错
  }
  for (const candidate of classicIconCandidates()) {
    const img = loadIcon(candidate)
    if (img) return img
  }
  return null
}

/** 新建窗口 / 查询当前图标时使用。 */
export function getCurrentAppIconImage(): NativeImage | null {
  return resolveAppIconImage(currentSetting)
}

/**
 * 应用（并记住）应用图标设置。幂等：同值重复调用不会重复 setIcon。
 * 返回归一化后的取值（= 实际生效的设置键）。
 */
export function applyAppIconSetting(raw: unknown): AppIconSetting {
  const setting = normalizeAppIcon(raw)
  currentSetting = setting
  if (setting === lastAppliedId) return setting
  lastAppliedId = setting
  const isColor = appIconFile(setting) !== null
  if (process.platform === 'darwin') {
    // 打包版零回归：classic 且从未改写过 Dock 时完全不动 Dock（bundle 内 .icns 本来就是对的）。
    if (!isColor && app.isPackaged && !dockOverridden) return setting
    const img = resolveAppIconImage(setting)
    if (!img) return setting
    try {
      // Optional chaining: since Electron 44 `app.dock` is typed `Dock | undefined`.
      app.dock?.setIcon(img)
      dockOverridden = isColor
    } catch (error) {
      console.warn('[app-icon] dock.setIcon failed:', String((error as Error)?.message ?? error))
    }
    return setting
  }
  const img = resolveAppIconImage(setting)
  if (!img) return setting
  // Windows / Linux：尽力而为，失败静默忽略（不做强保证）
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      if (!win.isDestroyed()) win.setIcon(img)
    } catch {
      /* ignore */
    }
  }
  return setting
}
