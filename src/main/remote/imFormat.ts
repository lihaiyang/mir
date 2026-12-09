/**
 * IM 通道（QQ / 飞书 / 微信）回复文本格式化纯函数。
 *
 * 当某轮对话由桌面端用户发起且未混入远程输入时，在 IM 回复开头附加一行简短的桌面端提问引用，
 * 避免手机端只看到回答却不知道桌面端问了什么。桌面主面板与 Web 控制台不经过此处。
 */

export interface DesktopQuoteEventContext {
  source?: string
  hasRemoteInput?: boolean
  desktopPromptPreview?: string
}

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
  const preview = event.desktopPromptPreview?.trim()
  if (!preview) return body
  return `> [桌面端] ${preview}\n\n${body}`
}
