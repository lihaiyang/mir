import type { MenuItemConstructorOptions } from 'electron'
import type { UpdaterEvent } from './updater'

export type AppMenuLanguage = 'en' | 'zh-CN'

export interface MacAppMenuTemplateOptions {
  appName: string
  language: AppMenuLanguage
  updaterLabel: string
  updaterEnabled: boolean
  onCheckForUpdates: () => void
  onOpenReleases: () => void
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
          label: isEn ? 'Open Download Page…' : '打开下载页面…',
          click: options.onOpenReleases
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
    }
  ]
}
