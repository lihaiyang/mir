/**
 * MIR 插件系统共享类型与常量（主进程 / 预加载 / 渲染进程 / MIR Harness 共用）。
 */

import type {
  IngressPriority,
  IngressReplyPolicy,
  MiraiIngressEvent,
  MiraiIngressInput,
  MiraiIngressResult
} from './ingress'

export type {
  IngressPriority,
  IngressReplyPolicy,
  MiraiIngressEvent,
  MiraiIngressInput,
  MiraiIngressResult
}

export interface PluginAssistantEmitEventInput {
  eventType: string
  title: string
  body?: string
  payload?: unknown
  priority?: IngressPriority
  replyPolicy?: IngressReplyPolicy
  silent?: boolean
  dedupeKey?: string
  threadId?: string
  sender?: string
  hopCount?: number
  timestamp?: number
  metadata?: Record<string, unknown>
}

export interface PluginAssistantNotifyOptions {
  title?: string
  eventType?: string
  priority?: IngressPriority
  replyPolicy?: IngressReplyPolicy
  silent?: boolean
  dedupeKey?: string
  threadId?: string
  sender?: string
  payload?: unknown
  metadata?: Record<string, unknown>
}

export interface PluginMcpServerDeclaration {
  command: string
  args?: string[]
  env?: Record<string, string>
  enabled?: boolean
}

export type PluginKind = 'plugin' | 'theme'

export interface PluginThemePreview {
  base: 'dark' | 'light'
  bgPrimary: string
  bgSecondary: string
  bgSunken: string
  border: string
  accent: string
  text: string
  syntax: [string, string, string]
}

export interface PluginThemeContribution {
  id: string
  name: string
  nameZh?: string
  description?: string
  descriptionZh?: string
  base: 'dark' | 'light'
  path: string
}

export interface LoadedPluginThemeMonaco {
  base: 'vs' | 'vs-dark' | 'hc-black'
  inherit: boolean
  rules: Array<{ token: string; foreground?: string; background?: string; fontStyle?: string }>
  colors: Record<string, string>
}

export interface LoadedPluginTheme {
  pluginId: string
  id: string
  name: string
  nameZh?: string
  description?: string
  descriptionZh?: string
  base: 'dark' | 'light'
  preview: PluginThemePreview
  cssVars: Record<string, string>
  monaco?: LoadedPluginThemeMonaco
}

export interface PluginManifest {
  id: string
  name: string
  version: string
  description?: string
  author?: string
  /**
   * 插件图标（可选，向后兼容）：
   * - `icons.ts` 里的图标名（如 `cloud`）或 emoji；
   * - 插件目录内图片的相对路径（由插件自己在 registerGlobal 时解析成 mir-plugin:// URL）。
   * 未填写时继续使用插件 `registerGlobal({ icon })` 传的字符串（emoji 或图标名）。
   */
  icon?: string
  kind?: PluginKind
  main?: string
  mainMain?: string
  engines?: { mir?: string }
  /**
   * 声明式主题贡献列表（每个条目指向插件目录内的主题 JSON 文件）。
   */
  themes?: PluginThemeContribution[]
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

export type PluginCapability = 'mcpServers' | 'skills' | 'rules' | 'globalPanel' | 'rightPanel' | 'tab' | 'mainProcess' | 'theme'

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
  /** 插件图标（可选，向后兼容）：icons.ts 图标名 / emoji / 插件目录内相对路径 */
  icon?: string
  homepage?: string
  kind?: PluginKind
  tags?: string[]
  capabilities?: PluginCapability[]
  engines?: { mir?: string }
  /** 主题预览色板（仅主题包条目） */
  themePreview?: PluginThemePreview
  /** 主题包注册后的主主题 ID（如 `dracula`），便于安装后直接一键启用 */
  themeId?: string
  /** 内置市场主题包标识（纯主进程内置，无需外网即可安装到 plugins 目录） */
  builtinThemeId?: string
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

export type PluginChangeAction = 'install' | 'uninstall' | 'enable' | 'disable' | 'switch-version' | 'reload'

export interface PluginChangedPayload {
  action: PluginChangeAction
  pluginId: string
  /** 仅 action === 'reload' 时给出：渲染层应重载该插件的渲染入口（reload）还是仅卸载（unload，主进程回滚失败降级时） */
  rendererAction?: 'reload' | 'unload'
  /** 仅 action === 'reload' 时给出：本次热重载主流程是否成功（false 表示已回滚或降级卸载） */
  ok?: boolean
}

/** 单插件热重载结果（`plugin:reload` IPC / `reloadPlugin()` 返回值，永不 throw） */
export interface PluginReloadResult {
  success: boolean
  pluginId: string
  version?: string
  /** 主进程入口是否成功重新激活（无 mainMain 入口的插件为 false） */
  reloadedMain?: boolean
  /** 是否触发了回滚（内存重激活或 .versions 快照恢复） */
  rolledBack?: boolean
  /** 回滚到的版本号 */
  rolledBackTo?: string
  /** 非致命告警（如 mainMain 含相对子模块导入、热重载次数过多） */
  warnings?: string[]
  error?: string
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
