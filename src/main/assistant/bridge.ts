/**
 * Mirai 主进程控制桥（MirControlBridge）：
 *
 * 为 Mirai 提供全量 IDE 操控能力：
 * - 应用元信息（版本号/运行环境/路径）、系统剪贴板、系统文件打开、设置读写
 * - 工作区/项目/标签页/分屏/编辑器上下文/可见终端/Git
 * - ACP Agent 调度、历史会话检索、挂起权限审批、长期记忆
 * - 内置浏览器/独立网页操控、窗口截图
 */
import { app, BrowserWindow, clipboard, ipcMain, shell } from 'electron'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import type { McpServer } from '@agentclientprotocol/sdk'
import { getBuiltinHarnessAgent } from '../../shared/acp'
import type { AcpEvent, AcpSessionRole } from '../../shared/acp'
import type { MemoryEntryApplyRequest } from '../../shared/memoryDoc'
import type { AssistantCommandRequest, AssistantCommandResult } from '../../shared/assistant'
import type {
  AssistantTaskKind,
  AssistantTaskStage,
  AssistantTaskUiAction,
  AssistantTaskUiActionOptions
} from '../../shared/assistantTasks'
import type { ScheduleCreateInput, ScheduleKind, ScheduleUpdateInput } from '../../shared/schedules'
import { parseNaturalSchedule } from '../../shared/scheduleNaturalLanguage'
import { getAcpConfig } from '../acp/config'
import { loadChatItems } from '../acp/chatStore'
import { inferSessionRole, listHistory } from '../acp/history'
import { getTranscriptIndexStatus, searchTranscriptSessions } from '../acp/transcriptIndex'
import { addAcpEventListener } from '../acp/events'
import { readHarnessConfig } from '../acp/harnessConfig'
import { classifyPermissionRisk, getPendingPermissions, respondPermission as settlePermission } from '../acp/handlers/permission'
import {
  cancelPrompt as cancelAcpPrompt,
  closeSession as closeAcpSession,
  createSession as createAcpSession,
  getAgentMonitorSnapshot,
  getAgents as getAcpAgents,
  getSessionDetail,
  getState as getAcpState,
  isSessionPrompting,
  queryHistory as queryAcpHistory,
  retrySessionNow,
  sendPrompt as sendAcpPrompt
} from '../acp/sessionManager'
import { runGitCommand } from '../git'
import {
  installPluginFromDir,
  installPluginFromGit,
  listPluginsForRenderer,
  listPluginVersions,
  setPluginEnabled,
  switchPluginVersion,
  uninstallPlugin
} from '../plugins'
import {
  getMarketSources,
  installFromMarket,
  listMarketPlugins,
  resetMarketSources,
  saveMarketSources
} from '../pluginMarket'
import type { PluginMarketSource } from '../../shared/plugins'
import {
  getRemoteState,
  sendRemoteMedia,
  startFeishuBot,
  startTelegramBot,
  startWebTunnel,
  startWechatClaw,
  stopFeishuBot,
  stopTelegramBot,
  stopWebTunnel,
  stopWechatClaw
} from '../remote/gateway'
import type { QqOutboundMediaType } from '../remote/qqBot'
import { buildAugmentedNodePath, getActiveOutRoot, getHotRuntimeInfo, getMirVersion, resolveActiveOutPath } from '../hotRuntime'
import {
  checkForUpdateNow,
  getUpdaterInfo,
  hasPendingUpdate,
  listReleasesFromAtom,
  openReleasesPage,
  restartApplication,
  setAutoUpdate
} from '../updater'
import {
  backupUserScripts,
  getUserScriptDetail,
  installUserScript,
  listUserScriptBackups,
  listUserScripts,
  refreshUserScriptCache,
  removeUserScript,
  restoreUserScriptBackup,
  saveUserScript,
  setUserScriptEnabled
} from '../userscripts'
import {
  compactAssistantMemory,
  ensureAssistantMemoryFile,
  forgetAssistantMemory,
  listMemoryArchives,
  MemoryOverflowError,
  readAssistantMemory,
  readMemoryArchive,
  rememberAssistantMemory,
  writeAssistantMemory,
  writeMemoryArchive
} from './memory'
import {
  compactProjectMemory,
  ensureProjectMemoryFile,
  forgetProjectMemory,
  readProjectMemory,
  rememberProjectMemory,
  writeProjectMemory
} from './projectMemory'
import { currentGlobalMemoryBudget, currentProjectMemoryBudget, memoryConfigSignature } from './memoryConfig'
import {
  applyMemoryEntryOp,
  deleteMemoryArchive,
  getMemoryLibraryIndex,
  readMemoryArchiveDoc,
  writeMemoryArchiveDoc
} from './memoryLibrary'
import {
  dispatchAssistantTask,
  ensureTaskCoordinator,
  getTaskRelatedIdForSession,
  getTasksSnapshot,
  initTaskCoordinator,
  listTasksForMcp,
  performUiTaskAction,
  restoreSystemBlockedTaskOnTurnStart,
  shutdownTaskCoordinator
} from './taskCoordinator'
import {
  clampReadAgentLimit,
  clampReadAgentMaxChars,
  sliceAgentConversationMessages,
  type ReadAgentPaginationOptions
} from './readAgentSpill'
import { stripCallerSessionId } from '../../agent/historyArgs'
import { TASK_KINDS, TASK_STAGES, TASK_STATUSES, TaskStoreError } from './taskStore'
import { createManagedWorktree, listManagedWorktrees, removeManagedWorktree } from './worktree'
import {
  createSchedule,
  deleteSchedule,
  getScheduleWebhookInfo,
  listSchedules,
  triggerSchedule,
  updateSchedule
} from './scheduler'
import { getMirArchitecture, listMirDocs, readMirDoc } from './selfDocs'
import {
  attachExistingTarget,
  captureTargetScreenshot,
  clearTargetNetwork,
  closeBrowserTarget,
  evalTargetJs,
  getTargetCookies,
  getTargetNetworkDetail,
  listBrowserTargets,
  navigateTargetTab,
  queryTargetNetwork,
  queryTargetWsFrames,
  readTargetPage,
  setTargetHeaders,
  shutdownBrowserInspector
} from './browserInspector'
import { parseTabNo, tabIdOfWebContents, tabNoOfWebContents, tabOriginOfWebContents, type TabTargetSpec } from './tabTargets'
import { decideWebTabDisposition, setWebTabReclaimer } from './webTabReclaim'

/**
 * 主会话（assistant-main）工具白名单 —— 默认拒绝（default-deny）。
 *
 * 为什么用白名单而不是黑名单：
 * 黑名单制下，任何人新增一个 `mir_*` 桥工具却忘记登记，主会话会**立刻默认获得**该能力——
 * 这是结构性回归风险，而不是一次性配置疏漏。白名单制把默认值反过来：新增工具忘记分类，
 * 只会让主会话「少一个能力」，绝不会「多泄漏一个能力」；必须显式登记才会放行。
 *
 * 只作用于 assistant-main；分支 / Worker 会话仍按 WORKER_DISALLOWED_TOOLS 过滤，能力完全不变。
 */
const MAIN_ALLOWED_TOOLS = new Set([
  // 只读自省 / 环境感知
  'mir_app_info',
  'mir_architecture',
  'mir_docs',
  'mir_settings_get',
  // IDE 只读感知与导航（仅切换视图，不写任何持久化数据）
  'mir_get_state',
  'mir_get_editor_context',
  'mir_open_file',
  'mir_open_diff',
  'mir_open_web',
  'mir_terminal_list',
  // ACP 只读查询 + Worker 编排（调研 / 设计 / 派发 / 验收）
  'mir_list_agents',
  'mir_acp_history',
  'mir_history_search',
  'mir_history_read',
  'mir_agent_monitor',
  'mir_read_agent',
  'mir_task',
  'mir_task_dispatch',
  // 长期记忆（主会话本职）
  'mir_remember',
  'mir_recall',
  'mir_forget',
  'mir_memory_archive',
  // 记忆压缩（再次抽象）：先备份被合并的原文到归档，再原子写回核心记忆
  'mir_memory_compact',
  // 低风险告知（无持久化、无外部暴露）
  'mir_notify',
  // 浏览器只读观察（不执行 JS、不抓凭据）
  'mir_browser_targets',
  'mir_browser_read'
])

/**
 * 「读 + 写」混合工具的 action 级白名单。
 *
 * 这类工具整体保留对主会话可见（否则主会话会丢掉编排必需能力），但只有列出的 action 可调用；
 * `/tools` 下发给主会话的 inputSchema 会同步收窄 enum，被禁用的 action 对模型**不可见**，
 * `/call` 侧再做一次服务端强校验，防止模型幻觉出未授权 action。
 */
const MAIN_ALLOWED_TOOL_ACTIONS = new Map<string, ReadonlySet<string>>([
  // 并行编排必需（系统提示词与 release 收口引导都显式要求主会话使用）：
  // create 只在 /tmp 下新增隔离 worktree + feat/* 分支（纯增量，目录已存在即报错）；
  // remove 属破坏性操作，故配合 MAIN_ARG_OVERRIDES 强制 force=false——worktree 内有未提交改动时
  // git 会自行拒绝删除，避免主会话静默丢弃 Worker 成果。
  ['mir_worktree', new Set(['create', 'list', 'remove'])],
  // 只允许查看挂起审批；resolve（代用户批准高风险操作）必须由用户本人决定。
  ['mir_acp_permissions', new Set(['list'])],
  // 定时任务只读；create/update/delete/trigger 属配置修改，且 webhook 会暴露外部 HTTP 回调。
  ['mir_schedule', new Set(['list', 'webhook_info'])],
  // 更新器：用户明确授权 Mirai 主会话远程检查下载并应用更新重启；set_auto_update / open_releases 保持禁用。
  ['mir_updater', new Set(['status', 'list_releases', 'check', 'apply'])],
  // 远程控制只读与媒体发送；start_*/stop_* 属网络服务启停，保持禁用。
  ['mir_remote_control', new Set(['status', 'send_media'])],
  // 窗口状态查询与安全重启整个应用；minimize/maximize/unmaximize/toggle_fullscreen/focus/reload 保持禁用。
  ['mir_window', new Set(['status', 'restart'])]
])

/**
 * 主会话调用时强制覆写的参数（安全收口）。
 *
 * 适用于「该 action 必须放行（否则破坏既有编排流程），但模型可传的参数能把风险放大」的场景：
 * 不管模型传了什么，服务端一律以这里的值为准。
 */
const MAIN_ARG_OVERRIDES = new Map<string, Record<string, unknown>>([
  // 禁止主会话强制删除 worktree：未合并/未提交的成果会被 git 自行拦下，不会静默丢失。
  ['mir_worktree', { force: false }]
])

/**
 * 已审计确认「主会话必须禁止」的工具清单。
 *
 * ⚠️ 仅用于防回归审计与文档，**运行时判定完全不依赖它**：
 * 主会话能否调用某个工具，永远只看上面两个白名单（默认拒绝）。
 * 它的唯一作用是让「新增工具忘记分类」变成可检测事件：
 * 既不在白名单、也不在本清单里的工具，会在桥启动时告警，并让自测脚本失败。
 */
const MAIN_REVIEWED_DENIED_TOOLS = new Set([
  // 配置 / 系统级写操作
  'mir_settings_set',
  'mir_open_external',
  'mir_default_browser',
  'mir_add_project',
  'mir_manage_project',
  // IDE 视图与会话状态变更（非编排必需，按白名单最小化原则不放行）
  'mir_switch_project',
  'mir_tab_manage',
  'mir_set_layout',
  'mir_ui',
  'mir_webpage_list',
  'mir_webpage_open',
  // 命令执行与仓库写操作
  'mir_terminal_exec',
  'mir_terminal_close',
  'mir_git',
  // 直接拉起 / 同步驱动子 Agent（主会话必须走 mir_task_dispatch 异步编排）
  'mir_spawn_agent',
  'mir_ask_agent',
  // 会话生命周期破坏性操作（mir_agent_monitor 的 cancel 已足够）
  'mir_acp_session_control',
  // 读取会连同 API Key 明文一起返回给模型
  'mir_acp_config',
  // 浏览器写操作 / 页面内执行 JS / 抓取凭据与流量
  'mir_browser_open',
  'mir_browser_attach',
  'mir_browser_eval',
  'mir_browser_network_list',
  'mir_browser_network_detail',
  'mir_browser_ws_frames',
  'mir_browser_cookies',
  'mir_browser_set_headers',
  'mir_browser_screenshot',
  'mir_browser_close',
  'mir_browser_tabs',
  // 文件写入（截图落盘）与剪贴板（读侧同样可能带出密码 / Token）
  'mir_capture_screenshot',
  'mir_clipboard',
  // 插件 / 油猴脚本装卸 = 任意代码执行入口
  'mir_plugins',
  'mir_userscripts'
])

const WORKER_DISALLOWED_TOOLS = new Set([
  'mir_task_dispatch',
  'mir_worktree'
])

/** 混合工具统一用 `action` 字段区分子操作 */
const ACTION_ARG_KEY = 'action'

function mainAllowedActions(toolName: string): ReadonlySet<string> | undefined {
  return MAIN_ALLOWED_TOOL_ACTIONS.get(toolName)
}

/** 主会话是否能看到该工具（工具级可见性，不含 action 细粒度） */
function isMainVisibleTool(toolName: string): boolean {
  return MAIN_ALLOWED_TOOLS.has(toolName) || MAIN_ALLOWED_TOOL_ACTIONS.has(toolName)
}

/**
 * 主会话工具调用准入判定（/call 服务端强校验用）。
 * 返回 null 表示允许；否则返回可读拒绝原因。
 */
function mainToolDenialReason(toolName: string, args: Record<string, unknown>): string | null {
  if (!isMainVisibleTool(toolName)) {
    return `工具 ${toolName} 未对 Mirai 主会话开放（白名单制 · 默认拒绝）。主会话只负责调研 / 设计 / 派发 / 验收；工程性工作请通过 mir_task_dispatch 派发给分支 Worker 会话执行。`
  }
  const allowedActions = mainAllowedActions(toolName)
  if (allowedActions) {
    const action = strArg(args, ACTION_ARG_KEY)
    if (!allowedActions.has(action)) {
      return `工具 ${toolName} 的 action="${action || '(空)'}" 未对 Mirai 主会话开放（主会话仅允许：${[...allowedActions].join(' / ')}）。如需该操作，请转呈用户确认或派发给分支 Worker 会话。`
    }
  }
  return null
}

const MIR_WORKSPACE_PROJECT_ID = 'mir-workspace'

/**
 * Mirai 主会话与分支会话调用时强制将前端标签/预览类工具路由到 mir-workspace，
 * 避免将预览文件、Diff、网页标签或终端开到用户的其他代码项目里。
 */
const MIR_WORKSPACE_ROUTED_TOOLS = new Set([
  'mir_open_file',
  'mir_open_diff',
  'mir_open_web',
  'mir_tab_manage',
  'mir_terminal_exec'
])

export function applyRoleArgOverrides(
  toolName: string,
  args: Record<string, unknown>,
  callerRole: string
): Record<string, unknown> {
  let next = callerRole === 'assistant-main' ? applyMainArgOverrides(toolName, args) : args
  if (
    (callerRole === 'assistant-main' || callerRole === 'assistant-branch') &&
    MIR_WORKSPACE_ROUTED_TOOLS.has(toolName)
  ) {
    next = { ...next, projectId: MIR_WORKSPACE_PROJECT_ID }
  }
  return next
}

/** 主会话调用时把高风险参数强制收口（见 MAIN_ARG_OVERRIDES） */
function applyMainArgOverrides(toolName: string, args: Record<string, unknown>): Record<string, unknown> {
  const overrides = MAIN_ARG_OVERRIDES.get(toolName)
  return overrides ? { ...args, ...overrides } : args
}

/** 收窄混合工具下发给主会话的 inputSchema：被禁用的 action 对模型不可见 */
function narrowDescriptorForMain(tool: ToolDescriptor): ToolDescriptor {
  const allowedActions = mainAllowedActions(tool.name)
  if (!allowedActions) return tool
  const schema = tool.inputSchema
  const properties = (schema.properties && typeof schema.properties === 'object' ? schema.properties : {}) as Record<
    string,
    unknown
  >
  const actionProp = properties[ACTION_ARG_KEY]
  const actionSchema =
    actionProp && typeof actionProp === 'object' ? (actionProp as Record<string, unknown>) : undefined
  const narrowedActionSchema = actionSchema
    ? {
        ...actionSchema,
        ...(Array.isArray(actionSchema.enum)
          ? { enum: actionSchema.enum.filter((v) => typeof v === 'string' && allowedActions.has(v)) }
          : {})
      }
    : undefined
  const overrides = MAIN_ARG_OVERRIDES.get(tool.name)
  const overrideNote = overrides
    ? `\n【主会话参数收口】${Object.keys(overrides)
        .map((key) => `${key}=${JSON.stringify(overrides[key])}（强制，忽略传入值）`)
        .join('；')}`
    : ''
  return {
    ...tool,
    description: `${tool.description}\n\n【主会话可用 action】仅 ${[...allowedActions].join(' / ')}；其余 action 已被安全策略禁用。${overrideNote}`,
    inputSchema: {
      ...schema,
      properties: {
        ...properties,
        ...(narrowedActionSchema ? { [ACTION_ARG_KEY]: narrowedActionSchema } : {})
      }
    }
  }
}

function toolsForRole(role: string): ToolDescriptor[] {
  if (role === 'assistant-main') {
    return allTools().filter((t) => isMainVisibleTool(t.name)).map((t) => narrowDescriptorForMain(t))
  }
  if (role === 'assistant-branch' || role === 'worker') {
    return allTools().filter((t) => !WORKER_DISALLOWED_TOOLS.has(t.name))
  }
  return allTools()
}

/**
 * 防回归审计：检查每个已注册桥工具是否都被显式分类。
 * - unclassified：既不在主会话白名单、也未登记为「已审计禁止」的新增工具（必须补分类）
 * - staleTools：白名单 / 禁止清单里引用了已不存在的工具名（应清理）
 * - unknownActions：action 白名单里写了 schema 中不存在的 action（拼写错误）
 */
export function auditMainToolClassification(): {
  unclassified: string[]
  staleTools: string[]
  unknownActions: string[]
} {
  const registered = new Set(allTools().map((t) => t.name))
  const classified = new Set<string>([...MAIN_ALLOWED_TOOLS, ...MAIN_ALLOWED_TOOL_ACTIONS.keys()])
  const unclassified = allTools().map((t) => t.name).filter(
    (name) => !classified.has(name) && !MAIN_REVIEWED_DENIED_TOOLS.has(name)
  )
  const staleTools = [...classified, ...MAIN_REVIEWED_DENIED_TOOLS].filter((name) => !registered.has(name))
  const unknownActions: string[] = []
  for (const [toolName, actions] of MAIN_ALLOWED_TOOL_ACTIONS) {
    const tool = allTools().find((t) => t.name === toolName)
    if (!tool) continue
    const properties = (tool.inputSchema.properties ?? {}) as Record<string, unknown>
    const actionProp = properties[ACTION_ARG_KEY]
    const enumValues =
      actionProp && typeof actionProp === 'object' && Array.isArray((actionProp as Record<string, unknown>).enum)
        ? ((actionProp as Record<string, unknown>).enum as unknown[])
        : undefined
    if (!enumValues) {
      unknownActions.push(`${toolName}: inputSchema 未声明 action enum`)
      continue
    }
    for (const action of actions) {
      if (!enumValues.includes(action)) unknownActions.push(`${toolName}: ${action}`)
    }
  }
  return { unclassified, staleTools, unknownActions }
}

