import MarkdownIt from 'markdown-it'

/**
 * 聊天消息与工具输出共用的 MarkdownIt 单例（安全模式：禁用原始 HTML）。
 *
 * 历史上 ChatMessage.vue / ToolCallCard.vue 在 <script setup> 中每条消息各实例化一个
 * MarkdownIt，数百条历史消息首屏挂载会重复构建 parser/linkify 规则表。抽成模块级单例后
 * 全局只构造一次。
 *
 * 同时为渲染出的 <img> 注入 loading="lazy" 与 decoding="async"，减少长历史首屏大图同步解码阻塞。
 */
const chatMarkdown = new MarkdownIt({ html: false, linkify: true, breaks: true })

const defaultImageRenderer =
  chatMarkdown.renderer.rules.image ??
  ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options))

chatMarkdown.renderer.rules.image = (tokens, idx, options, env, self) => {
  const token = tokens[idx]
  if (token) {
    if (token.attrIndex('loading') < 0) token.attrSet('loading', 'lazy')
    if (token.attrIndex('decoding') < 0) token.attrSet('decoding', 'async')
  }
  return defaultImageRenderer(tokens, idx, options, env, self)
}

export function renderChatMarkdown(text: string): string {
  try {
    return chatMarkdown.render(text || '')
  } catch {
    return ''
  }
}
