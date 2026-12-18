import i18n from '../i18n'
import { useBrowserStore, PINNED_BROWSER_PROJECT_ID } from '../stores/browser'
import { useMirPreviewStore } from '../stores/mirPreview'
import { useProjectStore } from '../stores/projects'
import { useRemoteStore } from '../stores/remote'
import { useTabStore } from '../stores/tabs'
import { isPreviewableDocument } from './docPreview'
import { useContextMenu } from '../composables/useContextMenu'
import { useImageLightbox } from '../composables/useImageLightbox'
import {
  comparablePath,
  copyTargetPath,
  notifyFileNotFound,
  openFileForPreview,
  resolveFileCandidates,
  revealInFinder
} from './openTarget'
import { stripLeadingDotSegments } from './openTargetPaths'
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

/* -------------------------------------------------------------------------- */
/* R3：悬停存在性预检（置灰不可点）                                              */
/* -------------------------------------------------------------------------- */

/** 置灰态的 class / aria / title 文案（样式在 assets/main.css 与两个聊天组件里）。 */
export const FILE_REF_MISSING_CLASS = 'md-file-ref--missing'

/** 存在性探测缓存 TTL：同一锚点反复悬停不会反复走 fs:exists / searchFiles。 */
const EXISTS_CACHE_TTL_MS = 45_000

interface ExistsCacheEntry {
  /** 是否至少有一个候选命中 */
  hit: boolean
  /** 命中时的第一个绝对路径 */
  hitPath: string
  /** 未命中时的兜底拼装路径（用于 mir-file-written 比对失效） */
  fallbackPath: string
  expiresAt: number
}

const existsCache = new Map<string, ExistsCacheEntry>()
/** 正在探测的 key，避免同一锚点快速划过时并发重复 IPC。 */
const existsInFlight = new Set<string>()
/** 已经绑过 mir-file-written 监听的 window 对象（生产只有一个；自测会换 window 桩）。 */
let fileWrittenListenerWindow: unknown = null

function existsCacheKey(rawPath: string, contextPaths: string[]): string {
  return `${rawPath}\u0000${contextPaths.join('\u0000')}`
}

/** 清空悬停预检缓存（测试与 mir-file-written 事件使用）。 */
export function invalidateFileRefExistsCache(writtenPath?: string): void {
  if (!writtenPath) {
    existsCache.clear()
    return
  }
  const target = comparablePath(writtenPath)
  for (const [key, entry] of existsCache) {
    if (!entry.hit) {
      // 未命中的条目无法从 fallbackPath 精确反推（可能是 basename 搜索），一律失效重探。
      existsCache.delete(key)
      continue
    }
    if (entry.hitPath && comparablePath(entry.hitPath) === target) existsCache.delete(key)
  }
}

function bindFileWrittenInvalidation(): void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  if (fileWrittenListenerWindow === window) return
  fileWrittenListenerWindow = window
  window.addEventListener('mir-file-written', (event: Event) => {
    const detail = (event as CustomEvent).detail as { path?: string } | undefined
    invalidateFileRefExistsCache(detail?.path)
  })
}

/** 探测一个文件引用是否存在（带 45s TTL 缓存）。 */
async function probeFileRefExists(
  rawPath: string,
  contextPaths: string[]
): Promise<{ hit: boolean; pending?: boolean }> {
  bindFileWrittenInvalidation()
  const key = existsCacheKey(rawPath, contextPaths)
  const now = Date.now()
  const cached = existsCache.get(key)
  if (cached && cached.expiresAt > now) return { hit: cached.hit }
  // 同一锚点快速划过时不并发重复 IPC；本次不结论，等首次探测落地后再标记。
  if (existsInFlight.has(key)) return { hit: true, pending: true }
  existsInFlight.add(key)
  try {
    const { candidates, fallbackPath } = await resolveFileCandidates(rawPath, contextPaths)
    const entry: ExistsCacheEntry = {
      hit: candidates.length > 0,
      hitPath: candidates[0] ?? '',
      fallbackPath,
      expiresAt: Date.now() + EXISTS_CACHE_TTL_MS
    }
    existsCache.set(key, entry)
    return { hit: entry.hit }
  } finally {
    existsInFlight.delete(key)
  }
}

function refDisplayTitle(anchor: HTMLElement): string {
  const raw = anchor.getAttribute('data-path') || anchor.getAttribute('href') || ''
  const line = anchor.getAttribute('data-line')
  return line ? `${raw}:${line}` : raw
}

function markRefMissing(anchor: HTMLElement, missing: boolean): void {
  const classList = anchor.classList
  if (missing) {
    if (!classList.contains(FILE_REF_MISSING_CLASS)) classList.add(FILE_REF_MISSING_CLASS)
    anchor.setAttribute('aria-disabled', 'true')
    anchor.setAttribute(
      'title',
      i18n.global.t('fileRef.missingTitle', '文件不存在')
    )
    return
  }
  if (classList.contains(FILE_REF_MISSING_CLASS)) classList.remove(FILE_REF_MISSING_CLASS)
  anchor.removeAttribute('aria-disabled')
  anchor.setAttribute('title', refDisplayTitle(anchor))
}

