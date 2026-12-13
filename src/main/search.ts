import * as fs from 'fs'
import * as path from 'path'
import { spawn, type ChildProcess } from 'child_process'
import Ignore from 'ignore'
import type { BrowserWindow } from 'electron'
import { resolveExecutable } from '@shared/commandPath'
import type {
  SearchOptions,
  SearchMatch,
  SearchReplaceRequest,
  SearchReplaceResult,
  SearchReplaceError,
  SearchFilesOptions,
  SearchFilesResult
} from '@shared/search'

export type {
  SearchOptions,
  SearchMatch,
  SearchReplaceRequest,
  SearchReplaceResult,
  SearchFilesOptions,
  SearchFilesResult
}

const MAX_FILE_SIZE = 5 * 1024 * 1024 // 5MB
const DEFAULT_MAX_RESULTS = 2000
const DEFAULT_MAX_FILES = 20000
const DEFAULT_EXCLUDE_DIRS = ['node_modules', '.git', 'dist', 'out', '.cache']

interface ActiveSearch {
  abort: boolean
  proc?: ChildProcess
}

const activeSearches = new Map<string, ActiveSearch>()

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function buildSearchRegExp(opts: {
  query: string
  isRegex?: boolean
  caseSensitive?: boolean
  wholeWord?: boolean
}): RegExp {
  let q = opts.isRegex ? opts.query : escapeRegex(opts.query)
  if (opts.wholeWord) q = `\\b${q}\\b`
  return new RegExp(q, opts.caseSensitive ? 'g' : 'gi')
}

/**
 * 将类似 `*.ts`、`src/**`、`!dist` 的 glob 列表转为规范的 glob 字符串数组。
 */
function normalizeGlobs(globs?: string[]): string[] {
  if (!Array.isArray(globs)) return []
  return globs
    .map((g) => g.trim())
    .filter(Boolean)
}

/**
 * 将简易 glob 模式转换为 RegExp（用于 Node 回退引擎匹配相对路径）。
 * 支持 `*`、`**`、`?`、以及 `{a,b}`。
 */
function globToRegex(glob: string): RegExp {
  const g = glob.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  let regexStr = ''
  let i = 0
  while (i < g.length) {
    const ch = g[i]
    if (ch === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') {
          regexStr += '(?:.*/)?'
          i += 3
          continue
        }
        regexStr += '.*'
        i += 2
        continue
      }
      regexStr += '[^/]*'
      i += 1
      continue
    }
    if (ch === '?') {
      regexStr += '[^/]'
      i += 1
      continue
    }
    if (ch === '{') {
      const end = g.indexOf('}', i)
      if (end !== -1) {
        const parts = g.slice(i + 1, end).split(',').map((p) => escapeRegex(p.trim()))
        regexStr += `(?:${parts.join('|')})`
        i = end + 1
        continue
      }
    }
    regexStr += escapeRegex(ch)
    i += 1
  }
  // 如果不含 `/`，允许匹配文件名或任意路径末尾
  if (!g.includes('/')) {
    return new RegExp(`(?:^|/)${regexStr}$`, 'i')
  }
  return new RegExp(`^${regexStr}(?:/.*)?$`, 'i')
}

function matchGlobList(relPosix: string, globs: string[]): boolean {
  for (const raw of globs) {
    const re = globToRegex(raw)
    if (re.test(relPosix)) return true
  }
  return false
}

function buildIgnoreMatcher(
  rootPath: string,
  useIgnoreFiles: boolean,
  excludeDirs: string[]
): ReturnType<typeof Ignore> {
  const ig = Ignore()
  if (useIgnoreFiles) {
    const gitignorePath = path.join(rootPath, '.gitignore')
    if (fs.existsSync(gitignorePath)) {
      try {
        ig.add(fs.readFileSync(gitignorePath, 'utf-8'))
      } catch {
        // ignore unreadable .gitignore
      }
    }
    const ignorePath = path.join(rootPath, '.ignore')
    if (fs.existsSync(ignorePath)) {
      try {
        ig.add(fs.readFileSync(ignorePath, 'utf-8'))
      } catch {
        // ignore unreadable .ignore
      }
    }
  }
  excludeDirs.forEach((d) => ig.add(d))
  return ig
}