interface ToolDescriptor {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

interface PendingRendererCall {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const RENDERER_CALL_TIMEOUT_MS = 25_000
const AGENT_CALL_TIMEOUT_MS = 180_000
const SCREENSHOT_DIR = join(homedir(), '.mir', 'screenshots')

let server: http.Server | null = null
let port = 0
let token = ''
let ipcRegistered = false
const pendingCalls = new Map<string, PendingRendererCall>()

function mainWindow(): BrowserWindow {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find((w) => !w.isDestroyed())
  if (!win) throw new Error('MIR 主窗口未打开')
  return win
}

function callRenderer(action: AssistantCommandRequest['action'], params: Record<string, unknown> = {}): Promise<unknown> {
  const win = mainWindow()
  const requestId = randomUUID()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCalls.delete(requestId)
      reject(new Error(`渲染进程执行 ${action} 超时`))
    }, RENDERER_CALL_TIMEOUT_MS)
    pendingCalls.set(requestId, { resolve, reject, timer })
    const req: AssistantCommandRequest = { requestId, action, params }
    win.webContents.send('assistant:command', req)
  })
}

function okText(data: unknown): { text: string; isError?: boolean } {
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2)
  return { text }
}

function validateHttpWebUrl(rawUrl: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    return { ok: false, error: 'URL 不能为空' }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: `非法 URL：${trimmed}` }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `仅允许 http:// 或 https:// 协议，已拒绝：${parsed.protocol}` }
  }
  return { ok: true, url: parsed.toString() }
}

function errText(message: string): { text: string; isError: true } {
  return { text: message, isError: true }
}

function strArg(args: Record<string, unknown>, key: string): string {
  const v = args[key]
  return typeof v === 'string' ? v.trim() : ''
}

function boolArg(args: Record<string, unknown>, key: string): boolean | undefined {
  const v = args[key]
  return typeof v === 'boolean' ? v : undefined
}

function numArg(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

/**
 * 解析标签引用参数 —— **参数来源在这里就分开**（H1）。
 *
 * - `target`（新写法）：`"#3"` / `"3"` / `3`，**一律按编号**解析 → `{ kind: 'no', no }`；
 * - `targetId`（旧写法）：裸 webContentsId，**一律按 id** 解析 → `{ kind: 'id', id }`，
 *   绝不当编号用（否则旧脚本传 `targetId: 3` 会静默打到 `#3` 标签上）。
 *
 * **只要显式给了 `target` 就必须能用**：`""` / `null` / `true` / `{}` / `"abc"` / `3.9`
 * 一律报错，绝不静默退化成「上一次的目标」（`defaultTargetId`）。那个退化正是
 * 「模型搞不清自己在操作哪个标签」的根源：报错至少能让它重新问一遍。
 * 只有 `target` **缺失**（`undefined` / 不存在该键）才允许走 defaultTargetId / targetId。
 *
 * 非法写法直接抛错，错误由 callTool 的 try/catch 转成工具错误。
 */
export function targetRefFromArgs(args: Record<string, unknown>): TabTargetSpec | undefined {
  const raw = args.target
  if (raw !== undefined) {
    // parseTabNo 自身对「无法识别 / 非整数」会报错；空串与 null 它会返回 undefined，
    // 这里统一转成「显式给了 target 但不合法」的报错。
    const no = parseTabNo(raw)
    if (no === undefined) {
      throw new Error(
        `无效的 target 参数：${formatTargetArg(raw)}（期望 "#3" / "3" / 3；不指定 target 时才使用上一次的目标）`
      )
    }
    return { kind: 'no', no }
  }
  const id = numArg(args, 'targetId')
  if (id !== undefined) return { kind: 'id', id }
  return undefined
}

/**
 * 从参数里取目标访问策略。
 *
 * `includeForeign` 默认 false（硬隔离）：用户自己的标签与未登记 webview 默认既不可见也不可操作；
 * 只有调用方（= 用户明确要求时）显式传 true 才放开。
 */
export function targetAccessFromArgs(args: Record<string, unknown>): { includeForeign: boolean } {
  return { includeForeign: boolArg(args, 'includeForeign') === true }
}

/**
 * 读完即弃（默认一次性取用）：`mir_browser_read` 成功拿到正文后关闭该 Mirai 标签。
 *
 * 保护条件（任一成立则不关）：
 * 1. 调用方传了 `keep: true`；
 * 2. 目标不是 Mirai 自己开的标签（`origin !== 'assistant'`，包括用户自建与外部 webview）；
 * 3. 用户自己点开过（`webTouchedByUser`）—— 已永久交还用户手动管理；
 * 4. 主进程拿不到编号（无法向渲染侧指定要关哪个标签）。
 *
 * 关闭走渲染侧的 `close_web_tab` action → `tabStore.closeTab`，因此 URL 会进
 * `recentClosedTabs`（可一键重开）。关闭失败只记入返回值，不把已经读到的正文变错误。
 *
 * `requestClose` 可注入（缺省就是 `callRenderer('close_web_tab')`）：
 * 用于端到端断言「参数 → 调用点」这一跳（见 scripts/web-tab-recycle-selftest.mjs W4），
 * 避免只靠正则匹配 schema / 源码而漏接参数。
 */
export type WebTabCloseRequester = (params: Record<string, unknown>) => Promise<unknown>

const defaultWebTabCloseRequester: WebTabCloseRequester = (params) => callRenderer('close_web_tab', params)

let webTabCloseRequester: WebTabCloseRequester = defaultWebTabCloseRequester

/** 自测用：注入 / 还原「请求渲染侧关闭网页标签」的实现。生产代码不调用。 */
export function __setWebTabCloseRequesterForTest(fn: WebTabCloseRequester | null): void {
  webTabCloseRequester = fn ?? defaultWebTabCloseRequester
}

export async function closeWebTabAfterRead(input: {
  targetId?: number
  keep: boolean
}): Promise<Record<string, unknown> | undefined> {
  const targetId = input.targetId
  const origin = typeof targetId === 'number' ? tabOriginOfWebContents(targetId) : undefined
  const no = typeof targetId === 'number' ? tabNoOfWebContents(targetId) : null
  const decision = decideWebTabDisposition({
    keep: input.keep,
    targetId,
    origin,
    tabNo: no
  })
  if (!decision.close) {
    return {
      closed: false,
      reason: decision.reason,
      ...(decision.origin ? { origin: decision.origin } : {})
    }
  }
  const tabId = tabIdOfWebContents(targetId as number)
  try {
    const res = (await webTabCloseRequester({
      tabNo: no as number,
      ...(tabId ? { tabId } : {})
    })) as Record<string, unknown> | null
    if (res && res.closed === true) {
      return { closed: true, tabNo: no, ...(res.tabId ? { tabId: res.tabId } : {}) }
    }
    return {
      closed: false,
      tabNo: no,
      ...(res && typeof res.reason === 'string' ? { reason: res.reason } : { reason: 'not-closed' })
    }
  } catch (err) {
    // 关闭失败不影响已读到的正文：只把原因回传
    return { closed: false, tabNo: no, reason: err instanceof Error ? err.message : String(err) }
  }
}

/** 把非法的 `target` 值渲染成能看懂的片段（不铺 JSON.stringify，避免奇怪对象报错）。 */
function formatTargetArg(raw: unknown): string {
  if (raw === null) return 'null'
  if (typeof raw === 'string') return raw.trim() ? `"${raw}"` : '空字符串'
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw)
  if (Array.isArray(raw)) return '数组'
  if (typeof raw === 'object') return '对象'
  return typeof raw
}

/**
 * 所有浏览器工具共享的「按编号指定标签」schema 片段。
 *
 * 只给单一 `type: 'string'`：联合 type（`['number', 'string']`）在部分 MCP /
 * OpenAI 兼容网关上会被判非法 schema；`"3"` 与 `"#3"` 两种写法都收。
 */
export const TAB_TARGET_SCHEMA = {
  type: 'string',
  description: '#N 标签编号，如 "#3"（也接受 "3"）；旧参数请继续用 targetId（裸 webContentsId）'
} as const

/* -------------------------------------------------------------------------- */
/* 工具定义                                                                    */
/* -------------------------------------------------------------------------- */

/** 单个额度项的文案：`0` → 「不限」（与 `memoryLimitText` 同口径） */
function memoryQuotaText(value: number, unit: string): string {
  return value > 0 ? `${value} ${unit}` : '不限'
}

function memoryBudgetSummary(budget: {
  maxChars: number
  maxEntries: number
  maxEntryChars: number
}): string {
  return `${memoryQuotaText(budget.maxChars, '字')} / ${memoryQuotaText(budget.maxEntries, '条')} / 单条 ≤${memoryQuotaText(budget.maxEntryChars, '字')}`
}

/**
 * `mir_remember` 的工具描述：额度数值**逐次热读**当前配置（`~/.mir-harness/config.json`），
 * 不再写死 3600/25/350 / 2000/15/300。
 */
function rememberToolDescription(): string {
  const globalBudget = memoryBudgetSummary(currentGlobalMemoryBudget())
  const projectBudget = memoryBudgetSummary(currentProjectMemoryBudget())
  return (
    '将用户明确要求记住的信息，或对话中主动捕获的用户偏好、交互习惯、纠错反馈、反复强调的要求、项目约定、环境信息与复盘沉淀的关键结论，立即静默写入 Mir 跨会话长期记忆（~/.mir/assistant-memory.md）。无需等用户说“记住”。' +
    `核心记忆受严格预算保护（当前额度：${globalBudget}；0 表示该项不限，额度可在「设置 → 记忆」里调整），仅写入确实有长期价值的精炼条目；` +
    '超出预算时不算只报错：会返回结构化溢出报告（各章节字数 / 条数 + 建议下沉的候选条目），此时**用 mir_memory_compact 把同类条目合并成一条更高层结论**（它会先把被合并的原文备份进归档），长流程用 mir_memory_archive 归档。' +
    '传 scope="project"（可配 projectPath，缺省为当前激活项目）则写入该项目的独立项目记忆（~/.mir/project-memory/，' +
    `当前额度：${projectBudget}），适合“只对这个项目成立”的约定/避坑经验。`
  )
}

/**
 * 动态重建桥工具清单。
 *
 * 为什么不在模块加载时算一次：`mir_remember` / `mir_memory_compact` 等工具描述里带了
 * **当前记忆额度**（用户在「设置 → 记忆」里可改），写死会让工具描述与实际守卫不一致。
 */
