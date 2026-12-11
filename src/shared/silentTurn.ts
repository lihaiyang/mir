/**
 * 识别主会话后台唤醒轮次中由模型产出的「内部静默/继续等待占位句」
 * （例如 `（后台继续等待增量热更新实现完成）`、`(后台验收中)`、`【静默等待其他任务完成】`、`后台等待中`）。
 *
 * 供主进程 IM 过滤（`src/main/remote/turnFilter.ts`）与渲染进程后台块折叠
 * （`src/renderer/src/utils/backgroundTurn.ts`）共享，保持两端行为一致。
 *
 * 安全边界：
 * - 长度 > 120 或包含换行（`\r`/`\n`）一律放行（false），避免误杀正式汇报；
 * - 包含问号（`?` / `？`）一律放行（false），绝不误杀向用户请示或提问；
 * - 成对括号内部不允许出现同级闭合括号，防止 `(注) 下面是正式汇报...` 被误伤。
 */

const MAX_PLACEHOLDER_LENGTH = 120
const MAX_BARE_PLACEHOLDER_LENGTH = 40

/**
 * 情况 A：整句被成对括号包裹，允许末尾可选标点，内部不含对应闭合括号。
 */
const WRAPPED_BRACKET_PATTERNS: readonly RegExp[] = [
  /^（([^）]+)）[。.!！…]*$/,
  /^\(([^)]+)\)[。.!！…]*$/,
  /^【([^】]+)】[。.!！…]*$/,
  /^\[([^\]]+)\][。.!！…]*$/
]

/**
 * 情况 A 去壳后的内部关键词：命中后台/静默/等待/已派发等内部协调状态语义。
 */
const SILENT_INNER_KEYWORD_RE =
  /后台|静默|继续等待|等待.{0,30}(?:完成|结果|唤醒|返回|执行|实现|验收)|暂不汇报|无需汇报|保持静默|并行任务.{0,12}(?:进行中|运行中|未完成)|已派发|已续派/

/**
 * 情况 B：无括号包裹、长度 <= 40 字且整句精确匹配的极简纯等待占位。
 */
const BARE_SILENT_PLACEHOLDER_RE =
  /^(?:静默等待中|后台等待中|继续等待后台任务完成|保持静默|后台推进中|后台验收中|后台实现中)[。….]*$/

const EXPLICIT_SILENT_MARKER_CORE_RE = /^(?:__)?silent(?:__)?$/i

function isExplicitSilentMarkerLine(line: string): boolean {
  let current = line.trim().replace(/[。.!！…]+$/, '').trim()
  if (!current) return false

  for (let i = 0; i < 4; i += 1) {
    let unwrapped = current
    if (
      (unwrapped.startsWith('`') && unwrapped.endsWith('`') && unwrapped.length >= 2) ||
      (unwrapped.startsWith('(') && unwrapped.endsWith(')') && unwrapped.length >= 2) ||
      (unwrapped.startsWith('（') && unwrapped.endsWith('）') && unwrapped.length >= 2) ||
      (unwrapped.startsWith('[') && unwrapped.endsWith(']') && unwrapped.length >= 2) ||
      (unwrapped.startsWith('【') && unwrapped.endsWith('】') && unwrapped.length >= 2)
    ) {
      unwrapped = unwrapped.slice(1, -1).trim().replace(/[。.!！…]+$/, '').trim()
    }
    if (unwrapped === current) break
    current = unwrapped
    if (!current) return false
  }

  return EXPLICIT_SILENT_MARKER_CORE_RE.test(current)
}

/**
 * 精确识别显式静默标记文本（如 `__SILENT__`、`silent`、`SILENT`、`(__SILENT__)`、`__SILENT__\n__SILENT__`）。
 * 仅当文本至少包含一个非空行且所有非空行均为静默标记时返回 true；
 * 包含 `silent` 的正常句子（如 `"the mode is silent now"`）绝不误杀。
 */
export function isExplicitSilentMarkerText(text: string): boolean {
  const lines = text.split(/\r?\n/)
  let hasNonEmpty = false
  for (const line of lines) {
    if (!line.trim()) continue
    hasNonEmpty = true
    if (!isExplicitSilentMarkerLine(line)) return false
  }
  return hasNonEmpty
}

/**
 * 剥离文本中独立成行的显式静默标记（如 `__SILENT__`、`silent`），保留其余正常内容。
 */
export function stripExplicitSilentMarkerLines(text: string): string {
  if (!text) return ''
  const lines = text.split(/\r?\n/)
  const kept = lines.filter((line) => !isExplicitSilentMarkerLine(line))
  return kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function isSilentBackgroundPlaceholderText(text: string): boolean {
  if (isExplicitSilentMarkerText(text)) return true
  const trimmed = text.trim()
  if (!trimmed) return true
  if (trimmed.length > MAX_PLACEHOLDER_LENGTH) return false
  if (/[\r\n]/.test(trimmed)) return false
  if (/[?？]/.test(trimmed)) return false

  // 情况 A：整句被成对括号包裹，去壳后命中后台/静默/等待状态关键词
  for (const pattern of WRAPPED_BRACKET_PATTERNS) {
    const match = pattern.exec(trimmed)
    if (match) {
      const inner = match[1].trim()
      if (!inner) return true
      return SILENT_INNER_KEYWORD_RE.test(inner)
    }
  }

  // 情况 B：无括号包裹的极简纯等待占位
  if (trimmed.length <= MAX_BARE_PLACEHOLDER_LENGTH && BARE_SILENT_PLACEHOLDER_RE.test(trimmed)) {
    return true
  }

  return false
}
