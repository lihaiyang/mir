/**
 * `mir_handoff` 工具：开新上下文但保留同一条会话记录（sessionId / 标题 / 完整历史都不丢）。
 *
 * 实现要点（为什么不是「直接 reset」）：
 * - 工具是在 Pi 的 agent loop 内执行的，此时 `session.pi.reset()` 会 dispose 正在使用的
 *   `AgentSession`；因此工具只登记 `pendingHandoff`，由 `agent.ts` 在**本轮结束后**统一
 *   `applyHandoff()`（`pi.reset()` + 用交接说明重新播种 `session.messages` + 落盘）。
 * - 纯函数 `buildHandoffSeed` / `normalizeHandoffInput` 抽出来便于离线单测。
 */
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'

export const HANDOFF_NOTE_MAX_CHARS = 8000

export const HANDOFF_SEED_PREFIX = '【上下文交接（handoff）· 上一段上下文已结束】'

/** 交接后给模型的历史检索提示（也是压缩摘要里追加的同一句，保证口径一致） */
export const HANDOFF_HISTORY_HINT =
  '[提示] 早期原始消息仍保存在会话记录中：可用 mir_history_search(query=...) 检索、mir_history_read(messageIndex=...) 精读。'

export interface HandoffRequest {
  note: string
  reason?: string
}

export interface HandoffAcceptResult {
  accepted: boolean
  message: string
}

export interface HandoffToolOptions {
  /** 登记一次交接请求（由 agent.ts 写入 session.pendingHandoff） */
  onHandoff: (request: HandoffRequest) => HandoffAcceptResult
}

export function normalizeHandoffInput(
  params: unknown
): { ok: true; request: HandoffRequest } | { ok: false; error: string } {
  const args = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>
  const rawNote = typeof args.note === 'string' ? args.note : ''
  const note = rawNote.trim()
  if (!note) return { ok: false, error: '缺少 note：请写清目标、进展、关键结论与文件路径、下一步、注意事项' }
  if (note.length > HANDOFF_NOTE_MAX_CHARS) {
    return { ok: false, error: `note 过长（${note.length} 字符 > ${HANDOFF_NOTE_MAX_CHARS} 上限），请精简交接说明` }
  }
  const rawReason = typeof args.reason === 'string' ? args.reason.trim() : ''
  return { ok: true, request: rawReason ? { note, reason: rawReason } : { note } }
}

/** 交接后的上下文种子消息（作为唯一一条 user 消息播种给内核） */
export function buildHandoffSeed(note: string, reason?: string): string {
  const lines = [HANDOFF_SEED_PREFIX]
  if (reason) lines.push(`交接原因：${reason}`)
  lines.push(note.trim())
  lines.push('')
  lines.push(HANDOFF_HISTORY_HINT)
  return lines.join('\n')
}

const HANDOFF_PARAMETERS = {
  type: 'object',
  properties: {
    note: {
      type: 'string',
      description:
        '交接说明（必填，建议 ≤ 2000 字）：当前目标、已完成进展、关键结论与文件路径、下一步、注意事项/坑'
    },
    reason: {
      type: 'string',
      description: '可选：为什么交接（如 context-long / phase-change / off-track）'
    }
  },
  required: ['note']
} as const

/**
 * 交接后的「上下文重建计划」：消息列表被替换为唯一一条交接种子消息。
 * （纯函数抽出来便于单测；agent.ts 的 applyHandoff 直接套用。）
 */
export function buildHandoffPlan(
  existingMessages: ReadonlyArray<unknown> | null | undefined,
  note: string,
  reason?: string
): { messages: Array<{ role: 'user'; content: string }>; droppedMessages: number } {
  const droppedMessages = Array.isArray(existingMessages) ? existingMessages.length : 0
  return {
    messages: [{ role: 'user', content: buildHandoffSeed(note, reason) }],
    droppedMessages
  }
}

export function createHandoffTool(options: HandoffToolOptions): ToolDefinition {
  return {
    name: 'mir_handoff',
    label: 'mir_handoff',
    description:
      '开启新上下文但保留同一条会话记录（sessionId、标题、完整历史都不丢）。' +
      '适用于上下文过长 / 跑偏 / 换阶段时：请把「目标、已完成进展、关键结论与文件路径、下一步、注意事项」写进 note；' +
      '本轮结束后模型上下文会被重置为这条 note，旧消息仍可用 mir_history_search / mir_history_read 检索。' +
      '注意：交接后你不再记得旧消息细节，需要时务必先检索再回答。',
    promptSnippet: '开新上下文但保留会话记录（写交接说明，旧消息仍可检索）',
    parameters: HANDOFF_PARAMETERS as unknown as ToolDefinition['parameters'],
    async execute(_toolCallId: string, params: unknown) {
      const parsed = normalizeHandoffInput(params)
      if (!parsed.ok) {
        return {
          content: [{ type: 'text' as const, text: parsed.error }],
          details: { isError: true } as never,
          isError: true
        }
      }
      const result = options.onHandoff(parsed.request)
      if (!result.accepted) {
        return {
          content: [{ type: 'text' as const, text: result.message }],
          details: { isError: true } as never,
          isError: true
        }
      }
      return {
        content: [{ type: 'text' as const, text: result.message }],
        details: { pending: true } as never
      }
    }
  } as unknown as ToolDefinition
}
