import { execFile } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { WORKTREE_NAME_PREFIX, WORKTREE_PARENT_DIR } from '../../shared/resources'

const execFileAsync = promisify(execFile)

/**
 * worktree 根目录。
 *
 * 这里的两个值必须与存储清单（`shared/resources.ts` 的 `buildStorageSpecs`）完全一致，
 * 否则「进程与存储」里的 worktree 条目就会永远统计不到（曾用 `os.tmpdir()` 做前缀聚合，
 * 而 macOS 的 `os.tmpdir()` 是 `/var/folders/.../T`，与 worktree 实际落盘的 `/tmp` 不同）。
 * 现统一从 `shared/resources.ts` 取，单一真相来源。
 */
const WORKTREE_ROOT = `${WORKTREE_PARENT_DIR}/${WORKTREE_NAME_PREFIX}`
const WORKTREE_DIR_PREFIX = WORKTREE_NAME_PREFIX
const SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

export interface ManagedWorktreeInfo {
  path: string
  branch: string
  head: string
  bare?: boolean
  detached?: boolean
}

async function gitExec(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', args, {
    cwd,
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024
  })
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  if (!cleaned || !SLUG_RE.test(cleaned)) {
    throw new Error(`非法的 worktree slug：${raw}`)
  }
  return cleaned
}

function worktreePathFor(repoPath: string, slug: string): string {
  const repoName = basename(resolve(repoPath)).replace(/[^a-zA-Z0-9._-]+/g, '-') || 'repo'
  return join(WORKTREE_PARENT_DIR, `${WORKTREE_DIR_PREFIX}-${repoName}-${slug}`)
}

export async function listManagedWorktrees(repoPath: string): Promise<ManagedWorktreeInfo[]> {
  if (!repoPath || !existsSync(repoPath)) {
    throw new Error(`仓库目录不存在：${repoPath}`)
  }
  const { stdout } = await gitExec(repoPath, ['worktree', 'list', '--porcelain'])
  const blocks = stdout.trim().split(/\n\n+/).filter(Boolean)
  const result: ManagedWorktreeInfo[] = []
  for (const block of blocks) {
    let path = ''
    let branch = ''
    let head = ''
    let bare = false
    let detached = false
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) path = line.slice(9).trim()
      else if (line.startsWith('HEAD ')) head = line.slice(5).trim()
      else if (line.startsWith('branch ')) branch = line.slice(7).trim().replace(/^refs\/heads\//, '')
      else if (line === 'bare') bare = true
      else if (line === 'detached') detached = true
    }
    if (path) {
      result.push({ path, branch, head, ...(bare ? { bare } : {}), ...(detached ? { detached } : {}) })
    }
  }
  return result
}

export async function createManagedWorktree(params: {
  repoPath: string
  slug: string
  baseBranch?: string
  symlinkNodeModules?: boolean
}): Promise<{
  ok: boolean
  worktreePath: string
  branch: string
  repoPath: string
  nodeModulesLinked: boolean
}> {
  const repoPath = resolve(params.repoPath)
  if (!existsSync(repoPath)) {
    throw new Error(`仓库目录不存在：${repoPath}`)
  }
  const slug = sanitizeSlug(params.slug)
  const branch = `feat/${slug}`
  const wtPath = worktreePathFor(repoPath, slug)
  const baseRef = params.baseBranch?.trim() || 'HEAD'

  if (existsSync(wtPath)) {
    throw new Error(`目标 worktree 目录已存在：${wtPath}`)
  }

  // 检查分支是否已存在
  let branchExists = false
  try {
    await gitExec(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
    branchExists = true
  } catch {
    branchExists = false
  }

  mkdirSync(resolve(WORKTREE_ROOT, '..'), { recursive: true })
  if (branchExists) {
    await gitExec(repoPath, ['worktree', 'add', wtPath, branch])
  } else {
    await gitExec(repoPath, ['worktree', 'add', '-b', branch, wtPath, baseRef])
  }

  let nodeModulesLinked = false
  const linkEnabled = params.symlinkNodeModules !== false
  if (linkEnabled) {
    const srcNm = join(repoPath, 'node_modules')
    const dstNm = join(wtPath, 'node_modules')
    if (existsSync(srcNm) && !existsSync(dstNm)) {
      try {
        const st = lstatSync(srcNm)
        if (st.isDirectory() || st.isSymbolicLink()) {
          symlinkSync(srcNm, dstNm, process.platform === 'win32' ? 'junction' : 'dir')
          nodeModulesLinked = true
        }
      } catch {
        // 忽略软链失败，Worker 可按需自行处理
      }
    }
  }

  return {
    ok: true,
    worktreePath: wtPath,
    branch,
    repoPath,
    nodeModulesLinked
  }
}

export async function removeManagedWorktree(params: {
  repoPath: string
  worktreePath?: string
  slug?: string
  deleteBranch?: boolean
  force?: boolean
}): Promise<{
  ok: boolean
  removedPath: string
  branchDeleted?: string
}> {
  const repoPath = resolve(params.repoPath)
  if (!existsSync(repoPath)) {
    throw new Error(`仓库目录不存在：${repoPath}`)
  }
  const wtPath = params.worktreePath?.trim()
    ? resolve(params.worktreePath.trim())
    : params.slug?.trim()
      ? worktreePathFor(repoPath, sanitizeSlug(params.slug))
      : ''

  if (!wtPath) {
    throw new Error('请提供 worktreePath 或 slug')
  }
  if (wtPath === repoPath) {
    throw new Error('禁止移除主仓库目录本身')
  }

  const list = await listManagedWorktrees(repoPath)
  const matched = list.find((w) => resolve(w.path) === wtPath)

  // 若 worktree 内有软链 node_modules，先清理软链避免 git worktree remove 报错
  const nmPath = join(wtPath, 'node_modules')
  try {
    if (existsSync(nmPath) && lstatSync(nmPath).isSymbolicLink()) {
      rmSync(nmPath)
    }
  } catch {
    // ignore
  }

  const args = ['worktree', 'remove', ...(params.force ? ['--force'] : []), wtPath]
  await gitExec(repoPath, args)

  let branchDeleted: string | undefined
  if (params.deleteBranch !== false && matched?.branch && matched.branch.startsWith('feat/')) {
    try {
      await gitExec(repoPath, ['branch', params.force ? '-D' : '-d', matched.branch])
      branchDeleted = matched.branch
    } catch {
      // 未合并分支若未 force 保留，不中断流程
    }
  }

  return {
    ok: true,
    removedPath: wtPath,
    ...(branchDeleted ? { branchDeleted } : {})
  }
}
