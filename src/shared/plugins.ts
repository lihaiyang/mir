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
