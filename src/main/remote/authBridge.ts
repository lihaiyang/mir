/**
 * 交互式认证桥（**只在主进程**，永不跨 IPC）。
 *
 * 为什么要有这一层：连接池既要能被自动路径（终端 / 文件树 / Agent 按需自动连接）调用，
 * 又要能被用户手动连接调用，两者的认证语义**完全相反**：
 *   - 自动路径：绝不交互、绝不弹窗；任一跳需要人工 → 立刻 `auth-required`（永久错误）；
 *   - 手动路径：把「等指纹确认 / 等键盘交互输入 / 等手机推送确认」交回界面，
 *     用户取消立刻 abort（**不自动重试**，重复发起是风控源）。
 *
 * 连接池只认 {@link AuthBridge} 这一个接口，两条路径的差异全部收敛在实现里：
 *   - {@link DenyAuthBridge}：自动路径（全部立即返回，不发任何事件）；
 *   - `IpcAuthBridge`（在 `projectIpc.ts` 里，因为它要 `webContents.send`）：
 *     手动路径，事件走 `remote:auth-event`，答案走 `remote:auth-answer`。
 *
 * 硬红线（凭据安全）：本模块与桥的任何实现**都不得**把答案写进日志 / 落盘 / 错误文案；
 * 事件里只出现 prompt 文案与 `echo` 标记，永不回显答案。
 */
import type { RemoteAuthEvent, RemoteAuthHop, RemoteAuthPrompt } from '../../shared/remoteProject'

/** 主进程内部的事件载荷：`poolKey` / `sessionId` / `seq` 由 bridge 自己补齐。 */
export type AuthProgressEvent = Omit<RemoteAuthEvent, 'poolKey' | 'sessionId' | 'seq'>

/** 指纹确认请求（`role` 决定文案：跳板机的指纹 ≠ 目标机的指纹）。 */
export interface AuthHostKeyRequest {
  hop: RemoteAuthHop
  /** 一次性标识：确认答案必须带它回来（错配一律 stale） */
  promptId: string
  fingerprint: string
  previous?: string
  /** 人类阶段 deadline（毫秒） */
  deadlineMs: number
}

/** 键盘交互输入请求（多轮时 `round` 递增，界面只显示「第 N 轮」）。 */
export interface AuthPromptsRequest {
  hop: RemoteAuthHop
  /** 一次性标识：答案必须带它回来（错配一律 stale） */
  promptId: string
  prompts: RemoteAuthPrompt[]
  round: number
  deadlineMs: number
}

/** 「正在等待认证」推断态（等手机推送确认）。**不阻塞连接**、可取消。 */
export interface AuthWaitingRequest {
  hop: RemoteAuthHop
  hint?: string
  deadlineMs?: number
  cancellable?: boolean
}

export interface AuthBridge {
  /** 连接池键（事件里原样透传，界面按它聚合） */
  readonly poolKey: string
  /** 本次连接会话标识（`remote:auth-answer` 的第一个校验维度） */
  readonly sessionId: string
  /** false = 自动路径（绝不交互、绝不发事件）；true = 手动路径 */
  readonly interactive: boolean
  /** 用户取消信号：abort 后连接池必须立刻销毁 client 并以 `auth-cancelled` 结束 */
  readonly signal: AbortSignal
  /** 指纹确认：true = 信任并写回；false = 拒绝 */
  askHostKey(req: AuthHostKeyRequest): Promise<boolean>
  /** 键盘交互输入：返回逐条答案；`null` = 用户取消（**不自动重试**） */
  askPrompts(req: AuthPromptsRequest): Promise<string[] | null>
  /** 上报「等待认证」推断态 */
  notifyWaiting(req: AuthWaitingRequest): void
  /** 上报进度/终止类事件（chain-start / hop-start / hop-up / chain-failed / chain-cancelled） */
  notifyProgress(event: AuthProgressEvent): void
}

/**
 * 自动路径专用桥：**绝不交互**。
 *
 * - `askHostKey` → 立刻 `false`（连接池在非交互路径上根本不调它，指纹按 TOFU 码返回）；
 * - `askPrompts` → 立刻 `null`（连接池据此直接判 `auth-required`，**不发起**键盘交互）；
 * - `notifyWaiting` / `notifyProgress` → 空实现（自动路径绝不弹任何界面）。
 */
export class DenyAuthBridge implements AuthBridge {
  readonly poolKey: string
  readonly sessionId = 'auto'
  readonly interactive = false
  private readonly controller = new AbortController()
  readonly signal: AbortSignal

  constructor(poolKey = '') {
    this.poolKey = poolKey
    this.signal = this.controller.signal
  }

  askHostKey(): Promise<boolean> {
    return Promise.resolve(false)
  }

  askPrompts(): Promise<string[] | null> {
    return Promise.resolve(null)
  }

  notifyWaiting(): void {
    /* 自动路径不弹界面 */
  }

  notifyProgress(): void {
    /* 同上 */
  }
}

