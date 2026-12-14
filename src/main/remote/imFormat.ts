/**
 * IM 通道（QQ / 飞书 / 微信 / Telegram）回复与输入格式化纯函数。
 *
 * 1. `formatImReplyWithDesktopQuote`：当某轮对话由桌面端用户发起且未混入远程输入时，
 *    在 IM 回复开头附加一行简短的桌面端提问引用，避免手机端只看到回答却不知道桌面端问了什么。
 *    桌面主面板与 Web 控制台不经过此处。
 * 2. `formatChannelAwarePrompt`：按消息来源信道（desktop / qq / feishu / weixin / wechat / telegram / web）
 *    对发往 LLM 的 prompt 做轻量差异化提示注入（桌面端与 Web 端原样返回；IM 端附加简短克制的回复风格约束），
 *    仅用于发送给模型，不污染展示给用户的原始消息记录或斜杠指令解析。
 */

export type RemoteSourceChannel = 'desktop' | 'qq' | 'feishu' | 'weixin' | 'wechat' | 'telegram' | 'web'

const IM_CHANNEL_DISPLAY_NAME: Partial<Record<RemoteSourceChannel, string>> = {
  qq: 'QQ',
  feishu: '飞书',
  weixin: '微信',
  wechat: '微信',
  telegram: 'Telegram'
}

/**
 * 为发往 LLM 的用户输入按来源信道附加轻量回复风格提示。
 * - `desktop` / `web`：原样返回，不做任何额外限制；
 * - `qq` / `feishu` / `weixin` / `wechat`：在消息末尾追加一行克制的信道提示。
 */
export function formatChannelAwarePrompt(rawText: string, channel: RemoteSourceChannel): string {
  const channelName = IM_CHANNEL_DISPLAY_NAME[channel]
  if (!channelName) return rawText
  if (!rawText.trim()) return rawText
  const hint = `[信道提示：当前消息来自 ${channelName} 手机端，请优先给出精炼、直达结论的简短回复（建议控制在 200 字以内），避免大段代码墙；如需展示详细报告可概括要点并说明完整详情已在桌面端留存]`
  return `${rawText}\n\n${hint}`
}

export interface DesktopQuoteEventContext {
  source?: string
  hasRemoteInput?: boolean
  desktopPromptPreview?: string
}

export const IM_DESKTOP_QUOTE_DIVIDER = '────────'

export function formatImReplyWithDesktopQuote(
  body: string,
  event: DesktopQuoteEventContext,
  enabled: boolean
): string {
  if (!enabled) return body
  if (!body.trim()) return body
  if (event.hasRemoteInput) return body
  if (
    event.source === 'remote' ||
    event.source === 'assistant-wake' ||
    event.source === 'worker-dispatch'
  ) {
    return body
  }
  const preview = event.desktopPromptPreview?.replace(/\r?\n+/g, ' ').trim()
  if (!preview) return body
  const cleanBody = body.replace(/^(?:[ \t]*\r?\n)+/, '')
  return `> [桌面端] ${preview}\n${IM_DESKTOP_QUOTE_DIVIDER}\n${cleanBody}`
}
