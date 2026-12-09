/**
 * 会话标题生成与提示词清洗工具。
 *
 * - sanitizePromptForTitle：同步把用户首条提示词清洗成干净的兜底短标题（≤40 字）
 * - generateSessionTitleWithLlm：首轮正常结束后，异步调轻量模型把首问 + 助手首轮回复摘要
 *   提炼成 6~16 字的中文主题短标题；8 秒超时，失败静默保留兜底标题。
 */
import { resolveHarnessModel } from '../../shared/harness'
import type { HarnessConfig, HarnessModelConfig } from '../../shared/harness'
import { readHarnessConfig } from './harnessConfig'

const TITLE_TIMEOUT_MS = 8_000
const FALLBACK_MAX_CHARS = 40
const AI_TITLE_MIN_CHARS = 6
const AI_TITLE_MAX_CHARS = 16

/**
 * 清洗用户输入首条消息，得到干净的临时兜底标题（最多 40 字）。
 * 去除代码块、内联代码反引号、/Users/... 等绝对路径前缀以及常见系统/任务/邮件通知前缀。
 */
export function sanitizePromptForTitle(raw: string): string {
  if (!raw) return ''
  let text = raw
    // 去掉多行 fenced code block（保留前后语境，避免整段代码糊进标题）
    .replace(/```[\s\S]*?```/g, ' ')
    // 去掉行内反引号包裹符号（保留其中文字，若是纯长路径后续再裁）
    .replace(/`([^`\n]{1,120})`/g, '$1')
    .replace(/`/g, '')

  // 去掉常见系统 / 调度 / 任务 / 邮件通知模板前缀
  text = text
    .replace(
      /^\s*(?:\[(?:系统重启恢复|定时\/触发任务通知|定时任务|Worker 空闲通知|Worker 已取消|Worker 已关闭|派发失败|派发超时告警)\]\s*)+/g,
      ''
    )
    .replace(/^\s*(?:你收到了一封新邮件[:：]?\s*|新邮件通知[:：]?\s*|任务目标[:：]\s*|执行指令[:：]\s*|任务名称[:：]\s*)/g, '')
    // 去掉本地绝对路径（如 /Users/xxx/Documents/... 或 ~/xxx/... 或 Windows 盘符路径）
    .replace(/(?:~|\/(?:Users|home|var|tmp|opt|etc|Volumes|private))\/[^\s'"`<>()\[\]{}，。；：、]+/g, ' ')
    .replace(/[A-Za-z]:\\[^\s'"`<>()\[\]{}，。；：、]+/g, ' ')
    // 去掉多余 Markdown 标题符 / 引用符 / 列表前缀
    .replace(/^[#>*\-\d.\s]+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()

  // 若整条都是路径或系统壳被清光了，退回原始文本的纯文本压缩版本
  if (!text) {
    text = raw.replace(/```[\s\S]*?```/g, ' ').replace(/\s+/g, ' ').trim()
  }
  if (!text) return ''

  const chars = Array.from(text)
  if (chars.length <= FALLBACK_MAX_CHARS) return text
  return `${chars.slice(0, FALLBACK_MAX_CHARS).join('').trimEnd()}…`
}

/**
 * 选择最适合生成短标题的轻量模型：
 * 1. 若有显式可用 model/models 且含 flash / mini / lite / haiku / fast / nano / small 等轻量模型，优先使用同 apiBase/apiKey 有效的它；
 * 2. 否则使用当前默认配置的 `config.model`（或其首个可用模型）。
 */
function pickLightweightHarnessModel(config: HarnessConfig, preferredModelId?: string) {
  const candidates: HarnessModelConfig[] = []
  if (preferredModelId) {
    const found = config.models.find((m) => m.id === preferredModelId)
    if (found) candidates.push(found)
  }

  const lightKeywords = /(flash|mini|lite|haiku|fast|nano|small|turbo|8b|7b|chat)/i
  const nonReasoner = (id: string) => !/(reasoner|r1|thinking|opus|o1|o3)/i.test(id)

  const sorted = [...config.models].sort((a, b) => {
    const aLight = lightKeywords.test(a.id) && nonReasoner(a.id) ? 0 : nonReasoner(a.id) ? 1 : 2
    const bLight = lightKeywords.test(b.id) && nonReasoner(b.id) ? 0 : nonReasoner(b.id) ? 1 : 2
    return aLight - bLight
  })

  for (const m of sorted) {
    if (!candidates.some((c) => c.id === m.id)) candidates.push(m)
  }

  const baseDefault = resolveHarnessModel(config, preferredModelId || config.model)
  for (const c of candidates) {
    const resolved = resolveHarnessModel(config, c.id)
    if (resolved.apiBase && resolved.apiKey) return resolved
  }
  return baseDefault
}

function chatCompletionsUrl(apiBase: string): string {
  const trimmed = apiBase.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  return trimmed.endsWith('/chat/completions') ? trimmed : `${trimmed}/chat/completions`
}

/** 判断标题是否为明显的脏 JSON 片段（如未闭合或结构化 JSON 字符串） */
export function isCorruptedJsonTitle(title: string | undefined | null): boolean {
  if (!title) return false
  const trimmed = title.trim()
  if (!trimmed) return false
  if (/^[\[{]\s*"/.test(trimmed) || /^\{[^}]*$/.test(trimmed)) return true
  if (/"isNewTopic"\s*:/.test(trimmed) || /"[a-zA-Z0-9_-]+"\s*:/.test(trimmed)) return true
  return false
}

const JSON_TITLE_KEYS = ['title', 'summary', 'topic', 'name'] as const

function extractTitleFromJsonValue(value: unknown, depth: number): string | null {
  if (depth > 3 || !value) return null
  if (typeof value === 'string') {
    const cleaned = normalizeGeneratedTitleInner(value, depth + 1)
    return cleaned || null
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const extracted = extractTitleFromJsonValue(item, depth + 1)
      if (extracted) return extracted
    }
    return null
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    for (const key of JSON_TITLE_KEYS) {
      const candidate = record[key]
      if (typeof candidate === 'string' && candidate.trim()) {
        const cleaned = normalizeGeneratedTitleInner(candidate, depth + 1)
        if (cleaned) return cleaned
      }
    }
  }
  return null
}

function stripMarkdownCodeFence(text: string): string {
  const trimmed = text.trim()
  const fenced = trimmed.match(/^```(?:[a-zA-Z0-9_-]+)?\s*\n?([\s\S]*?)\n?\s*```$/)
  if (fenced) return fenced[1].trim()
  // 去掉残留的孤立 code fence 标记
  return trimmed.replace(/^```(?:[a-zA-Z0-9_-]+)?\s*/i, '').replace(/\s*```$/, '').trim()
}

function looksLikeStructuredJson(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  if (
    (trimmed.startsWith('{') && (trimmed.endsWith('}') || /"\s*:/.test(trimmed) || /isNewTopic/i.test(trimmed))) ||
    (trimmed.startsWith('[') && (trimmed.endsWith(']') || /"\s*:/.test(trimmed)))
  ) {
    return true
  }
  if (/^\s*[\[{]/.test(trimmed) && (/"[^"]+"\s*:/.test(trimmed) || !/[}\]]\s*$/.test(trimmed))) {
    return true
  }
  if (/"isNewTopic"\s*:/.test(trimmed) || /"(?:title|summary|topic|name)"\s*:/.test(trimmed)) {
    return true
  }
  return false
}

function normalizeGeneratedTitleInner(raw: string, depth: number): string {
  if (!raw || depth > 3) return ''
  let title = raw.replace(/<think>[\s\S]*?<\/think>/gi, ' ').trim()
  title = stripMarkdownCodeFence(title)
  if (!title) return ''

  // 若看起来是 JSON 对象/数组或典型 JSON 键值片段，尝试解析并仅提取有效标题字段，否则拒绝
  if (looksLikeStructuredJson(title)) {
    const candidates = [title]
    const firstBrace = title.indexOf('{')
    const lastBrace = title.lastIndexOf('}')
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      candidates.push(title.slice(firstBrace, lastBrace + 1))
    }
    for (const candidate of candidates) {
      try {
        const parsed: unknown = JSON.parse(candidate)
        const extracted = extractTitleFromJsonValue(parsed, depth + 1)
        if (extracted) return extracted
      } catch {
        // 解析失败，继续尝试或最终拒绝
      }
    }
    return ''
  }

  title = title.replace(/[\r\n]+/g, ' ').trim()

  // 去掉常见前缀
  title = title.replace(/^(?:标题|会话标题|主题|Title)\s*[:：]\s*/i, '').trim()

  // 剥离成对引号 / 书名号 / 方括号
  let prev = ''
  while (title && title !== prev) {
    prev = title
    title = title
      .replace(/^["'“”‘’「」『』《》【】\[\]()（）]+/, '')
      .replace(/["'“”‘’「」『』《》【】\[\]()（）]+$/, '')
      .trim()
  }

  // 拒绝残留未闭合 { / " 键值对等明显非法 JSON 片段
  if (isCorruptedJsonTitle(title) || /^[{[]/.test(title) || /"\s*:/.test(title)) {
    return ''
  }

  // 去掉末尾句号等标点
  title = title.replace(/[。．.！!？?；;：:，,、…]+$/g, '').trim()
  title = title.replace(/\s+/g, ' ').trim()

  if (!title) return ''
  const chars = Array.from(title)
  if (chars.length < 2) return ''
  if (chars.length > AI_TITLE_MAX_CHARS) {
    // 若略超出 16 字，尽量裁到 AI_TITLE_MAX_CHARS 且不留末尾标点
    const sliced = chars.slice(0, AI_TITLE_MAX_CHARS).join('').replace(/[。．.！!？?；;：:，,、\s]+$/g, '').trim()
    return Array.from(sliced).length >= AI_TITLE_MIN_CHARS ? sliced : chars.slice(0, AI_TITLE_MAX_CHARS).join('').trim()
  }
  return title
}

/** 清洗模型输出的标题：剥离 code fence、拒绝脏 JSON、去掉引号/前缀/换行/句尾标点，并限制在合适长度 */
export function normalizeGeneratedTitle(raw: string): string {
  return normalizeGeneratedTitleInner(raw, 0)
}

export interface GenerateSessionTitleInput {
  userPrompt: string
  assistantReply: string
  preferredModelId?: string
  timeoutMs?: number
}

/**
 * 异步调用轻量 Chat Completions 模型生成 6~16 字的中文会话主题标题。
 * 任何缺失配置、网络错误、超时或返回异常都静默返回 null。
 */
export async function generateSessionTitleWithLlm(
  input: GenerateSessionTitleInput
): Promise<string | null> {
  const userSnippet = sanitizePromptForTitle(input.userPrompt) || input.userPrompt.replace(/\s+/g, ' ').trim()
  if (!userSnippet) return null

  const assistantSnippet = input.assistantReply
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500)

  let snapshot
  try {
    snapshot = readHarnessConfig()
  } catch {
    return null
  }

  const resolved = pickLightweightHarnessModel(snapshot.config, input.preferredModelId)
  const url = chatCompletionsUrl(resolved.apiBase)
  if (!url || !resolved.apiKey || !resolved.id) return null

  const timeoutMs = Math.min(8_000, Math.max(1_000, input.timeoutMs ?? TITLE_TIMEOUT_MS))

  const messages = [
    {
      role: 'system',
      content:
        '你是一个会话标题提炼助手。根据用户的首条提问和助手回复摘要，生成一个 6 到 16 个字的中文主题标题。只输出纯文本标题本身，不要输出 JSON、引号、解释或前后缀，也不要加句号或其他句尾标点。'
    },
    {
      role: 'user',
      content: [
        `用户提问：${Array.from(userSnippet).slice(0, 300).join('')}`,
        assistantSnippet ? `助手回复摘要：${assistantSnippet}` : ''
      ]
        .filter(Boolean)
        .join('\n')
    }
  ]

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${resolved.apiKey}`
      },
      body: JSON.stringify({
        model: resolved.id,
        messages,
        max_tokens: 64,
        temperature: 0.2,
        stream: false
      }),
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (!res.ok) return null

    const data = (await res.json()) as {
      choices?: Array<{
        message?: { content?: unknown }
        text?: unknown
      }>
    }
    const rawContent = data?.choices?.[0]?.message?.content ?? data?.choices?.[0]?.text
    if (typeof rawContent !== 'string') return null

    const title = normalizeGeneratedTitle(rawContent)
    return title || null
  } catch {
    return null
  }
}
