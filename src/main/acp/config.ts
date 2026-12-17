/**
 * ACP 配置的加载 / 持久化。
 *
 * 存储在 electron-store 的 `acp` 键下。`agents[]` **只存外部 ACP Agent**：
 * 内置引擎 MIR Harness 是 MIR 本体（不可禁用、不可删除），不进数组，
 * 由 `getBuiltinHarnessAgent()` 合成描述符承载。
 */
import { getStore } from '../store'
import {
  BUILTIN_HARNESS_AGENT_ID,
  DEFAULT_ACP_CONFIG,
  getBuiltinHarnessAgent
} from '../../shared/acp'
import type { AcpAgentConfig, AcpAutoApprove, AcpConfig, AcpMcpServerConfig } from '../../shared/acp'

const BUILTIN_MIR_HARNESS_ID = BUILTIN_HARNESS_AGENT_ID

const STORE_KEY = 'acp'
const SCHEMA_VERSION_KEY = 'acpSchemaVersion'
/**
 * 配置结构版本；升级时用于一次性迁移旧的默认 Agent 列表。
 *
 * - v4：内置引擎 mir-harness 从 `agents[]` 中剔除（改为合成描述符），
 *   从此 `agents[]` 只存外部 ACP Agent。
 */
const ACP_CONFIG_VERSION = 4

/**
 * 0.2.10-dev 阶段曾内置过的 Agent 启动命令。
 * 升级到 ACP_CONFIG_VERSION=2 时，命中这些签名的条目会被新的默认项替换，
 * 用户自己新增/改过命令的条目则原样保留。
 */
/** 0.2.11 及更早版本的 mock agent 内置项；v3 迁移时替换为 MIR Harness */
const LEGACY_MOCK_SIGNATURE = 'node|{{APP_PATH}}/scripts/acp-mock-agent.mjs'

