import { existsSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import simpleGit, { SimpleGit } from 'simple-git'
import { getStore } from './store'
import type {
  GitBranchInfo,
  GitCommit,
  GitCommitFile,
  GitConflictChoice,
  GitGraphCommit,
  GitGraphQuery,
  GitRepoState,
  GitStashEntry,
  GitStatus
} from '@shared/git'

export type {
  GitBranchInfo,
  GitCommit,
  GitCommitFile,
  GitConflictChoice,
  GitGraphCommit,
  GitGraphQuery,
  GitRepoState,
  GitStashEntry,
  GitStatus
}

function isNotGitRepoError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /not a git repository/i.test(msg)
}

function resolveGitBinary(): string {
  try {
    const store = getStore()
    const settings = store.get('settings') as { gitExecutable?: unknown } | undefined
    const candidate = typeof settings?.gitExecutable === 'string' ? settings.gitExecutable.trim() : ''
    if (!candidate || candidate === 'git') return 'git'
    // Absolute or relative executable path: verify existence, fallback safely to 'git'
    if (candidate.includes('/') || candidate.includes('\\')) {
      return existsSync(candidate) ? candidate : 'git'
    }
    return candidate
  } catch {
    return 'git'
  }
}

function git(cwd: string): SimpleGit {
  const binary = resolveGitBinary()
  try {
    return simpleGit({ baseDir: cwd, binary })
  } catch {
    return simpleGit(cwd)
  }
}

function resolveGitDir(cwd: string): string | null {
  const dotGit = join(cwd, '.git')
  if (!existsSync(dotGit)) return null
  try {
    const raw = readFileSync(dotGit, 'utf8')
    const match = raw.match(/^gitdir:\s*(.+)$/m)
    if (match) {
      const target = match[1].trim()
      return target.startsWith('/') ? target : join(cwd, target)
    }
  } catch {
    // Directory .git (readFileSync throws EISDIR)
  }
  return dotGit
}

export function detectRepoState(cwd: string): GitRepoState {
  const gitDir = resolveGitDir(cwd)
  if (!gitDir) return 'normal'
  if (existsSync(join(gitDir, 'rebase-merge')) || existsSync(join(gitDir, 'rebase-apply'))) {
    return 'rebasing'
  }
  if (existsSync(join(gitDir, 'MERGE_HEAD'))) {
    return 'merging'
  }
  if (existsSync(join(gitDir, 'CHERRY_PICK_HEAD'))) {
    return 'cherry-picking'
  }
  return 'normal'
}

export function resolveConflictText(raw: string, choice: GitConflictChoice): string {
  // Match standard Git conflict markers:
  // <<<<<<< ...
  // (ours)
  // ======= (or ||||||| diff3 base followed by =======)
  // (theirs)
  // >>>>>>> ...
  const lines = raw.split(/\r?\n/)
  const out: string[] = []
  let mode: 'normal' | 'ours' | 'base' | 'theirs' = 'normal'
  let oursLines: string[] = []
  let theirsLines: string[] = []

  for (const line of lines) {
    if (mode === 'normal' && line.startsWith('<<<<<<<')) {
      mode = 'ours'
      oursLines = []
      theirsLines = []
      continue
    }
    if (mode === 'ours' && line.startsWith('|||||||')) {
      mode = 'base'
      continue
    }
    if ((mode === 'ours' || mode === 'base') && line.startsWith('=======')) {
      mode = 'theirs'
      continue
    }
    if (mode === 'theirs' && line.startsWith('>>>>>>>')) {
      if (choice === 'ours') {
        out.push(...oursLines)
      } else if (choice === 'theirs') {
        out.push(...theirsLines)
      } else {
        out.push(...oursLines, ...theirsLines)
      }
      mode = 'normal'
      continue
    }

    if (mode === 'normal') out.push(line)
    else if (mode === 'ours') oursLines.push(line)
    else if (mode === 'theirs') theirsLines.push(line)
  }

  // Fallback if markers were unclosed
  if (mode !== 'normal') {
    out.push(...oursLines, ...theirsLines)
  }
  return out.join('\n')
}