function buildTools(): ToolDescriptor[] {
  return [
  // 1. 应用信息、设置、剪贴板、系统调用
  {
    name: 'mir_app_info',
    description: '获取 MIR 应用版本号、发行通道（dev 版 / release 正式版）、是否打包、Electron/Node/Chrome 版本、平台架构及系统路径。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'mir_architecture',
    description: '查询 MIR 自己的实现方案、架构设计、模块职责、文件路径与完整工具清单（即使在打包版中也可随时自省回答用户关于 MIR 的任何原理问题）。',
    inputSchema: {
      type: 'object',
      properties: {
        topic: {
          type: 'string',
          enum: ['overview', 'pi-harness', 'acp', 'assistant', 'remote', 'updater', 'plugins-userscripts', 'workspace-ui', 'all'],
          description: '要查询的模块主题，传 all 可获取全部实现方案'
        }
      }
    }
  },
  {
    name: 'mir_docs',
    description: '列出或读取 MIR 仓库内置的架构与使用文档（README.md、docs/acp-client.md、docs/mir-harness.md 等）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'read'] },
        name: { type: 'string', description: 'action=read 时的文档名，如 docs/acp-client.md' }
      },
      required: ['action']
    }
  },
  {
    name: 'mir_updater',
    description: '管理 MIR 版本与更新：status（查看当前 dev/正式版状态与待安装更新）、list_releases（拉取 GitHub 正式版与 dev 版列表）、check（检查并下载更新）、apply（安装已下载的更新并重启）、set_auto_update（开关自动更新）、open_releases（打开发布页）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'list_releases', 'check', 'apply', 'set_auto_update', 'open_releases']
        },
        enabled: { type: 'boolean', description: 'action=set_auto_update 时使用' }
      },
      required: ['action']
    }
  },
  {
    name: 'mir_settings_get',
    description: '读取 MIR 当前的全部用户设置（主题、语言、字体、终端 Shell、编辑器设置等）。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'mir_settings_set',
    description: '修改 MIR 设置（传入需要更新的字段，如 theme、themePreset、language、fontSize、terminalShell 等）。',
    inputSchema: {
      type: 'object',
      properties: {
        patch: { type: 'object', description: '要更新的设置键值对' }
      },
      required: ['patch']
    }
  },
  {
    name: 'mir_clipboard',
    description: '读取或写入系统剪贴板文本。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['read', 'write'] },
        text: { type: 'string', description: 'action=write 时要写入剪贴板的文本' }
      },
      required: ['action']
    }
  },
  {
    name: 'mir_open_external',
    description: '使用系统默认应用打开文件/URL，或在 Finder/文件管理器中定位显示该文件。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件/目录路径或 URL' },
        revealInFolder: { type: 'boolean', description: 'true 则在 Finder 中定位，false 则直接打开' }
      },
      required: ['path']
    }
  },

  // 2. 全局感知、项目与标签页操控
  {
    name: 'mir_get_state',
    description: '获取整个 MIR IDE 的实时状态快照：所有项目、当前激活项目、打开的标签页、浏览器状态、独立网页与运行中的 ACP 会话。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'mir_get_editor_context',
    description: '读取当前激活 Monaco 编辑器的文件路径、光标行列号与选中文本。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'mir_switch_project',
    description: '切换当前激活的项目（可传 projectId、项目名或路径）。',
    inputSchema: {
      type: 'object',
      properties: { target: { type: 'string', description: '项目 ID、名称或目录路径' } },
      required: ['target']
    }
  },
  {
    name: 'mir_add_project',
    description: '将本机已存在的目录添加为 MIR 左栏项目并激活。',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: '绝对目录路径' } },
      required: ['path']
    }
  },
  {
    name: 'mir_manage_project',
    description: '管理左栏项目：重命名（rename）、置顶/取消置顶（pin）、移除（remove）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['rename', 'pin', 'remove'] },
        target: { type: 'string', description: '项目 ID、名称或目录路径' },
        name: { type: 'string', description: 'action=rename 时的新名称' },
        pinned: { type: 'boolean', description: 'action=pin 时可选指定 true/false' }
      },
      required: ['action', 'target']
    }
  },
  {
    name: 'mir_open_file',
    description:
      '在指定项目（默认当前激活项目；Mirai 主会话与分支会话调用时将自动路由到 mir-workspace 工作区）的编辑器中后台打开文件，并可跳转到指定行（默认 focus=false 不抢占前台视图）。',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: '文件绝对路径' },
        line: { type: 'number', description: '可选：跳转行号（1-based）' },
        projectId: { type: 'string', description: '可选：目标项目 ID（Mir 会话默认且强制落在 mir-workspace）' },
        focus: {
          type: 'boolean',
          description: '可选：是否将该视图切换到前台，默认 false（仅在后台 mir-workspace 打开，不打断用户当前视图）'
        }
      },
      required: ['filePath']
    }
  },
  {
    name: 'mir_open_diff',
    description:
      '在编辑器中后台打开指定文件的 Git Diff 对比视图（Mirai 主会话与分支会话调用时将自动路由到 mir-workspace 工作区，默认 focus=false 不抢占前台视图）。',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: '文件绝对路径或相对仓库路径' },
        staged: { type: 'boolean', description: '是否查看 staged 差异，默认 false' },
        projectId: { type: 'string', description: '可选：目标项目 ID（Mir 会话默认且强制落在 mir-workspace）' },
        focus: {
          type: 'boolean',
          description: '可选：是否将该视图切换到前台，默认 false（仅在后台 mir-workspace 打开，不打断用户当前视图）'
        }
      },
      required: ['filePath']
    }
  },
  {
    name: 'mir_open_web',
    description:
      '在 Mirai 工作区（mir-workspace）打开网页标签页（这是 Mirai 打开网页的唯一通道；Mirai 主会话与分支会话调用时将自动路由到 mir-workspace；仅当传 focus: true 时才切到前台，默认 focus=false 后台打开不打断用户当前视图），返回该标签的全局编号 tabNo（即 #N）。新建的标签会在首屏导航前就挂好 CDP 抓包，所以首屏的文档 / JS / 接口请求也都会进抓包缓冲区。打开后即可用 mir_browser_read / mir_browser_network_list 等 mir_browser_* 工具配合 target="#N" 读正文、执行 JS 或抓包。\n\n【读完即弃】默认 keep=false：mir_browser_read 成功读到正文后，该标签会被自动关闭（URL 进最近关闭记录，可一键重开），以释放内存；需要保留（例如还要继续 eval / 抓包 / 对照）则传 keep=true，keep=true 的标签不会被读完即弃，但仍会被 mir-workspace 标签上限按 LRU 淘汰（用户自己点开过的标签永久保留）。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要打开的网页 URL（http:// 或 https://）' },
        title: { type: 'string', description: '可选：标签页标题' },
        projectId: { type: 'string', description: '可选：目标项目 ID（Mir 会话默认且强制落在 mir-workspace）' },
        focus: {
          type: 'boolean',
          description: '可选：是否将该视图切换到前台，默认 false（仅在后台 mir-workspace 打开，不打断用户当前视图）'
        },
        keep: {
          type: 'boolean',
          description: '可选：默认 false（读完即弃：mir_browser_read 成功返回正文后自动关闭该标签）。true = 保留标签不自动关闭（仍受工作区标签上限淘汰）。'
        },
        ownerTaskId: {
          type: 'string',
          description: '可选：keep=true 时的回收归属任务 ID（任务结束时可据此回收标签；不传则只靠上限淘汰）'
        }
      },
      required: ['url']
    }
  },
  {
    name: 'mir_tab_manage',
    description:
      '管理项目中间区域的标签页与分屏：list（列出）、activate（切换）、close（关闭）、rename（重命名）、split（分屏）。Mirai 主会话与分支会话调用时将自动路由到 mir-workspace 工作区；activate 默认 focus=false 仅切换工作区内部当前标签而不抢占前台视图。',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['list', 'activate', 'close', 'rename', 'split'] },
        projectId: { type: 'string', description: '可选：项目 ID，默认当前激活项目（Mir 会话强制落在 mir-workspace）' },
        tabId: { type: 'string', description: 'activate/close/rename 时必填' },
        title: { type: 'string', description: 'rename 时的新标题' },
        direction: { type: 'string', enum: ['horizontal', 'vertical'], description: 'split 方向' },
        focus: {
          type: 'boolean',
          description: '可选：是否将该视图切换到前台，默认 false（仅在后台 mir-workspace 打开，不打断用户当前视图）'
        }
      },
      required: ['op']
    }
  },
  {
    name: 'mir_set_layout',
    description: '控制 MIR 左右面板的展开/折叠以及右侧面板切换（files/git/search/acp）。',
    inputSchema: {
      type: 'object',
      properties: {
        leftCollapsed: { type: 'boolean' },
        rightCollapsed: { type: 'boolean' },
        rightActivePanel: { type: 'string', enum: ['files', 'git', 'search', 'acp'] }
      }
    }
  },
  {
    name: 'mir_ui',
    description:
      '打开或切换 MIR 桌面界面窗口与浮层：open_settings（打开设置窗口，可传 section 直接跳转到指定设置分组）、open_plugins（打开插件管理）、close_overlay（关闭当前浮层）、open_remote_panel（打开远程控制面板）、open_browser（切换到内置浏览器）、open_command_palette（打开命令面板）、open_quick_open（打开快速文件跳转）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'open_settings',
            'open_plugins',
            'close_overlay',
            'open_remote_panel',
            'open_browser',
            'open_command_palette',
            'open_quick_open'
          ]
        },
        section: {
          type: 'string',
          enum: [
            'appearance',
            'shortcuts',
            'editor',
            'terminal',
            'git',
            'browser',
            'acp',
            'remote',
            'userscripts',
            'plugins'
          ],
          description: 'action=open_settings 时可选：直接跳转到指定设置分组'
        }
      },
      required: ['action']
    }
  },
  {
    name: 'mir_window',
    description: '查询或控制 MIR 主窗口状态：status（查询聚焦/最大化/全屏/尺寸）、focus（置顶聚焦）、minimize（最小化）、maximize（最大化）、unmaximize（还原）、toggle_fullscreen（切换全屏）、reload（重新加载界面）、restart（安全重启整个 MIR 应用；若有待安装更新则自动应用并重启）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'focus', 'minimize', 'maximize', 'unmaximize', 'toggle_fullscreen', 'reload', 'restart']
        }
      },
      required: ['action']
    }
  },
  {
    name: 'mir_default_browser',
    description: '查询或设置 MIR 为系统默认浏览器（http / https 协议）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'set'] }
      },
      required: ['action']
    }
  },
  {
    name: 'mir_notify',
    description: '在 MIR 桌面右下角弹出通知提示。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '通知内容' },
        type: { type: 'string', enum: ['info', 'success', 'error'], description: '通知类型，默认 info' }
      },
      required: ['text']
    }
  },

  // 3. 终端与 Git
  {
    name: 'mir_terminal_list',
    description: '列出所有项目下当前打开的桌面 xterm 终端标签页及其工作目录。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'mir_terminal_exec',
    description: '在指定项目下打开（或复用）xterm 终端标签页，并在其中执行命令（默认 focus=false 不抢占前台视图）。',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的 shell 命令' },
        projectId: { type: 'string', description: '可选：目标项目 ID' },
        focus: {
          type: 'boolean',
          description: '可选：是否将该视图切换到前台，默认 false（仅在后台 mir-workspace 打开，不打断用户当前视图）'
        }
      },
      required: ['command']
    }
  },
  {
    name: 'mir_terminal_close',
    description: '关闭指定的桌面终端标签页。',
    inputSchema: {
      type: 'object',
      properties: { tabId: { type: 'string', description: '终端标签页 ID' } },
      required: ['tabId']
    }
  },
  {
    name: 'mir_git',
    description: '对指定项目仓库执行 Git 操作（status、diff、diffStaged、log、branches、stage、stageAll、commit、checkout、createBranch、pull、push、stashPush、stashPop）。',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: '仓库目录路径' },
        action: {
          type: 'string',
          enum: ['status', 'diff', 'diffStaged', 'log', 'branches', 'stage', 'stageAll', 'commit', 'checkout', 'createBranch', 'pull', 'push', 'stashPush', 'stashPop']
        },
        arg: { type: 'string', description: '可选参数（如文件路径、commit message 或分支名）' }
      },
      required: ['cwd', 'action']
    }
  },

  // 4. ACP、多 Agent 调度、历史与权限
  {
    name: 'mir_agent_monitor',
    description:
      '全局监控与干预所有运行中/重试中/等待权限/异常的 ACP Agent 会话（list 查看实时状态、重试倒计时、当前工具与无响应时长；retry_now 跳过退避等待或重跑错误会话；cancel 中止指定会话）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'retry_now', 'cancel'] },
        sessionId: { type: 'string', description: 'action=retry_now 或 cancel 时必填的目标会话 ID' }
      },
      required: ['action']
    }
  },
  {
    name: 'mir_list_agents',
    description: '列出内置引擎 MIR Harness（engine=builtin，永远启用）与所有外部 ACP Agent（engine=acp）及当前活跃会话。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'mir_acp_config',
    description: '读取 MIR 的 ACP 全局配置（含 MCP Servers 列表）以及内置 MIR Harness 的模型/接口配置。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'mir_acp_history',
    description:
      '查询与全文检索历史 ACP 会话（主会话 / 支线会话 / Worker 会话），支持按关键词（匹配标题、首条提问、cwd、sessionId 与对话正文）、role、archived、cwd、时间范围筛选及分页。建议先用 mir_acp_history 按 query/role/archived 搜索定位 sessionId，再调用 mir_read_agent(sessionId) 精读完整历史对话。（对话正文检索优先走本地 SQLite 全文索引，未就绪/不可用时自动回退文件扫描。）',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '可选：关键词全文检索（匹配标题 title、firstPrompt、cwd、sessionId 及对话正文）'
        },
        role: {
          type: 'string',
          enum: ['all', 'assistant-main', 'assistant-branch', 'worker'],
          description: '可选：按会话角色过滤，默认 all'
        },
        archived: {
          type: 'string',
          enum: ['all', 'active', 'archived'],
          description: '可选：按归档状态过滤，默认 all'
        },
        cwd: { type: 'string', description: '可选：工作目录子串过滤' },
        since: { type: 'number', description: '可选：lastActiveAt 起始毫秒时间戳（含）' },
        until: { type: 'number', description: '可选：lastActiveAt 截止毫秒时间戳（含）' },
        limit: { type: 'number', description: '可选：每页条数，默认 20，最大 100' },
        offset: { type: 'number', description: '可选：分页偏移量，默认 0' }
      }
    }
  },
  {
    name: 'mir_spawn_agent',
    description: '在指定项目目录创建一个新的专业 ACP Agent 会话（如指派 pi 或其他 Agent 干活），返回 sessionId。',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Agent ID，如 pi、mir-harness、deepseek-harness' },
        cwd: { type: 'string', description: '工作目录路径' }
      },
      required: ['agentId', 'cwd']
    }
  },
  {
    name: 'mir_ask_agent',
    description: '向指定的专业 ACP Agent 会话发送任务指令并等待其完成，返回该 Agent 的完整执行结果。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '目标会话 ID' },
        prompt: { type: 'string', description: '派发给该 Agent 的任务描述' }
      },
      required: ['sessionId', 'prompt']
    }
  },
  {
    name: 'mir_acp_session_control',
    description: '中止（cancel）正在执行的 ACP 会话，或关闭（close）指定会话。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '会话 ID' },
        action: { type: 'string', enum: ['cancel', 'close'] }
      },
      required: ['sessionId', 'action']
    }
  },
  {
    name: 'mir_acp_permissions',
    description: '查看当前所有挂起等待确认的 ACP 权限请求（list，含风险分级 low/medium/high 与关联 taskId），或代为批准/拒绝指定请求（resolve）。高风险操作建议转呈用户或谨慎确认。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'resolve'] },
        requestId: { type: 'string', description: 'action=resolve 时必填' },
        optionId: { type: 'string', description: 'action=resolve 时选中的 optionId，传空则拒绝/取消' }
      },
      required: ['action']
    }
  },
  {
    name: 'mir_task',
    description:
      '管理 Mirai 的持久化任务账本（create/update/check/transition/list/get/history/cascade_cancel）。支持 checklist 步骤、dependsOn 前置依赖（DAG 检环 + queueToken）、attention 卡点提问以及未完成 checklist 的 waiver 豁免门禁。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['create', 'update', 'check', 'transition', 'list', 'get', 'history', 'cascade_cancel']
        },
        taskId: { type: 'string', description: 'update/check/transition/get/cascade_cancel 时必填' },
        scope: { type: 'string', enum: ['active', 'all', 'history'], description: 'action=list 时的范围，默认 active' },
        query: {
          type: 'string',
          description: 'action=history 时可选：关键词过滤（匹配 goal / taskId / resolution.summary / executorSessionId）'
        },
        limit: { type: 'number', description: 'action=history 时可选：返回条数（默认 30，最大 100）' },
        offset: { type: 'number', description: 'action=history 时可选：分页偏移（默认 0）' },
        goal: { type: 'string', description: '任务目标（create 时必填）' },
        acceptance: { type: 'string', description: '验收标准' },
        kind: {
          type: 'string',
          enum: ['requirement', 'step'],
          description: '任务类型：requirement（顶层需求单，不直接绑定 Worker）/ step（子步骤任务）'
        },
        stage: {
          type: 'string',
          enum: ['research', 'design', 'implement', 'verify', 'release'],
          description: '任务阶段：research（只读调研）/ design（方案设计）/ implement（实现）/ verify（独立只读验收）/ release（合流验证发布）'
        },
        parentTaskId: { type: 'string', description: '可选父任务 ID，用于关联同一需求下的调研/设计/实现/验收子任务' },
        relatedTaskIds: {
          type: 'array',
          items: { type: 'string' },
          description: '可选关联任务 ID 列表（如多需求合并发版时显式关联多个需求 taskId）'
        },
        targetFiles: {
          type: 'array',
          items: { type: 'string' },
          description: '声明该任务允许修改的文件或目录边界（用于并行冲突约束与验收核对）'
        },
        executorAgentId: { type: 'string', description: '目标 Agent ID，默认 mir-harness' },
        executorSessionId: { type: 'string', description: '绑定已有 Worker 会话 ID' },
        executorCwd: { type: 'string', description: 'Worker 工作目录绝对路径' },
        dependsOn: { type: 'array', items: { type: 'string' }, description: '前置依赖的 taskId 列表（最多 8 个）' },
        checklist: {
          type: 'array',
          description: '任务步骤清单（字符串数组或 {text, done} 数组）',
          items: { type: 'object' }
        },
        checkIndex: { type: 'number', description: 'action=check 时的 0-based 步骤索引' },
        checkDone: { type: 'boolean', description: 'action=check 时的勾选状态' },
        status: { type: 'string', enum: ['open', 'working', 'blocked', 'paused', 'done', 'failed', 'cancelled'] },
        waitingOn: { type: 'string', enum: ['assistant', 'worker', 'user', 'approval', 'environment', 'dependency', 'none'] },
        blockedReason: { type: 'string', description: 'status=blocked 时的原因说明' },
        attention: { type: 'object', description: '卡点提问结构 {kind, question, options?}' },
        reason: { type: 'string', description: '状态流转或取消原因' },
        summary: { type: 'string', description: 'status=done 时的结单摘要' },
        waiver: { type: 'string', description: '若 checklist 未全完成仍需关单（done/cancelled），必须传豁免理由' }
      },
      required: ['action']
    }
  },
  {
    name: 'mir_task_dispatch',
    description:
      '【推荐】异步派发任务给专业 Worker ACP 会话（不阻塞当前对话）。支持指定 stage（research/design/implement/verify/release）、parentTaskId 与 targetFiles 文件边界；执行前自动做 cwd/工作区（未传 sessionId 且任务未绑定 Worker 会话时必填）、忙碌状态与依赖 queueToken 预检，预检任一项不通过会立即返回 ok=false 且不会新增任务记录，新建会话失败会自动把本次新建的任务回滚为 cancelled；传 dependsOn 但依赖未就绪会立即返回 task_not_ready，且本次新建的任务会被回滚取消（请先 mir_task create 好依赖任务，等就绪通知再 dispatch）；发送后立即返回并由后台监听 Worker 结束（prompt-end）自动唤醒 Mirai 主会话按阶段验收。凡涉及多阶段（2 步及以上）或多路并行 worktree 的需求，应先用 mir_task(action="create", kind="requirement") 创建顶层需求单，再在各次 mir_task_dispatch 传入 parentTaskId；仅单步独立小任务可不传。同仓库多个可独立拆分的任务默认并行派发（先用 mir_worktree 创建独立 worktree 目录作为 cwd，再锁定互不重叠的 targetFiles）。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '已有任务 ID；不传则自动创建新任务' },
        goal: { type: 'string', description: '未传 taskId 时的任务目标' },
        acceptance: { type: 'string', description: '未传 taskId 时的验收标准' },
        kind: {
          type: 'string',
          enum: ['requirement', 'step'],
          description: '未传 taskId 时的任务类型（传了 parentTaskId 时默认 step）'
        },
        stage: {
          type: 'string',
          enum: ['research', 'design', 'implement', 'verify', 'release'],
          description: '未传 taskId 时的任务阶段（默认 implement）'
        },
        parentTaskId: {
          type: 'string',
          description:
            '未传 taskId 时关联的父任务 ID（多阶段或多路并行需求应先建 kind="requirement" 顶层需求单并传入其 taskId；单步独立小任务可不传）'
        },
        relatedTaskIds: {
          type: 'array',
          items: { type: 'string' },
          description: '未传 taskId 时关联的任务 ID 列表'
        },
        targetFiles: {
          type: 'array',
          items: { type: 'string' },
          description: '未传 taskId 时声明该任务负责的文件/目录边界'
        },
        checklist: {
          type: 'array',
          description: '未传 taskId 时的任务检查清单（字符串数组或 {text, done} 数组）',
          items: { type: 'object' }
        },
        dependsOn: { type: 'array', items: { type: 'string' }, description: '仅在存在强前后依赖或修改强耦合文件时填写前置依赖 taskId；独立任务请勿无故串行' },
        sessionId: { type: 'string', description: '目标 Worker 会话 ID（不传则按 agentId + cwd 自动新建会话）' },
        agentId: { type: 'string', description: 'Agent ID，如 pi / mir-harness / deepseek-harness' },
        cwd: {
          type: 'string',
          description:
            '新建 Worker 会话时的工作目录绝对路径（未传 sessionId 且任务未绑定 Worker 会话时必填；缺失或无效会直接返回 code=workspace_missing，不会新建任务记录）'
        },
        prompt: { type: 'string', description: '发送给 Worker 的具体任务指令' },
        note: { type: 'string', description: '简短的后台任务进度摘要（供后台调度记录展示，不再主动弹窗或推送远程通道）' },
        queueToken: { type: 'string', description: '若任务含 dependsOn，必须传入就绪通知里的 queueToken' }
      },
      required: ['prompt']
    }
  },
  {
    name: 'mir_worktree',
    description:
      '管理并行开发所需的 Git Worktree 隔离目录（主会话专用受控工具，无需 bash/git）：create（创建 /tmp/mir-wt-<repo>-<slug> 与 feat/<slug> 分支，并自动软链 node_modules）、list（列出当前仓库所有 worktree）、remove（清理指定 worktree 及临时分支）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'list', 'remove'] },
        repoPath: { type: 'string', description: '主仓库绝对路径' },
        slug: { type: 'string', description: 'action=create 时必填，action=remove 时可选（如 ui-fix）' },
        baseBranch: { type: 'string', description: 'action=create 时可选基线分支/commit，默认 HEAD' },
        symlinkNodeModules: { type: 'boolean', description: 'action=create 时是否自动软链主仓库 node_modules，默认 true' },
        worktreePath: { type: 'string', description: 'action=remove 时可选 worktree 绝对路径' },
        deleteBranch: { type: 'boolean', description: 'action=remove 时是否顺带删除 feat/* 分支，默认 true' },
        force: { type: 'boolean', description: 'action=remove 时是否强制移除，默认 false' }
      },
      required: ['action', 'repoPath']
    }
  },
  {
    name: 'mir_read_agent',
    description:
      '只读查看任意 ACP 会话（含已关闭/冷会话的持久化记录）最近消息、运行状态（prompting）、挂起权限及关联任务引用（refs.linkedTaskIds），支持 Inline & Spill 分页续读（beforeIndex 向前翻页、messageIndex 精确放大截断消息，pagination.nextBeforeIndex / nextFromIndex 分别给出向前与向后续读起点），绝不唤醒冷会话。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '目标会话 ID' },
        limit: { type: 'number', description: '返回消息条数，默认 20，范围 1-80' },
        maxChars: { type: 'number', description: '单条消息最大返回字符数，默认 8000，范围 200-50000' },
        beforeIndex: {
          type: 'number',
          description: '可选：0-based 消息索引上界，传入后向前翻页取 [max(0, beforeIndex - limit), beforeIndex)'
        },
        messageIndex: {
          type: 'number',
          description: '可选：指定单条消息的 0-based 索引精确放大读取，配合更大 maxChars 续读被截断的长输出'
        }
      },
      required: ['sessionId']
    }
  },

  {
    name: 'mir_history_search',
    description:
      '检索 MIR 会话的原始历史消息（含 compaction / handoff 之前的全部内容；来源 acp-chats 全文索引，可跨会话）。' +
      '默认只搜「当前会话」；需要找别的会话时传 sessionId 或 scope="all"（可配 role/archived/cwd/since/until）。' +
      '命中返回会话 id、消息 index（可直接交给 mir_history_read 的 messageIndex/beforeIndex 精读）、kind、时间与片段。' +
      '**先 search 再 read**：本工具只返回片段（每条 ≤240 字符，总量会截断），要看完整内容请用 mir_history_read。' +
      '读取的是 MIR 本地会话记录（与远程容器无关）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键词（子串、大小写不敏感，CJK / 英文均支持）' },
        regex: { type: 'boolean', description: '可选：按正则检索（仅单会话、扫描文件、较慢；默认 false）' },
        sessionId: { type: 'string', description: '可选：目标会话 id；缺省=当前会话（scope="all" 时忽略）' },
        scope: {
          type: 'string',
          enum: ['session', 'all'],
          description: '可选：session=仅当前/指定会话（默认）；all=跨会话（同 mir_acp_history 的过滤语义）'
        },
        kinds: {
          type: 'array',
          items: { type: 'string', enum: ['user', 'agent', 'tool'] },
          description: '可选：消息类型过滤，默认 user+agent+tool'
        },
        role: { type: 'string', enum: ['all', 'assistant-main', 'assistant-branch', 'worker'] },
        archived: { type: 'string', enum: ['all', 'active', 'archived'] },
        cwd: { type: 'string', description: '可选：工作目录子串过滤（仅 scope="all"）' },
        since: { type: 'number', description: '可选：会话 lastActiveAt 下界（毫秒时间戳，含）' },
        until: { type: 'number', description: '可选：会话 lastActiveAt 上界（毫秒时间戳，含）' },
        limit: { type: 'number', description: '可选：最多命中条数，默认 20，上限 50' }
      },
      required: ['query']
    }
  },
  {
    name: 'mir_history_read',
    description:
      '读取会话原始历史消息的完整正文（含 compaction / handoff 之前的内容），带 Inline & Spill 分页。' +
      '缺省读「当前会话」最近若干条；可用 mir_history_search 返回的 index 作为 messageIndex 精确放大单条，' +
      '或 beforeIndex 向前翻页、fromIndex/toIndex 读区间。单条正文超过 maxChars 会被截断并返回 originalChars（可提高 maxChars 重读该条）。' +
      '为不超过输出上限，结果超长时会自动收敛条数/单条字符/区间跳度（fromIndex+toIndex 时跳度会被减半）并返回 budgetClipped=true' +
      '（此时按 pagination 续读：nextBeforeIndex 向前、nextFromIndex 向后 / 区间续读）。' +
      '读取的是 MIR 本地会话记录（与远程容器无关）。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '可选：目标会话 id；缺省=当前会话' },
        limit: { type: 'number', description: '可选：返回条数，默认 8，范围 1-40' },
        maxChars: { type: 'number', description: '可选：单条消息最大返回字符数，默认 2000，范围 200-12000' },
        beforeIndex: { type: 'number', description: '可选：0-based 消息索引上界，向前翻页取 [max(0, beforeIndex - limit), beforeIndex)' },
        messageIndex: { type: 'number', description: '可选：指定单条消息的 0-based 索引精确放大读取' },
        fromIndex: { type: 'number', description: '可选：区间读取起点（0-based，含）' },
        toIndex: {
          type: 'number',
          description:
            '可选：区间读取终点（0-based，不含）；缺省为 fromIndex + limit。区间过大时会被预算收敛（budgetClipped=true），按 pagination.nextFromIndex 续读'
        }
      }
    }
  },

  // 5. 长期记忆
  {
    name: 'mir_remember',
    description: rememberToolDescription(),
    inputSchema: {
      type: 'object',
      properties: {
        note: { type: 'string', description: '要记住的精炼信息（或 replaceAll=true 时的完整 Markdown）' },
        category: { type: 'string', description: '可选分类标题，如：用户偏好 / 项目约定 / 重要事实 / 常用路径 / 避坑经验' },
        replaceAll: { type: 'boolean', description: '是否整体覆盖记忆文件（默认 false，追加一条并自动去重）' },
        scope: {
          type: 'string',
          enum: ['global', 'project'],
          description: '写入范围：global=全局长期记忆（默认），project=当前项目的项目记忆'
        },
        projectPath: {
          type: 'string',
          description: 'scope="project" 时可选：目标项目目录绝对路径（缺省取当前激活项目）'
        }
      },
      required: ['note']
    }
  },
  {
    name: 'mir_recall',
    description:
      '读取 Mirai 的跨会话长期记忆（~/.mir/assistant-memory.md）及预算统计（按**当前生效额度**计算，额度可在「设置 → 记忆」里调整，0 表示该项不限）。传 scope="project"（可配 projectPath，缺省为当前激活项目）则读取该项目的项目记忆（~/.mir/project-memory/）。',
    inputSchema: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['global', 'project'],
          description: '读取范围：global=全局长期记忆（默认），project=当前项目的项目记忆'
        },
        projectPath: {
          type: 'string',
          description: 'scope="project" 时可选：目标项目目录绝对路径（缺省取当前激活项目）'
        }
      }
    }
  },
  {
    name: 'mir_forget',
    description:
      '根据关键词或内容片段从 Mirai 长期记忆中删除过时、错误或用户要求遗忘的条目。传 scope="project"（可配 projectPath）则从该项目的项目记忆中删除。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要匹配的关键词或记忆内容片段' },
        scope: {
          type: 'string',
          enum: ['global', 'project'],
          description: '删除范围：global=全局长期记忆（默认），project=当前项目的项目记忆'
        },
        projectPath: {
          type: 'string',
          description: 'scope="project" 时可选：目标项目目录绝对路径（缺省取当前激活项目）'
        }
      },
      required: ['query']
    }
  },
  {
    name: 'mir_memory_archive',
    description:
      '读写按主题归档的长期记忆（~/.mir/assistant-memory-archive/<slug>.md），适合长流程、任务复盘详录、项目规范与避坑案例集：list/read/write。归档**目录**（slug · 标题 · 更新日期，已封顶）会自动注入核心记忆之后的温层提示词，正文不进上下文，需要时用 read 按 slug 读取。配合 mir_remember 在核心记忆中保留一行指针。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'read', 'write'] },
        slug: { type: 'string', description: '归档标识，如 project-conventions（不含 .md）' },
        content: { type: 'string', description: 'action=write 时的 Markdown 内容' },
        append: { type: 'boolean', description: 'action=write 时是否追加而非覆盖' },
        offset: { type: 'number', description: 'action=read 时的分页字符偏移' }
      },
      required: ['action']
    }
  },
  {
    name: 'mir_memory_compact',
    description:
      '把长期记忆中同类 / 重复条目「再次抽象」合并成一条更高层结论：传入合并后的记忆全文 content 与被合并掉的原文片段 superseded。**严格顺序**：① 先把将被合并 / 删除的原文追加备份进归档（~/.mir/assistant-memory-archive/<slug>.md，默认 slug=memory-superseded，带时间戳分隔）→ ② 再原子写回新的核心记忆；任一步失败都会回滚且不丢原文。mir_remember 写超限时**不要**用 mir_forget 腾位置，应先用本工具压缩（超限报错里会给出各章节占用与建议下沉的候选条目）。',
    inputSchema: {
      type: 'object',
      properties: {
        content: {
          type: 'string',
          description: '合并后的记忆全文（完整 Markdown，必须包含你要保留的全部条目）'
        },
        superseded: {
          type: 'array',
          items: { type: 'string' },
          description: '被合并 / 删除的原文片段（先备份进归档）；不传时也会自动备份「当前有、新内容里没」的条目'
        },
        note: { type: 'string', description: '备份归档里的说明，如「把 3 条同类偏好合并为一条」' },
        slug: { type: 'string', description: '备份归档 slug，默认 memory-superseded' },
        force: { type: 'boolean', description: '新内容仍超预算时是否强行写入（默认 false，直接拒写）' },
        scope: {
          type: 'string',
          enum: ['global', 'project'],
          description: '压缩范围：global=全局核心记忆（默认），project=当前项目的项目记忆'
        },
        projectPath: {
          type: 'string',
          description: 'scope="project" 时可选：目标项目目录绝对路径（缺省取当前激活项目）'
        }
      },
      required: ['content']
    }
  },

  // 6. 网页标签页 CDP 抓包逆向、独立网页与截图
  {
    name: 'mir_browser_open',
    description:
      '在 mir-workspace 打开网页标签页（返回 #N）：不传 target 时等价于 mir_open_web（在 mir-workspace 后台新建标签页，不抢占前台，且首屏导航前就挂好 CDP 抓包，首屏请求也入缓冲区）；传 target="#N" 时让该已登记标签页导航到新 URL，同样会先附着抓包再导航，语义保持不变。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要访问的网页 URL' },
        target: TAB_TARGET_SCHEMA,
        targetId: { type: 'number', description: '（旧参数）已有受控 targetId；不传则在 mir-workspace 新建标签页' }
      },
      required: ['url']
    }
  },
  {
    name: 'mir_browser_targets',
    description:
      '列出当前可操作的 `<webview>` 标签页（含全局标签编号 no、targetId、tabId、URL、标题、已抓包数、归属 origin）。no 即界面上标签栏显示的 #N，可直接作为其它浏览器工具的 target 传入。\n\n【归属硬隔离】**默认只列 Mirai 自己经 mir_open_web 打开的标签（origin="assistant"）**：用户自己新建的浏览器标签（origin="user"）、默认浏览器 / 用户自建浏览器项目、左栏独立网页、预览抽屉里的 webview（origin="foreign"）一律不列、不计数、不参与任何自动回收。仅当用户**明确要求**查看或操作这些用户自己的标签时，才传 includeForeign=true（返回条目上会标明 origin）。',
    inputSchema: {
      type: 'object',
      properties: {
        includeForeign: {
          type: 'boolean',
          description: '可选：默认 false（只看 Mirai 自己的标签）。仅当用户明确要求时才传 true，才会把用户自己的浏览器标签 / 浏览器项目 / 独立网页 / 预览页等非 Mirai 目标一并列出。'
        }
      }
    }
  },
  {
    name: 'mir_browser_attach',
    description: '显式附着到某个已打开的 <webview> 标签页（传标签编号 #N 或 targetId），开启后台 CDP 网络监听与逆向分析，不切换前台焦点。',
    inputSchema: {
      type: 'object',
      properties: {
        target: TAB_TARGET_SCHEMA,
        targetId: { type: 'number', description: '（旧参数）从 mir_browser_targets 获取的 targetId' }
      }
    }
  },
  {
    name: 'mir_browser_read',
    description: '读取受控网页标签页（mir-workspace 里已登记的 <webview>，按 target="#N" 引用）的 URL、标题和正文文本摘要。默认**读完即弃**：读取成功后会自动关闭该 Mirai 自己打开的标签（URL 进最近关闭记录，可一键重开）以释放内存；若本次读完后仍需保留标签，传 keep=true。用户自己点开过（已被用户接管）的标签不会被关闭。',
    inputSchema: {
      type: 'object',
      properties: {
        target: TAB_TARGET_SCHEMA,
        targetId: { type: 'number', description: '（旧参数）目标 targetId，默认当前活跃受控页' },
        keep: {
          type: 'boolean',
          description: '可选：默认 false（读完即弃，成功返回正文后自动关闭该标签）。true = 本次读完后保留标签。'
        }
      }
    }
  },
  {
    name: 'mir_browser_eval',
    description: '在后台受控标签页中执行 JavaScript（支持 Promise 与返回值），用于页面交互、逆向调试加密函数或提取 DOM。',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: '要在网页上下文执行的 JS 代码' },
        target: TAB_TARGET_SCHEMA,
        targetId: { type: 'number', description: '（旧参数）目标 targetId' }
      },
      required: ['code']
    }
  },
  {
    name: 'mir_browser_network_list',
    description: '查询受控标签页捕获的 HTTP/HTTPS 网络请求列表（支持按 URL 关键词、Method、状态码、资源类型过滤，或清空缓冲）。',
    inputSchema: {
      type: 'object',
      properties: {
        target: TAB_TARGET_SCHEMA,
        targetId: { type: 'number', description: '（旧参数）目标 targetId' },
        urlFilter: { type: 'string', description: 'URL 包含关键词' },
        method: { type: 'string', description: '如 GET / POST' },
        status: { type: 'number', description: '如 200 / 403' },
        resourceType: { type: 'string', description: '如 XHR / Fetch / Script / Document' },
        limit: { type: 'number', description: '返回最近条数，默认 50' },
        clear: { type: 'boolean', description: '为 true 时清空当前抓包缓冲区' }
      }
    }
  },
  {
    name: 'mir_browser_network_detail',
    description: '获取单条捕获请求的完整详情：请求头、POST Payload、响应头、Response Body 以及 JS 发起调用栈（initiator）。',
    inputSchema: {
      type: 'object',
      properties: {
        requestId: { type: 'string', description: '从 mir_browser_network_list 获取的 requestId' },
        target: TAB_TARGET_SCHEMA,
        targetId: { type: 'number', description: '（旧参数）目标 targetId' }
      },
      required: ['requestId']
    }
  },
  {
    name: 'mir_browser_ws_frames',
    description: '查询受控标签页捕获的 WebSocket 实时收发帧。',
    inputSchema: {
      type: 'object',
      properties: {
        target: TAB_TARGET_SCHEMA,
        targetId: { type: 'number', description: '（旧参数）目标 targetId' },
        limit: { type: 'number' }
      }
    }
  },
  {
    name: 'mir_browser_cookies',
    description: '通过 CDP 读取受控标签页的 Cookie 列表（含 HttpOnly）。',
    inputSchema: {
      type: 'object',
      properties: {
        target: TAB_TARGET_SCHEMA,
        targetId: { type: 'number', description: '（旧参数）目标 targetId' },
        urls: { type: 'array', items: { type: 'string' }, description: '可选：过滤指定 URL' }
      }
    }
  },
  {
    name: 'mir_browser_set_headers',
    description: '为受控标签页注入自定义额外 HTTP 请求头（如伪造 User-Agent / Token）。',
    inputSchema: {
      type: 'object',
      properties: {
        headers: { type: 'object', description: '键值对请求头' },
        target: TAB_TARGET_SCHEMA,
        targetId: { type: 'number', description: '（旧参数）目标 targetId' }
      },
      required: ['headers']
    }
  },
  {
    name: 'mir_browser_screenshot',
    description: '截取受控网页标签页画面并保存为 PNG（不显示窗口、不抢焦点）。',
    inputSchema: {
      type: 'object',
      properties: {
        target: TAB_TARGET_SCHEMA,
        targetId: { type: 'number', description: '（旧参数）目标 targetId' }
      }
    }
  },
  {
    name: 'mir_browser_close',
    description: '断开对已有 <webview> 标签页的 CDP 调试附着（标签页本身留在 mir-workspace 里）。',
    inputSchema: {
      type: 'object',
      properties: {
        target: TAB_TARGET_SCHEMA,
        targetId: { type: 'number', description: '（旧参数）目标 targetId' }
      }
    }
  },
  {
    name: 'mir_browser_tabs',
    description: '管理 MIR 内置浏览器标签页：list（列出）、activate（切换）、close（关闭）、pin（固定标签）、unpin（取消固定）、set_vertical（切换垂直标签布局）。',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['list', 'activate', 'close', 'pin', 'unpin', 'set_vertical'] },
        tabId: { type: 'string', description: 'activate/close/pin/unpin 时必填' },
        vertical: { type: 'boolean', description: 'op=set_vertical 时必填' }
      },
      required: ['op']
    }
  },
  {
    name: 'mir_webpage_list',
    description: '列出左栏中保存的所有独立网页（如 Notion、Slack 等内置 WebApp）。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'mir_webpage_open',
    description: '切换到左栏指定的独立网页（按 id、标题或 URL 匹配）。',
    inputSchema: {
      type: 'object',
      properties: { target: { type: 'string', description: '网页 ID、标题关键词或 URL' } },
      required: ['target']
    }
  },
  {
    name: 'mir_capture_screenshot',
    description: '截取当前 MIR 桌面窗口的实时画面并保存为 PNG 文件，返回图片路径与尺寸。',
    inputSchema: { type: 'object', properties: {} }
  },

  // 7. 插件、油猴脚本与远程控制
  {
    name: 'mir_plugins',
    description:
      '管理 MIR 插件与插件市场：list（列出已安装）、enable/disable（启停）、install_dir（从本地目录安装）、install_git（从 Git 仓库安装）、uninstall（卸载）、list_versions（查看本地保留的历史版本）、switch_version（一键切换到指定历史版本）、market_list（浏览/搜索插件市场）、market_sources（查看/设置/重置市场源）、market_install（从市场一键安装或升级插件）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'list',
            'enable',
            'disable',
            'install_dir',
            'install_git',
            'uninstall',
            'list_versions',
            'switch_version',
            'market_list',
            'market_sources',
            'market_install'
          ]
        },
        pluginId: { type: 'string', description: 'enable/disable/uninstall/list_versions/switch_version/market_install 时必填' },
        versionKey: { type: 'string', description: 'switch_version 时必填：从 list_versions 获取的 versionKey' },
        srcDir: { type: 'string', description: 'install_dir 时的本地目录路径' },
        gitUrl: { type: 'string', description: 'install_git 时的仓库地址（支持 http:// / https:// / ssh）' },
        subPath: { type: 'string', description: 'install_git 时可选的子目录' },
        branch: { type: 'string', description: 'install_git 时可选的分支名' },
        query: { type: 'string', description: 'market_list 时可选：按名称/描述/标签筛选' },
        tag: { type: 'string', description: 'market_list 时可选：按标签或能力过滤' },
        forceRefresh: { type: 'boolean', description: 'market_list 时可选：跳过缓存强制刷新远程索引' },
        sourcesOp: {
          type: 'string',
          enum: ['get', 'save', 'add', 'reset'],
          description: 'market_sources 时的操作类型（默认 get）'
        },
        sources: {
          type: 'array',
          description: 'market_sources 且 sourcesOp=save 时的完整市场源列表',
          items: { type: 'object' }
        },
        sourceName: { type: 'string', description: 'market_sources 且 sourcesOp=add 时的市场名称' },
        sourceUrl: { type: 'string', description: 'market_sources 且 sourcesOp=add 时的市场 URL 或本地路径' }
      },
      required: ['action']
    }
  },
  {
    name: 'mir_userscripts',
    description:
      '管理与编辑 MIR 浏览器油猴脚本（支持自动与手动备份）：list（列出）、detail（读取完整源码）、install（安装新脚本或覆盖重装）、save（编辑保存已有脚本，保存前自动备份旧版本）、enable/disable（启停）、refresh（刷新远程 @require/@resource 缓存）、remove（删除，删除前自动备份）、backup（手动备份指定或全部脚本）、list_backups（列出可用备份）、restore（从指定 backupId 恢复脚本）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'detail', 'install', 'save', 'enable', 'disable', 'refresh', 'remove', 'backup', 'list_backups', 'restore']
        },
        id: { type: 'string', description: 'detail/save/enable/disable/refresh/remove 时必填；backup/list_backups 时可选（不传则针对全部）' },
        source: { type: 'string', description: 'install/save 时的完整脚本源码（含 ==UserScript== 头）' },
        backupId: { type: 'string', description: 'action=restore 时的备份 ID（从 list_backups 或 backup 返回获取）' }
      },
      required: ['action']
    }
  },
  {
    name: 'mir_remote_control',
    description:
      '查看远程控制（QQ 机器人 / 飞书机器人 / 微信 Claw / Telegram / 本地 Web 控制台）当前状态，向远程 IM（如 QQ）发送本地图片/文件/音视频（send_media），或启停手机 Web 控制台（局域网）、飞书机器人、微信 Claw、Telegram Bot。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'status',
            'send_media',
            'start_web',
            'stop_web',
            'start_feishu',
            'stop_feishu',
            'start_wechat',
            'stop_wechat',
            'start_telegram',
            'stop_telegram'
          ]
        },
        channel: {
          type: 'string',
          enum: ['qq'],
          description: 'action=send_media 时可选，目标通道，默认 qq'
        },
        filePath: {
          type: 'string',
          description: 'action=send_media 时必填，要发送的本地文件或图片绝对路径'
        },
        mediaType: {
          type: 'string',
          enum: ['auto', 'image', 'file', 'video', 'voice'],
          description: 'action=send_media 时可选，媒体类型（默认 auto 按扩展名自动识别）'
        },
        caption: {
          type: 'string',
          description: 'action=send_media 时可选，附带发送的说明文字'
        }
      },
      required: ['action']
    }
  },
  {
    name: 'mir_schedule',
    description:
      '管理 Mir 的定时任务与外部 HTTP Webhook 回调（list/create/update/delete/trigger/webhook_info）。支持自然语言时间描述 scheduleText（如 "每个工作日早上9点"、"每30分钟"、"tomorrow at 9am"）、standard 5 段 cron（如 "*/5 * * * *"、"0 9 * * 1-5"）、固定间隔 intervalMs、一次性 runAt 时间戳，以及纯 webhook 外部事件触发（自动生成 webhookToken）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'create', 'update', 'delete', 'trigger', 'webhook_info']
        },
        id: { type: 'string', description: 'update/delete/trigger 时必填的任务 ID' },
        name: { type: 'string', description: '任务名称（create 时必填）' },
        scheduleText: {
          type: 'string',
          description:
            '可选：中英文自然语言定时描述（如「每个工作日早上9点」「每30分钟」「每周一三五下午3点」「明天早上9点」「every weekday at 9:30」），传入后自动推导 kind 与对应时间字段并保留原始描述'
        },
        kind: {
          type: 'string',
          enum: ['cron', 'interval', 'once', 'webhook'],
          description: '调度类型（create 时未传 scheduleText 则必填）'
        },
        enabled: { type: 'boolean', description: '是否启用' },
        cronExpr: { type: 'string', description: 'kind=cron 时的 5 段表达式，如 "0 9 * * 1-5"' },
        intervalMs: { type: 'number', description: 'kind=interval 时的间隔毫秒数（>=1000）' },
        runAt: { type: 'number', description: 'kind=once 时的触发时间戳（毫秒）' },
        prompt: { type: 'string', description: '触发时执行的指令 prompt（create 时必填）' },
        targetAgentId: { type: 'string', description: '可选：指定执行的 Agent ID（配合 targetCwd 使用）' },
        targetCwd: { type: 'string', description: '可选：指定执行的工作目录（传空则直接唤醒 Mirai 主会话）' },
        webhookEnabled: { type: 'boolean', description: '是否允许外部 Webhook 触发（kind=webhook 默认 true）' },
        webhookToken: { type: 'string', description: '可选：自定义或轮换的 Webhook Token（不传自动生成）' },
        payload: { description: 'action=trigger 时可选附带的测试 payload' }
      },
      required: ['action']
    }
  }
  ]
}