function resolveRgBinary(): string | undefined {
  if (process.env.MIR_DISABLE_RG === '1') return undefined
  const resolved = resolveExecutable('rg')
  if (resolved) return resolved
  const commonPaths =
    process.platform === 'win32'
      ? []
      : ['/opt/homebrew/bin/rg', '/usr/local/bin/rg', '/usr/bin/rg']
  for (const p of commonPaths) {
    if (fs.existsSync(p)) return p
  }
  return undefined
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8192)
  for (let k = 0; k < sampleLen; k++) {
    if (buf[k] === 0) return true
  }
  return false
}

export function cancelSearch(id: string): void {
  const s = activeSearches.get(id)
  if (!s) return
  s.abort = true
  if (s.proc && !s.proc.killed) {
    try {
      s.proc.kill('SIGTERM')
    } catch {
      // ignore
    }
  }
}

function buildRgIncludeGlobs(opts: SearchOptions): string[] {
  const globs = normalizeGlobs(opts.includeGlobs)
  if (Array.isArray(opts.extensions) && opts.extensions.length > 0) {
    for (const ext of opts.extensions) {
      const normalized = ext.startsWith('.') ? ext : `.${ext}`
      globs.push(`*${normalized}`)
    }
  }
  return globs
}

function buildRgExcludeGlobs(opts: SearchOptions): string[] {
  const globs = normalizeGlobs(opts.excludeGlobs)
  const excludeDirs = opts.excludeDirs ?? DEFAULT_EXCLUDE_DIRS
  for (const d of excludeDirs) {
    if (!globs.includes(d) && !globs.includes(`${d}/**`)) {
      globs.push(`${d}/**`)
    }
  }
  return globs
}

/**
 * Node.js 回退内容搜索引擎（纯函数 / 可独立在无 Electron 环境自测）。
 */
