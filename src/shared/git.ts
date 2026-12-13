export type GitRepoState = 'normal' | 'merging' | 'rebasing' | 'cherry-picking'

export interface GitStatus {
  branch: string
  tracking: string | null
  ahead: number
  behind: number
  staged: string[]
  modified: string[]
  notAdded: string[]
  deleted: string[]
  renamed: { from: string; to: string }[]
  conflicted: string[]
  files: { path: string; index: string; working_dir: string }[]
  repoState: GitRepoState
}

export interface GitCommit {
  hash: string
  date: string
  message: string
  refs: string
  body: string
  author_name: string
  author_email: string
}

export interface GitBranchInfo {
  current: string
  all: string[]
}

export interface GitStashEntry {
  index: number
  ref: string
  branch: string
  message: string
  date: string
}

export interface GitGraphCommit {
  hash: string
  parents: string[]
  refs: string[]
  author: string
  email: string
  date: string
  message: string
  body: string
}

export interface GitGraphQuery {
  limit?: number
  skip?: number
  branch?: string
  search?: string
}

export interface GitCommitFile {
  path: string
  oldPath?: string
  status: 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U'
  additions: number
  deletions: number
  binary?: boolean
}

export type GitConflictChoice = 'ours' | 'theirs' | 'both'