export async function runGitCommand(
  cwd: string,
  cmd: string,
  arg?: string
): Promise<unknown> {
  const g = git(cwd)
  switch (cmd) {
    case 'status': {
      if (!cwd || !existsSync(cwd)) return null
      try {
        const s = await g.status()
        return {
          branch: s.current || '',
          tracking: s.tracking,
          ahead: s.ahead,
          behind: s.behind,
          staged: s.staged,
          modified: s.modified,
          notAdded: s.not_added,
          deleted: s.deleted,
          renamed: s.renamed,
          conflicted: s.conflicted,
          files: s.files,
          repoState: detectRepoState(cwd)
        } satisfies GitStatus
      } catch (err) {
        if (isNotGitRepoError(err)) return null
        throw err
      }
    }
    case 'log': {
      if (!cwd || !existsSync(cwd)) return []
      try {
        const l = await g.log({ maxCount: 20 })
        return l.all
      } catch (err) {
        if (isNotGitRepoError(err) || /does not have any commits yet/i.test(String(err))) return []
        throw err
      }
    }
    case 'diff': {
      return arg ? g.diff([arg]) : g.diff()
    }
    case 'diffStaged': {
      return arg ? g.diff(['--cached', arg]) : g.diff(['--cached'])
    }
    case 'stage': {
      await g.add(arg!)
      return true
    }
    case 'stageAll': {
      await g.add('.')
      return true
    }
    case 'unstage': {
      try {
        await g.reset(['HEAD', '--', arg!])
      } catch {
        // Initial commit (unborn HEAD): fallback to rm --cached
        await g.raw(['rm', '--cached', '--', arg!])
      }
      return true
    }
    case 'unstageAll': {
      try {
        await g.reset(['HEAD'])
      } catch {
        await g.raw(['rm', '--cached', '-r', '.'])
      }
      return true
    }
    case 'commit': {
      await g.commit(arg!)
      return true
    }
    case 'commitAmend': {
      await g.commit(arg!, undefined, { '--amend': null })
      return true
    }
    case 'undoLastCommit': {
      await g.reset(['--soft', 'HEAD~1'])
      return true
    }
    case 'pull': {
      return await g.pull()
    }
    case 'pullRebase': {
      return await g.pull(undefined, undefined, { '--rebase': null })
    }
    case 'push': {
      return await g.push()
    }
    case 'pushSetUpstream': {
      const branch = arg || (await g.revparse(['--abbrev-ref', 'HEAD'])).trim()
      return await g.push(['-u', 'origin', branch])
    }
    case 'fetch': {
      await g.fetch(['--prune'])
      return true
    }
    case 'branches': {
      const b = await g.branch()
      return { current: b.current, all: b.all } satisfies GitBranchInfo
    }
    case 'checkout': {
      const branch = arg!
      const branches = await g.branch()
      if (branches.all.includes(branch)) {
        await g.checkout(branch)
      } else if (branches.all.includes(`remotes/origin/${branch}`)) {
        await g.checkout(['-b', branch, `origin/${branch}`])
      } else {
        await g.checkout(branch)
      }
      return true
    }
    case 'createBranch': {
      await g.checkoutLocalBranch(arg!)
      return true
    }
    case 'stashPush': {
      await g.stash(['push', '-m', arg!])
      return true
    }
    case 'stashPop': {
      await g.stash(['pop'])
      return true
    }
    case 'checkoutDiscard': {
      await g.checkout(['--', '.'])
      return true
    }
    case 'showFile': {
      const [ref, ...pathParts] = arg!.split(':')
      const filePath = pathParts.join(':')
      const refPath = `${ref}:${filePath}`
      try {
        return await g.show([refPath])
      } catch {
        return ''
      }
    }
    default:
      throw new Error(`Unknown git command: ${cmd}`)
  }
}

export async function gitUnstageAll(cwd: string): Promise<boolean> {
  return (await runGitCommand(cwd, 'unstageAll')) as boolean
}

export async function gitDiscardFiles(cwd: string, paths: string[]): Promise<boolean> {
  if (!paths.length) return true
  const g = git(cwd)
  const status = await g.status()
  const untrackedSet = new Set(status.not_added)
  const tracked: string[] = []
  const untracked: string[] = []
  for (const p of paths) {
    if (untrackedSet.has(p)) untracked.push(p)
    else tracked.push(p)
  }
  if (tracked.length > 0) {
    await g.checkout(['--', ...tracked])
  }
  if (untracked.length > 0) {
    await g.clean('f', ['-d', '--', ...untracked])
  }
  return true
}