export async function searchContentNode(
  opts: SearchOptions,
  callbacks: {
    shouldAbort?: () => boolean
    onMatches?: (matches: SearchMatch[]) => void
  } = {}
): Promise<{
  matches: SearchMatch[]
  filesProcessed: number
  totalMatches: number
  truncated: boolean
}> {
  const {
    rootPath,
    query,
    isRegex = false,
    caseSensitive = false,
    wholeWord = false,
    extensions = [],
    excludeDirs = DEFAULT_EXCLUDE_DIRS,
    useIgnoreFiles = true,
    maxResults = DEFAULT_MAX_RESULTS
  } = opts

  const pattern = buildSearchRegExp({ query, isRegex, caseSensitive, wholeWord })
  const includeGlobs = normalizeGlobs(opts.includeGlobs)
  const excludeGlobs = normalizeGlobs(opts.excludeGlobs)
  const ig = buildIgnoreMatcher(rootPath, useIgnoreFiles, excludeDirs)

  const allMatches: SearchMatch[] = []
  let totalMatches = 0
  let filesProcessed = 0
  let truncated = false

  async function walk(dir: string): Promise<void> {
    if (callbacks.shouldAbort?.() || totalMatches >= maxResults) {
      if (totalMatches >= maxResults) truncated = true
      return
    }
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (callbacks.shouldAbort?.()) return
      if (totalMatches >= maxResults) {
        truncated = true
        return
      }
      const fullPath = path.join(dir, entry.name)
      const rel = path.relative(rootPath, fullPath)
      const relPosix = rel.split(path.sep).join('/')
      if (!relPosix) continue
      if (ig.ignores(relPosix)) continue
      if (excludeGlobs.length > 0 && matchGlobList(relPosix, excludeGlobs)) continue

      if (entry.isDirectory()) {
        await walk(fullPath)
      } else if (entry.isFile()) {
        if (extensions.length > 0) {
          const ext = path.extname(entry.name).toLowerCase()
          const normalizedExts = extensions.map((e) => (e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`))
          if (!normalizedExts.includes(ext)) continue
        }
        if (includeGlobs.length > 0 && !matchGlobList(relPosix, includeGlobs)) {
          continue
        }
        try {
          const stat = await fs.promises.stat(fullPath)
          if (stat.size > MAX_FILE_SIZE) continue

          const buf = await fs.promises.readFile(fullPath)
          if (isBinaryBuffer(buf)) continue

          const content = buf.toString('utf-8')
          const lines = content.split(/\r?\n/)
          const fileMatches: SearchMatch[] = []
          for (let i = 0; i < lines.length; i++) {
            if (totalMatches >= maxResults) {
              truncated = true
              break
            }
            pattern.lastIndex = 0
            let m: RegExpExecArray | null
            while ((m = pattern.exec(lines[i])) !== null) {
              if (totalMatches >= maxResults) {
                truncated = true
                break
              }
              const matchItem: SearchMatch = {
                file: relPosix,
                line: i + 1,
                col: m.index + 1,
                length: m[0].length,
                text: lines[i]
              }
              fileMatches.push(matchItem)
              allMatches.push(matchItem)
              totalMatches++
              if (!pattern.global) break
              if (m[0].length === 0) {
                if (pattern.lastIndex >= lines[i].length) break
                pattern.lastIndex++
              }
            }
          }
          if (fileMatches.length > 0) {
            callbacks.onMatches?.(fileMatches)
          }
          filesProcessed++
          if (filesProcessed % 20 === 0) {
            await new Promise((r) => setImmediate(r))
          }
        } catch {
          // skip unreadable files
        }
      }
    }
  }

  await walk(rootPath)
  return { matches: allMatches, filesProcessed, totalMatches, truncated }
}

function utf8ByteOffsetToCharIndex(str: string, byteOffset: number): number {
  if (byteOffset <= 0) return 0
  const buf = Buffer.from(str, 'utf8')
  const slice = buf.subarray(0, Math.min(byteOffset, buf.length))
  return slice.toString('utf8').length
}

/**
 * 使用 `rg --json` 进行内容搜索；若进程启动失败或返回异常（非 0/1），reject 以便上层回退到 Node 引擎。
 */
function searchContentRg(
  rgBin: string,
  opts: SearchOptions,
  searchState: ActiveSearch,
  win: BrowserWindow,
  onMatchesBatch: (matches: SearchMatch[]) => void
): Promise<{ filesProcessed: number; totalMatches: number; truncated: boolean }> {
  const {
    rootPath,
    query,
    isRegex = false,
    caseSensitive = false,
    wholeWord = false,
    useIgnoreFiles = true,
    maxResults = DEFAULT_MAX_RESULTS
  } = opts

  return new Promise((resolve, reject) => {
    const args: string[] = ['--json', '--line-number', '--column']
    if (!isRegex) args.push('--fixed-strings')
    if (caseSensitive) args.push('--case-sensitive')
    else args.push('--ignore-case')
    if (wholeWord) args.push('--word-regexp')
    if (!useIgnoreFiles) args.push('--no-ignore')

    for (const g of buildRgIncludeGlobs(opts)) {
      args.push('--glob', g)
    }
    for (const g of buildRgExcludeGlobs(opts)) {
      args.push('--glob', `!${g}`)
    }

    args.push('--', query, '.')

    const proc = spawn(rgBin, args, {
      cwd: rootPath,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    searchState.proc = proc

    let stdoutBuf = ''
    let stderrText = ''
    let totalMatches = 0
    let filesProcessed = 0
    let truncated = false
    let pendingBatch: SearchMatch[] = []
    let settled = false

    const flushBatch = () => {
      if (pendingBatch.length > 0 && !win.isDestroyed()) {
        onMatchesBatch(pendingBatch)
        pendingBatch = []
      }
    }

    const handleLine = (line: string) => {
      if (!line.trim() || searchState.abort) return
      let evt: {
        type?: string
        data?: {
          path?: { text?: string }
          lines?: { text?: string }
          line_number?: number
          submatches?: Array<{ match?: { text?: string }; start?: number; end?: number }>
          stats?: { searches?: number }
        }
      }
      try {
        evt = JSON.parse(line)
      } catch {
        return
      }
      if (evt.type === 'begin') {
        filesProcessed++
      } else if (evt.type === 'match' && evt.data) {
        const file = (evt.data.path?.text || '').replace(/^\.\//, '').replace(/\\/g, '/')
        const lineNum = evt.data.line_number ?? 1
        const rawLineText = (evt.data.lines?.text ?? '').replace(/\r?\n$/, '')
        const submatches = evt.data.submatches ?? []
        for (const sub of submatches) {
          if (totalMatches >= maxResults) {
            truncated = true
            searchState.abort = true
            if (!proc.killed) {
              try { proc.kill('SIGTERM') } catch { /* ignore */ }
            }
            break
          }
          const startByte = sub.start ?? 0
          const endByte = sub.end ?? startByte
          const colChar = utf8ByteOffsetToCharIndex(rawLineText, startByte) + 1
          const endChar = utf8ByteOffsetToCharIndex(rawLineText, endByte) + 1
          const length = Math.max(0, endChar - colChar)
          pendingBatch.push({
            file,
            line: lineNum,
            col: colChar,
            length,
            text: rawLineText
          })
          totalMatches++
        }
        if (pendingBatch.length >= 50) {
          flushBatch()
        }
      } else if (evt.type === 'summary' && evt.data?.stats?.searches) {
        filesProcessed = Math.max(filesProcessed, evt.data.stats.searches)
      }
    }

    proc.stdout.on('data', (chunk: Buffer) => {
      if (win.isDestroyed()) {
        searchState.abort = true
        try { proc.kill('SIGTERM') } catch { /* ignore */ }
        return
      }
      stdoutBuf += chunk.toString('utf8')
      let nlIdx: number
      while ((nlIdx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nlIdx)
        stdoutBuf = stdoutBuf.slice(nlIdx + 1)
        handleLine(line)
      }
    })

    proc.stderr.on('data', (chunk: Buffer) => {
      stderrText += chunk.toString('utf8')
    })

    proc.on('error', (err) => {
      if (settled) return
      settled = true
      reject(err)
    })

    proc.on('close', (code) => {
      if (settled) return
      settled = true
      if (stdoutBuf.trim()) {
        handleLine(stdoutBuf)
      }
      flushBatch()
      // rg exit code: 0 = matches found, 1 = no matches, 2 = error
      // Note: when killed due to abort/truncation, code may be null or non-zero.
      if (searchState.abort || truncated || code === 0 || code === 1) {
        resolve({ filesProcessed, totalMatches, truncated })
      } else {
        reject(new Error(stderrText.trim() || `rg exited with code ${code}`))
      }
    })
  })
}

export function startSearch(id: string, opts: SearchOptions, win: BrowserWindow): void {
  const { query } = opts
  if (!query || win.isDestroyed()) return

  const search: ActiveSearch = { abort: false }
  activeSearches.set(id, search)

  // 先校验正则合法性，确保非法正则立即反馈给前端
  try {
    buildSearchRegExp(opts)
  } catch {
    win.webContents.send('search:error', { id, message: 'Invalid regex pattern' })
    activeSearches.delete(id)
    return
  }

  const run = async () => {
    const rgBin = resolveRgBinary()
    if (rgBin) {
      try {
        const res = await searchContentRg(rgBin, opts, search, win, (matches) => {
          if (!win.isDestroyed()) {
            win.webContents.send('search:results', { id, matches })
          }
        })
        if (!win.isDestroyed()) {
          win.webContents.send('search:complete', {
            id,
            filesProcessed: res.filesProcessed,
            totalMatches: res.totalMatches,
            truncated: res.truncated,
            engine: 'rg'
          })
        }
        return
      } catch {
        // 如果用户在 rg 阶段主动取消，则不再回退
        if (search.abort || win.isDestroyed()) return
        // 平滑回退到 Node.js 遍历实现
      }
    }

    const res = await searchContentNode(opts, {
      shouldAbort: () => {
        if (win.isDestroyed()) search.abort = true
        return search.abort
      },
      onMatches: (matches) => {
        if (!win.isDestroyed()) {
          win.webContents.send('search:results', { id, matches })
        }
      }
    })
    if (!win.isDestroyed()) {
      win.webContents.send('search:complete', {
        id,
        filesProcessed: res.filesProcessed,
        totalMatches: res.totalMatches,
        truncated: res.truncated,
        engine: 'node'
      })
    }
  }

  run()
    .catch((err) => {
      if (!win.isDestroyed()) {
        win.webContents.send('search:error', { id, message: String(err) })
      }
    })
    .finally(() => {
      activeSearches.delete(id)
    })
}

/**
 * 主进程执行查找替换：支持单条（match）、单文件（file）、全部（all）。
 */
export async function replaceInFiles(req: SearchReplaceRequest): Promise<SearchReplaceResult> {
  const {
    rootPath,
    query,
    replaceWith,
    isRegex = false,
    caseSensitive = false,
    wholeWord = false,
    scope = 'all',
    targets = []
  } = req

  if (!query) {
    return { replacedCount: 0, filesChanged: 0, errors: [] }
  }

  let pattern: RegExp
  try {
    pattern = buildSearchRegExp({ query, isRegex, caseSensitive, wholeWord })
  } catch (err) {
    return {
      replacedCount: 0,
      filesChanged: 0,
      errors: [{ file: '', message: err instanceof Error ? err.message : String(err) }]
    }
  }

  // 确定目标文件列表与按文件分组的精确位置过滤
  let fileList: string[] = []
  const targetsByFile = new Map<string, Array<{ line: number; col: number; length?: number }>>()

  if (scope === 'match') {
    for (const t of targets) {
      const rel = t.file.replace(/\\/g, '/')
      if (!targetsByFile.has(rel)) targetsByFile.set(rel, [])
      if (typeof t.line === 'number' && typeof t.col === 'number') {
        targetsByFile.get(rel)!.push({ line: t.line, col: t.col, length: t.length })
      }
    }
    fileList = Array.from(targetsByFile.keys())
  } else if (scope === 'file') {
    const set = new Set<string>()
    for (const t of targets) {
      if (t.file) set.add(t.file.replace(/\\/g, '/'))
    }
    fileList = Array.from(set)
  } else {
    // scope === 'all'
    if (targets.length > 0) {
      const set = new Set<string>()
      for (const t of targets) {
        if (t.file) set.add(t.file.replace(/\\/g, '/'))
      }
      fileList = Array.from(set)
    } else {
      const searchRes = await searchContentNode({
        rootPath,
        query,
        isRegex,
        caseSensitive,
        wholeWord,
        includeGlobs: req.includeGlobs,
        excludeGlobs: req.excludeGlobs,
        extensions: req.extensions,
        excludeDirs: req.excludeDirs,
        useIgnoreFiles: req.useIgnoreFiles,
        maxResults: 50000
      })
      const set = new Set<string>()
      for (const m of searchRes.matches) set.add(m.file)
      fileList = Array.from(set)
    }
  }

  let replacedCount = 0
  let filesChanged = 0
  const errors: SearchReplaceError[] = []

  for (const rel of fileList) {
    const absPath = path.isAbsolute(rel) ? rel : path.join(rootPath, rel)
    try {
      const content = await fs.promises.readFile(absPath, 'utf8')
      const eol = content.includes('\r\n') ? '\r\n' : '\n'
      const lines = content.split(/\r?\n/)
      let fileReplacements = 0

      if (scope === 'match') {
        const fileTargets = targetsByFile.get(rel) ?? []
        // 按行分组，同行的目标按列从后往前替换以免偏移变化
        const byLine = new Map<number, Array<{ col: number; length?: number }>>()
        for (const ft of fileTargets) {
          if (!byLine.has(ft.line)) byLine.set(ft.line, [])
          byLine.get(ft.line)!.push(ft)
        }
        for (const [lineNum, cols] of byLine.entries()) {
          const lineIdx = lineNum - 1
          if (lineIdx < 0 || lineIdx >= lines.length) continue
          let lineStr = lines[lineIdx]
          cols.sort((a, b) => b.col - a.col)
          for (const { col, length } of cols) {
            const startIdx = col - 1
            if (startIdx < 0 || startIdx > lineStr.length) continue
            const sub = lineStr.slice(startIdx)
            const singleRe = new RegExp(pattern.source, pattern.flags.replace('g', ''))
            const m = singleRe.exec(sub)
            if (m && m.index === 0) {
              const matchedLen = length !== undefined ? length : m[0].length
              const replacementText = isRegex ? m[0].replace(singleRe, replaceWith) : replaceWith
              lineStr = lineStr.slice(0, startIdx) + replacementText + lineStr.slice(startIdx + matchedLen)
              fileReplacements++
            }
          }
          lines[lineIdx] = lineStr
        }
      } else {
        for (let i = 0; i < lines.length; i++) {
          pattern.lastIndex = 0
          let lineHasMatch = false
          const nextLine = lines[i].replace(pattern, (...args) => {
            lineHasMatch = true
            fileReplacements++
            if (isRegex) {
              // 保留正则捕获组替换语义（如 $1）
              const singleRe = new RegExp(pattern.source, pattern.flags.replace('g', ''))
              return String(args[0]).replace(singleRe, replaceWith)
            }
            return replaceWith
          })
          if (lineHasMatch) {
            lines[i] = nextLine
          }
        }
      }

      if (fileReplacements > 0) {
        await fs.promises.writeFile(absPath, lines.join(eol), 'utf8')
        replacedCount += fileReplacements
        filesChanged++
      }
    } catch (err) {
      errors.push({
        file: rel,
        message: err instanceof Error ? err.message : String(err)
      })
    }
  }

  return { replacedCount, filesChanged, errors }
}

/**
 * Node.js 回退文件名枚举（供 `search:files` 使用）。
 */
export async function searchFilesNode(opts: SearchFilesOptions): Promise<SearchFilesResult> {
  const {
    rootPath,
    useIgnoreFiles = true,
    includeGlobs: rawInclude,
    excludeGlobs: rawExclude,
    maxFiles = DEFAULT_MAX_FILES
  } = opts

  const includeGlobs = normalizeGlobs(rawInclude)
  const excludeGlobs = normalizeGlobs(rawExclude)
  const ig = buildIgnoreMatcher(rootPath, useIgnoreFiles, DEFAULT_EXCLUDE_DIRS)

  const files: string[] = []
  let truncated = false

  async function walk(dir: string): Promise<void> {
    if (files.length >= maxFiles) {
      truncated = true
      return
    }
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (files.length >= maxFiles) {
        truncated = true
        return
      }
      if (entry.name === '.git' || entry.name === '.DS_Store') continue
      const fullPath = path.join(dir, entry.name)
      const rel = path.relative(rootPath, fullPath)
      const relPosix = rel.split(path.sep).join('/')
      if (!relPosix) continue
      if (ig.ignores(relPosix)) continue
      if (excludeGlobs.length > 0 && matchGlobList(relPosix, excludeGlobs)) continue

      if (entry.isDirectory()) {
        await walk(fullPath)
      } else if (entry.isFile()) {
        if (includeGlobs.length > 0 && !matchGlobList(relPosix, includeGlobs)) continue
        files.push(relPosix)
      }
    }
  }

  await walk(rootPath)
  return { files, truncated, engine: 'node' }
}

/**
 * 列出项目下的所有文件路径（优先 `rg --files`，回退 Node.js `walk` + `ignore`）。
 */
export async function listProjectFiles(opts: SearchFilesOptions): Promise<SearchFilesResult> {
  const {
    rootPath,
    useIgnoreFiles = true,
    includeGlobs: rawInclude,
    excludeGlobs: rawExclude,
    maxFiles = DEFAULT_MAX_FILES
  } = opts

  const rgBin = resolveRgBinary()
  if (rgBin) {
    try {
      const files = await new Promise<string[]>((resolve, reject) => {
        const args = ['--files']
        if (!useIgnoreFiles) args.push('--no-ignore')
        for (const g of normalizeGlobs(rawInclude)) args.push('--glob', g)
        for (const g of normalizeGlobs(rawExclude)) args.push('--glob', `!${g}`)
        for (const d of DEFAULT_EXCLUDE_DIRS) {
          args.push('--glob', `!${d}/**`)
        }

        const proc = spawn(rgBin, args, {
          cwd: rootPath,
          stdio: ['ignore', 'pipe', 'pipe']
        })
        let stdoutBuf = ''
        let stderrText = ''
        const collected: string[] = []
        let settled = false

        proc.stdout.on('data', (chunk: Buffer) => {
          stdoutBuf += chunk.toString('utf8')
          let idx: number
          while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
            const line = stdoutBuf.slice(0, idx).trim()
            stdoutBuf = stdoutBuf.slice(idx + 1)
            if (line) {
              collected.push(line.replace(/^\.\//, '').replace(/\\/g, '/'))
              if (collected.length >= maxFiles) {
                try { proc.kill('SIGTERM') } catch { /* ignore */ }
                break
              }
            }
          }
        })
        proc.stderr.on('data', (c: Buffer) => {
          stderrText += c.toString('utf8')
        })
        proc.on('error', (err) => {
          if (settled) return
          settled = true
          reject(err)
        })
        proc.on('close', (code) => {
          if (settled) return
          settled = true
          if (stdoutBuf.trim() && collected.length < maxFiles) {
            collected.push(stdoutBuf.trim().replace(/^\.\//, '').replace(/\\/g, '/'))
          }
          if (collected.length >= maxFiles || code === 0 || code === 1) {
            resolve(collected)
          } else {
            reject(new Error(stderrText.trim() || `rg --files exited with code ${code}`))
          }
        })
      })
      return {
        files: files.slice(0, maxFiles),
        truncated: files.length >= maxFiles,
        engine: 'rg'
      }
    } catch {
      // fallback to node
    }
  }

  return searchFilesNode(opts)
}