/** 工具清单缓存：额度签名不变就复用，额度一变立刻重建（热读生效） */
let toolsCache: { signature: string; list: ToolDescriptor[] } | null = null

function allTools(): ToolDescriptor[] {
  const signature = memoryConfigSignature()
  if (!toolsCache || toolsCache.signature !== signature) {
    toolsCache = { signature, list: buildTools() }
  }
  return toolsCache.list
}

/* -------------------------------------------------------------------------- */
/* 工具执行                                                                    */
/* -------------------------------------------------------------------------- */

async function askAgentAndWait(sessionId: string, prompt: string): Promise<string> {
  let reply = ''
  const tools: string[] = []
  let resolveWait!: (value: string) => void
  let rejectWait!: (err: Error) => void

  const waitPromise = new Promise<string>((resolve, reject) => {
    resolveWait = resolve
    rejectWait = reject
  })

  const timer = setTimeout(() => {
    dispose()
    rejectWait(new Error(`等待子 Agent (${sessionId}) 完成超时`))
  }, AGENT_CALL_TIMEOUT_MS)

  const dispose = addAcpEventListener((event: AcpEvent) => {
    if (event.type === 'session-update' && event.sessionId === sessionId) {
      const u = event.update
      if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
        reply += u.content.text
      } else if (u.sessionUpdate === 'tool_call') {
        tools.push(u.title || u.toolCallId)
      }
      return
    }
    if (event.type === 'prompt-end' && event.sessionId === sessionId) {
      clearTimeout(timer)
      dispose()
      if (event.error) {
        rejectWait(new Error(event.error))
      } else {
        const header = tools.length ? `[调用工具: ${tools.join(', ')}]\n\n` : ''
        resolveWait(`${header}${reply.trim() || '(无文本输出)'}`)
      }
    }
  })

  try {
    await sendAcpPrompt(sessionId, [{ type: 'text', text: prompt }])
  } catch (err) {
    clearTimeout(timer)
    dispose()
    throw err
  }

  return waitPromise
}

