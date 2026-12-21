import type { MenuItemConstructorOptions } from 'electron'
import type { UpdaterEvent } from './updater'

export type AppMenuLanguage = 'en' | 'zh-CN'

export interface MacAppMenuTemplateOptions {
  appName: string
  language: AppMenuLanguage
  updaterLabel: string
  updaterEnabled: boolean
  onCheckForUpdates: () => void
  onOpenHomepage: () => void
  onRestart: () => void
}

export function resolveMenuLanguage(settings: unknown): AppMenuLanguage {
  if (settings && typeof settings === 'object' && (settings as { language?: unknown }).language === 'en') {
    return 'en'
  }
  return 'zh-CN'
}

export function formatUpdaterMenuState(
  e: UpdaterEvent | null,
  version: string,
  language: AppMenuLanguage
): { label: string; enabled: boolean } {
  const isEn = language === 'en'
  if (e?.status === 'checking') {
    return {
      label: isEn ? 'Checking for Updates…' : '正在检查更新…',
      enabled: false
    }
  }
  if (e?.status === 'available' || e?.status === 'downloading') {
    return {
      label: isEn
        ? `Downloading v${e.version ?? ''}… ${e.progress ?? 0}%`
        : `正在下载 v${e.version ?? ''}… ${e.progress ?? 0}%`,
      enabled: false
    }
  }
  if (e?.status === 'extracting') {
    return {
      label: isEn
        ? `Extracting v${e.version ?? ''}…`
        : `正在解压 v${e.version ?? ''}…`,
      enabled: false
    }
  }
  if (e?.status === 'ready') {
    return {
      label: isEn
        ? `Update Ready (v${e.version ?? ''}) — Click to Restart`
        : `更新已就绪 (v${e.version ?? ''}) — 点击重启`,
      enabled: true
    }
  }
  return {
    label: isEn ? `Check for Updates… (v${version}) ✓` : `检查更新… (v${version}) ✓`,
    enabled: true
  }
}

/**
 * macOS「编辑」菜单：⌘Z / ⇧⌘Z / ⌘X / ⌘C / ⌘V / ⌘A 全部由原生 role 提供的
 * key equivalent 走 responder chain 分发（webview / 弹窗 / 插件窗口都生效）。
 * 不要给这些项写自定义 accelerator —— role 自带平台默认键位。
 */
function buildMacEditMenuTemplate(language: AppMenuLanguage): MenuItemConstructorOptions {
  const isEn = language === 'en'
  return {
    id: 'edit',
    label: isEn ? 'Edit' : '编辑',
    submenu: [
      { role: 'undo', label: isEn ? 'Undo' : '撤销' },
      { role: 'redo', label: isEn ? 'Redo' : '重做' },
      { type: 'separator' },
      { role: 'cut', label: isEn ? 'Cut' : '剪切' },
      { role: 'copy', label: isEn ? 'Copy' : '复制' },
      { role: 'paste', label: isEn ? 'Paste' : '粘贴' },
      { role: 'selectAll', label: isEn ? 'Select All' : '全选' }
    ]
  }
}

export function buildMacAppMenuTemplate(options: MacAppMenuTemplateOptions): MenuItemConstructorOptions[] {
  const isEn = options.language === 'en'
  return [
    {
      label: options.appName,
      submenu: [
        {
          role: 'about',
          label: isEn ? `About ${options.appName}` : `关于 ${options.appName}`
        },
        { type: 'separator' },
        {
          id: 'updater',
          label: options.updaterLabel,
          enabled: options.updaterEnabled,
          click: options.onCheckForUpdates
        },
        {
          id: 'open-homepage',
          label: isEn ? 'Open Homepage…' : '打开主页…',
          click: options.onOpenHomepage
        },
        { type: 'separator' },
        {
          id: 'restart-app',
          label: isEn ? 'Restart' : '重启',
          click: options.onRestart
        },
        {
          role: 'quit',
          label: isEn ? `Quit ${options.appName}` : `退出 ${options.appName}`
        }
      ]
    },
    buildMacEditMenuTemplate(options.language)
  ]
}
