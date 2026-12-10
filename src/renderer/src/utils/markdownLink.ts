import { useBrowserStore, PINNED_BROWSER_PROJECT_ID } from '../stores/browser'
import { useProjectStore } from '../stores/projects'
import { useRemoteStore } from '../stores/remote'
import { useTabStore } from '../stores/tabs'
import { activateView } from './viewNavigation'

function decodeFileUrl(rawHref: string): string {
  try {
    const parsed = new URL(rawHref)
    if (parsed.protocol !== 'file:') return ''
    let pathname = decodeURIComponent(parsed.pathname)
    // On Windows, file:///C:/foo -> pathname is /C:/foo
    if (/^\/[A-Za-z]:\//.test(pathname)) {
      pathname = pathname.slice(1)
    }
    return pathname
  } catch {
    return decodeURIComponent(rawHref.replace(/^file:\/\//, ''))
  }
}

/**
 * 统一处理 Markdown / 聊天消息 / 工具卡片中的超链接点击事件。
 * - 阻止主窗口导航，防止外部网页替换整个 IDE 界面。
 * - HTTP(S) 链接：
 *   - 按住 Cmd/Ctrl 点击 -> 调用系统默认浏览器打开 (`openExternal`)；
 *   - 普通点击 -> 若处于激活项目视图（且非 Mir 视图）则在项目内新增 browser 标签页，
 *     否则（含 Mir 助理主/分支会话及无激活项目场景）在 MIR 内置浏览器中打开并跳转。
 * - file:// 链接 -> 解码本地路径并调用 `openPath`。
 */
export function handleMarkdownLinkClick(event: MouseEvent): void {
  const target = event.target as HTMLElement | null
  const anchor = target?.closest('a')
  if (!anchor) return

  const href = anchor.getAttribute('href')?.trim() ?? ''
  if (!href) return

  if (href.startsWith('#')) {
    event.preventDefault()
    const id = href.slice(1)
    if (id) {
      const container = anchor.closest('.markdown, .md-preview, .tool-text') ?? document
      const el =
        container.querySelector(`[id="${CSS.escape(id)}"]`) ??
        document.getElementById(id)
      el?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
    return
  }

  event.preventDefault()

  if (href.startsWith('http://') || href.startsWith('https://')) {
    if (event.metaKey || event.ctrlKey) {
      void window.electronAPI.openExternal(href)
      return
    }
    const projectStore = useProjectStore()
    const remoteStore = useRemoteStore()
    const project = projectStore.activeProject
    if (project && !remoteStore.active) {
      const tabStore = useTabStore()
      void tabStore.addTab(project.id, 'browser', { title: href, browserUrl: href })
      return
    }
    const browserStore = useBrowserStore()
    const targetPid = browserStore.activeProjectId ?? PINNED_BROWSER_PROJECT_ID
    browserStore.openTab(href, targetPid)
    activateView({ kind: 'browser', id: targetPid }, { userInitiated: true })
    return
  }

  if (href.startsWith('file://')) {
    const filePath = decodeFileUrl(href)
    if (filePath) {
      void window.electronAPI.openPath(filePath)
    }
  }
}
