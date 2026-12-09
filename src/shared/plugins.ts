/**
 * MIR 插件系统共享类型与常量（主进程 / 预加载 / 渲染进程 / MIR Harness 共用）。
 */

export interface PluginMcpServerDeclaration {
  command: string
  args?: string[]
  env?: Record<string, string>
  enabled?: boolean
}

export interface PluginManifest {
  id: string
  name: string
  version: string
  description?: string
  author?: string
  main?: string
  mainMain?: string
  engines?: { mir?: string }
  /**
   * 声明式 MCP Server（支持 `${pluginDir}` 占位符，启用插件时自动注入全局 ACP MCP 配置与活跃会话）。
   */
  mcpServers?: Record<string, PluginMcpServerDeclaration>
  /**
   * 声明式 Skill 路径（相对于插件安装目录，可指向单个 SKILL.md 或包含多个 skill 子目录的目录）。
   */
  skills?: string[]
  /**
   * 声明式 Rule 文件路径（相对于插件安装目录，如 `rules/AGENTS.md`）。
   */
  rules?: string[]
}

export interface PluginAgentContributions {
  mcpServerCount: number
  skillPaths: string[]
  rulePaths: string[]
}

/* -------------------------------------------------------------------------- */
/* 插件市场（Plugin Market）共享类型                                            */
/* -------------------------------------------------------------------------- */

export type PluginCapability = 'mcpServers' | 'skills' | 'rules' | 'globalPanel' | 'rightPanel' | 'tab' | 'mainProcess'

export interface PluginMarketSource {
  id: string
  name: string
  /**
   * 市场源地址：
   * - `https://...` / `http://...`：远程 market.json 索引
   * - `git+https://...` 或 `.git` 结尾的 Git 仓库（自动从仓库内读取 `market.json` / `plugins.json`）
   * - 本地目录或本地 `market.json` 文件路径（支持 `~/` 展开）
   */
  url: string
  enabled: boolean
  builtin?: boolean
}

export interface PluginMarketEntry {
  id: string
  name: string
  version: string
  description?: string
  author?: string
  homepage?: string
  tags?: string[]
  capabilities?: PluginCapability[]
  engines?: { mir?: string }
  /** Git 安装源 */
  gitUrl?: string
  subPath?: string
  branch?: string
  /** 是否需要在安装时由用户填写内网/自定义 Git 地址（如内网专用插件） */
  intranetOnly?: boolean
  /** 本地目录安装源（支持 `~/`） */
  dirPath?: string
  /** 来自哪个市场源（后端填充） */
  sourceId?: string
  sourceName?: string
  /** 本地安装状态（后端对比已安装列表后填充） */
  installed?: boolean
  installedVersion?: string
  updateAvailable?: boolean
  enabled?: boolean
}

export interface PluginMarketSourceResult {
  sourceId: string
  sourceName: string
  sourceUrl: string
  ok: boolean
  error?: string
  count: number
}

export interface PluginMarketError {
  sourceId: string
  sourceName: string
  sourceUrl: string
  error: string
}

export interface PluginMarketListResult {
  entries: PluginMarketEntry[]
  sources: PluginMarketSourceResult[]
  errors?: PluginMarketError[]
  fetchedAt: number
}

export interface PluginInstallResult {
  success: boolean
  error?: string
  pluginId?: string
}

export interface PluginInstallSourceInfo {
  type: 'git' | 'dir'
  url?: string
  subPath?: string
  branch?: string
  dirPath?: string
  marketSourceId?: string
  marketUrl?: string
}

export interface PluginVersionEntry {
  versionKey: string
  pluginId: string
  version: string
  name?: string
  archivedAt: string
  reason?: string
  source?: PluginInstallSourceInfo
}