function findLinkedTaskIdsForSession(sessionId: string): string[] {
  try {
    const { store } = ensureTaskCoordinator()
    const ids: string[] = []
    const seen = new Set<string>()
    for (const task of store.allTasks()) {
      if (task.executorSessionId === sessionId && !seen.has(task.taskId)) {
        seen.add(task.taskId)
        ids.push(task.taskId)
      }
    }
    for (const task of store.archivedTasks(200)) {
      if (task.executorSessionId === sessionId && !seen.has(task.taskId)) {
        seen.add(task.taskId)
        ids.push(task.taskId)
      }
    }
    return ids
  } catch {
    return []
  }
}

function readAgentConversationWithSpill(
  sessionId: string,
  options: ReadAgentPaginationOptions = {},
  budget?: { maxOutputChars: number; extra?: Record<string, unknown> }
) {
  const detail = getSessionDetail(sessionId)
  const persisted = loadChatItems(sessionId)
  const rawItems = persisted?.items ?? []

  const pendingPermissions = getPendingPermissions()
    .filter((p) => p.sessionId === sessionId)
    .map((p) => ({ requestId: p.requestId, title: p.toolCall.title, kind: p.toolCall.kind }))

  const envelope = {
    sessionId,
    live: Boolean(detail && detail.status === 'active'),
    status: detail?.status ?? (persisted ? 'persisted_only' : 'unknown'),
    prompting: isSessionPrompting(sessionId),
    agentId: detail?.agentId ?? persisted?.agentId,
    cwd: detail?.cwd ?? persisted?.cwd,
    pendingPermissions,
    messageCount: rawItems.length,
    refs: {
      linkedTaskIds: findLinkedTaskIdsForSession(sessionId)
    },
    ...(budget?.extra ?? {})
  }

  if (!budget) {
    const { pagination, messages } = sliceAgentConversationMessages(rawItems, options)
    return { ...envelope, pagination, messages }
  }

  // 输出预算按「最终序列化后的 JSON 长度」算（含信封 / pagination / 转义），
  // 而不是只算正文：MCP 垫片在 20k 字符处硬截断，超了会变成非法 JSON、连 pagination 都拿不到。
  const build = (opts: ReadAgentPaginationOptions, clipped: boolean) => {
    const { pagination, messages } = sliceAgentConversationMessages(rawItems, opts)
    return { ...envelope, ...(clipped ? { budgetClipped: true } : {}), pagination, messages }
  }
  const fits = (payload: unknown): boolean => JSON.stringify(payload, null, 2).length <= budget.maxOutputChars

  let limit = clampReadAgentLimit(options.limit)
  let maxChars = clampReadAgentMaxChars(options.maxChars)
  // 区间读取：fromIndex + toIndex 时 toIndex 会覆盖 limit，所以收缩 limit 是无效参数，
  // 必须同时收缩区间跳度（toIndex），否则 200 条区间读取永远进不了预算。
  const rangeFrom =
    options.fromIndex !== undefined && Number.isFinite(options.fromIndex)
      ? Math.max(0, Math.floor(options.fromIndex))
      : undefined
  let rangeSpan =
    rangeFrom !== undefined && options.toIndex !== undefined && Number.isFinite(options.toIndex)
      ? Math.max(0, Math.floor(options.toIndex) - rangeFrom)
      : undefined
  const withSpan = (span: number | undefined): ReadAgentPaginationOptions =>
    span !== undefined ? { ...options, fromIndex: rangeFrom, toIndex: rangeFrom! + span } : options

  let clipped = false
  let payload: Record<string, unknown> = build({ ...withSpan(rangeSpan), limit, maxChars }, false)
  for (let guard = 0; guard < 32 && !fits(payload); guard += 1) {
    clipped = true
    if (maxChars > 400) {
      maxChars = Math.max(400, Math.floor(maxChars / 2))
    } else if (rangeSpan !== undefined && rangeSpan > 1) {
      // 区间读取：先把区间跳度减半（保留单条字符数，比丢消息更有信息量）
      rangeSpan = Math.max(1, Math.floor(rangeSpan / 2))
    } else if (limit > 1) {
      limit = Math.max(1, Math.floor(limit / 2))
    } else if (maxChars > 200) {
      maxChars = 200
    } else {
      break
    }
    payload = build({ ...withSpan(rangeSpan), limit, maxChars }, true)
  }
  if (clipped && !fits(payload)) {
    // 兜底：单条 + 最小 maxChars 仍超限（极端信封）时收到 200 字符再测一次
    payload = build({ ...withSpan(rangeSpan === undefined ? undefined : Math.min(rangeSpan, 1)), limit: 1, maxChars: 200 }, true)
  }
  if (!fits(payload)) {
    // 硬兜底：任何入参都不能突破输出预算（超过 MCP 垫片 20k 硬截断会变非法 JSON、丢 pagination）。
    // 从尾部逐条裁剪 messages，并同步修正 pagination.endIndex / nextFromIndex。
    const base = payload as {
      messages: Array<{ index: number }>
      pagination: { startIndex: number; endIndex: number; totalMessages: number; nextFromIndex: number | null }
      budgetClipped?: true
    }
    const trimmed = [...base.messages]
    let candidate: Record<string, unknown> = { ...base, budgetClipped: true }
    while (trimmed.length > 0 && !fits(candidate)) {
      trimmed.pop()
      const nextEnd = trimmed.length > 0 ? trimmed[trimmed.length - 1].index + 1 : base.pagination.startIndex
      candidate = {
        ...base,
        budgetClipped: true,
        messages: trimmed,
        pagination: {
          ...base.pagination,
          endIndex: nextEnd,
          nextFromIndex: nextEnd < base.pagination.totalMessages ? nextEnd : null
        }
      }
    }
    payload = candidate
  }
  return payload
}

/* -------------------------------------------------------------------------- */
/* 历史检索工具（mir_history_search / mir_history_read）                        */
/* -------------------------------------------------------------------------- */

const HISTORY_SEARCH_DEFAULT_LIMIT = 20
const HISTORY_SEARCH_MAX_LIMIT = 50
const HISTORY_SEARCH_MAX_OUTPUT_CHARS = 12_000
const HISTORY_SCOPE_ALL_MAX_SESSIONS = 200
const HISTORY_READ_DEFAULT_LIMIT = 8
const HISTORY_READ_MAX_LIMIT = 40
const HISTORY_READ_DEFAULT_MAX_CHARS = 2000
const HISTORY_READ_MAX_CHARS = 12_000
const HISTORY_READ_BUDGET_CHARS = 24_000
/** 序列化后的总 JSON 长度上限（留 5k 余量给 MCP 垫片的 20k 硬截断线） */
const HISTORY_READ_MAX_OUTPUT_CHARS = 15_000

type HistoryKind = 'user' | 'agent' | 'tool'
const HISTORY_ALL_KINDS: readonly HistoryKind[] = ['user', 'agent', 'tool']

function parseHistoryKinds(args: Record<string, unknown>): HistoryKind[] {
  const raw = args.kinds
  if (!Array.isArray(raw)) return [...HISTORY_ALL_KINDS]
  const picked = raw.filter((v): v is HistoryKind => v === 'user' || v === 'agent' || v === 'tool')
  return picked.length > 0 ? [...new Set(picked)] : [...HISTORY_ALL_KINDS]
}

/** 把搜索结果裁剪到 HISTORY_SEARCH_MAX_OUTPUT_CHARS 以内（低于 MCP 层 20k 截断线） */
function clipHistorySearchResult(result: Record<string, unknown>): Record<string, unknown> {
  const hits = Array.isArray(result.hits) ? [...(result.hits as Array<Record<string, unknown>>)] : []
  const fits = (list: unknown[]): boolean =>
    JSON.stringify({ ...result, hits: list, returned: list.length }).length <= HISTORY_SEARCH_MAX_OUTPUT_CHARS
  let clipped = false
  while (hits.length > 1 && !fits(hits)) {
    hits.pop()
    clipped = true
  }
  if (!fits(hits) && hits.length === 1) {
    const only = hits[0]
    const snippet = typeof only.snippet === 'string' ? only.snippet : ''
    if (snippet.length > 120) {
      only.snippet = `${snippet.slice(0, 120)}…`
      clipped = true
    }
  }
  return {
    ...result,
    hits,
    returned: hits.length,
    ...(clipped ? { truncated: true } : {})
  }
}

async function runHistorySearch(args: Record<string, unknown>, callerSessionId: string): Promise<{ text: string; isError?: boolean }> {
  const query = typeof args.query === 'string' ? args.query : ''
  if (!query.trim()) return errText('缺少 query')
  const regex = boolArg(args, 'regex') === true
  const scopeRaw = strArg(args, 'scope')
  const scope: 'session' | 'all' = scopeRaw === 'all' ? 'all' : 'session'
  if (regex) {
    try {
      new RegExp(query, 'i')
    } catch (err) {
      return errText(`正则表达式无效：${err instanceof Error ? err.message : String(err)}`)
    }
    if (scope === 'all') return errText('regex 检索仅支持单会话（scope="session"）')
  }
  const explicitSessionId = strArg(args, 'sessionId')
  const targetSessionId = explicitSessionId || callerSessionId

  let sessionIds: string[]
  if (scope === 'session') {
    if (!targetSessionId) return errText('缺少 sessionId（且无法确定当前会话）')
    sessionIds = [targetSessionId]
  } else {
    const roleRaw = strArg(args, 'role')
    const role =
      roleRaw === 'assistant-main' || roleRaw === 'assistant-branch' || roleRaw === 'worker' || roleRaw === 'all'
        ? roleRaw
        : 'all'
    const archivedRaw = strArg(args, 'archived')
    const archived =
      archivedRaw === 'active' || archivedRaw === 'archived' || archivedRaw === 'all' ? archivedRaw : 'all'
    const cwdFilter = strArg(args, 'cwd').toLowerCase()
    const since = numArg(args, 'since')
    const until = numArg(args, 'until')
    sessionIds = listHistory()
      .filter((entry) => {
        const entryRole = entry.role ?? inferSessionRole(entry.agentId, entry.cwd)
        if (role !== 'all' && entryRole !== role) return false
        const isArchived = Boolean(entry.archived)
        if (archived === 'active' && isArchived) return false
        if (archived === 'archived' && !isArchived) return false
        if (cwdFilter && !(entry.cwd || '').toLowerCase().includes(cwdFilter)) return false
        if (since !== undefined && entry.lastActiveAt < since) return false
        if (until !== undefined && entry.lastActiveAt > until) return false
        return true
      })
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
      .map((entry) => entry.sessionId)
      .slice(0, HISTORY_SCOPE_ALL_MAX_SESSIONS)
  }

  const limit = Math.max(
    1,
    Math.min(HISTORY_SEARCH_MAX_LIMIT, Math.floor(numArg(args, 'limit') ?? HISTORY_SEARCH_DEFAULT_LIMIT))
  )
  const kinds = parseHistoryKinds(args)
  const res = await searchTranscriptSessions(sessionIds, query, {
    kinds,
    limit,
    regex,
    ...(regex ? { maxBytes: 64 * 1024 * 1024, timeBudgetMs: 2000 } : {})
  })
  const indexStatus = getTranscriptIndexStatus()
  const payload = clipHistorySearchResult({
    scope,
    ...(scope === 'session' ? { sessionId: targetSessionId } : {}),
    query,
    total: res.total,
    returned: res.matches.length,
    truncated: res.truncated,
    hits: res.matches,
    index: {
      used: res.used,
      ...(indexStatus.state !== 'ready' ? { state: indexStatus.state } : {}),
      ...(res.pendingSessions > 0 ? { pendingSessions: res.pendingSessions } : {})
    }
  })
  return okText(payload)
}

function runHistoryRead(args: Record<string, unknown>, callerSessionId: string): { text: string; isError?: boolean } {
  const explicitSessionId = strArg(args, 'sessionId')
  const sessionId = explicitSessionId || callerSessionId
  if (!sessionId) return errText('缺少 sessionId（且无法确定当前会话）')
  const limit = Math.max(
    1,
    Math.min(HISTORY_READ_MAX_LIMIT, Math.floor(numArg(args, 'limit') ?? HISTORY_READ_DEFAULT_LIMIT))
  )
  let maxChars = Math.max(
    200,
    Math.min(HISTORY_READ_MAX_CHARS, Math.floor(numArg(args, 'maxChars') ?? HISTORY_READ_DEFAULT_MAX_CHARS))
  )
  if (limit * maxChars > HISTORY_READ_BUDGET_CHARS) {
    maxChars = Math.max(200, Math.floor(HISTORY_READ_BUDGET_CHARS / limit))
  }
  const result = readAgentConversationWithSpill(
    sessionId,
    {
      limit,
      maxChars,
      beforeIndex: numArg(args, 'beforeIndex'),
      messageIndex: numArg(args, 'messageIndex'),
      fromIndex: numArg(args, 'fromIndex'),
      toIndex: numArg(args, 'toIndex')
    },
    { maxOutputChars: HISTORY_READ_MAX_OUTPUT_CHARS, extra: { source: 'transcript' } }
  )
  return okText(result)
}

let restartScheduled = false

function findActiveMainPromptSessionId(): string | null {
  try {
    const state = getAcpState()
    const mainSession = state.sessions.find((s) => s.role === 'assistant-main' && isSessionPrompting(s.sessionId))
    return mainSession?.sessionId ?? null
  } catch {
    return null
  }
}

/**
 * 安全调度整个 MIR 应用重启（防吞最后一句回复）：
 * - 若已有待安装更新，restartApplication() 会自动走 applyUpdate()；否则走 app.relaunch() + app.quit()。
 * - 维护模块级 restartScheduled 重入锁，重复调用直接返回 { alreadyScheduled: true }。
 * - 若当前有正在 prompting 的 assistant-main 会话，等待一次 prompt-end 后再额外延迟 450ms（给桌面/Remote 发信留时间），
 *   并设置 3000ms 最长硬兜底定时器；若当前无活跃 prompting，则使用 800ms 延迟。定时器不使用 .unref()。
 */
function scheduleAppRestart(): { alreadyScheduled: boolean; hasPendingUpdate: boolean } {
  const pending = hasPendingUpdate()
  if (restartScheduled) {
    return { alreadyScheduled: true, hasPendingUpdate: pending }
  }
  restartScheduled = true

  let executed = false
  let disposeListener: (() => void) | null = null
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null
  let postPromptTimer: ReturnType<typeof setTimeout> | null = null

  const triggerRestart = () => {
    if (executed) return
    executed = true
    if (fallbackTimer) {
      clearTimeout(fallbackTimer)
      fallbackTimer = null
    }
    if (postPromptTimer) {
      clearTimeout(postPromptTimer)
      postPromptTimer = null
    }
    if (disposeListener) {
      disposeListener()
      disposeListener = null
    }
    restartApplication()
  }

  const activeMainSessionId = findActiveMainPromptSessionId()
  if (activeMainSessionId) {
    disposeListener = addAcpEventListener((event: AcpEvent) => {
      if (event.type === 'prompt-end' && event.sessionId === activeMainSessionId) {
        if (disposeListener) {
          disposeListener()
          disposeListener = null
        }
        if (!postPromptTimer && !executed) {
          postPromptTimer = setTimeout(triggerRestart, 450)
        }
      }
    })
    fallbackTimer = setTimeout(triggerRestart, 3000)
  } else {
    fallbackTimer = setTimeout(triggerRestart, 800)
  }

  return { alreadyScheduled: false, hasPendingUpdate: pending }
}

/**
 * 解析记忆类工具的作用域（mir_remember / mir_recall / mir_forget 共用）。
 * - `scope` 缺省为 `global`；**严格校验**：只接受 `"global"` / `"project"`，
 *   其它值（拼写错、数字、布尔、对象…）直接返回 `{ error }`，绝不静默降级成 global；
 * - `scope='project'` 时目标目录优先用 `projectPath`，缺省取渲染进程当前激活的项目。
 *   两者都拿不到时返回空 `projectPath`，由调用方报错。
 */
type MemoryScopeTarget =
  | { scope: 'global' | 'project'; projectPath: string; error?: undefined }
  | { scope?: undefined; projectPath?: undefined; error: string }

async function resolveMemoryScope(args: Record<string, unknown>): Promise<MemoryScopeTarget> {
  const raw = args.scope
  if (raw !== undefined && raw !== null && raw !== '') {
    if (raw !== 'global' && raw !== 'project') {
      return {
        error: `非法的 scope：${typeof raw === 'string' ? `"${raw}"` : JSON.stringify(raw)}（只接受 "global" 或 "project"）`
      }
    }
  }
  const scope: 'global' | 'project' = raw === 'project' ? 'project' : 'global'
  if (scope !== 'project') return { scope, projectPath: '' }
  const explicit = strArg(args, 'projectPath')
  if (explicit) return { scope, projectPath: explicit }
  try {
    const ui = (await callRenderer('get_state')) as {
      activeProjectId?: string | null
      projects?: Array<{ id?: string; path?: string; active?: boolean }>
    } | null
    const active =
      ui?.projects?.find((p) => p?.active) ?? ui?.projects?.find((p) => p?.id === ui?.activeProjectId)
    return { scope, projectPath: active?.path ?? '' }
  } catch {
    return { scope, projectPath: '' }
  }
}