export async function gitResolveConflict(
  cwd: string,
  filePath: string,
  choice: GitConflictChoice | { content: string }
): Promise<boolean> {
  const fullPath = join(cwd, filePath)
  const g = git(cwd)
  if (typeof choice === 'object' && 'content' in choice) {
    writeFileSync(fullPath, choice.content, 'utf8')
  } else {
    const raw = readFileSync(fullPath, 'utf8')
    const resolved = resolveConflictText(raw, choice)
    writeFileSync(fullPath, resolved, 'utf8')
  }
  await g.add(filePath)
  return true
}

export async function gitCommitAmend(cwd: string, message: string): Promise<boolean> {
  return (await runGitCommand(cwd, 'commitAmend', message)) as boolean
}

export async function gitUndoLastCommit(cwd: string): Promise<boolean> {
  return (await runGitCommand(cwd, 'undoLastCommit')) as boolean
}

export async function gitPullRebase(cwd: string): Promise<unknown> {
  return runGitCommand(cwd, 'pullRebase')
}

export async function gitPushSetUpstream(cwd: string, branch?: string): Promise<unknown> {
  return runGitCommand(cwd, 'pushSetUpstream', branch)
}

export async function gitDeleteBranch(cwd: string, name: string, force = false): Promise<boolean> {
  const g = git(cwd)
  await g.deleteLocalBranch(name, force)
  return true
}

export async function gitRenameBranch(cwd: string, oldName: string, newName: string): Promise<boolean> {
  const g = git(cwd)
  await g.raw(['branch', '-m', oldName, newName])
  return true
}

export async function gitMergeBranch(cwd: string, name: string): Promise<unknown> {
  const g = git(cwd)
  return g.merge([name])
}

export async function gitMergeAbort(cwd: string): Promise<boolean> {
  const g = git(cwd)
  await g.merge(['--abort'])
  return true
}

export async function gitRebaseContinue(cwd: string): Promise<unknown> {
  const g = git(cwd)
  return g.raw(['-c', 'core.editor=true', 'rebase', '--continue'])
}

export async function gitRebaseAbort(cwd: string): Promise<boolean> {
  const g = git(cwd)
  await g.rebase(['--abort'])
  return true
}

export async function gitCherryPick(cwd: string, hash: string): Promise<unknown> {
  const g = git(cwd)
  return g.raw(['cherry-pick', hash])
}

export async function gitRevertCommit(cwd: string, hash: string): Promise<unknown> {
  const g = git(cwd)
  return g.raw(['revert', '--no-edit', hash])
}

export async function gitCreateBranchAt(cwd: string, name: string, startPoint: string): Promise<boolean> {
  const g = git(cwd)
  await g.checkout(['-b', name, startPoint])
  return true
}

export async function gitStashList(cwd: string): Promise<GitStashEntry[]> {
  if (!cwd || !existsSync(cwd)) return []
  const g = git(cwd)
  try {
    const raw = await g.raw(['stash', 'list', '--format=%gd%x1f%ci%x1f%gs'])
    if (!raw.trim()) return []
    const entries: GitStashEntry[] = []
    for (const line of raw.trim().split('\n')) {
      const [ref = '', date = '', subject = ''] = line.split('\x1f')
      const idxMatch = ref.match(/stash@\{(\d+)\}/)
      const index = idxMatch ? Number(idxMatch[1]) : entries.length
      // Typical subject: "WIP on main: abc1234 msg" or "On main: custom message"
      const branchMatch = subject.match(/^(?:WIP on|On)\s+([^:]+):\s*(.*)$/)
      const branch = branchMatch ? branchMatch[1].trim() : ''
      const message = branchMatch ? branchMatch[2].trim() : subject.trim()
      entries.push({ index, ref, branch, message, date })
    }
    return entries
  } catch (err) {
    if (isNotGitRepoError(err)) return []
    return []
  }
}

export async function gitStashSave(cwd: string, message: string, includeUntracked = true): Promise<boolean> {
  const g = git(cwd)
  const args = ['push']
  if (includeUntracked) args.push('-u')
  if (message.trim()) {
    args.push('-m', message.trim())
  }
  await g.stash(args)
  return true
}

