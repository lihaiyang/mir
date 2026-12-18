/**
 * Markdown 视图模式（纯编辑 / 分栏 / 纯预览）的单一真源。
 *
 * 为什么单独抽一个模块：
 * - 改造前 `.md/.markdown/.mdx` 判定被复制在三处（FileTab / EditorTab / MirPreviewDrawer），
 *   任何一处漏改都会让某个入口的 Markdown 行为不一致；
 * - 三态归一化、循环切换、per-file 记忆与全局设置的优先级都需要在
 *   「文件标签」「设置页」「自测」三边保持一致，抽成纯函数后自测可以直接 import 真实现；
 * - **本模块必须保持无依赖**（不 import vue / pinia / electron），这样
 *   `scripts/markdown-view-mode-selftest.mjs` 能用 esbuild 原样打包进 Node 里跑，
 *   而不是靠字符串匹配猜行为。
 */

export type MarkdownViewMode = 'edit' | 'split' | 'preview'

/** 三态的展示与循环顺序：编辑 → 分栏 → 预览 → 编辑。 */
export const MARKDOWN_VIEW_MODES: readonly MarkdownViewMode[] = ['edit', 'split', 'preview']

/** 默认模式（新装 / 脏值 / 旧存档 `markdownPreview: true` 都落到这里）。 */
export const DEFAULT_MARKDOWN_VIEW_MODE: MarkdownViewMode = 'split'

/** 被视为 Markdown 的扩展名（小写，含前导点）。 */
export const MARKDOWN_FILE_EXTENSIONS: readonly string[] = ['.md', '.markdown', '.mdx']

/** 是否 Markdown 文件（大小写不敏感，容忍首尾空白）。 */
export function isMarkdownFile(filePath: string | null | undefined): boolean {
  if (typeof filePath !== 'string') return false
  const value = filePath.trim().toLowerCase()
  if (!value) return false
  return MARKDOWN_FILE_EXTENSIONS.some((ext) => value.endsWith(ext))
}

/** 运行时校验：任意值是不是合法三态之一。 */
export function isMarkdownViewMode(value: unknown): value is MarkdownViewMode {
  return value === 'edit' || value === 'split' || value === 'preview'
}

/**
 * 归一化任意输入为合法三态。
 *
 * 向后兼容：老存档里没有 `markdownViewMode`，只有布尔 `markdownPreview`——
 * 该布尔值为 `false` 时映射成 `'edit'`（老语义 = 关掉预览），否则 `'split'`
 * （老语义 = 开着预览，等价于现在的左右分栏）。
 */
export function normalizeViewMode(raw: unknown, legacyMarkdownPreview?: unknown): MarkdownViewMode {
  if (isMarkdownViewMode(raw)) return raw
  if (legacyMarkdownPreview === false) return 'edit'
  return DEFAULT_MARKDOWN_VIEW_MODE
}

/** 循环切到下一个模式（一键切换按钮用）。非法输入按默认模式起步。 */
export function nextViewMode(current: unknown): MarkdownViewMode {
  const idx = MARKDOWN_VIEW_MODES.indexOf(normalizeViewMode(current))
  return MARKDOWN_VIEW_MODES[(idx + 1) % MARKDOWN_VIEW_MODES.length]
}

/**
 * 决定一个 Markdown 文件打开时用哪个模式。
 *
 * 优先级：per-file 记忆（fileMeta）> 全局设置 `markdownViewMode` > 旧布尔回退。
 */
export function resolveInitialViewMode(
  perFileMode: unknown,
  settingsMode: unknown,
  legacyMarkdownPreview?: unknown
): MarkdownViewMode {
  if (isMarkdownViewMode(perFileMode)) return perFileMode
  return normalizeViewMode(settingsMode, legacyMarkdownPreview)
}

/** 三态各自的 i18n key（标签页控件 / 设置页 / 自测共用，避免文案 key 拼错）。 */
export function viewModeLabelKey(mode: MarkdownViewMode): string {
  switch (mode) {
    case 'edit':
      return 'editor.viewModeEdit'
    case 'preview':
      return 'editor.viewModePreview'
    default:
      return 'editor.viewModeSplit'
  }
}

/**
 * 滚动比例（0~1）。`scrollHeight - clientHeight` 为 0（内容不足一屏）时返回 0，
 * 避免除零产生 NaN 把 `scrollTop` 写坏。
 */
export function computeScrollRatio(scrollTop: number, scrollHeight: number, clientHeight: number): number {
  const max = scrollHeight - clientHeight
  if (!Number.isFinite(max) || max <= 0) return 0
  const ratio = scrollTop / max
  if (!Number.isFinite(ratio)) return 0
  return Math.min(1, Math.max(0, ratio))
}

/** 把 0~1 的比例换算回像素滚动位置（`computeScrollRatio` 的逆运算）。 */
export function applyScrollRatio(ratio: number, scrollHeight: number, clientHeight: number): number {
  const max = scrollHeight - clientHeight
  if (!Number.isFinite(max) || max <= 0) return 0
  const safe = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0
  return Math.round(safe * max)
}