/** 这个桥是不是交互式的（自动路径一律 false）。 */
export function isInteractiveBridge(bridge: AuthBridge | undefined | null): boolean {
  return bridge?.interactive === true
}

/* --------------------------- IPC 侧的实现（可单测） --------------------------- */

interface PendingPrompt {
  promptId: string
  kind: 'host-key' | 'prompts'
  /** 挂起态事件（`remote:auth-snapshot` 面板重开时原样回放） */
  event: RemoteAuthEvent
  resolve: (value: { accept: boolean } | { answers: string[] | null }) => void
}

/**
 * 交互式认证桥（手动连接路径，主进程专用，**永不跨 IPC**）。
 *
 * 事件交给 `send`（生产里是 `webContents.send('remote:auth-event', …)`，**永不含答案**）；
 * 答案从 `remote:auth-answer` 进来，用 `sessionId + promptId` 双校验；`promptId` 一次性，
 * 用过即废（错配 / 重放一律 `stale`）。
 *
 * 刻意不 import electron：便于纯 Node 自测（错配 stale、取消、挂起态快照都能真跑）。
 */
export class IpcAuthBridge implements AuthBridge {
  readonly interactive = true
  readonly signal: AbortSignal
  private readonly controller = new AbortController()
  private seq = 0
  private readonly pending = new Map<string, PendingPrompt>()

  constructor(
    readonly poolKey: string,
    readonly sessionId: string,
    private readonly send: (event: RemoteAuthEvent) => void
  ) {
    this.signal = this.controller.signal
  }

  private emit(partial: AuthProgressEvent): RemoteAuthEvent {
    this.seq += 1
    const event: RemoteAuthEvent = {
      poolKey: this.poolKey,
      sessionId: this.sessionId,
      seq: this.seq,
      ...partial
    }
    try {
      this.send(event)
    } catch {
      /* 窗口已关：事件丢弃即可 */
    }
    return event
  }

  askHostKey(req: AuthHostKeyRequest): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const event = this.emit({
        kind: 'host-key',
        hop: req.hop,
        promptId: req.promptId,
        fingerprint: req.fingerprint,
        ...(req.previous ? { previous: req.previous } : {}),
        deadlineMs: req.deadlineMs,
        cancellable: true
      })
      this.pending.set(req.promptId, {
        promptId: req.promptId,
        kind: 'host-key',
        event,
        resolve: (value) => resolve('accept' in value && value.accept === true)
      })
    })
  }

  askPrompts(req: AuthPromptsRequest): Promise<string[] | null> {
    return new Promise<string[] | null>((resolve) => {
      const event = this.emit({
        kind: 'prompts',
        hop: req.hop,
        promptId: req.promptId,
        prompts: req.prompts,
        deadlineMs: req.deadlineMs,
        cancellable: true
      })
      this.pending.set(req.promptId, {
        promptId: req.promptId,
        kind: 'prompts',
        event,
        resolve: (value) => resolve('answers' in value ? value.answers : null)
      })
    })
  }

  notifyWaiting(req: AuthWaitingRequest): void {
    this.emit({
      kind: 'waiting',
      hop: req.hop,
      ...(req.hint ? { hint: req.hint } : {}),
      ...(req.deadlineMs ? { deadlineMs: req.deadlineMs } : {}),
      cancellable: req.cancellable !== false
    })
  }

  notifyProgress(event: AuthProgressEvent): void {
    this.emit(event)
  }

  /** 这个 `promptId` 是否还挂着（`remote:auth-answer` 的第一道校验）。 */
  hasPrompt(promptId: string): boolean {
    return this.pending.has(String(promptId ?? ''))
  }

  /** 渲染层的答案：`promptId` 一次性，用过即废（返回 false 即 stale）。 */
  answer(input: { promptId?: unknown; accept?: unknown; answers?: unknown }): boolean {
    const entry = this.pending.get(String(input?.promptId ?? ''))
    if (!entry) return false
    this.pending.delete(entry.promptId)
    if (entry.kind === 'host-key') {
      entry.resolve({ accept: input.accept === true })
    } else {
      const answers = Array.isArray(input.answers)
        ? (input.answers as unknown[]).map((value) => String(value ?? ''))
        : []
      entry.resolve({ answers })
    }
    return true
  }

  /** 用户点了取消：abort 信号 + 所有挂起请求立即落定。 */
  cancel(): void {
    this.controller.abort()
    this.settlePending()
  }

  /** 会话结束（无论成败）：清掉所有挂起请求，不留悬空 Promise。 */
  dispose(): void {
    this.settlePending()
  }

  private settlePending(): void {
    const entries = [...this.pending.values()]
    this.pending.clear()
    for (const entry of entries) {
      entry.resolve(entry.kind === 'host-key' ? { accept: false } : { answers: null })
    }
  }

  /** 当前挂起态（`remote:auth-snapshot`：面板重开时恢复）。 */
  pendingEvents(): RemoteAuthEvent[] {
    return [...this.pending.values()].map((entry) => entry.event)
  }
}