async function executeTool(
  name: string,
  args: Record<string, unknown>,
  callerSessionId = ''
): Promise<{ text: string; isError?: boolean }> {
  try {
    switch (name) {
      // 1. 应用信息、设置、剪贴板、系统调用
      case 'mir_app_info': {
        const updater = getUpdaterInfo()
        const hotRuntime = getHotRuntimeInfo()
        return okText({
          name: app.getName(),
          version: updater.version,
          shellVersion: hotRuntime.shellVersion,
          isHotUpdated: hotRuntime.isHotUpdated,
          runtimeHash: hotRuntime.runtimeHash,
          vendorHash: hotRuntime.vendorHash,
          channel: updater.channel,
          isPackaged: updater.isPackaged,
          isDevRuntime: Boolean(process.env.ELECTRON_RENDERER_URL),
          isDefaultBrowser: app.isDefaultProtocolClient('http') && app.isDefaultProtocolClient('https'),
          hasPendingUpdate: updater.hasPendingUpdate,
          downloadedVersion: updater.downloadedVersion,
          pendingMode: updater.pendingMode,
          pendingDownloadBytes: updater.pendingDownloadBytes,
          harnessEngine: {
            name: 'pi-coding-agent',
            package: '@earendil-works/pi-coding-agent',
            codemodeEnabled: false,
            adapter: 'src/agent/piEngine.ts'
          },
          platform: process.platform,
          arch: process.arch,
          versions: {
            electron: process.versions.electron,
            node: process.versions.node,
            chrome: process.versions.chrome
          },
          paths: {
            appPath: app.getAppPath(),
            activeOutRoot: hotRuntime.activeOutRoot,
            userData: app.getPath('userData'),
            home: app.getPath('home'),
            documents: app.getPath('documents'),
            desktop: app.getPath('desktop'),
            downloads: app.getPath('downloads')
          }
        })
      }
      case 'mir_architecture': {
        const topic = strArg(args, 'topic') || 'all'
        return okText(
          getMirArchitecture(
            topic,
            allTools().map((t) => `${t.name}: ${t.description}`)
          )
        )
      }
      case 'mir_docs': {
        const action = strArg(args, 'action')
        if (action === 'list') return okText(listMirDocs())
        if (action === 'read') {
          const docName = strArg(args, 'name')
          if (!docName) return errText('缺少文档 name')
          return okText(readMirDoc(docName))
        }
        return errText(`未知文档操作：${action}`)
      }
      case 'mir_updater': {
        const action = strArg(args, 'action')
        if (action === 'status') return okText(getUpdaterInfo())
        if (action === 'check') {
          await checkForUpdateNow(true)
          return okText(getUpdaterInfo())
        }
        if (action === 'apply') {
          const info = getUpdaterInfo()
          if (!info.hasPendingUpdate) {
            return errText('当前没有已下载待安装的更新，请先执行 check 检查并下载更新。')
          }
          const scheduled = scheduleAppRestart()
          return okText({
            applying: true,
            alreadyScheduled: scheduled.alreadyScheduled,
            downloadedVersion: info.downloadedVersion
          })
        }
        if (action === 'set_auto_update') {
          const enabled = boolArg(args, 'enabled')
          if (enabled === undefined) return errText('缺少 enabled 参数')
          setAutoUpdate(enabled)
          return okText(getUpdaterInfo())
        }
        if (action === 'open_releases') {
          openReleasesPage()
          return okText({ opened: true })
        }
        if (action === 'list_releases') {
          // 不再打 GitHub REST API：未鉴权只有 60 次/小时，实测会被耗尽返回 403。
          // 改为解析 releases.atom（网页 feed，不带限流）+ 5 分钟内存缓存。
          try {
            const entries = await listReleasesFromAtom(10)
            // atom feed 不包含资产列表，assets 固定为空数组以保持原有返回结构。
            return okText(entries.map((r) => ({ ...r, assets: [] })))
          } catch (err) {
            return errText(
              `拉取 GitHub Releases 失败：${err instanceof Error ? err.message : String(err)}`
            )
          }
        }
        return errText(`未知更新操作：${action}`)
      }
      case 'mir_settings_get':
        return okText(await callRenderer('settings_get'))
      case 'mir_settings_set':
        return okText(await callRenderer('settings_set', { patch: args.patch ?? {} }))
      case 'mir_clipboard': {
        const action = strArg(args, 'action')
        if (action === 'read') return okText(clipboard.readText())
        if (action === 'write') {
          clipboard.writeText(strArg(args, 'text'))
          return okText({ written: true })
        }
        return errText(`未知剪贴板操作：${action}`)
      }
      case 'mir_open_external': {
        const target = strArg(args, 'path')
        if (!target) return errText('缺少 path')
        if (boolArg(args, 'revealInFolder')) {
          shell.showItemInFolder(target)
          return okText({ revealed: target })
        }
        const errMsg = await shell.openPath(target)
        if (errMsg) return errText(errMsg)
        return okText({ opened: target })
      }

      // 2. 全局感知、项目与标签页
      case 'mir_get_state': {
        const ui = await callRenderer('get_state')
        const acp = getAcpState()
        return okText({ version: getMirVersion(), ui, acpSessions: acp.sessions, acpAgents: acp.agents })
      }
      case 'mir_get_editor_context':
        return okText(await callRenderer('get_editor_context'))
      case 'mir_switch_project':
        return okText(await callRenderer('switch_project', { target: strArg(args, 'target') }))
      case 'mir_add_project': {
        const dirPath = strArg(args, 'path')
        if (!dirPath || !existsSync(dirPath)) return errText(`目录不存在：${dirPath}`)
        return okText(await callRenderer('add_project', { path: dirPath }))
      }
      case 'mir_manage_project': {
        const action = strArg(args, 'action')
        const target = strArg(args, 'target')
        if (action === 'rename') return okText(await callRenderer('rename_project', { target, name: strArg(args, 'name') }))
        if (action === 'pin') return okText(await callRenderer('pin_project', { target, pinned: boolArg(args, 'pinned') }))
        if (action === 'remove') return okText(await callRenderer('remove_project', { target }))
        return errText(`未知项目操作：${action}`)
      }
      case 'mir_open_file':
        return okText(
          await callRenderer('open_file', {
            filePath: strArg(args, 'filePath'),
            line: numArg(args, 'line'),
            projectId: strArg(args, 'projectId'),
            focus: boolArg(args, 'focus') ?? false
          })
        )
      case 'mir_open_diff':
        return okText(
          await callRenderer('open_diff', {
            filePath: strArg(args, 'filePath'),
            staged: boolArg(args, 'staged') ?? false,
            projectId: strArg(args, 'projectId'),
            focus: boolArg(args, 'focus') ?? false
          })
        )
      case 'mir_open_web': {
        const checked = validateHttpWebUrl(strArg(args, 'url'))
        if (!checked.ok) return errText(checked.error)
        const keep = boolArg(args, 'keep') === true
        const ownerTaskId = strArg(args, 'ownerTaskId')
        const res = await callRenderer('open_web', {
          url: checked.url,
          title: strArg(args, 'title') || undefined,
          projectId: strArg(args, 'projectId') || MIR_WORKSPACE_PROJECT_ID,
          focus: boolArg(args, 'focus') ?? false,
          keep,
          ...(ownerTaskId ? { ownerTaskId } : {})
        })
        return okText(res)
      }
      case 'mir_tab_manage':
        return okText(
          await callRenderer('tab_manage', {
            op: strArg(args, 'op'),
            projectId: strArg(args, 'projectId'),
            tabId: strArg(args, 'tabId'),
            title: strArg(args, 'title'),
            direction: strArg(args, 'direction'),
            focus: boolArg(args, 'focus') ?? false
          })
        )
      case 'mir_set_layout':
        return okText(
          await callRenderer('set_layout', {
            leftCollapsed: boolArg(args, 'leftCollapsed'),
            rightCollapsed: boolArg(args, 'rightCollapsed'),
            rightActivePanel: strArg(args, 'rightActivePanel') || undefined
          })
        )
      case 'mir_ui':
        return okText(
          await callRenderer('ui_action', {
            action: strArg(args, 'action'),
            section: strArg(args, 'section') || undefined
          })
        )
      case 'mir_window': {
        const action = strArg(args, 'action')
        if (action === 'restart') {
          const scheduled = scheduleAppRestart()
          return okText({
            ok: true,
            restarting: true,
            alreadyScheduled: scheduled.alreadyScheduled,
            hasPendingUpdate: scheduled.hasPendingUpdate
          })
        }
        const win = mainWindow()
        if (action === 'focus') {
          if (win.isMinimized()) win.restore()
          win.show()
          win.focus()
        } else if (action === 'minimize') {
          win.minimize()
        } else if (action === 'maximize') {
          win.maximize()
        } else if (action === 'unmaximize') {
          win.unmaximize()
        } else if (action === 'toggle_fullscreen') {
          win.setFullScreen(!win.isFullScreen())
        } else if (action === 'reload') {
          win.webContents.reload()
        } else if (action !== 'status') {
          return errText(`未知窗口操作：${action}`)
        }
        return okText({
          isFocused: win.isFocused(),
          isMinimized: win.isMinimized(),
          isMaximized: win.isMaximized(),
          isFullScreen: win.isFullScreen(),
          bounds: win.getBounds()
        })
      }
      case 'mir_default_browser': {
        const action = strArg(args, 'action')
        if (action === 'set') {
          const okHttp = app.setAsDefaultProtocolClient('http')
          const okHttps = app.setAsDefaultProtocolClient('https')
          return okText({
            ok: okHttp && okHttps,
            isDefaultBrowser: app.isDefaultProtocolClient('http') && app.isDefaultProtocolClient('https')
          })
        }
        if (action === 'status') {
          return okText({
            isDefaultBrowser: app.isDefaultProtocolClient('http') && app.isDefaultProtocolClient('https')
          })
        }
        return errText(`未知默认浏览器操作：${action}`)
      }
      case 'mir_notify':
        return okText(
          await callRenderer('notify', {
            text: strArg(args, 'text'),
            type: strArg(args, 'type') || 'info'
          })
        )

      // 3. 终端与 Git
      case 'mir_terminal_list':
        return okText(await callRenderer('terminal_list'))
      case 'mir_terminal_exec':
        return okText(
          await callRenderer('terminal_exec', {
            command: strArg(args, 'command'),
            projectId: strArg(args, 'projectId'),
            focus: boolArg(args, 'focus') ?? false
          })
        )
      case 'mir_terminal_close':
        return okText(await callRenderer('terminal_close', { tabId: strArg(args, 'tabId') }))
      case 'mir_git': {
        const cwd = strArg(args, 'cwd')
        const action = strArg(args, 'action')
        const arg = strArg(args, 'arg') || undefined
        if (!cwd || !existsSync(cwd)) return errText(`仓库目录不存在：${cwd}`)
        const res = await runGitCommand(cwd, action, arg)
        return okText(res ?? { ok: true })
      }

      // 4. ACP、多 Agent、历史与权限
      case 'mir_agent_monitor': {
        const action = strArg(args, 'action') || 'list'
        if (action === 'list') {
          const now = Date.now()
          const entries = getAgentMonitorSnapshot().map((entry) => ({
            ...entry,
            idleMs: Math.max(0, now - entry.lastActivityAt),
            ...(entry.startedAt ? { runningMs: Math.max(0, now - entry.startedAt) } : {}),
            ...(entry.retryInfo
              ? {
                  retryCountdownMs: Math.max(0, entry.retryInfo.nextRetryAt - now)
                }
              : {})
          }))
          return okText({ count: entries.length, entries })
        }
        const sessionId = strArg(args, 'sessionId')
        if (!sessionId) return errText(`action=${action} 需要传 sessionId`)
        if (action === 'retry_now') {
          const res = await retrySessionNow(sessionId)
          // 重启成功后把账本拉回来：派发失败（如模型 API 402）时任务被系统写成
          // blocked(environment)，retry 后没人改它，面板会一直挂「已阻塞」。
          // 复用 taskCoordinator 里的同一个 helper（不在这里复制恢复逻辑）：
          // 它只动 isSystemAutoBlockedTask 认定的系统阻塞，人工 / 待拍板 / 审批阻塞绝不碰；
          // 且与 prompt-start 入口幂等（先到的那个入口完成恢复，后到的如实回报 working）。
          if (res.ok && (res.action === 'restarted' || res.action === 'skipped_wait')) {
            const restored = restoreSystemBlockedTaskOnTurnStart(sessionId)
            return okText({
              ...res,
              taskId: restored?.taskId ?? null,
              taskRestored: restored?.restored === true,
              ...(restored ? { taskStatus: restored.status } : {})
            })
          }
          return okText(res)
        }
        if (action === 'cancel') {
          await cancelAcpPrompt(sessionId)
          return okText({ ok: true, cancelled: sessionId })
        }
        return errText(`未知 mir_agent_monitor 操作：${action}`)
      }
      case 'mir_list_agents': {
        const cfg = getAcpConfig()
        const builtin = getBuiltinHarnessAgent()
        return okText({
          // 内置引擎永远在首位且不可禁用（它是 MIR 本体），外部 ACP Agent 照常列出。
          // 用 `engine` / `builtin` 明确区分两者，避免调用方再靠 id 猜。
          configured: [
            {
              id: builtin.id,
              name: builtin.name,
              enabled: true,
              builtin: true,
              engine: 'builtin',
              engineDetail: 'pi-coding-agent (@earendil-works/pi-coding-agent)'
            },
            ...cfg.agents.map((a) => ({
              id: a.id,
              name: a.name,
              enabled: a.enabled !== false,
              builtin: false,
              engine: 'acp',
              engineDetail: 'acp-process'
            }))
          ],
          runtimes: getAcpAgents(),
          sessions: getAcpState().sessions
        })
      }
      case 'mir_acp_config':
        return okText({
          harnessEngine: {
            name: 'pi-coding-agent',
            package: '@earendil-works/pi-coding-agent',
            codemodeEnabled: false,
            adapter: 'src/agent/piEngine.ts',
            tools: ['read', 'edit', 'write', 'bash', 'grep', 'find', 'ls', 'mcp-custom-tools']
          },
          acp: getAcpConfig(),
          harness: readHarnessConfig()
        })
      case 'mir_acp_history': {
        const query = strArg(args, 'query') || undefined
        const roleRaw = strArg(args, 'role')
        const role =
          roleRaw === 'assistant-main' || roleRaw === 'assistant-branch' || roleRaw === 'worker' || roleRaw === 'all'
            ? roleRaw
            : 'all'
        const archivedRaw = strArg(args, 'archived')
        const archived =
          archivedRaw === 'active' || archivedRaw === 'archived' || archivedRaw === 'all' ? archivedRaw : 'all'
        const cwd = strArg(args, 'cwd') || undefined
        const since = numArg(args, 'since')
        const until = numArg(args, 'until')
        const limit = numArg(args, 'limit')
        const offset = numArg(args, 'offset')
        return okText(
          await queryAcpHistory({
            query,
            role,
            archived,
            cwd,
            since,
            until,
            limit,
            offset
          })
        )
      }
      case 'mir_spawn_agent': {
        const agentId = strArg(args, 'agentId')
        const cwd = strArg(args, 'cwd')
        if (!agentId) return errText('缺少 agentId')
        if (!cwd || !existsSync(cwd)) return errText(`目录不存在：${cwd}`)
        const detail = await createAcpSession(agentId, cwd, { origin: 'assistant' })
        return okText({ sessionId: detail.sessionId, agentId: detail.agentId, cwd: detail.cwd })
      }
      case 'mir_ask_agent': {
        const sessionId = strArg(args, 'sessionId')
        const prompt = strArg(args, 'prompt')
        if (!sessionId || !prompt) return errText('缺少 sessionId 或 prompt')
        return okText(await askAgentAndWait(sessionId, prompt))
      }
      case 'mir_acp_session_control': {
        const sessionId = strArg(args, 'sessionId')
        const action = strArg(args, 'action')
        if (!sessionId) return errText('缺少 sessionId')
        if (action === 'cancel') {
          await cancelAcpPrompt(sessionId)
          return okText({ cancelled: sessionId })
        }
        if (action === 'close') {
          await closeAcpSession(sessionId)
          return okText({ closed: sessionId })
        }
        return errText(`未知会话控制操作：${action}`)
      }
      case 'mir_acp_permissions': {
        const action = strArg(args, 'action')
        if (action === 'list') {
          const list = getPendingPermissions().map((req) => ({
            ...req,
            risk: classifyPermissionRisk(req.toolCall),
            taskId: getTaskRelatedIdForSession(req.sessionId) ?? null
          }))
          return okText(list)
        }
        if (action === 'resolve') {
          const requestId = strArg(args, 'requestId')
          if (!requestId) return errText('缺少 requestId')
          const optionId = strArg(args, 'optionId') || null
          const settled = settlePermission(requestId, optionId)
          return okText({ requestId, settled, optionId })
        }
        return errText(`未知权限操作：${action}`)
      }
      case 'mir_task': {
        const { store } = ensureTaskCoordinator()
        const action = strArg(args, 'action')
        try {
          if (action === 'list' || action === 'history') {
            const scope = action === 'history' ? 'history' : ((strArg(args, 'scope') as 'active' | 'all' | 'history') || 'active')
            return okText(
              listTasksForMcp(scope, undefined, {
                query: strArg(args, 'query') || undefined,
                limit: numArg(args, 'limit'),
                offset: numArg(args, 'offset')
              })
            )
          }
          const taskId = strArg(args, 'taskId')
          if (action === 'get') {
            if (!taskId) return errText('action=get 需要传 taskId')
            return okText(listTasksForMcp('active', taskId))
          }
          if (action === 'create') {
            const stageRaw = strArg(args, 'stage')
            const stage = stageRaw && TASK_STAGES.includes(stageRaw as AssistantTaskStage)
              ? (stageRaw as AssistantTaskStage)
              : undefined
            const kindRaw = strArg(args, 'kind')
            const explicitKind = kindRaw && TASK_KINDS.includes(kindRaw as AssistantTaskKind)
              ? (kindRaw as AssistantTaskKind)
              : undefined
            const parentTaskId = strArg(args, 'parentTaskId') || null
            const executorSessionId = strArg(args, 'executorSessionId') || null
            const kind: AssistantTaskKind | undefined =
              explicitKind ?? (parentTaskId ? 'step' : !executorSessionId ? 'requirement' : undefined)
            const created = store.createTask({
              goal: strArg(args, 'goal'),
              acceptance: strArg(args, 'acceptance') || undefined,
              kind,
              stage,
              parentTaskId,
              relatedTaskIds: Array.isArray(args.relatedTaskIds) ? (args.relatedTaskIds as string[]) : undefined,
              targetFiles: Array.isArray(args.targetFiles) ? (args.targetFiles as string[]) : undefined,
              executorAgentId: strArg(args, 'executorAgentId') || undefined,
              executorSessionId,
              executorCwd: strArg(args, 'executorCwd') || null,
              dependsOn: Array.isArray(args.dependsOn) ? (args.dependsOn as string[]) : undefined,
              checklist: args.checklist
            })
            return okText({ ok: true, task: store.toView(created) })
          }
          if (!taskId) return errText(`action=${action} 需要传 taskId`)
          if (action === 'check') {
            const index = numArg(args, 'checkIndex')
            const done = boolArg(args, 'checkDone')
            if (index === undefined || done === undefined) {
              return errText('action=check 需要传 checkIndex 与 checkDone')
            }
            const updated = store.updateTask(taskId, { check: { index, done } })
            return okText({ ok: true, task: store.toView(updated) })
          }
          if (action === 'update') {
            const stageRaw = strArg(args, 'stage')
            const stage = stageRaw && TASK_STAGES.includes(stageRaw as AssistantTaskStage)
              ? (stageRaw as AssistantTaskStage)
              : undefined
            const kindRaw = strArg(args, 'kind')
            const kind = kindRaw && TASK_KINDS.includes(kindRaw as AssistantTaskKind)
              ? (kindRaw as AssistantTaskKind)
              : undefined
            const updated = store.updateTask(taskId, {
              ...(typeof args.goal === 'string' ? { goal: args.goal } : {}),
              ...(typeof args.acceptance === 'string' ? { acceptance: args.acceptance } : {}),
              ...(kind ? { kind } : {}),
              ...(stage ? { stage } : {}),
              ...(args.parentTaskId !== undefined ? { parentTaskId: strArg(args, 'parentTaskId') || null } : {}),
              ...(Array.isArray(args.relatedTaskIds) ? { relatedTaskIds: args.relatedTaskIds as string[] } : {}),
              ...(Array.isArray(args.targetFiles) ? { targetFiles: args.targetFiles as string[] } : {}),
              ...(typeof args.executorAgentId === 'string' ? { executorAgentId: args.executorAgentId } : {}),
              ...(args.executorSessionId !== undefined ? { executorSessionId: strArg(args, 'executorSessionId') || null } : {}),
              ...(args.executorCwd !== undefined ? { executorCwd: strArg(args, 'executorCwd') || null } : {}),
              ...(Array.isArray(args.dependsOn) ? { dependsOn: args.dependsOn as string[] } : {}),
              ...(args.checklist !== undefined ? { checklist: args.checklist } : {}),
              ...(typeof args.blockedReason === 'string' ? { blockedReason: args.blockedReason } : {}),
              ...(args.attention && typeof args.attention === 'object' ? { attention: args.attention as never } : {})
            })
            return okText({ ok: true, task: store.toView(updated) })
          }
          if (action === 'transition') {
            const status = strArg(args, 'status') as (typeof TASK_STATUSES)[number]
            if (!TASK_STATUSES.includes(status)) return errText(`非法状态：${status}`)
            const updated = store.transitionTask(taskId, status, {
              actor: 'assistant',
              ...(strArg(args, 'waitingOn') ? { waitingOn: strArg(args, 'waitingOn') as never } : {}),
              ...(typeof args.blockedReason === 'string' ? { blockedReason: args.blockedReason } : {}),
              ...(args.attention && typeof args.attention === 'object' ? { attention: args.attention as never } : {}),
              ...(strArg(args, 'reason') ? { reason: strArg(args, 'reason') } : {}),
              ...(strArg(args, 'waiver') ? { waiver: strArg(args, 'waiver') } : {}),
              ...(status === 'done'
                ? { resolution: { kind: 'done', summary: strArg(args, 'summary') || strArg(args, 'reason') || '已完成' } }
                : {})
            })
            return okText({ ok: true, task: store.toView(updated) })
          }
          if (action === 'cascade_cancel') {
            const res = store.cascadeCancel(taskId, strArg(args, 'reason') || '用户取消', strArg(args, 'waiver') || undefined)
            return okText({ ok: true, ...res })
          }
          return errText(`未知 mir_task 操作：${action}`)
        } catch (err) {
          if (err instanceof TaskStoreError) {
            return okText({ ok: false, code: err.code, message: err.message, ...err.extra })
          }
          throw err
        }
      }
      case 'mir_task_dispatch': {
        const stageRaw = strArg(args, 'stage')
        const stage = stageRaw && TASK_STAGES.includes(stageRaw as AssistantTaskStage)
          ? (stageRaw as AssistantTaskStage)
          : undefined
        const kindRaw = strArg(args, 'kind')
        const kind = kindRaw && TASK_KINDS.includes(kindRaw as AssistantTaskKind)
          ? (kindRaw as AssistantTaskKind)
          : undefined
        const res = await dispatchAssistantTask({
          taskId: strArg(args, 'taskId') || undefined,
          goal: strArg(args, 'goal') || undefined,
          acceptance: strArg(args, 'acceptance') || undefined,
          kind,
          stage,
          parentTaskId: strArg(args, 'parentTaskId') || undefined,
          relatedTaskIds: Array.isArray(args.relatedTaskIds) ? (args.relatedTaskIds as string[]) : undefined,
          targetFiles: Array.isArray(args.targetFiles) ? (args.targetFiles as string[]) : undefined,
          checklist: args.checklist,
          dependsOn: Array.isArray(args.dependsOn) ? (args.dependsOn as string[]) : undefined,
          sessionId: strArg(args, 'sessionId') || undefined,
          agentId: strArg(args, 'agentId') || undefined,
          cwd: strArg(args, 'cwd') || undefined,
          prompt: strArg(args, 'prompt'),
          note: strArg(args, 'note') || undefined,
          queueToken: strArg(args, 'queueToken') || undefined
        })
        // 派发失败必须以 tool error 返回，避免模型把 { ok: false } 当成普通成功结果忽略掉
        if (res.ok === false) return { ...okText(res), isError: true }
        return okText(res)
      }
      case 'mir_worktree': {
        const action = strArg(args, 'action')
        const repoPath = strArg(args, 'repoPath')
        if (!repoPath) return errText('缺少 repoPath')
        if (action === 'list') {
          return okText({ ok: true, worktrees: await listManagedWorktrees(repoPath) })
        }
        if (action === 'create') {
          const slug = strArg(args, 'slug')
          if (!slug) return errText('action=create 需要传 slug')
          return okText(
            await createManagedWorktree({
              repoPath,
              slug,
              baseBranch: strArg(args, 'baseBranch') || undefined,
              symlinkNodeModules: boolArg(args, 'symlinkNodeModules')
            })
          )
        }
        if (action === 'remove') {
          return okText(
            await removeManagedWorktree({
              repoPath,
              worktreePath: strArg(args, 'worktreePath') || undefined,
              slug: strArg(args, 'slug') || undefined,
              deleteBranch: boolArg(args, 'deleteBranch'),
              force: boolArg(args, 'force')
            })
          )
        }
        return errText(`未知 mir_worktree 操作：${action}`)
      }
      case 'mir_read_agent': {
        const sessionId = strArg(args, 'sessionId')
        if (!sessionId) return errText('缺少 sessionId')
        return okText(
          readAgentConversationWithSpill(sessionId, {
            limit: numArg(args, 'limit'),
            maxChars: numArg(args, 'maxChars'),
            beforeIndex: numArg(args, 'beforeIndex'),
            messageIndex: numArg(args, 'messageIndex'),
            fromIndex: numArg(args, 'fromIndex'),
            toIndex: numArg(args, 'toIndex')
          })
        )
      }
      case 'mir_history_search': {
        return await runHistorySearch(args, callerSessionId)
      }
      case 'mir_history_read': {
        return runHistoryRead(args, callerSessionId)
      }

      // 5. 长期记忆
      case 'mir_remember': {
        const note = strArg(args, 'note')
        if (!note) return errText('记忆内容不能为空')
        const target = await resolveMemoryScope(args)
        if (target.error) return errText(target.error)
        const opts = {
          category: strArg(args, 'category') || undefined,
          replaceAll: boolArg(args, 'replaceAll') ?? false
        }
        if (target.scope === 'project') {
          if (!target.projectPath) {
            return errText('scope="project" 需要 projectPath，或先在 IDE 里激活一个项目')
          }
          try {
            const res = rememberProjectMemory(target.projectPath, note, opts)
            const warn = res.warning ? `\n⚠️ ${res.warning}` : ''
            return okText(
              (res.added
                ? `已记住（项目记忆 · ${res.path}，共 ${res.count} 条）：${note}`
                : `该记忆已存在（项目记忆 · ${res.path}，共 ${res.count} 条）：${note}`) + warn
            )
          } catch (err) {
            // 超预算：返回结构化溢出报告（章节占用 + 候选条目），而不是只报一句“未写入”
            if (err instanceof MemoryOverflowError) return errText(err.message)
            throw err
          }
        }
        try {
          const res = rememberAssistantMemory(note, opts)
          const warn = res.warning ? `\n⚠️ ${res.warning}` : ''
          return okText(
            (res.added ? `已记住（共 ${res.count} 条）：${note}` : `该记忆已存在（共 ${res.count} 条）：${note}`) + warn
          )
        } catch (err) {
          if (err instanceof MemoryOverflowError) return errText(err.message)
          throw err
        }
      }
      case 'mir_memory_compact': {
        // 整篇 Markdown 原样取用（不用 strArg，它会把缩进 / 首尾换行 trim 掉）
        const rawContent = typeof args.content === 'string' ? args.content : ''
        if (!rawContent.trim()) return errText('缺少合并后的记忆全文 content')
        const superseded = Array.isArray(args.superseded)
          ? args.superseded.map((item) => (typeof item === 'string' ? item : String(item ?? '')))
          : undefined
        const target = await resolveMemoryScope(args)
        if (target.error) return errText(target.error)
        const compactOpts = {
          content: rawContent,
          ...(superseded ? { superseded } : {}),
          note: strArg(args, 'note') || undefined,
          slug: strArg(args, 'slug') || undefined,
          force: boolArg(args, 'force') ?? false
        }
        try {
          if (target.scope === 'project') {
            if (!target.projectPath) {
              return errText('scope="project" 需要 projectPath，或先在 IDE 里激活一个项目')
            }
            return okText(compactProjectMemory(target.projectPath, compactOpts))
          }
          return okText(compactAssistantMemory(compactOpts))
        } catch (err) {
          if (err instanceof MemoryOverflowError) return errText(err.message)
          throw err
        }
      }
      case 'mir_recall': {
        const target = await resolveMemoryScope(args)
        if (target.error) return errText(target.error)
        if (target.scope === 'project') {
          if (!target.projectPath) {
            return errText('scope="project" 需要 projectPath，或先在 IDE 里激活一个项目')
          }
          const snap = readProjectMemory(target.projectPath)
          return okText({
            scope: 'project',
            projectPath: target.projectPath,
            path: snap.path,
            content: snap.content.trim() ? snap.content : '(该项目暂无项目记忆)',
            stats: snap.stats
          })
        }
        const snap = readAssistantMemory()
        return okText({
          content: snap.content.trim() ? snap.content : '(暂无长期记忆)',
          stats: snap.stats,
          archives: listMemoryArchives()
        })
      }
      case 'mir_forget': {
        const query = strArg(args, 'query')
        if (!query) return errText('请提供要遗忘的关键词或内容')
        const target = await resolveMemoryScope(args)
        if (target.error) return errText(target.error)
        if (target.scope === 'project') {
          if (!target.projectPath) {
            return errText('scope="project" 需要 projectPath，或先在 IDE 里激活一个项目')
          }
          const res = forgetProjectMemory(target.projectPath, query)
          return okText(
            res.removed > 0
              ? `已删除 ${res.removed} 条项目记忆（剩余 ${res.count} 条）`
              : '未找到匹配的项目记忆条目'
          )
        }
        const res = forgetAssistantMemory(query)
        return okText(res.removed > 0 ? `已删除 ${res.removed} 条记忆（剩余 ${res.count} 条）` : '未找到匹配的记忆条目')
      }
      case 'mir_memory_archive': {
        const action = strArg(args, 'action')
        if (action === 'list') return okText({ archives: listMemoryArchives() })
        const slug = strArg(args, 'slug')
        if (!slug) return errText('缺少归档标识 slug')
        if (action === 'read') return okText(readMemoryArchive(slug, numArg(args, 'offset') ?? 0))
        if (action === 'write') {
          return okText(writeMemoryArchive(slug, String(args.content ?? ''), boolArg(args, 'append') ?? false))
        }
        return errText(`未知归档操作：${action}`)
      }

      // 6. 网页标签页 CDP 抓包逆向、独立网页与截图
      case 'mir_browser_open': {
        const url = strArg(args, 'url')
        const ref = targetRefFromArgs(args)
        // 带 target：让该已登记标签页导航到新 URL，语义保持不变
        if (ref !== undefined) {
          return okText(await navigateTargetTab(url, undefined, ref, targetAccessFromArgs(args)))
        }
        // 无 target：统一在 mir-workspace 新建标签页，把 #N 返回给调用方
        const checked = validateHttpWebUrl(url)
        if (!checked.ok) return errText(checked.error)
        return okText(
          await callRenderer('open_web', {
            url: checked.url,
            projectId: MIR_WORKSPACE_PROJECT_ID,
            focus: false
          })
        )
      }
      case 'mir_browser_targets':
        return okText(listBrowserTargets({ includeForeign: boolArg(args, 'includeForeign') === true }))
      case 'mir_browser_attach': {
        const ref = targetRefFromArgs(args)
        if (ref === undefined) return errText('缺少 target（#N 标签编号）或 targetId')
        const access = targetAccessFromArgs(args)
        return okText(attachExistingTarget(undefined, ref, access))
      }
      case 'mir_browser_read': {
        const ref = targetRefFromArgs(args)
        const access = targetAccessFromArgs(args)
        const page = await readTargetPage(undefined, ref, access)
        // 读完即弃：只对 Mirai 自己开的标签生效，且需调用方没有显式 keep=true
        const disposition = await closeWebTabAfterRead({
          targetId: typeof page.targetId === 'number' ? page.targetId : undefined,
          keep: boolArg(args, 'keep') === true
        })
        return okText({ ...page, ...(disposition ? { autoClose: disposition } : {}) })
      }
      case 'mir_browser_eval':
        return okText(
          await evalTargetJs(strArg(args, 'code'), undefined, targetRefFromArgs(args), targetAccessFromArgs(args))
        )
      case 'mir_browser_network_list': {
        // 目标来源统一由 targetRefFromArgs 归一（旧 targetId 已包成 { kind: 'id' }），
        // 不再把裸 targetId 并行传下去 —— 双通道容易再次出现「数字被当编号」的语义漂移。
        const targetRef = targetRefFromArgs(args)
        const access = targetAccessFromArgs(args)
        if (boolArg(args, 'clear')) {
          clearTargetNetwork(undefined, targetRef, access)
          return okText({ cleared: true })
        }
        return okText(
          queryTargetNetwork({
            ref: targetRef,
            urlFilter: strArg(args, 'urlFilter') || undefined,
            method: strArg(args, 'method') || undefined,
            status: numArg(args, 'status'),
            resourceType: strArg(args, 'resourceType') || undefined,
            limit: numArg(args, 'limit'),
            includeForeign: access.includeForeign
          })
        )
      }
      case 'mir_browser_network_detail': {
        const requestId = strArg(args, 'requestId')
        if (!requestId) return errText('缺少 requestId')
        return okText(
          await getTargetNetworkDetail(requestId, undefined, targetRefFromArgs(args), targetAccessFromArgs(args))
        )
      }
      case 'mir_browser_ws_frames':
        return okText(
          queryTargetWsFrames({
            ref: targetRefFromArgs(args),
            limit: numArg(args, 'limit'),
            includeForeign: targetAccessFromArgs(args).includeForeign
          })
        )
      case 'mir_browser_cookies': {
        const urls = Array.isArray(args.urls)
          ? args.urls.filter((u): u is string => typeof u === 'string')
          : undefined
        return okText(
          await getTargetCookies(undefined, urls, targetRefFromArgs(args), targetAccessFromArgs(args))
        )
      }
      case 'mir_browser_set_headers': {
        const headers = (args.headers && typeof args.headers === 'object' ? args.headers : {}) as Record<string, string>
        await setTargetHeaders(headers, undefined, targetRefFromArgs(args), targetAccessFromArgs(args))
        return okText({ ok: true })
      }
      case 'mir_browser_screenshot':
        return okText(
          await captureTargetScreenshot(undefined, targetRefFromArgs(args), targetAccessFromArgs(args))
        )
      case 'mir_browser_close':
        return okText(closeBrowserTarget(undefined, targetRefFromArgs(args), targetAccessFromArgs(args)))
      case 'mir_browser_tabs': {
        const op = strArg(args, 'op')
        if (op === 'set_vertical') {
          const vertical = boolArg(args, 'vertical')
          if (vertical === undefined) return errText('op=set_vertical 时缺少 vertical 参数')
          return okText(await callRenderer('browser_set_vertical', { vertical }))
        }
        return okText(
          await callRenderer('browser_tabs', {
            op,
            tabId: strArg(args, 'tabId')
          })
        )
      }
      case 'mir_webpage_list':
        return okText(await callRenderer('webpage_list'))
      case 'mir_webpage_open':
        return okText(await callRenderer('webpage_open', { target: strArg(args, 'target') }))
      case 'mir_capture_screenshot': {
        const win = mainWindow()
        const image = await win.webContents.capturePage()
        mkdirSync(SCREENSHOT_DIR, { recursive: true })
        const filePath = join(SCREENSHOT_DIR, `mir-${Date.now()}.png`)
        writeFileSync(filePath, image.toPNG())
        const size = image.getSize()
        return okText({ path: filePath, width: size.width, height: size.height })
      }

      // 7. 插件、油猴脚本与远程控制
      case 'mir_plugins': {
        const action = strArg(args, 'action')
        if (action === 'list') return okText(listPluginsForRenderer())
        if (action === 'market_list') {
          return okText(
            await listMarketPlugins({
              forceRefresh: boolArg(args, 'forceRefresh'),
              query: strArg(args, 'query') || undefined,
              tag: strArg(args, 'tag') || undefined
            })
          )
        }
        if (action === 'market_sources') {
          const op = strArg(args, 'sourcesOp') || 'get'
          if (op === 'get') return okText(getMarketSources())
          if (op === 'reset') return okText(resetMarketSources())
          if (op === 'save') {
            const raw = Array.isArray(args.sources) ? (args.sources as PluginMarketSource[]) : null
            if (!raw) return errText('sourcesOp=save 时缺少 sources 数组')
            return okText(saveMarketSources(raw))
          }
          if (op === 'add') {
            const url = strArg(args, 'sourceUrl')
            if (!url) return errText('sourcesOp=add 时缺少 sourceUrl')
            const name = strArg(args, 'sourceName') || url
            const current = getMarketSources()
            const id = `custom-${Date.now()}`
            return okText(saveMarketSources([...current, { id, name, url, enabled: true }]))
          }
          return errText(`未知 sourcesOp：${op}`)
        }
        if (action === 'market_install') {
          const pluginId = strArg(args, 'pluginId')
          if (!pluginId) return errText('缺少 pluginId')
          return okText(await installFromMarket(pluginId))
        }
        if (action === 'install_dir') {
          const srcDir = strArg(args, 'srcDir')
          if (!srcDir) return errText('缺少 srcDir')
          return okText(await installPluginFromDir(srcDir))
        }
        if (action === 'install_git') {
          const gitUrl = strArg(args, 'gitUrl')
          if (!gitUrl) return errText('缺少 gitUrl')
          return okText(await installPluginFromGit(gitUrl, strArg(args, 'subPath'), strArg(args, 'branch') || undefined))
        }
        const pluginId = strArg(args, 'pluginId')
        if (!pluginId) return errText('缺少 pluginId')
        if (action === 'list_versions') {
          return okText(listPluginVersions(pluginId))
        }
        if (action === 'switch_version') {
          const versionKey = strArg(args, 'versionKey')
          if (!versionKey) return errText('缺少 versionKey')
          return okText(await switchPluginVersion(pluginId, versionKey))
        }
        if (action === 'enable') {
          await setPluginEnabled(pluginId, true)
          return okText({ pluginId, enabled: true })
        }
        if (action === 'disable') {
          await setPluginEnabled(pluginId, false)
          return okText({ pluginId, enabled: false })
        }
        if (action === 'uninstall') {
          return okText(await uninstallPlugin(pluginId))
        }
        return errText(`未知插件操作：${action}`)
      }
      case 'mir_userscripts': {
        const action = strArg(args, 'action')
        if (action === 'list') return okText(listUserScripts())
        if (action === 'backup') {
          const id = strArg(args, 'id')
          return okText(backupUserScripts(id || undefined))
        }
        if (action === 'list_backups') {
          const id = strArg(args, 'id')
          return okText(listUserScriptBackups(id || undefined))
        }
        if (action === 'restore') {
          const backupId = strArg(args, 'backupId')
          if (!backupId) return errText('缺少 backupId')
          return okText(await restoreUserScriptBackup(backupId))
        }
        if (action === 'install') {
          const source = strArg(args, 'source')
          if (!source) return errText('缺少 source')
          return okText(await installUserScript(source))
        }
        const id = strArg(args, 'id')
        if (!id) return errText('缺少 id')
        if (action === 'detail') {
          const detail = getUserScriptDetail(id)
          if (!detail) return errText(`未找到脚本：${id}`)
          return okText(detail)
        }
        if (action === 'save') {
          const source = strArg(args, 'source')
          if (!source) return errText('缺少 source')
          return okText(await saveUserScript(id, source))
        }
        if (action === 'enable') return okText(setUserScriptEnabled(id, true))
        if (action === 'disable') return okText(setUserScriptEnabled(id, false))
        if (action === 'refresh') return okText(await refreshUserScriptCache(id))
        if (action === 'remove') {
          removeUserScript(id)
          return okText({ id, removed: true })
        }
        return errText(`未知脚本操作：${action}`)
      }
      case 'mir_remote_control': {
        const action = strArg(args, 'action')
        if (action === 'status') return okText(getRemoteState())
        if (action === 'send_media') {
          const filePath = strArg(args, 'filePath')
          if (!filePath || !isAbsolute(filePath)) {
            return errText('action=send_media 需要传入本地文件绝对路径 filePath')
          }
          if (!existsSync(filePath) || !statSync(filePath).isFile()) {
            return errText(`文件不存在或不是普通文件：${filePath}`)
          }
          const rawChannel = strArg(args, 'channel') || 'qq'
          if (rawChannel !== 'qq') {
            return errText(`暂不支持通道「${rawChannel}」，当前仅支持 qq`)
          }
          const rawMediaType = strArg(args, 'mediaType') || 'auto'
          if (!['auto', 'image', 'file', 'video', 'voice'].includes(rawMediaType)) {
            return errText(`无效的 mediaType：${rawMediaType}`)
          }
          const caption = strArg(args, 'caption') || undefined
          const sent = await sendRemoteMedia({
            channel: 'qq',
            filePath,
            mediaType: rawMediaType as QqOutboundMediaType,
            caption
          })
          return okText({
            ...sent,
            message: `已通过 ${sent.channel.toUpperCase()} 发送 ${sent.mediaType}：${sent.fileName}`
          })
        }
        if (action === 'start_web') return okText(await startWebTunnel())
        if (action === 'stop_web') return okText(stopWebTunnel())
        if (action === 'start_feishu') return okText(await startFeishuBot())
        if (action === 'stop_feishu') return okText(stopFeishuBot())
        if (action === 'start_wechat') return okText(await startWechatClaw())
        if (action === 'stop_wechat') return okText(stopWechatClaw())
        if (action === 'start_telegram') return okText(await startTelegramBot())
        if (action === 'stop_telegram') return okText(stopTelegramBot())
        return errText(`未知远程控制操作：${action}`)
      }
      case 'mir_schedule': {
        const action = strArg(args, 'action')
        if (action === 'list') {
          return okText({
            jobs: listSchedules(),
            webhook: getScheduleWebhookInfo()
          })
        }
        if (action === 'webhook_info') {
          return okText(getScheduleWebhookInfo())
        }
        if (action === 'create') {
          const scheduleText = strArg(args, 'scheduleText')
          let kind = strArg(args, 'kind') as ScheduleKind
          let cronExpr = strArg(args, 'cronExpr') || undefined
          let intervalMs = numArg(args, 'intervalMs')
          let runAt = numArg(args, 'runAt')
          let naturalExpr: string | undefined

          if (scheduleText) {
            const parsed = parseNaturalSchedule(scheduleText)
            if (!parsed.ok) {
              return errText(`自然语言定时解析失败：${parsed.error}`)
            }
            if (!kind) kind = parsed.kind
            if (!cronExpr && parsed.kind === 'cron') cronExpr = parsed.cronExpr
            if (intervalMs === undefined && parsed.kind === 'interval') intervalMs = parsed.intervalMs
            if (runAt === undefined && parsed.kind === 'once') runAt = parsed.runAt
            naturalExpr = scheduleText
          }

          const input: ScheduleCreateInput = {
            name: strArg(args, 'name'),
            kind,
            enabled: boolArg(args, 'enabled'),
            cronExpr,
            intervalMs,
            runAt,
            naturalExpr,
            prompt: strArg(args, 'prompt'),
            targetAgentId: strArg(args, 'targetAgentId') || undefined,
            targetCwd: strArg(args, 'targetCwd') || undefined,
            webhookEnabled: boolArg(args, 'webhookEnabled'),
            webhookToken: strArg(args, 'webhookToken') || undefined,
            createdBy: 'assistant'
          }
          const created = createSchedule(input)
          const webhook = getScheduleWebhookInfo()
          return okText({
            ok: true,
            job: created,
            ...(created.webhookEnabled && webhook.baseUrl
              ? { webhookUrl: `${webhook.baseUrl}/hooks/schedule/${created.id}` }
              : {})
          })
        }
        const id = strArg(args, 'id')
        if (!id) return errText(`action=${action} 需要传 id`)
        if (action === 'update') {
          const scheduleText = strArg(args, 'scheduleText')
          const patch: ScheduleUpdateInput = {
            ...(typeof args.name === 'string' ? { name: args.name } : {}),
            ...(typeof args.enabled === 'boolean' ? { enabled: args.enabled } : {}),
            ...(typeof args.kind === 'string' ? { kind: args.kind as ScheduleKind } : {}),
            ...(typeof args.cronExpr === 'string' ? { cronExpr: args.cronExpr } : {}),
            ...(numArg(args, 'intervalMs') !== undefined ? { intervalMs: numArg(args, 'intervalMs') } : {}),
            ...(numArg(args, 'runAt') !== undefined ? { runAt: numArg(args, 'runAt') } : {}),
            ...(typeof args.prompt === 'string' ? { prompt: args.prompt } : {}),
            ...(typeof args.targetAgentId === 'string' ? { targetAgentId: args.targetAgentId } : {}),
            ...(typeof args.targetCwd === 'string' ? { targetCwd: args.targetCwd } : {}),
            ...(typeof args.webhookEnabled === 'boolean' ? { webhookEnabled: args.webhookEnabled } : {}),
            ...(typeof args.webhookToken === 'string' ? { webhookToken: args.webhookToken } : {})
          }
          if (scheduleText) {
            const parsed = parseNaturalSchedule(scheduleText)
            if (!parsed.ok) {
              return errText(`自然语言定时解析失败：${parsed.error}`)
            }
            if (!patch.kind) patch.kind = parsed.kind
            if (patch.cronExpr === undefined && parsed.kind === 'cron') patch.cronExpr = parsed.cronExpr
            if (patch.intervalMs === undefined && parsed.kind === 'interval') patch.intervalMs = parsed.intervalMs
            if (patch.runAt === undefined && parsed.kind === 'once') patch.runAt = parsed.runAt
            patch.naturalExpr = scheduleText
          }
          return okText({ ok: true, job: updateSchedule(id, patch) })
        }
        if (action === 'delete') {
          return okText(deleteSchedule(id))
        }
        if (action === 'trigger') {
          return okText(triggerSchedule(id, args.payload))
        }
        return errText(`未知定时任务操作：${action}`)
      }

      default:
        return errText(`未知工具：${name}`)
    }
  } catch (err) {
    return errText(err instanceof Error ? err.message : String(err))
  }
}

