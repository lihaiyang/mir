/**
 * Pi Coding Agent 内核适配器（@earendil-works/pi-coding-agent）：
 *
 * 将 `AgentSession` 封装为 MIR Harness 的底层执行引擎，默认开启 Pi 原生 `codemode` 扩展，
 * 同时无缝桥接：
 * - `~/.mir-harness/config.json`（以及 `~/.pi/agent/` 原生认证与模型）
 * - `src/agent/mcp.ts` 注入的 MCP 工具（含 `mir-ide` 控制桥）
 * - ACP 权限审批（拦截 `write` / `edit` / `bash`）与流式事件映射
 */
import type {
  AgentSession,
  AgentSessionEvent,
  ToolDefinition
} from '@earendil-works/pi-coding-agent'
import type { ImageContent } from '@earendil-works/pi-ai/compat'
import type { HarnessConfig } from '../shared/harness'
import { resolveHarnessModel } from '../shared/harness'
import type { SessionMcpRegistry } from './mcp'
import type { ChatImage } from './types'

type PiModule = typeof import('@earendil-works/pi-coding-agent')

let cachedPi: PiModule | null = null

async function loadPi(): Promise<PiModule> {
  if (!cachedPi) {
    const dynamicImport = new Function('m', 'return import(m)') as (m: string) => Promise<PiModule>
    cachedPi = await dynamicImport('@earendil-works/pi-coding-agent')
  }
  return cachedPi
}

export interface PiEngineCallbacks {
  onTextDelta: (text: string) => void
  onThinkingDelta: (text: string) => void
  onToolStart: (toolCallId: string, toolName: string, args: Record<string, unknown>) => void
  onToolUpdate: (toolCallId: string, toolName: string, args: Record<string, unknown>, output: string) => void
  onToolEnd: (toolCallId: string, toolName: string, output: string, isError: boolean) => void
  onUsage: (inputTokens: number, outputTokens: number) => void
  checkPermission: (toolName: string, args: Record<string, unknown>) => Promise<void>
  /** 排队中的插话队列变化（用于在 UI 上显示「待投递 N 条」） */
  onQueueChange?: (pending: number) => void
}

export interface PiTurnResult {
  text: string
  reasoning: string
  cancelled: boolean
  errorMessage?: string
}

/** 插话投递方式，与 Pi 的 deliverAs 对齐 */
export type PiDeliveryMode = 'steer' | 'followUp'

function toPiImages(images: ChatImage[]): ImageContent[] {
  return images.map((img) => ({ type: 'image' as const, data: img.data, mimeType: img.mimeType }))
}

function extractToolText(result: unknown): string {
  if (!result || typeof result !== 'object') return String(result ?? '')
  const r = result as { content?: Array<{ type?: string; text?: string }> }
  if (Array.isArray(r.content)) {
    return r.content
      .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('\n')
  }
  return JSON.stringify(result)
}

function wrapWithPermission(
  rawDef: unknown,
  checkPermission: (toolName: string, args: Record<string, unknown>) => Promise<void>
): ToolDefinition {
  const def = rawDef as ToolDefinition
  return {
    ...def,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const args = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>
      await checkPermission(def.name, args)
      return def.execute(toolCallId, params, signal, onUpdate, ctx)
    }
  }
}

function buildMcpCustomTools(mcp: SessionMcpRegistry): ToolDefinition[] {
  return mcp.getSpecs().map((spec) => ({
    name: spec.name,
    label: spec.name,
    description: spec.description,
    promptSnippet: spec.description,
    parameters: spec.parameters as unknown as ToolDefinition['parameters'],
    async execute(toolCallId: string, params: unknown, signal: AbortSignal | undefined) {
      const args = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>
      const def = mcp.findTool(spec.name)
      if (!def) {
        return {
          content: [{ type: 'text' as const, text: `MCP 工具 ${spec.name} 不可用` }],
          details: { isError: true }
        }
      }
      const result = await def.run(
        { id: toolCallId, name: spec.name, arguments: JSON.stringify(args) },
        args,
        {
          cwd: process.cwd(),
          signal: signal ?? new AbortController().signal,
          mode: 'full',
          hasAllowance: () => true,
          rememberAllowance: () => {},
          fs: {
            readText: async () => '',
            writeText: async () => {}
          },
          requestPermission: async () => 'allow_once'
        }
      )
      return {
        content: [{ type: 'text' as const, text: result.text }],
        details: { isError: Boolean(result.isError) }
      }
    }
  }))
}

export class PiSessionEngine {
  private readonly cwd: string
  private readonly mcp: SessionMcpRegistry
  private readonly callbacks: PiEngineCallbacks
  private session: AgentSession | null = null
  private activeModelKey = ''
  private systemPromptText = ''

