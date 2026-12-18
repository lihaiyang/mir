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
 * 新窗口通过 createWindow 的 `icon` 选项），失败静默忽略。打包版 Windows / Linux 的
 * classic 解析不到任何图像（asar 内没有 `build/icon.png`，也没有 macOS 的 `icon.icns`），
 * 这时「还原原版」靠窗口默认图标（= 可执行文件自带图标，见 `prefetchDefaultWindowIcon`）。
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
 * Windows / Linux：窗口图标是否已被本模块改成色彩变体。打包版 classic 解析不到图像时，
 * 只有染过色（= true）的窗口才需要还原成默认图标；启动即 classic 不动任何窗口。
 */
let windowsOverridden = false
/** 非 macOS 的「默认窗口图标」（可执行文件自带图标）缓存；best-effort，取不到就放弃还原。 */
let defaultWindowIcon: NativeImage | null = null
let defaultIconPrefetched = false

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

/** 把图像刷到所有现存窗口（Windows / Linux 专用；macOS 走 app.dock.setIcon）。 */
function applyIconToWindows(img: NativeImage): void {
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      if (!win.isDestroyed()) win.setIcon(img)
    } catch {
      /* ignore */
    }
  }
}

/**
 * 预取可执行文件自带图标当「默认窗口图标」。`app.getFileIcon` 是异步的：启动即 classic
 * 时就开始取（用户选色、再切回原版时通常已缓存，可同步还原）；若用户先切回原版而图标
 * 还没落地，则等它落地后补一次还原。任何失败都静默放弃，不影响启动与着色。
 */
function prefetchDefaultWindowIcon(): void {
  if (defaultIconPrefetched) return
  defaultIconPrefetched = true
  try {
    void Promise.resolve(app.getFileIcon(process.execPath))
      .then((img) => {
        if (!img || (typeof img.isEmpty === 'function' && img.isEmpty())) return
        defaultWindowIcon = img
        // 预取期间用户已切回原版：补上这次还原
        if (windowsOverridden && currentSetting === 'classic') {
          windowsOverridden = false
          applyIconToWindows(img)
        }
      })
      .catch(() => {
        /* ignore */
      })
  } catch {
    /* ignore */
  }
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
  // Windows / Linux：尽力而为，失败静默忽略（不做强保证）
  const img = resolveAppIconImage(setting)
  if (img) {
    applyIconToWindows(img)
    windowsOverridden = isColor
    return setting
  }
  // classic 解析不到图像（打包版 Windows / Linux）：不能提前 return，否则「选色 → 点回
  // 原版」会把彩色窗口图标留在屏幕上。染过色的窗口要还原成默认图标。
  if (!isColor) {
    if (windowsOverridden) {
      if (defaultWindowIcon) {
        windowsOverridden = false
        applyIconToWindows(defaultWindowIcon)
      } else {
        // 还没缓存到：「启动即 classic」时已发起预取，落地后由回调补还原
        prefetchDefaultWindowIcon()
      }
    } else {
      // 启动即原版：只预热默认图标，不动任何窗口
      prefetchDefaultWindowIcon()
    }
  }
  return setting
}
