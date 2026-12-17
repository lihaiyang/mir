/**
 * Client 实现：agent → client 的请求都从这里进来。
 *
 * 必选方法（requestPermission / sessionUpdate）转发给 sessionManager 注入的钩子；
 * 可选方法（fs / terminal）直接委派给 handlers。
 */
import type {
  Agent,
  Client,
  CreateTerminalRequest,
  CreateTerminalResponse,
  KillTerminalRequest,
  KillTerminalResponse,
  ReadTextFileRequest,
  ReadTextFileResponse,
  ReleaseTerminalRequest,
  ReleaseTerminalResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
  TerminalOutputRequest,
  TerminalOutputResponse,
  WaitForTerminalExitRequest,
  WaitForTerminalExitResponse,
  WriteTextFileRequest,
  WriteTextFileResponse
} from '@agentclientprotocol/sdk'
import { readTextFile, writeTextFile } from './handlers/fs'
import { requestPermission as handlePermissionRequest } from './handlers/permission'
import {
  createTerminal,
  killTerminal,
  releaseTerminal,
  terminalOutput,
  waitForTerminalExit
} from './handlers/terminal'

export interface AcpClientOptions {
  agentId: string
  onSessionUpdate: (notification: SessionNotification) => void
  requestPermission: (params: RequestPermissionRequest) => Promise<RequestPermissionResponse>
  /** Agent → 客户端的扩展通知（插话回执 / 送达 / 队列） */
  onExtNotification?: (method: string, params: Record<string, unknown>) => void
  /** Agent → 客户端的扩展方法（`mir/remote/*` 远程执行面） */
  onExtMethod?: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>
}

export class AcpClient implements Client {
  private readonly agentId: string
  private readonly onSessionUpdate: (notification: SessionNotification) => void
  private readonly permissionHandler: (
    params: RequestPermissionRequest
  ) => Promise<RequestPermissionResponse>
  private readonly extNotificationHandler?: (
    method: string,
    params: Record<string, unknown>
  ) => void
  private readonly extMethodHandler?: (
    method: string,
    params: Record<string, unknown>
  ) => Promise<Record<string, unknown>>
  private agent: Agent | null = null
  private connection: { extNotification: (method: string, params: Record<string, unknown>) => Promise<void> } | null =
    null

  constructor(options: AcpClientOptions) {
    this.agentId = options.agentId
    this.onSessionUpdate = options.onSessionUpdate
    this.permissionHandler = options.requestPermission
    this.extNotificationHandler = options.onExtNotification
    this.extMethodHandler = options.onExtMethod
  }

  /** ClientSideConnection 构造回调里注入，供后续需要主动调用 agent 的场景使用 */
  setAgent(agent: Agent): void {
    this.agent = agent
  }

  getAgent(): Agent | null {
    return this.agent
  }

  /**
   * 注入底层连接（`ClientSideConnection`），供主进程 → Agent 的 extNotification 推送用
   * （远程 exec 的流式输出走这里）。
   */
  setConnection(connection: {
    extNotification: (method: string, params: Record<string, unknown>) => Promise<void>
  }): void {
    this.connection = connection
  }

  /** 主进程 → Agent 的 extNotification 推送（失败只告警，不能让流式推送抛死调用方）。 */
  notify(method: string, params: Record<string, unknown>): void {
    const connection = this.connection
    if (!connection) return
    void connection.extNotification(method, params).catch(() => undefined)
  }

  async requestPermission(
    params: RequestPermissionRequest
  ): Promise<RequestPermissionResponse> {
    return this.permissionHandler(params)
  }

  async sessionUpdate(params: SessionNotification): Promise<void> {
    this.onSessionUpdate(params)
  }

  async extNotification(method: string, params: Record<string, unknown>): Promise<void> {
    this.extNotificationHandler?.(method, params)
  }

  /**
   * Agent → 客户端的扩展方法（`mir/remote/*` 远程执行面）。
   *
   * `ClientSideConnection` 的 requestHandler 在 default 分支会把未知方法转给 `client.extMethod`，
   * 所以这里实现它就能收到 Agent 的远程操作请求，无需新 socket、无需改 capability。
   */
  async extMethod(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.extMethodHandler) throw new Error(`客户端不支持扩展方法：${method}`)
    return this.extMethodHandler(method, params)
  }

  async readTextFile(params: ReadTextFileRequest): Promise<ReadTextFileResponse> {
    return readTextFile(params)
  }

  async writeTextFile(params: WriteTextFileRequest): Promise<WriteTextFileResponse> {
    return writeTextFile(params)
  }

  async createTerminal(params: CreateTerminalRequest): Promise<CreateTerminalResponse> {
    return createTerminal(params)
  }

  async terminalOutput(params: TerminalOutputRequest): Promise<TerminalOutputResponse> {
    return terminalOutput(params)
  }

  async waitForTerminalExit(
    params: WaitForTerminalExitRequest
  ): Promise<WaitForTerminalExitResponse> {
    return waitForTerminalExit(params)
  }

  async killTerminal(params: KillTerminalRequest): Promise<KillTerminalResponse> {
    return killTerminal(params)
  }

  async releaseTerminal(params: ReleaseTerminalRequest): Promise<ReleaseTerminalResponse> {
    return releaseTerminal(params)
  }
}
