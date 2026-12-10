import MarkdownIt from 'markdown-it'
import type Token from 'markdown-it/lib/token.mjs'
import type StateCore from 'markdown-it/lib/rules_core/state_core.mjs'

/**
 * 聊天消息与工具输出共用的 MarkdownIt 单例（安全模式：禁用原始 HTML）。
 *
 * 历史上 ChatMessage.vue / ToolCallCard.vue 在 <script setup> 中每条消息各实例化一个
 * MarkdownIt，数百条历史消息首屏挂载会重复构建 parser/linkify 规则表。抽成模块级单例后
 * 全局只构造一次。
 *
 * 同时为渲染出的 <img> 注入 loading="lazy" 与 decoding="async"，减少长历史首屏大图同步解码阻塞。
 *
 * 另：`file_ref` 规则把会话里的文件路径（`` `src/main/ipc.ts` `` 反引号内，或明确形如路径的裸文本）
 * 渲染成可点击的 `<a class="md-file-ref">`。该规则**纯函数、无 IO、不读 store**：href 里只放原始
 * 路径（绝对路径加 `file://` 前缀），真正的路径解析发生在点击时（utils/openTarget.ts），
 * 这样模块级单例缓存的历史消息首屏渲染不会被项目状态污染。
 */
const chatMarkdown = new MarkdownIt({ html: false, linkify: true, breaks: true })

/** 可识别的源码 / 文档 / 资源扩展名白名单（保守，避免误识别普通英文与 a/b 片段）。 */
const FILE_EXTENSIONS = [
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'json',
  'jsonc',
  'md',
  'markdown',
  'vue',
  'css',
  'scss',
  'less',
  'sass',
  'html',
  'htm',
  'py',
  'go',
  'rs',
  'java',
  'kt',
  'kts',
  'c',
  'h',
  'cc',
  'cpp',
  'hpp',
  'cs',
  'rb',
  'php',
  'sh',
  'bash',
  'zsh',
  'fish',
  'ps1',
  'sql',
  'toml',
  'yaml',
  'yml',
  'ini',
  'cfg',
  'conf',
  'xml',
  'svg',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'ico',
  'txt',
  'log',
  'lock',
  'env',
  'proto',
  'gradle',
  'pdf',
  'docx'
]
  // 长的放前面：正则 alternation 是「左侧优先」，`ts` 排在 `tsx` 前会让 bar.tsx 只匹配到
  // `bar.ts`，随后被边界检查（后面跟着 x）整体拒绝，导致 tsx/jsx/jsonc/markdown 永远识别不到。
  .sort((a, b) => b.length - a.length)
  .join('|')

/** 路径分段允许的字符：ASCII 单词字符 + `. @ + -` + CJK（中文目录名常见）。 */
const SEGMENT_CHARS = '[\\w.@+\\-\\u4e00-\\u9fff]'

/**
 * 保守的文件路径正则：
 * - 必须含至少一个 `/`（`(?:段/)+`）；
 * - 末段必须是 `name.<已知扩展名>`；
 * - 可选 `:行号` / `:行:列`（中英文冒号都认）；
 * - 允许 `file://`、`/`、`./`、`../`、`~/` 前缀。
 * `a/b`、`TCP/IP`、`2024/01/02`、`read/write` 这类无扩展名片段不会命中。
 */
const FILE_EXT_GROUP = `(?:${FILE_EXTENSIONS})`

/** 反引号内允许「裸文件名 + 已知扩展名」（`` `package.json` `` / `` `index.ts:12` ``），风险可控。 */
const BARE_FILE_SOURCE = `${SEGMENT_CHARS}+\\.${FILE_EXT_GROUP}(?:[:：](\\d+))?(?:[:：](\\d+))?`

const FILE_REF_SOURCE =
  '(?:file:\\/\\/)?(?:\\/|\\.{1,2}\\/|~\\/)?' +
  `(?:${SEGMENT_CHARS}+\\/)+` +
  `${SEGMENT_CHARS}+\\.${FILE_EXT_GROUP}` +
  '(?:[:：](\\d+))?(?:[:：](\\d+))?'

const FILE_REF_PATTERN = new RegExp(FILE_REF_SOURCE)
const BARE_FILE_PATTERN = new RegExp(BARE_FILE_SOURCE)
// 全局正则复用（渲染是同步的，不会重入）；避免每个 text token 都重新编译这条大正则。
const FILE_REF_GLOBAL = new RegExp(FILE_REF_SOURCE, 'g')

/** 边界字符：命中位置左右不能是这些字符，否则会从更长的 token（URL / 单词）中间截断。 */
const BOUNDARY_RE = /[\w.@+\-/\u4e00-\u9fff]/

const TRAILING_LINE_RE = /[:：](\d+)(?:[:：](\d+))?$/

export interface FileRefMatch {
  /** 去掉 `:行号` 后缀的路径原文。 */
  path: string
  line?: number
  /** 命中原文（可能带 `:42` 行号后缀）。 */
  text: string
}

function isAbsolutePath(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\')
}

