import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

export type MirPreviewItemKind = 'file' | 'web'

export interface MirPreviewItem {
  /** Deduplication key (e.g. `file:/abs/path` or `web:https://...`). */
  id: string
  kind: MirPreviewItemKind
  title: string
  /** Resolved local path when kind === 'file'. */
  filePath?: string
  /** Optional 1-based line number for source files. */
  line?: number
  /** Original raw path text before resolution (useful for error state / quick search). */
  rawPath?: string
  /** Disambiguated candidate absolute paths when multiple matches exist. */
  candidates?: string[]
  /** Validated http(s) URL when kind === 'web'. */
  url?: string
  /** Epoch ms when last opened/activated. */
  openedAt: number
}

const MAX_PREVIEW_ITEMS = 20
const DEFAULT_HEIGHT_RATIO = 0.88
const MIN_HEIGHT_RATIO = 0.25
const MAX_HEIGHT_RATIO = 0.96

function basename(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/')
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? normalized.slice(idx + 1) || filePath : filePath
}

function makeFileKey(filePath: string): string {
  let norm = filePath.replace(/\\/g, '/').trim().replace(/\/{2,}/g, '/').replace(/\/+$/, '')
  if (!norm) norm = '/'
  norm = norm.replace(/^\/private(?=\/(?:tmp|var|etc)(?:\/|$))/, '')
  return `file:${norm.toLowerCase()}`
}

function makeWebKey(url: string): string {
  return `web:${url.trim()}`
}

function deriveWebTitle(url: string, explicit?: string): string {
  if (explicit && explicit.trim()) return explicit.trim()
  try {
    const parsed = new URL(url)
    const path = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : ''
    return `${parsed.host}${path}`
  } catch {
    return url
  }
}

export const useMirPreviewStore = defineStore('mirPreview', () => {
  const open = ref(false)
  const items = ref<MirPreviewItem[]>([])
  const activeIndex = ref(-1)
  /**
   * 幕布占「消息区（不含底部输入框）」的高度比例，默认 0.88（接近满屏，略留对话底部提示感；
   * 用户可拖动底边把手在 25% ~ 96% 之间自由调节，方便上下对照最新对话）。
   */
  const heightRatio = ref(DEFAULT_HEIGHT_RATIO)
  const reloadToken = ref(0)

  const currentItem = computed<MirPreviewItem | null>(() => {
    if (activeIndex.value < 0 || activeIndex.value >= items.value.length) return null
    return items.value[activeIndex.value] ?? null
  })

  const canGoPrev = computed(() => activeIndex.value > 0)
  const canGoNext = computed(() => activeIndex.value >= 0 && activeIndex.value < items.value.length - 1)

  function upsertAndActivate(entry: MirPreviewItem): MirPreviewItem {
    const existingIdx = items.value.findIndex((item) => item.id === entry.id)
    if (existingIdx >= 0) {
      const updated: MirPreviewItem = {
        ...items.value[existingIdx],
        ...entry,
        openedAt: Date.now()
      }
      items.value[existingIdx] = updated
      activeIndex.value = existingIdx
      reloadToken.value += 1
      open.value = true
      return updated
    }
    items.value.push(entry)
    if (items.value.length > MAX_PREVIEW_ITEMS) {
      const drop = items.value.length - MAX_PREVIEW_ITEMS
      items.value.splice(0, drop)
    }
    activeIndex.value = items.value.length - 1
    open.value = true
    return entry
  }

  function openFile(
    filePath: string,
    line?: number,
    titleOrOptions?:
      | string
      | {
          title?: string
          rawPath?: string
          candidates?: string[]
        }
  ): MirPreviewItem {
    const cleanPath = filePath.trim()
    const opts =
      typeof titleOrOptions === 'string'
        ? { title: titleOrOptions }
        : (titleOrOptions ?? {})
    const candidates =
      opts.candidates && opts.candidates.length > 0
        ? Array.from(new Set(opts.candidates.map((c) => c.trim()).filter(Boolean)))
        : undefined
    return upsertAndActivate({
      id: makeFileKey(cleanPath),
      kind: 'file',
      title: opts.title?.trim() || basename(cleanPath),
      filePath: cleanPath,
      ...(line && line > 0 ? { line } : {}),
      ...(opts.rawPath ? { rawPath: opts.rawPath } : {}),
      ...(candidates && candidates.length > 1 ? { candidates } : {}),
      openedAt: Date.now()
    })
  }

  function openWeb(url: string, title?: string): MirPreviewItem {
    const cleanUrl = url.trim()
    return upsertAndActivate({
      id: makeWebKey(cleanUrl),
      kind: 'web',
      title: deriveWebTitle(cleanUrl, title),
      url: cleanUrl,
      openedAt: Date.now()
    })
  }

  function updateItemTitle(id: string, title: string): void {
    const trimmed = title.trim()
    if (!trimmed) return
    const item = items.value.find((entry) => entry.id === id)
    if (item) {
      item.title = trimmed
    }
  }

  function selectIndex(index: number): void {
    if (index < 0 || index >= items.value.length) return
    activeIndex.value = index
    open.value = true
  }

  function goPrev(): void {
    if (canGoPrev.value) {
      activeIndex.value -= 1
    }
  }

  function goNext(): void {
    if (canGoNext.value) {
      activeIndex.value += 1
    }
  }

  function removeItem(id: string): void {
    const idx = items.value.findIndex((item) => item.id === id)
    if (idx < 0) return
    items.value.splice(idx, 1)
    if (items.value.length === 0) {
      activeIndex.value = -1
      open.value = false
      return
    }
    if (activeIndex.value >= items.value.length) {
      activeIndex.value = items.value.length - 1
    } else if (idx < activeIndex.value) {
      activeIndex.value -= 1
    }
  }

  function triggerReload(): void {
    reloadToken.value += 1
  }

  function close(): void {
    open.value = false
  }

  function reopen(): void {
    if (items.value.length === 0) return
    if (activeIndex.value < 0 || activeIndex.value >= items.value.length) {
      activeIndex.value = items.value.length - 1
    }
    open.value = true
  }

  function clear(): void {
    items.value = []
    activeIndex.value = -1
    open.value = false
  }

  function setHeightRatio(ratio: number): void {
    if (!Number.isFinite(ratio)) return
    heightRatio.value = Math.min(MAX_HEIGHT_RATIO, Math.max(MIN_HEIGHT_RATIO, ratio))
  }

  function resetHeightRatio(): void {
    heightRatio.value = DEFAULT_HEIGHT_RATIO
  }

  return {
    open,
    items,
    activeIndex,
    heightRatio,
    reloadToken,
    currentItem,
    canGoPrev,
    canGoNext,
    openFile,
    openWeb,
    updateItemTitle,
    selectIndex,
    goPrev,
    goNext,
    removeItem,
    triggerReload,
    close,
    reopen,
    clear,
    setHeightRatio,
    resetHeightRatio
  }
})
