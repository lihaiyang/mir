/**
 * 运行期应用图标（Dock / 窗口图标）解析与应用。
 *
 * 设计约束（见 `scripts/app-icon-selftest.mjs`）：
 * 1. **绝不改写** `build/icon.png` / `build/icon-dev.png` / `build/icon*.icns`——
 *    它们是发布通道图标，`scripts/verify-package.sh` 会比对 sha256。这里只读不写。
 * 2. 图标资产只从 `getActiveOutRoot()/icons/logo-<c>.png` 读（回退 `build/icons/256`）：
 *    热更生效时 out 根会指向 `userData/hot-updates/<version>/out`，写死 `__dirname/../..`
 *    会读不到（热更后图标丢失）。
 * 3. 任何一环失败（文件缺失 / nativeImage 为空）都静默跳过，绝不让图标问题影响启动。
 *
 * 没有「原版 / 维持现状」这一档：所有取值都对应一张真实图标资产，默认 `'black'`
 * （见 `src/shared/appIcon.ts`）。资产缺失时（旧安装包 / 热更包未带 out/icons）保持
 * 系统原有图标（打包版 = bundle 自带图标），不做任何还原动作。
 *
 * 平台：macOS 一等公民（`app.dock.setIcon`）；Windows / Linux 尽力而为（`win.setIcon`，
 * 新窗口通过 createWindow 的 `icon` 选项），失败静默忽略。
 */
import { app, BrowserWindow, nativeImage, type NativeImage } from 'electron'
import { existsSync } from 'fs'
import { join } from 'path'
import { getActiveOutRoot } from './hotRuntime'
import { APP_ICON_DEFAULT, appIconFile, normalizeAppIcon, type AppIconSetting } from '../shared/appIcon'

/** existsSync + nativeImage + !isEmpty() 三重保险；任一环失败返回 null。 */
function loadIcon(path: string): NativeImage | null {
  try {
    if (!existsSync(path)) return null
    const img = nativeImage.createFromPath(path)
    return img.isEmpty() ? null : img
  } catch {
    return null
  }
}

/** 当前生效的设置（用于新建窗口取 `icon`），由 applyAppIconSetting 维护。 */
let currentSetting: AppIconSetting = APP_ICON_DEFAULT
/** 幂等短路：同一取值重复应用（每次保存设置都会走一次）时直接返回。 */
let lastAppliedId: string | null = null

/** 把设置值解析成一张真实可用的图标：out/icons（热更可达）→ 回退 build/icons/256。 */
export function resolveAppIconImage(raw: unknown): NativeImage | null {
  const file = appIconFile(normalizeAppIcon(raw))
  return (
    loadIcon(join(getActiveOutRoot(), 'icons', file)) ??
    loadIcon(join(__dirname, '../../build/icons/256', file))
  )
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
 * 应用（并记住）应用图标设置。幂等：同值重复调用不会重复 setIcon。
 * 返回归一化后的取值（= 实际生效的设置键）。
 */
export function applyAppIconSetting(raw: unknown): AppIconSetting {
  const setting = normalizeAppIcon(raw)
  currentSetting = setting
  if (setting === lastAppliedId) return setting
  lastAppliedId = setting
  const img = resolveAppIconImage(setting)
  // 资产缺失（旧安装包 / 热更包未带 out/icons）：保持系统原有图标，不报错
  if (!img) return setting
  if (process.platform === 'darwin') {
    try {
      // Optional chaining: since Electron 44 `app.dock` is typed `Dock | undefined`.
      app.dock?.setIcon(img)
    } catch (error) {
      console.warn('[app-icon] dock.setIcon failed:', String((error as Error)?.message ?? error))
    }
    return setting
  }
  // Windows / Linux：尽力而为，失败静默忽略（不做强保证）
  applyIconToWindows(img)
  return setting
}