function stripLineSuffix(value: string): string {
  return value.replace(TRAILING_LINE_RE, '')
}

/** href：绝对路径加 `file://`（与既有 file:// 链接口径一致），相对路径保持原样，点击时再解析。 */
function fileRefHref(path: string): string {
  return isAbsolutePath(path) ? `file://${path}` : path
}

function toMatch(text: string): FileRefMatch {
  const suffix = TRAILING_LINE_RE.exec(text)
  const line = suffix ? Number(suffix[1]) : undefined
  return {
    path: stripLineSuffix(text),
    ...(line && line > 0 ? { line } : {}),
    text
  }
}

/**
 * 整段文本就是一条路径时返回匹配结果（用于 `code_inline`），否则 null。
 * 反引号是作者的显式意图，因此这里额外接受「裸文件名 + 已知扩展名」（`package.json`）。
 */
export function matchFileRef(text: string): FileRefMatch | null {
  const value = text.trim()
  if (!value) return null
  return matchWhole(value, FILE_REF_PATTERN) ?? matchWhole(value, BARE_FILE_PATTERN)
}

function matchWhole(value: string, re: RegExp): FileRefMatch | null {
  re.lastIndex = 0
  const match = re.exec(value)
  if (!match || match.index !== 0 || match[0].length !== value.length) return null
  return toMatch(value)
}

export interface FileRefPart {
  type: 'text' | 'file'
  value: string
  ref?: FileRefMatch
}

/** 在一段纯文本里找出所有路径候选，返回按位置切分的片段。 */
export function findFileRefsInText(text: string): FileRefPart[] {
  const parts: FileRefPart[] = []
  if (!text) return parts
  const re = FILE_REF_GLOBAL
  re.lastIndex = 0
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    const start = match.index
    const end = start + match[0].length
    const before = start > 0 ? text[start - 1] : ''
    const after = end < text.length ? text[end] : ''
    if ((before && BOUNDARY_RE.test(before)) || (after && BOUNDARY_RE.test(after))) {
      // 从当前位置的下一字符重新开始，避免漏掉紧邻的合法路径。
      re.lastIndex = start + 1
      continue
    }
    if (start > cursor) parts.push({ type: 'text', value: text.slice(cursor, start) })
    parts.push({ type: 'file', value: match[0], ref: toMatch(match[0]) })
    cursor = end
  }
  if (cursor < text.length) parts.push({ type: 'text', value: text.slice(cursor) })
  re.lastIndex = 0
  return parts
}

type TokenCtor = typeof Token

function buildFileAnchor(Token: TokenCtor, ref: FileRefMatch, code: boolean): Token[] {
  const open = new Token('link_open', 'a', 1)
  open.attrSet('href', fileRefHref(ref.path))
  open.attrSet('class', 'md-file-ref')
  // data-path 保留原始（未编码）路径，点击时优先使用，避免 URL 编解码歧义。
  open.attrSet('data-path', ref.path)
  if (ref.line) open.attrSet('data-line', String(ref.line))
  open.attrSet('title', ref.line ? `${ref.path}:${ref.line}` : ref.path)

  const content = new Token(code ? 'code_inline' : 'text', '', 0)
  content.content = ref.text
  content.markup = code ? '`' : ''

  const close = new Token('link_close', 'a', -1)
  return [open, content, close]
}

function applyFileRefs(state: StateCore): void {
  const Token = state.Token
  for (const blockToken of state.tokens) {
    if (blockToken.type !== 'inline') continue
    const children = blockToken.children
    if (!children || !children.length) continue
    const out: Token[] = []
    let linkDepth = 0
    let changed = false
    for (const child of children) {
      if (child.type === 'link_open') {
        linkDepth += 1
        out.push(child)
        continue
      }
      if (child.type === 'link_close') {
        linkDepth = Math.max(0, linkDepth - 1)
        out.push(child)
        continue
      }
      // 已经在链接（含 linkify 识别出的 URL）里就不再嵌套。
      if (linkDepth > 0) {
        out.push(child)
        continue
      }
      if (child.type === 'code_inline') {
        const ref = matchFileRef(child.content)
        if (ref) {
          out.push(...buildFileAnchor(Token, ref, true))
          changed = true
          continue
        }
      }
      if (child.type === 'text' && child.content.includes('/')) {
        const parts = findFileRefsInText(child.content)
        if (parts.some((part) => part.type === 'file')) {
          for (const part of parts) {
            if (part.type === 'file' && part.ref) {
              out.push(...buildFileAnchor(Token, part.ref, false))
            } else if (part.value) {
              const text = new Token('text', '', 0)
              text.content = part.value
              out.push(text)
            }
          }
          changed = true
          continue
        }
      }
      out.push(child)
    }
    if (changed) blockToken.children = out
  }
}

// 必须排在 linkify 之后：URL 已经先被 linkify 收进 <a>，file_ref 靠 linkDepth 跳过它们，
// 否则 `https://example.com/a/b.md` 里的 `example.com/a/b.md` 会被误判成本地文件。
chatMarkdown.core.ruler.after('linkify', 'file_ref', applyFileRefs)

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
