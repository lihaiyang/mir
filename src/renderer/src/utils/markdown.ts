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
 *
 * 存在性不由本文件负责（这里保持纯函数无 IO，首屏一次挂 50+ 块消息也不做数百次 `fs:exists`）：
 * 「文件是否存在」由 `markdownLink.ts` 的 hover 预检（置灰 `md-file-ref--missing`）+
 * `openTarget.ts` 的严格解析（`resolveFileCandidates` 未命中 → 只提示「文件不存在」，不打开任何文件）负责。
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
  'mts',
  'cts',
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
  'docx',
  'env'
]
  // 长的放前面：正则 alternation 是「左侧优先」，`ts` 排在 `tsx` 前会让 bar.tsx 只匹配到
  // `bar.ts`，随后被边界检查（后面跟着 x）整体拒绝，导致 tsx/jsx/jsonc/markdown 永远识别不到。
  .sort((a, b) => b.length - a.length)
  .join('|')

/**
 * 路径分段允许的字符。
 *
 * 散文（非反引号）与反引号内的首段口径不同：
 * - 散文里一条路径的 **首段整段** 必须是 ASCII，避免中文正文把相邻汉字吞进路径：
 *   - 只限首字符是不够的：`看src/a.ts里的foo和src/b.ts里的bar` 里 `foo和src/b.ts`
 *     整段都在段字符集内，会把第二条路径吃成第一条的尾巴（实测 1480 条样本中 67 条 4.5%）；
 *   - `见src/main/ipc.ts` 曾经会变成 `见src/main/ipc.ts` 这种幽灵路径；
 * - 首段之后的段（以及反引号内的首段）允许 CJK，保住 `src/组件/按钮.vue`、
 *   `` `项目/src/组件/按钮.vue` `` 这类中文目录名。
 */
const CJK_RANGE = '\\u4e00-\\u9fff'
const SEGMENT_TAIL = `[\\w.@+\\-${CJK_RANGE}]`
/** 散文匹配的首字符：必须 ASCII 起头，CJK 不能开启一条路径。 */
const SEGMENT_HEAD = '[\\w.@+\\-]'
/** 散文首段：**整段** ASCII（`+` 而非 `[…]*`），否则汉字会把两条路径粘成一条。 */
const FIRST_SEGMENT = `${SEGMENT_HEAD}+`
const CONT_SEGMENT = `${SEGMENT_TAIL}+`

/**
 * 保守的文件路径正则：
 * - 必须含至少一个 `/`（`段/…/末段`）；
 * - 末段必须是 `name.<已知扩展名>`（大小写不敏感）或裸 `.env`；
 * - 可选 `:行号` / `:行:列`（中英文冒号都认）；
 * - 前缀支持 `file://`、盘符 `C:/`、`/`、`./`、`../`、`~/`，且**盘符不能丢**。
 * `a/b`、`TCP/IP`、`2024/01/02`、`read/write` 这类无扩展名片段不会命中。
 */
const FILE_EXT_GROUP = `(?:${FILE_EXTENSIONS})`
const LINE_COL = '(?:[:：](\\d+))?(?:[:：](\\d+))?'
/** 末段：`name.ext` 或裸 `.env`（用户常直接看 `src/.env`）。 */
const LAST_SEGMENT = `(?:${CONT_SEGMENT}\\.${FILE_EXT_GROUP}|\\.env)`
/** 前缀之后的路径主体：ASCII 起头的首段 + 若干段 + 带扩展名的末段。 */
const PATH_BODY = `${FIRST_SEGMENT}(?:\\/${CONT_SEGMENT})*\\/${LAST_SEGMENT}`

/**
 * 散文用正则。
 *
 * `(?<![\w.@+\-/])` 左锚点让引擎只在 token 起点尝试匹配：既不从更长的词/URL 中间截断，
 * 也把病态长单行（`a.b/` 重复几千次，曾经 O(n²) 548ms）压回线性。
 *
 * 三个分支（都要求 ASCII 首段）：
 * 1. 显式前缀：`file://`（2~3 个斜杠）/ 盘符 `C:/` / `./` `../` `~/`；
 * 2. 绝对路径 `/...`：额外禁止紧跟在 CJK 后面，否则 `项目/src/a.ts` 会被截成 `/src/a.ts`
 *    （幽灵绝对路径）；这种「CJK 目录名前缀」的写法请用反引号，反引号支持 CJK 首段；
 * 3. 裸相对路径：`src/main/ipc.ts`。
 */
const PROSE_FILE_REF_SOURCE =
  `(?<![\\w.@+\\-\\/])(?:` +
  `(?:(?:file:\\/{2,3})|(?:[A-Za-z]:[\\/])|(?:\\.{1,2}\\/)|(?:~\\/))${PATH_BODY}` +
  `|(?<![${CJK_RANGE}])\\/${PATH_BODY}` +
  `|${PATH_BODY}` +
  `)${LINE_COL}`