export async function gitStashApply(cwd: string, index: number): Promise<boolean> {
  const g = git(cwd)
  await g.stash(['apply', `stash@{${index}}`])
  return true
}

export async function gitStashPopIndex(cwd: string, index: number): Promise<boolean> {
  const g = git(cwd)
  await g.stash(['pop', `stash@{${index}}`])
  return true
}

export async function gitStashDrop(cwd: string, index: number): Promise<boolean> {
  const g = git(cwd)
  await g.stash(['drop', `stash@{${index}}`])
  return true
}

export async function gitLogGraph(cwd: string, query: GitGraphQuery = {}): Promise<GitGraphCommit[]> {
  if (!cwd || !existsSync(cwd)) return []
  const g = git(cwd)
  const limit = Math.max(1, Math.min(500, query.limit ?? 80))
  const skip = Math.max(0, query.skip ?? 0)
  // Record separator 0x1e, unit separator 0x1f
  const format = '%H%x1f%P%x1f%D%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%b%x1e'
  const args = [
    'log',
    `--max-count=${limit}`,
    `--skip=${skip}`,
    '--topo-order',
    `--format=${format}`
  ]
  if (query.branch && query.branch.trim()) {
    args.push(query.branch.trim())
  } else {
    args.push('--all')
  }
  if (query.search && query.search.trim()) {
    args.push(`--grep=${query.search.trim()}`, '-i')
  }

  try {
    const raw = await g.raw(args)
    if (!raw.trim()) return []
    const records = raw.split('\x1e').map((r) => r.trim()).filter(Boolean)
    const commits: GitGraphCommit[] = []
    for (const rec of records) {
      const [hash = '', parentsStr = '', refsStr = '', author = '', email = '', date = '', message = '', body = ''] =
        rec.split('\x1f')
      if (!hash) continue
      const parents = parentsStr.trim() ? parentsStr.trim().split(/\s+/) : []
      const refs = refsStr
        .split(',')
        .map((r) => r.trim())
        .filter(Boolean)
      commits.push({
        hash,
        parents,
        refs,
        author,
        email,
        date,
        message,
        body: body.trim()
      })
    }
    return commits
  } catch (err) {
    if (isNotGitRepoError(err) || /does not have any commits yet|unknown revision/i.test(String(err))) {
      return []
    }
    throw err
  }
}

export async function gitCommitFiles(cwd: string, hash: string): Promise<GitCommitFile[]> {
  if (!cwd || !existsSync(cwd) || !hash) return []
  const g = git(cwd)
  try {
    // Use --root so root commits also show added files
    const [statusRaw, numstatRaw] = await Promise.all([
      g.raw(['diff-tree', '--no-commit-id', '--name-status', '-r', '-M', '--root', hash]),
      g.raw(['diff-tree', '--no-commit-id', '--numstat', '-r', '-M', '--root', hash])
    ])

    const statMap = new Map<string, { additions: number; deletions: number; binary: boolean }>()
    for (const line of numstatRaw.split('\n').filter(Boolean)) {
      const parts = line.split('\t')
      if (parts.length < 3) continue
      const [addStr, delStr, ...pathParts] = parts
      const filePath = pathParts[pathParts.length - 1]
      const binary = addStr === '-' || delStr === '-'
      statMap.set(filePath, {
        additions: binary ? 0 : Number(addStr) || 0,
        deletions: binary ? 0 : Number(delStr) || 0,
        binary
      })
    }

    const files: GitCommitFile[] = []
    for (const line of statusRaw.split('\n').filter(Boolean)) {
      const parts = line.split('\t')
      if (parts.length < 2) continue
      const code = parts[0][0] as GitCommitFile['status']
      const isRenameOrCopy = code === 'R' || code === 'C'
      const oldPath = isRenameOrCopy ? parts[1] : undefined
      const filePath = isRenameOrCopy ? parts[2] || parts[1] : parts[1]
      const stats = statMap.get(filePath) || { additions: 0, deletions: 0, binary: false }
      files.push({
        path: filePath,
        oldPath,
        status: (['A', 'M', 'D', 'R', 'C', 'T', 'U'].includes(code) ? code : 'M') as GitCommitFile['status'],
        additions: stats.additions,
        deletions: stats.deletions,
        binary: stats.binary
      })
    }
    return files
  } catch (err) {
    if (isNotGitRepoError(err)) return []
    throw err
  }
}