/**
 * 悬停到 `.md-file-ref` 时异步预检存在性：
 * - 命中 → 保持原样（可点）；
 * - 未命中 → 加 `md-file-ref--missing` + `aria-disabled="true"` + title 改为「文件不存在」。
 *
 * 注意：**不**把存在性预检放进 markdown.ts 的 `applyFileRefs`（那个模块是纯函数、无 IO、
 * 不读 store，是模块级单例缓存不被项目状态污染的前提；且首屏一次挂 50+ 块消息会造成
 * 数百次 fs:exists IPC 与流式重渲染风暴）。渲染侧保持完全不动。
 */
export function handleMarkdownLinkHover(event: MouseEvent): void {
  const target = event.target as HTMLElement | null
  const anchor = target?.closest?.('a') as HTMLElement | null
  if (!anchor) return
  if (!anchor.classList?.contains('md-file-ref')) return
  const raw = anchor.getAttribute('data-path') || anchor.getAttribute('href') || ''
  if (!raw) return
  const contextPaths = collectContextPaths(anchor)
  void probeFileRefExists(raw, contextPaths).then(({ hit, pending }) => {
    if (pending) return
    markRefMissing(anchor, !hit)
  })
}

/**
 * Markdown / 聊天消息 / 工具卡片里的图片点击放大（事件委托，配合 v-html）。
 *
 * 必须**先于** `handleMarkdownLinkClick` 调用：`[![alt](x.png)](https://…)` 里图片被
 * `<a>` 包裹，若先走链接分支就会误开浏览器标签。命中图片时返回 true（已 preventDefault），
 * 调用方据此短路；未命中返回 false，交回原有链接处理。
 *
 * 取 `currentSrc || src`：`currentSrc` 是浏览器实际选用的地址（含 srcset / 规范化结果）。
 */
export function handleMarkdownImageClick(event: MouseEvent): boolean {
  const target = event.target as (HTMLElement & { closest?: (sel: string) => HTMLElement | null }) | null
  const img = target?.closest?.('img') as HTMLImageElement | null
  if (!img) return false
  // 只接管消息正文 / 工具输出里的图片，别处的 <img>（favicon、二维码等）不受影响。
  if (!img.closest?.('.markdown, .tool-text, .md-content, .message-body')) return false
  const src = img.currentSrc || img.src || img.getAttribute('src') || ''
  if (!src) return false
  event.preventDefault()
  event.stopPropagation()
  useImageLightbox().open(src, img.alt || '')
  return true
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
    // 已被悬停预检置灰（或正在被置灰）的锚点：不打开任何文件，只弹一次「文件不存在」。
    // 悬停预检未完成就点击时，走下面 openFileForPreview 的同步解析路径，同样会提示。
    if (anchor.classList.contains(FILE_REF_MISSING_CLASS)) {
      notifyFileNotFound(raw)
      return
    }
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

  // R4：显式 Markdown 链接 `[text](relative/path.md)`。
  // markdown.ts 的 file_ref 规则用 linkDepth 跳过已在链接内的文本，所以这类链接没有
  // `md-file-ref` 类，以前 preventDefault() 后直接静默 no-op（用户「点链接没反应」）。
  // 这里让它走与 `.md-file-ref` 相同的解析 + 提示链路（非 http(s)/mailto/# 的其余协议不动）。
  const relativeRaw = normalizeLinkHref(href)
  if (!relativeRaw) return
  // 协议检查必须在**百分号解码之后**再做一次：`%6aavascript:alert(1)` 解码后才是伪协议，
  // 只在 decode 前判 scheme 会让它落进文件解析（白跑一次 fs:exists + 一条误导性「文件不存在」）。
  if (hasUrlScheme(relativeRaw)) return
  openFileForPreview(relativeRaw, undefined, collectContextPaths(anchor))
}

/** 是否带 URL scheme（`http:` / `mailto:` / 解码后的 `javascript:` 等）。 */
function hasUrlScheme(value: string): boolean {
  return /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)
}

/**
 * 把 `[text](href)` 里的相对路径还原成可解析形式（去锚点 / 百分号解码 / 去前导 `./`）。
 *
 * 注意：`./` 的剥离与 `openTargetPaths.ts` 的 `stripLeadingDotSegments` 同口径，
 * 保证 R4 与 `.md-file-ref` 两种写法走同一档解析（否则 `[x](./README.md)` 与
 * `` `./README.md` `` 会一个走裸文件名、一个走跨项目降级）。
 */
function normalizeLinkHref(href: string): string {
  let value = href.split('#')[0]?.split('?')[0]?.trim() ?? ''
  if (!value) return ''
  try {
    value = decodeURIComponent(value)
  } catch {
    /* 非法百分号编码按原文使用 */
  }
  return stripLeadingDotSegments(value)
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