  constructor(params: {
    cwd: string
    mcp: SessionMcpRegistry
    callbacks: PiEngineCallbacks
  }) {
    this.cwd = params.cwd
    this.mcp = params.mcp
    this.callbacks = params.callbacks
  }

  private async ensureSession(
    config: HarnessConfig,
    sessionModelId: string,
    thoughtLevel: 'high' | 'max',
    systemPrompt: string
  ): Promise<AgentSession> {
    const pi = await loadPi()
    const resolved = resolveHarnessModel(config, sessionModelId)
    const modelKey = `${resolved.apiBase}|${resolved.apiKey}|${resolved.id}`

    if (this.session && this.activeModelKey === modelKey && this.systemPromptText === systemPrompt) {
      const thinkingLevel = thoughtLevel === 'max' ? 'high' : 'medium'
      if (this.session.thinkingLevel !== thinkingLevel) {
        this.session.setThinkingLevel(thinkingLevel)
      }
      return this.session
    }

    const agentDir = pi.getAgentDir()
    const modelRuntime = await pi.ModelRuntime.create()

    if (resolved.apiBase) {
      const configuredModels =
        config.models.length > 0 ? config.models : [{ id: resolved.id, name: resolved.id }]
      const models = configuredModels.map((m) => {
        const rm = resolveHarnessModel(config, m.id)
        return {
          id: rm.id,
          name: m.name || rm.id,
          reasoning: true,
          input: (rm.supportsImages ? ['text', 'image'] : ['text']) as ('text' | 'image')[],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: rm.contextWindow,
          maxTokens: rm.maxTokens
        }
      })
      modelRuntime.registerProvider('mir-harness', {
        baseUrl: resolved.apiBase,
        apiKey: resolved.apiKey || 'missing-key',
        api: 'openai-completions',
        models
      })
      if (resolved.apiKey) {
        await modelRuntime.setRuntimeApiKey('mir-harness', resolved.apiKey)
      }
    }

    const available = await modelRuntime.getAvailable()
    const model =
      available.find((m) => m.provider === 'mir-harness' && m.id === resolved.id) ??
      (resolved.id.includes('/')
        ? available.find(
            (m) =>
              m.provider === resolved.id.split('/')[0] &&
              m.id === resolved.id.split('/').slice(1).join('/')
          )
        : undefined) ??
      available[0]

    const settingsManager = pi.SettingsManager.inMemory({
      compaction: { enabled: true },
      retry: { enabled: true, maxRetries: 2 }
    })

    const loader = new pi.DefaultResourceLoader({
      cwd: this.cwd,
      agentDir,
      settingsManager,
      extensionFactories: [pi.createCodemodeExtension()],
      systemPromptOverride: () => systemPrompt
    })
    await loader.reload()

    const customTools: ToolDefinition[] = [
      pi.createReadToolDefinition(this.cwd) as unknown as ToolDefinition,
      pi.createGrepToolDefinition(this.cwd) as unknown as ToolDefinition,
      pi.createFindToolDefinition(this.cwd) as unknown as ToolDefinition,
      pi.createLsToolDefinition(this.cwd) as unknown as ToolDefinition,
      wrapWithPermission(pi.createEditToolDefinition(this.cwd), this.callbacks.checkPermission),
      wrapWithPermission(pi.createWriteToolDefinition(this.cwd), this.callbacks.checkPermission),
      wrapWithPermission(pi.createBashToolDefinition(this.cwd), this.callbacks.checkPermission),
      ...buildMcpCustomTools(this.mcp)
    ]

    const { session } = await pi.createAgentSession({
      cwd: this.cwd,
      agentDir,
      modelRuntime,
      model,
      thinkingLevel: thoughtLevel === 'max' ? 'high' : 'medium',
      noTools: 'builtin',
      customTools,
      resourceLoader: loader,
      sessionManager: pi.SessionManager.create(this.cwd),
      settingsManager
    })

    // 默认开启 Pi 的 codemode 工具，便于模型通过脚本编排工具调用
    const activeNames = session.getActiveToolNames()
    if (!activeNames.includes('codemode')) {
      session.setActiveToolsByName([...activeNames, 'codemode'])
    }

    this.session?.dispose()
    this.session = session
    this.activeModelKey = modelKey
    this.systemPromptText = systemPrompt
    return session
  }