/* -------------------------------------------------------------------------- */
/* HTTP 控制桥生命周期                                                         */
/* -------------------------------------------------------------------------- */

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/**
 * 取出并校验项目记忆 IPC 的项目目录入参（`{ path }`）。
 * 必须是绝对路径且不含 `..`（由 projectMemory.normalizeProjectPath 强制）。
 */
function requireProjectMemoryPath(params?: { path?: string }): string {
  const p = typeof params?.path === 'string' ? params.path.trim() : ''
  if (!p) throw new Error('缺少项目路径 path')
  return p
}

export function registerAssistantIpc(): void {
  if (ipcRegistered) return
  ipcRegistered = true

  initTaskCoordinator()

  ipcMain.handle('assistant:result', (_e, result: AssistantCommandResult): void => {
    const entry = pendingCalls.get(result.requestId)
    if (!entry) return
    pendingCalls.delete(result.requestId)
    clearTimeout(entry.timer)
    if (result.ok) entry.resolve(result.data)
    else entry.reject(new Error(result.error || '渲染进程执行失败'))
  })

  ipcMain.handle('assistant:memory-get', () => readAssistantMemory())
  ipcMain.handle('assistant:memory-save', (_e, content: string) => writeAssistantMemory(content ?? ''))
  ipcMain.handle('assistant:memory-open-file', async () => {
    const filePath = ensureAssistantMemoryFile()
    await shell.openPath(filePath)
    return filePath
  })

  // 项目级记忆（~/.mir/project-memory/<slug>-<hash8>.md）：入参统一为 { path: 项目目录绝对路径 }
  ipcMain.handle('assistant:project-memory-get', (_e, params?: { path?: string }) =>
    readProjectMemory(requireProjectMemoryPath(params))
  )
  ipcMain.handle('assistant:project-memory-save', (_e, params?: { path?: string; content?: string }) =>
    writeProjectMemory(requireProjectMemoryPath(params), params?.content ?? '')
  )
  ipcMain.handle('assistant:project-memory-open-file', async (_e, params?: { path?: string }) => {
    const filePath = ensureProjectMemoryFile(requireProjectMemoryPath(params))
    await shell.openPath(filePath)
    return filePath
  })

  // 跨会话长期知识库（Knowledge Base）：索引 / 归档 CRUD / 条目级操作
  ipcMain.handle('assistant:memory-library-index', () => getMemoryLibraryIndex())
  ipcMain.handle('assistant:memory-archive-read', (_e, params?: { slug?: string }) =>
    readMemoryArchiveDoc(String(params?.slug ?? ''))
  )
  ipcMain.handle(
    'assistant:memory-archive-write',
    (_e, params?: { slug?: string; content?: string; revision?: string }) =>
      writeMemoryArchiveDoc(
        String(params?.slug ?? ''),
        String(params?.content ?? ''),
        typeof params?.revision === 'string' ? params.revision : undefined
      )
  )
  ipcMain.handle('assistant:memory-archive-delete', (_e, params?: { slug?: string }) =>
    deleteMemoryArchive(String(params?.slug ?? ''))
  )
  ipcMain.handle('assistant:memory-entry-apply', (_e, req?: MemoryEntryApplyRequest) =>
    applyMemoryEntryOp(req as MemoryEntryApplyRequest)
  )
  ipcMain.handle(
    'assistant:memory-reveal',
    (_e, params?: { scope?: string; slug?: string; projectKey?: string }) => {
      const scope = String(params?.scope ?? 'global')
      let target: string | null = null
      try {
        if (scope === 'archive') {
          target = readMemoryArchiveDoc(String(params?.slug ?? '')).path
        } else if (scope === 'project') {
          const key = String(params?.projectKey ?? '')
          const hit = getMemoryLibraryIndex().projects.find((p) => p.key === key)
          target = hit?.file ?? null
        } else {
          target = ensureAssistantMemoryFile()
        }
      } catch {
        target = null
      }
      if (target && existsSync(target)) {
        shell.showItemInFolder(target)
        return { ok: true, path: target }
      }
      return { ok: false, path: target ?? '' }
    }
  )

  ipcMain.handle('assistant:tasks-list', () => getTasksSnapshot())
  ipcMain.handle(
    'assistant:tasks-history',
    (_e, opts?: { query?: string; limit?: number; offset?: number }) => {
      const { store } = ensureTaskCoordinator()
      const q = typeof opts?.query === 'string' ? opts.query.trim().toLowerCase() : ''
      const limit = Math.min(200, Math.max(1, Math.floor(typeof opts?.limit === 'number' && Number.isFinite(opts.limit) ? opts.limit : 50)))
      const offset = Math.max(0, Math.floor(typeof opts?.offset === 'number' && Number.isFinite(opts.offset) ? opts.offset : 0))
      const allArchived = store.archivedTasks()
      const filtered = q
        ? allArchived.filter((t) => {
            const summary =
              t.resolution && typeof t.resolution === 'object' && 'summary' in t.resolution
                ? String((t.resolution as { summary?: string }).summary || '')
                : ''
            return (
              t.goal.toLowerCase().includes(q) ||
              t.taskId.toLowerCase().includes(q) ||
              (t.executorAgentId || '').toLowerCase().includes(q) ||
              summary.toLowerCase().includes(q) ||
              (t.executorSessionId || '').toLowerCase().includes(q)
            )
          })
        : allArchived
      const sliced = filtered.slice(offset, offset + limit)
      return {
        total: filtered.length,
        hasMore: offset + sliced.length < filtered.length,
        tasks: sliced.map((t) => store.toView(t, true))
      }
    }
  )
  ipcMain.handle(
    'assistant:task-action',
    (
      _e,
      taskId: string,
      action: AssistantTaskUiAction,
      opts?: AssistantTaskUiActionOptions
    ) => performUiTaskAction(taskId, action, opts)
  )
}

