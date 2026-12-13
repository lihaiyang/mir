export interface SearchOptions {
  rootPath: string
  query: string
  isRegex?: boolean
  caseSensitive?: boolean
  wholeWord?: boolean
  includeGlobs?: string[]
  excludeGlobs?: string[]
  /** 兼容旧字段：按扩展名过滤，如 ['.ts', '.vue'] */
  extensions?: string[]
  /** 兼容旧字段：排除目录名 */
  excludeDirs?: string[]
  /** 是否遵循 .gitignore / .ignore，默认 true */
  useIgnoreFiles?: boolean
  /** 最大返回结果数，默认 2000 */
  maxResults?: number
}

export interface SearchMatch {
  file: string
  line: number
  col: number
  length: number
  text: string
  beforeContext?: string[]
  afterContext?: string[]
}

export interface SearchCompleteInfo {
  id: string
  filesProcessed: number
  totalMatches: number
  truncated?: boolean
  engine?: 'rg' | 'node'
}

export interface SearchReplaceTarget {
  file: string
  line?: number
  col?: number
  length?: number
}

export interface SearchReplaceRequest {
  rootPath: string
  query: string
  replaceWith: string
  isRegex?: boolean
  caseSensitive?: boolean
  wholeWord?: boolean
  includeGlobs?: string[]
  excludeGlobs?: string[]
  extensions?: string[]
  excludeDirs?: string[]
  useIgnoreFiles?: boolean
  scope?: 'all' | 'file' | 'match'
  targets?: SearchReplaceTarget[]
}

export interface SearchReplaceError {
  file: string
  message: string
}

export interface SearchReplaceResult {
  replacedCount: number
  filesChanged: number
  errors: SearchReplaceError[]
}

export interface SearchFilesOptions {
  rootPath: string
  useIgnoreFiles?: boolean
  includeGlobs?: string[]
  excludeGlobs?: string[]
  maxFiles?: number
}

export interface SearchFilesResult {
  files: string[]
  truncated?: boolean
  engine?: 'rg' | 'node'
}