/** 反引号内：整段就是一条路径，首段允许 CJK（`` `项目/src/组件/按钮.vue` ``）。 */
const CODE_FILE_REF_SOURCE =
  `(?:` +
  `(?:(?:file:\\/{2,3})|(?:[A-Za-z]:[\\/])|(?:\\.{1,2}\\/)|(?:~\\/))?(?:\\/)?` +
  `${CONT_SEGMENT}(?:\\/${CONT_SEGMENT})*\\/${LAST_SEGMENT}` +
  `)${LINE_COL}`

/** 反引号内允许「裸文件名 + 已知扩展名」（`` `package.json` `` / `` `index.ts:12` ``），风险可控。 */
const BARE_FILE_SOURCE = `${CONT_SEGMENT}\\.${FILE_EXT_GROUP}${LINE_COL}`

// 扩展名匹配按大小写不敏感（`src/a.TSX` / `docs/SPEC.PDF` 也要能点，与 isPreviewableDocument 的
// lowercase 口径统一）。
// 反引号分支只做「整段匹配」，必须用 `^` 锚住：不带锚时 `exec` 会在每个字符位置重试，
// 一次失败尝试就可能扫完整串，16KB 病态串（`a.b/` 重复）实测 ~650ms，阻塞 renderer 主线程。
// 锚定后只会尝试一次，同一用例降到 ~0.3ms（见 selftest 的 D5 反引号护栏）。
const FILE_REF_PATTERN = new RegExp('^' + CODE_FILE_REF_SOURCE, 'i')
const BARE_FILE_PATTERN = new RegExp('^' + BARE_FILE_SOURCE, 'i')
// 全局正则复用（渲染是同步的，不会重入）；避免每个 text token 都重新编译这条大正则。
const FILE_REF_GLOBAL = new RegExp(PROSE_FILE_REF_SOURCE, 'gi')

/**
 * 边界字符：命中位置**右侧**不能是这些字符，否则会从更长的 token（URL / 单词）中间截断。
 * 不含 CJK：CJK 与已知扩展名不可能混淆，`src/main/ipc.ts这个文件` 应当照常成链。
 * 左侧边界已经由正则里的 lookbehind 保证。
 */
const BOUNDARY_RE = /[\w.@+\-/]/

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

/**
 * 取「候选文本里最早的合法路径结尾」。
 *
 * 为什么需要：中文正文里两条路径可能被连成一串——`src/main/ipc.ts和src/main/index.ts`
 * 里 `ipc.ts和src` 也是一段合法段字符（`.` 与 CJK 都在段字符集内），正则会贪心吞到末尾。
 * 这里从最早的 `.扩展名` 开始找，第一个后面不再紧跟路径字符（`\w . @ + - /`）的位置就是合法结尾；
 * 于是上面那句会被正确切成两条引用。
 */
const EXT_DOT_RE = new RegExp(`\\.(?:${FILE_EXTENSIONS})`, 'gi')
const LINE_SUFFIX_AT_RE = /^[:：](\d+)(?:[:：](\d+))?/

function firstValidPathEnd(value: string): number {
  const re = EXT_DOT_RE
  re.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = re.exec(value)) !== null) {
    let end = match.index + match[0].length
    const colon = LINE_SUFFIX_AT_RE.exec(value.slice(end))
    if (colon) end += colon[0].length
    const next = end < value.length ? value[end] : ''
    if (!next || !BOUNDARY_RE.test(next)) return end
    re.lastIndex = match.index + 1
  }
  return value.length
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
  // 传入的正则已带 `^` 锚（见 FILE_REF_PATTERN / BARE_FILE_PATTERN 的定义），
  // 这里仍保留 index/length 两侧校验，防止调用方传入未锚定的正则时静默变成「从中间匹配」。
  const match = re.exec(value)
  if (!match || match.index !== 0 || match[0].length !== value.length) return null
  // 整段匹配同样要拦住「两条路径被连成一串」：合法结尾必须就是整段长度。
  if (firstValidPathEnd(value) !== value.length) return null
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
    // 贪心匹配可能把「路径 + 相邻汉字 + 下一条路径」吞成一串，先截到最早的合法结尾。
    const cut = firstValidPathEnd(match[0])
    const value = cut < match[0].length ? match[0].slice(0, cut) : match[0]
    const end = start + value.length
    // 左侧边界由正则里的 lookbehind 保证，这里只需要防右侧（`src/a.tsxyz` 这类更长 token）。
    const after = end < text.length ? text[end] : ''
    if (after && BOUNDARY_RE.test(after)) {
      // 整条候选被右侧边界否掉后，直接跳到候选末尾（而不是 +1 逐字重试）。
      // 任何从候选内部起始的匹配都会以同一个扩展名结尾、被同一条右边界规则拒绝，
      // 因此「跳过整条候选」既不会漏识别，也把病态长单行从 O(n²) 压回线性。
      re.lastIndex = Math.max(end, start + 1)
      continue
    }
    if (start > cursor) parts.push({ type: 'text', value: text.slice(cursor, start) })
    parts.push({ type: 'file', value, ref: toMatch(value) })
    cursor = end
    // 截断后剩余的文本仍可能含下一条路径，从截断点继续扫描。
    re.lastIndex = end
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