export async function ensureAssistantBridge(): Promise<void> {
  if (server) return
  token = randomBytes(24).toString('hex')

  // 任务链托管回收：任务终态时请渲染侧关闭该任务名下托管的 Mirai 网页标签（keep=true）。
  // 拿不到归属（未传 ownerTaskId）的标签不动，只靠工作区上限淘汰（保守）。
  setWebTabReclaimer(async (taskId: string) => {
    try {
      return await callRenderer('close_web_tabs_for_task', { taskId })
    } catch {
      // 渲染窗口未打开 / IPC 超时等：回收是尽力而为，不影响任务状态流转
      return { closed: [], reason: 'renderer-unavailable' }
    }
  })

  // 防回归告警：新增桥工具若忘记做主会话分类（既不在白名单、也未登记为已审计禁止），
  // 默认已被拒绝（安全），但必须显式提醒开发者补分类，避免主会话静默缺失能力。
  const audit = auditMainToolClassification()
  if (audit.unclassified.length) {
    console.warn(
      `[assistant-bridge] 以下桥工具未做主会话白名单分类（当前默认拒绝，请补 MAIN_ALLOWED_TOOLS / MAIN_ALLOWED_TOOL_ACTIONS / MAIN_REVIEWED_DENIED_TOOLS）：${audit.unclassified.join(', ')}`
    )
  }
  if (audit.staleTools.length) {
    console.warn(`[assistant-bridge] 分类清单里存在已下线的工具名，请清理：${audit.staleTools.join(', ')}`)
  }
  if (audit.unknownActions.length) {
    console.warn(`[assistant-bridge] action 白名单与 inputSchema 不一致：${audit.unknownActions.join(', ')}`)
  }

  await new Promise<void>((resolve, reject) => {
    const srv = http.createServer(async (req, res) => {
      const provided = String(req.headers['x-mir-token'] || '')
      if (provided !== token) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }))
        return
      }

      const url = new URL(req.url || '/', 'http://127.0.0.1')
      const callerRole = String(req.headers['x-mir-role'] || '')
      if (req.method === 'GET' && url.pathname === '/tools') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, data: toolsForRole(callerRole) }))
        return
      }

      if (req.method === 'POST' && url.pathname === '/call') {
        try {
          const body = JSON.parse(await readBody(req)) as {
            name?: string
            arguments?: Record<string, unknown>
          }
          const toolName = body.name || ''
          const callArgs = body.arguments || {}
          // 服务端二次强校验：不管模型是幻觉出未注册的工具名，还是绕过 /tools 清单直接打 /call，
          // 一律以白名单为准（默认拒绝）。callerRole 为空时保持历史宽松行为。
          if (callerRole) {
            const mainDenial = callerRole === 'assistant-main' ? mainToolDenialReason(toolName, callArgs) : null
            const workerDenied =
              callerRole !== 'assistant-main' && WORKER_DISALLOWED_TOOLS.has(toolName)
            if (mainDenial || workerDenied) {
              res.writeHead(200, { 'content-type': 'application/json' })
              res.end(
                JSON.stringify({
                  ok: true,
                  data: errText(
                    mainDenial ??
                      `工具 ${toolName} 仅限 Mirai 主会话编排使用，当前分支/Worker 会话不可调用。`
                  )
                })
              )
              return
            }
          }
          const effectiveArgs = applyRoleArgOverrides(toolName, callArgs, callerRole)
          // 剥掉 agent 侧注入的调用者会话 id（模型不可见；只作为「默认目标会话」）
          const stripped = stripCallerSessionId(effectiveArgs)
          const result = await executeTool(toolName, stripped.args, stripped.callerSessionId)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, data: result }))
        } catch (err) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: false,
              error: err instanceof Error ? err.message : String(err)
            })
          )
        }
        return
      }

      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'Not Found' }))
    })

    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      port = typeof addr === 'object' && addr ? addr.port : 0
      server = srv
      resolve()
    })
  })
}

export async function getMirControlMcpServer(role: AcpSessionRole = 'assistant-branch'): Promise<McpServer> {
  await ensureAssistantBridge()
  const shimPath = resolveActiveOutPath('main', 'assistant-mcp', 'index.js')
  return {
    name: 'mir-ide',
    command: process.execPath,
    args: [shimPath],
    env: [
      { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
      { name: 'NODE_PATH', value: buildAugmentedNodePath(process.env.NODE_PATH) },
      { name: 'MIR_ACTIVE_OUT_ROOT', value: getActiveOutRoot() },
      { name: 'MIR_CONTROL_URL', value: `http://127.0.0.1:${port}` },
      { name: 'MIR_CONTROL_TOKEN', value: token },
      { name: 'MIR_SESSION_ROLE', value: role }
    ]
  }
}

export function shutdownAssistantBridge(): void {
  shutdownTaskCoordinator()
  shutdownBrowserInspector()
  for (const [id, entry] of pendingCalls) {
    clearTimeout(entry.timer)
    entry.reject(new Error('App shutting down'))
    pendingCalls.delete(id)
  }
  if (server) {
    try {
      server.close()
    } catch {
      // ignore
    }
    server = null
    port = 0
  }
}
