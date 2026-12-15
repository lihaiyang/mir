/**
 * 聊天记录完整性度量（渲染进程与主进程共用）。
 *
 * 用途：判断「本地 acp-chats 快照」是否比「Agent 的 session/load 回放」更完整，
 * 避免用截断/残缺的回放覆盖更完整的本地记录。
 *
 * 之所以抽到 shared：渲染进程现在只把本地快照的尾部窗口读进 `state.items`（避免 8900+ 条全量常驻内存），
 * 但比对时仍需要整份快照的度量，所以由主进程在读盘的同一趟里算好这几个数字回传，渲染进程不需要
 * 把整份快照拿回来。
 *
 * 用结构性最小类型描述入参，渲染进程的 ChatItem 与主进程的 AcpPersistedChatItem 都能直接传入。
 */

export interface ChatCompletenessItemLike {
  kind: string
  text?: string
  toolCall?: {
    content?: unknown
  } | null
}

export interface ChatCompleteness {
  /** user / agent / thought 三类「消息」条数 */
  messageCount: number
  /** tool 调用条数 */
  toolCount: number
  /** 正文 + 工具文本输出的总字符数 */
  totalChars: number
}

export function measureChatCompleteness(items: readonly ChatCompletenessItemLike[]): ChatCompleteness {
  let messageCount = 0
  let toolCount = 0
  let totalChars = 0
  for (const item of items) {
    if (item.kind === 'user' || item.kind === 'agent' || item.kind === 'thought') {
      messageCount += 1
      totalChars += item.text?.length ?? 0
    } else if (item.kind === 'tool') {
      toolCount += 1
      const content = item.toolCall?.content
      if (Array.isArray(content)) {
        for (const block of content) {
          const cast = block as {
            type?: string
            content?: { type?: string; text?: string }
          } | null
          if (
            cast &&
            cast.type === 'content' &&
            cast.content?.type === 'text' &&
            typeof cast.content.text === 'string'
          ) {
            totalChars += cast.content.text.length
          }
        }
      }
    }
  }
  return { messageCount, toolCount, totalChars }
}
