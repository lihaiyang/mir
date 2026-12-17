/**
 * 锚点目录 ↔ 远程根目录的**双向路径映射纯函数**（主进程与渲染层共用，零依赖）。
 *
 * 设计蓝本 dsh-cloud-dev 的核心一招：本地只保留一个 DSH/编辑器必需的 cwd 锚点目录，
 * 任何落在锚点内的路径在真正发往远端前被改写成 `remoteRoot/<相对路径>`；反向同理。
 * 这里刻意不 import `node:path`（渲染层拿不到），自己实现分段归一化，
 * 这样单测可以直接跑、两端结果完全一致。
 *
 * 边界约定：
 *   - `p === anchor` → 映射到 `remoteRoot`（不是 `remoteRoot/.`）；
 *   - 相对路径以 `..` 开头（越界）→ **原样返回**，不映射、不抛错；
 *   - 段级比较而非字符串前缀比较：锚点 `/a/b` 不会命中 `/a/bc`；
 *   - Windows 反斜杠一律归一化成 `/` 后再比较，返回时按 anchor 原始分隔符风格拼回。
 */

interface ParsedPath {
  /** ''（相对路径）| '/' | '//'（UNC）| 'C:/'（盘符） */
  root: string
  segs: string[]
}

function parse(raw: string): ParsedPath {
  let s = raw.replace(/\\/g, '/')
  let root = ''
  const drive = /^([A-Za-z]:)(?:\/|$)/.exec(s)
  if (drive) {
    root = `${drive[1]}/`
    s = s.slice(drive[1].length)
  } else if (s.startsWith('//')) {
    root = '//'
    s = s.slice(2)
  } else if (s.startsWith('/')) {
    root = '/'
    s = s.slice(1)
  }
  const segs: string[] = []
  for (const seg of s.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (segs.length > 0 && segs[segs.length - 1] !== '..') segs.pop()
      else if (!root) segs.push('..')
      continue
    }
    segs.push(seg)
  }
  return { root, segs }
}

function render(parsed: ParsedPath, separator = '/'): string {
  const body = parsed.segs.join(separator)
  if (!parsed.root) return body || '.'
  if (parsed.root === '/') return '/' + body
  if (parsed.root === '//') return '//' + body
  // 盘符根：`C:/` + body
  return parsed.root.replace(/\/$/, separator) + body
}

/** 两个解析结果是否同根（Windows 盘符大小写不敏感，其余精确比较）。 */
function sameRoot(a: string, b: string): boolean {
  if (a === b) return true
  const driveLike = /^[A-Za-z]:\/$/
  if (driveLike.test(a) && driveLike.test(b)) return a.toLowerCase() === b.toLowerCase()
  return false
}

/** 把本地路径归一化（分隔符统一成 `/`，消掉 `.`/`..`/重复斜杠）。 */
export function normalizeLocalPath(p: string): string {
  return render(parse(p))
}

/** 把远程路径归一化（永远是 posix 风格）。 */
export function normalizeRemotePath(p: string): string {
  const parsed = parse(p)
  return render({ root: parsed.root, segs: parsed.segs }, '/')
}

/**
 * `p` 是否落在 `anchor` 之内（含 `anchor` 自身）。
 * 段级比较：`/a/bc` 不在 `/a/b` 之内。
 */
export function isInsideAnchor(anchorPath: string, p: string): boolean {
  if (typeof anchorPath !== 'string' || typeof p !== 'string') return false
  if (!anchorPath || !p) return false
  const anchor = parse(anchorPath)
  const target = parse(p)
  if (!sameRoot(anchor.root, target.root)) return false
  if (target.segs.length < anchor.segs.length) return false
  for (let i = 0; i < anchor.segs.length; i++) {
    if (target.segs[i] !== anchor.segs[i]) return false
  }
  return true
}

/**
 * 本地锚点路径 → 远程路径。
 *
 * 落在锚点内 → `remoteRoot/<相对路径>`（`p === anchor` 时正好是 `remoteRoot`）；
 * 否则（越界、绝对路径不相干、相对路径）**原样返回**。
 */
export function toRemotePath(anchorPath: string, remotePath: string, localPath: string): string {
  if (typeof anchorPath !== 'string' || typeof remotePath !== 'string' || typeof localPath !== 'string') {
    return localPath
  }
  if (!anchorPath || !remotePath) return localPath
  if (!isInsideAnchor(anchorPath, localPath)) return localPath
  const anchor = parse(anchorPath)
  const target = parse(localPath)
  const rel = target.segs.slice(anchor.segs.length)
  const root = parse(remotePath)
  const merged: ParsedPath = { root: root.root || '/', segs: [...root.segs, ...rel] }
  return render(merged, '/')
}

/**
 * 远程路径 → 本地锚点路径（反向映射）。
 *
 * 落在 `remotePath` 之内 → `<anchorPath>/<相对路径>`（正好等于 remoteRoot 时返回 anchorPath）；
 * 否则原样返回。
 */
export function toLocalPath(anchorPath: string, remotePath: string, remotePathArg: string): string {
  if (typeof anchorPath !== 'string' || typeof remotePath !== 'string' || typeof remotePathArg !== 'string') {
    return remotePathArg
  }
  if (!anchorPath || !remotePath) return remotePathArg
  const root = parse(remotePath)
  const target = parse(remotePathArg)
  if (!sameRoot(root.root, target.root)) return remotePathArg
  if (target.segs.length < root.segs.length) return remotePathArg
  for (let i = 0; i < root.segs.length; i++) {
    if (target.segs[i] !== root.segs[i]) return remotePathArg
  }
  const rel = target.segs.slice(root.segs.length)
  const anchor = parse(anchorPath)
  const separator = anchorPath.includes('\\') ? '\\' : '/'
  return render({ root: anchor.root, segs: [...anchor.segs, ...rel] }, separator)
}