const LEGACY_DEFAULT_SIGNATURES = new Set([
  'node|{{APP_PATH}}/scripts/acp-mock-agent.mjs',
  'npx|@agentclientprotocol/claude-agent-acp@latest',
  'npx|@google/gemini-cli@latest|--experimental-acp',
  'npx|@zed-industries/codex-acp@latest',
  'npx|@github/copilot-language-server@latest|--acp',
  'npx|@qwen-code/qwen-code@latest|--acp|--experimental-skills',
  'npx|opencode-ai@latest|acp',
  'npx|@augmentcode/auggie@latest|--acp',
  'npx|@qoder-ai/qodercli@latest|--acp',
  'npx|openclaw|acp',
  'kiro-cli|acp',
  'hermes|acp'
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function asArgs(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((item): item is string => typeof item === 'string')
}

function asEnv(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined
  const env: Record<string, string> = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') env[key] = item
  }
  return Object.keys(env).length > 0 ? env : undefined
}

/** 归一化单个 Agent 配置；缺少 id/name/command 视为非法，返回 null */
function normalizeAgent(raw: unknown): AcpAgentConfig | null {
  if (!isRecord(raw)) return null
  const id = asString(raw.id)
  const name = asString(raw.name) ?? id
  const command = asString(raw.command)
  if (!id || !name || !command) return null

  const agent: AcpAgentConfig = {
    id,
    name,
    command,
    enabled: asBoolean(raw.enabled) ?? true
  }

  const args = asArgs(raw.args)
  if (args) agent.args = args

  const env = asEnv(raw.env)
  if (env) agent.env = env

  const description = asString(raw.description)
  if (description) agent.description = description

  const builtin = asBoolean(raw.builtin)
  if (builtin === true) agent.builtin = true

  return agent
}

/** 内置引擎不落盘：任何来源（旧数据 / 备份回灌）的 mir-harness 条目一律剔除 */
function stripBuiltinHarness(rawAgents: unknown): unknown {
  if (!Array.isArray(rawAgents)) return rawAgents
  return rawAgents.filter((item) => {
    if (!isRecord(item)) return true
    return asString(item.id) !== BUILTIN_MIR_HARNESS_ID
  })
}

/** 归一化 agent 列表并去重；不是数组时返回 null，便于区分「未配置」和「配置成空」 */
function normalizeAgents(rawAgents: unknown): AcpAgentConfig[] | null {
  if (!Array.isArray(rawAgents)) return null
  const agents: AcpAgentConfig[] = []
  const seen = new Set<string>()
  for (const raw of rawAgents) {
    const agent = normalizeAgent(raw)
    if (!agent || seen.has(agent.id)) continue
    agents.push(agent)
    seen.add(agent.id)
  }
  return agents
}

function normalizeMcpServer(raw: unknown): AcpMcpServerConfig | null {
  if (!isRecord(raw)) return null
  const id = asString(raw.id)
  const name = asString(raw.name) ?? id
  const command = asString(raw.command)
  if (!id || !name || !command) return null
  const server: AcpMcpServerConfig = {
    id,
    name,
    command,
    enabled: asBoolean(raw.enabled) ?? true
  }
  const args = asArgs(raw.args)
  if (args) server.args = args
  const env = asEnv(raw.env)
  if (env) server.env = env
  return server
}

function normalizeMcpServers(rawServers: unknown): AcpMcpServerConfig[] {
  if (!Array.isArray(rawServers)) return []
  const servers: AcpMcpServerConfig[] = []
  const seen = new Set<string>()
  for (const raw of rawServers) {
    const server = normalizeMcpServer(raw)
    if (!server || seen.has(server.id)) continue
    servers.push(server)
    seen.add(server.id)
  }
  return servers
}

function signatureOf(agent: AcpAgentConfig): string {
  return [agent.command, ...(agent.args ?? [])].join('|')
}

/**
 * 一次性迁移：用新的默认项替换旧的内置项，保留用户自建项。
 *
 * - v1 → v2：替换 12 个历史默认 Agent
 * - v2 → v3：把旧的内置 mock agent 换成内置的 MIR Harness（命令被用户改过的条目保留）
 * - v3 → v4：内置引擎从 `agents[]` 剔除（改为合成描述符），`agents[]` 只剩外部 Agent
 */
function migrateAgents(stored: AcpAgentConfig[], fromVersion: number): AcpAgentConfig[] {
  const seeded = seedAgents()
  const seededIds = new Set(seeded.map((agent) => agent.id))
  const custom = stored.filter((agent) => {
    const signature = signatureOf(agent)
    if (LEGACY_DEFAULT_SIGNATURES.has(signature)) return false
    if (fromVersion < 3 && signature === LEGACY_MOCK_SIGNATURE) return false
    return !seededIds.has(agent.id)
  })
  return [...seeded, ...custom]
}

/**
 * v3 → v4：把内置引擎条目从 `agents[]` 剔除（外部 Agent 原样保留）。
 *
 * 幂等：对已经干净的数据再跑一次结果完全一致。
 * `removedDisabled` 用于调用方在「用户曾把内置引擎关掉」时打一条恢复日志。
 */
function migrateToV4(agents: AcpAgentConfig[]): {
  agents: AcpAgentConfig[]
  removedDisabled: boolean
} {
  const builtin = agents.find((agent) => agent.id === BUILTIN_MIR_HARNESS_ID)
  return {
    agents: agents.filter((agent) => agent.id !== BUILTIN_MIR_HARNESS_ID),
    removedDisabled: builtin?.enabled === false
  }
}

function persistConfig(config: AcpConfig): void {
  getStore().set(STORE_KEY, config)
  getStore().set(SCHEMA_VERSION_KEY, ACP_CONFIG_VERSION)
}

/**
 * 内置引擎 MIR Harness 的描述符（合成，不落盘）。
 * 返回副本，调用方可以安全修改。
 */
export function getDefaultMirHarness(): AcpAgentConfig {
  return getBuiltinHarnessAgent()
}

function seedAgents(): AcpAgentConfig[] {
  // 走一遍归一化，保证默认项也带上 enabled=true 等默认值
  return normalizeAgents(DEFAULT_ACP_CONFIG.agents) ?? []
}

function normalizeAutoApprove(value: unknown, fallback: AcpAutoApprove): AcpAutoApprove {
  return value === 'ask' || value === 'safe' || value === 'allowAll' ? value : fallback
}

/** 读取完整配置。只有当 store 里没有可信的 agents 列表（首次运行 / 老版本数据）时才播种内置项 */
export function getAcpConfig(): AcpConfig {
  const config: AcpConfig = {
    agents: seedAgents(),
    autoApprovePermissions: DEFAULT_ACP_CONFIG.autoApprovePermissions,
    logTraffic: DEFAULT_ACP_CONFIG.logTraffic,
    smoothStreaming: DEFAULT_ACP_CONFIG.smoothStreaming,
    autoOpenModifiedFiles: DEFAULT_ACP_CONFIG.autoOpenModifiedFiles,
    restrictFsToWorkspace: false,
    mcpServers: []
  }

  const raw: unknown = getStore().get(STORE_KEY)
  if (!isRecord(raw)) return config

  // 显式落盘过的 agents 数组（包括用户删到空数组）一律原样尊重，不再补回内置项
  const agents = normalizeAgents(raw.agents)
  config.agents = agents ?? seedAgents()
  config.autoApprovePermissions = normalizeAutoApprove(
    raw.autoApprovePermissions,
    DEFAULT_ACP_CONFIG.autoApprovePermissions
  )
  config.logTraffic = asBoolean(raw.logTraffic) ?? DEFAULT_ACP_CONFIG.logTraffic
  config.smoothStreaming = asBoolean(raw.smoothStreaming) ?? DEFAULT_ACP_CONFIG.smoothStreaming
  config.autoOpenModifiedFiles =
    asBoolean(raw.autoOpenModifiedFiles) ?? DEFAULT_ACP_CONFIG.autoOpenModifiedFiles
  config.restrictFsToWorkspace = asBoolean(raw.restrictFsToWorkspace) ?? false
  config.mcpServers = normalizeMcpServers(raw.mcpServers)

  const defaultWorkingDirectory = asString(raw.defaultWorkingDirectory)
  if (defaultWorkingDirectory && defaultWorkingDirectory.trim()) {
    config.defaultWorkingDirectory = defaultWorkingDirectory
  }

  // 老版本落盘的 Agent 列表一次性迁移（v1→v2 历史默认项、v2→v3 mock→harness、v3→v4 剔除内置引擎）
  const version = asNumber(getStore().get(SCHEMA_VERSION_KEY)) ?? 1
  if (version < ACP_CONFIG_VERSION) {
    if (agents && version < 3) config.agents = migrateAgents(agents, version)
    const migrated = migrateToV4(config.agents)
    config.agents = migrated.agents
    if (migrated.removedDisabled) {
      console.warn('[acp] 内置引擎 mir-harness 曾被禁用，已自动恢复（内置引擎不可关闭）')
    }
    persistConfig(config)
  } else {
    // v4 及以后：幂等兜底 —— 任何来源（旧备份回灌 / 手写配置）混入的 mir-harness 条目一律剔除
    const cleaned = config.agents.filter((agent) => agent.id !== BUILTIN_MIR_HARNESS_ID)
    if (cleaned.length !== config.agents.length) {
      config.agents = cleaned
      persistConfig(config)
    }
  }

  return config
}

/** 合并 patch 后落盘，返回合并后的完整配置 */
export function setAcpConfig(patch: Partial<AcpConfig>): AcpConfig {
  const current = getAcpConfig()
  const next: AcpConfig = { ...current }

  if (patch.agents !== undefined) {
    // 兜底剔除内置引擎：它不可被写入 agents[]（备份回灌 / 旧客户端也会走这里）
    next.agents = normalizeAgents(stripBuiltinHarness(patch.agents)) ?? []
  }
  if (patch.autoApprovePermissions !== undefined) {
    next.autoApprovePermissions = normalizeAutoApprove(
      patch.autoApprovePermissions,
      current.autoApprovePermissions
    )
  }
  if (patch.logTraffic !== undefined) {
    next.logTraffic = patch.logTraffic === true
  }
  if (patch.smoothStreaming !== undefined) {
    next.smoothStreaming = patch.smoothStreaming === true
  }
  if (patch.autoOpenModifiedFiles !== undefined) {
    next.autoOpenModifiedFiles = patch.autoOpenModifiedFiles === true
  }
  if (patch.restrictFsToWorkspace !== undefined) {
    next.restrictFsToWorkspace = patch.restrictFsToWorkspace === true
  }
  if (patch.mcpServers !== undefined) {
    next.mcpServers = normalizeMcpServers(patch.mcpServers)
  }
  if (patch.defaultWorkingDirectory !== undefined) {
    const value = patch.defaultWorkingDirectory.trim()
    if (value) next.defaultWorkingDirectory = value
    else delete next.defaultWorkingDirectory
  }

  persistConfig(next)
  return next
}

/**
 * 按 id 查 Agent 配置。
 *
 * 内置引擎 `mir-harness` 不在 `agents[]` 里，但必须能查到合成描述符
 * （`sessionManager` 的 createSession / ensureAgentConnected 靠它，否则报「未知的 Agent」）。
 */
export function getAgentConfig(agentId: string): AcpAgentConfig | undefined {
  if (agentId === BUILTIN_MIR_HARNESS_ID) return getBuiltinHarnessAgent()
  return getAcpConfig().agents.find((agent) => agent.id === agentId)
}

/**
 * 启用的外部 Agent 列表。
 *
 * 内置引擎不在此列（它永远启用、不可禁用），需要它时直接用
 * `getBuiltinHarnessAgent()` 或 `getAgentConfig('mir-harness')`。
 */
export function getEnabledAgents(): AcpAgentConfig[] {
  return getAcpConfig().agents.filter((agent) => agent.enabled !== false)
}

/**
 * 恢复预置智能体（补回被删除的 DEFAULT_ACP_AGENTS 条目，不覆盖用户自定义项与已有项）。
 */
export function restoreDefaultAgents(): AcpConfig {
  const current = getAcpConfig()
  const existingIds = new Set(current.agents.map((a) => a.id))
  const missing = seedAgents().filter((a) => !existingIds.has(a.id))
  if (missing.length === 0) return current
  return setAcpConfig({ agents: [...current.agents, ...missing] })
}
