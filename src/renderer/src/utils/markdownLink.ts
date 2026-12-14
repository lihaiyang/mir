import i18n from '../i18n'
import { useBrowserStore, PINNED_BROWSER_PROJECT_ID } from '../stores/browser'
import { useMirPreviewStore } from '../stores/mirPreview'
import { useProjectStore } from '../stores/projects'
import { useRemoteStore } from '../stores/remote'
import { useTabStore } from '../stores/tabs'
import { isPreviewableDocument } from './docPreview'
import { useContextMenu } from '../composables/useContextMenu'
import { copyTargetPath, openFileForPreview, revealInFinder } from './openTarget'
import { activateView } from './viewNavigation'

function collectContextPaths(anchor: HTMLElement): string[] {
  const scope = anchor.closest('.chat-message, .markdown, .md-content, .message-body, .tool-text')
  if (!scope) return []
  const refs = scope.querySelectorAll<HTMLAnchorElement>('a.md-file-ref[data-path]')
  const out: string[] = []
  const seen = new Set<string>()
  for (const ref of refs) {
    if (ref === anchor) continue
    const p = ref.getAttribute('data-path')?.trim() || ref.getAttribute('href')?.trim() || ''
    if (!p || seen.has(p)) continue
    seen.add(p)
    out.push(p)
  }
  return out
}

/**
 * 统一处理 Markdown / 聊天消息 / 工具卡片中的超链接点击事件。
 * - 阻止主窗口导航，防止外部网页替换整个 IDE 界面。
 * - HTTP(S) 链接：
 *   - 按住 Cmd/Ctrl 点击 -> 调用系统默认浏览器打开 (`openExternal`)；
 *   - 普通点击 -> 若处于激活项目视图（且非 Mir 视图）则在项目内新增 browser 标签页，
 *     否则（含 Mir 助理主/分支会话及无激活项目场景）在 MIR 内置浏览器中打开并跳转。
 * - 文件引用（`.md-file-ref`，见 utils/markdown.ts 的 file_ref 规则）-> 在内置文件标签中预览；
 *   文档类（pdf/doc/docx）由 FileTab 自己渲染内置预览，无需在这里分流。
 *
 * 注意：这里**不处理** `file://` 普通链接。markdown-it 的 BAD_PROTO_RE 会拦住 `file:`，
 * 因此 `[x](file:///…)` **不会**变成普通链接，而是整段退化成纯文本 token——随后被
 * file_ref 规则重新识别成可点的 `.md-file-ref`（实测渲染结果：
 * `[x](<a class="md-file-ref" data-path="file:///tmp/a.ts">file:///tmp/a.ts</a>)`），
 * 点击时走上面的 `.md-file-ref` 分支，经 normalizeTargetPath→decodeFileUrl 解成本地路径。
 * 所以 file:// 的活口只有 `.md-file-ref` 这一条；此前那段「file:// -> pdf 走预览」分支实测不可达
 * （死代码），已删除，避免注释与真实行为不一致。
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

  // 会话里的文件路径引用（反引号路径 / 明确形如路径的裸文本）。
  if (anchor.classList.contains('md-file-ref')) {
    const raw = anchor.getAttribute('data-path') || href
    const lineValue = Number(anchor.getAttribute('data-line') ?? '')
    const contextPaths = collectContextPaths(anchor)
    openFileForPreview(
      raw,
      Number.isFinite(lineValue) && lineValue > 0 ? lineValue : undefined,
      contextPaths
    )
    return
  }

  if (href.startsWith('http://') || href.startsWith('https://')) {
    if (event.metaKey || event.ctrlKey) {
      void window.electronAPI.openExternal(href)
      return
    }
    const projectStore = useProjectStore()
    const remoteStore = useRemoteStore()
    // Mir 助理视图内点击链接：在 Mir 顶部下拉预览幕布中就地预览，不跳离对话，也不污染工作区
    if (remoteStore.active) {
      const label = anchor.textContent?.trim()
      useMirPreviewStore().openWeb(href, label && label !== href ? label : undefined)
      return
    }
    const project = projectStore.activeProject
    if (project) {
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
}

/**
 * 会话正文里 `.md-file-ref` 的右键菜单（Markdown 渲染出的路径链接）。
 * 只处理文件引用链接，其他链接交还给浏览器/系统默认右键行为。
 */
export function handleMarkdownLinkContextMenu(event: MouseEvent): void {
  const anchor = (event.target as HTMLElement | null)?.closest('a')
  if (!anchor || !anchor.classList.contains('md-file-ref')) return
  event.preventDefault()
  event.stopPropagation()
  const raw = anchor.getAttribute('data-path') || anchor.getAttribute('href') || ''
  if (!raw) return
  const lineValue = Number(anchor.getAttribute('data-line') ?? '')
  const line = Number.isFinite(lineValue) && lineValue > 0 ? lineValue : undefined
  const contextPaths = collectContextPaths(anchor)
  const t = i18n.global.t
  const { show } = useContextMenu()
  show(event, [
    {
      // 文档类（pdf/doc/docx）走内置预览，其余走编辑器标签。
      label: isPreviewableDocument(raw)
        ? t('fileRef.preview', '预览')
        : t('fileRef.open', '打开'),
      icon: 'file-text',
      action: () => openFileForPreview(raw, line, contextPaths)
    },
    {
      label: t('fileRef.revealInFinder', '在访达中显示'),
      icon: 'external-link',
      action: () => revealInFinder(raw, contextPaths)
    },
    {
      label: t('fileRef.copyPath', '复制路径'),
      icon: 'copy',
      action: () => copyTargetPath(raw, contextPaths)
    }
  ])
}