  async runTurn(params: {
    text: string
    images: ChatImage[]
    config: HarnessConfig
    sessionModelId: string
    thoughtLevel: 'high' | 'max'
    systemPrompt: string
  }): Promise<PiTurnResult> {
    const session = await this.ensureSession(
      params.config,
      params.sessionModelId,
      params.thoughtLevel,
      params.systemPrompt
    )

    // 一次 run 里可能因为插话（steer）而跨多个 assistant turn，累加器按 run 维度记。
    let fullText = ''
    let fullReasoning = ''
    let errorMessage: string | undefined
    let aborted = false

    const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
      if (event.type === 'message_update') {
        const ae = event.assistantMessageEvent
        if (ae.type === 'text_delta' && ae.delta) {
          fullText += ae.delta
          this.callbacks.onTextDelta(ae.delta)
        } else if (ae.type === 'thinking_delta' && ae.delta) {
          fullReasoning += ae.delta
          this.callbacks.onThinkingDelta(ae.delta)
        }
        return
      }

      if (event.type === 'message_end') {
        const msg = event.message as {
          role?: string
          stopReason?: string
          errorMessage?: string
          usage?: { input?: number; output?: number }
        }
        if (msg?.role === 'assistant') {
          if (msg.usage) {
            this.callbacks.onUsage(
              Math.max(0, Math.round(msg.usage.input ?? 0)),
              Math.max(0, Math.round(msg.usage.output ?? 0))
            )
          }
          if (msg.stopReason === 'aborted') aborted = true
          if (msg.stopReason === 'error' && msg.errorMessage) {
            errorMessage = msg.errorMessage
          }
        }
        return
      }

      if (event.type === 'queue_update') {
        const pending =
          (event.steering?.length ?? 0) + (event.followUp?.length ?? 0)
        this.callbacks.onQueueChange?.(pending)
        return
      }

      if (event.type === 'tool_execution_start') {
        const args = (event.args && typeof event.args === 'object' ? event.args : {}) as Record<string, unknown>
        this.callbacks.onToolStart(event.toolCallId, event.toolName, args)
        return
      }

      if (event.type === 'tool_execution_update') {
        const args = (event.args && typeof event.args === 'object' ? event.args : {}) as Record<string, unknown>
        this.callbacks.onToolUpdate(
          event.toolCallId,
          event.toolName,
          args,
          extractToolText(event.partialResult)
        )
        return
      }

      if (event.type === 'tool_execution_end') {
        this.callbacks.onToolEnd(
          event.toolCallId,
          event.toolName,
          extractToolText(event.result),
          Boolean(event.isError)
        )
      }
    })

    try {
      const piImages = toPiImages(params.images)
      await session.prompt(params.text, piImages.length > 0 ? { images: piImages } : undefined)
      return {
        text: fullText,
        reasoning: fullReasoning,
        cancelled: aborted,
        errorMessage
      }
    } finally {
      unsubscribe()
    }
  }

  /**
   * 对话中插话：消息会在「当前 assistant turn 的工具调用跑完之后、下一次模型调用之前」送达。
   * 返回 false 表示当前没有任何进行中的 run（调用方应直接开新一轮）。
   */
  async steer(text: string, images: ChatImage[] = []): Promise<boolean> {
    const session = this.session
    if (!session) return false
    const disposition = await session.steer(text, toPiImages(images))
    return disposition === 'queued'
  }

  /** 做完手头所有事之后再处理（真正的排队）。 */
  async followUp(text: string, images: ChatImage[] = []): Promise<boolean> {
    const session = this.session
    if (!session) return false
    const disposition = await session.followUp(text, toPiImages(images))
    return disposition === 'queued'
  }

  /** 当前排队中的插话条数（steering + followUp） */
  pendingInputCount(): number {
    const session = this.session
    if (!session) return 0
    return session.getSteeringMessages().length + session.getFollowUpMessages().length
  }

  /** 撤回还没送达的插话，返回被撤回的文本 */
  clearQueuedInputs(): string[] {
    const session = this.session
    if (!session) return []
    const { steering, followUp } = session.clearQueue()
    return [...steering, ...followUp]
  }

  /** 一次只交付一条插话，避免多条插话挤在同一个 turn 边界里互相盖住 */
  async setOneAtATime(enabled: boolean): Promise<void> {
    const session = this.session
    if (!session) return
    try {
      session.setSteeringMode(enabled ? 'one-at-a-time' : 'all')
    } catch {
      // 老版本内核没有这个开关，忽略即可（等价于 all）
    }
  }

  async abort(): Promise<void> {
    if (this.session) {
      await this.session.abort()
    }
  }

  async compact(instructions?: string): Promise<string> {
    if (!this.session) return '当前会话尚未开始，无需压缩。'
    const result = await this.session.compact(instructions)
    return result.summary || '上下文已压缩。'
  }

  async reset(): Promise<void> {
    this.session?.dispose()
    this.session = null
    this.activeModelKey = ''
  }

  dispose(): void {
    this.session?.dispose()
    this.session = null
  }
}
