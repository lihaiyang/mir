/**
 * MCP Server 探测 / Harness 接口连通性测试的共享契约。
 *
 * Phase 2 P0 只落地「类型 + 常量」，不含任何实现：
 *   - 渲染层（设置面板工作流 A）通过 preload 暴露的
 *     `acpTestHarnessEndpoint` / `acpProbeMcpServer` 调用；
 *   - 主进程 handler 目前返回 `{ ok: false, error: 'not implemented' }`，
 *     真实实现由工作流 A 补齐。
 *
 * 之所以把契约放在 shared：preload / main / renderer 三端共用同一份类型，
 * 避免 A、B 两条工作流同时改 preload 抢通道。
 */
import type { AcpMcpServerConfig } from './acp'

/* -------------------------------------------------------------------------- */
/* Harness 接口连通性测试                                                       */
/* -------------------------------------------------------------------------- */

export interface HarnessEndpointTestPayload {
  /** 接口根地址，例如 https://api.example.com/v1 */
  baseUrl: string
  apiKey?: string
  timeoutMs?: number
}

export interface HarnessEndpointTestResult {
  ok: boolean
  /** 往返耗时（毫秒） */
  latencyMs?: number
  /** HTTP 状态码（拿到响应时） */
  status?: number
  /** 失败原因（ok === false 时） */
  error?: string
}

/* -------------------------------------------------------------------------- */
/* MCP Server 探测                                                             */
/* -------------------------------------------------------------------------- */

export interface McpServerProbePayload {
  server: AcpMcpServerConfig
  timeoutMs?: number
}

export interface McpServerProbeResult {
  ok: boolean
  /** 探测到的工具数量 */
  toolCount?: number
  /** 工具名列表（可能被截断，见 MCP_PROBE_MAX_TOOLS） */
  tools?: string[]
  /** 探测总耗时（毫秒） */
  durationMs?: number
  /** 失败原因（ok === false 时） */
  error?: string
}

/* -------------------------------------------------------------------------- */
/* 常量                                                                        */
/* -------------------------------------------------------------------------- */

/** Harness 接口测试默认超时（毫秒） */
export const HARNESS_TEST_DEFAULT_TIMEOUT_MS = 8000

/** MCP Server 探测默认超时（毫秒） */
export const MCP_PROBE_DEFAULT_TIMEOUT_MS = 10000

/** 单次探测最多回传的工具名数量（防止超大 server 打爆 IPC） */
export const MCP_PROBE_MAX_TOOLS = 200

/** 统一的「尚未实现」错误文案（P0 阶段主进程 handler 直接返回） */
export const PROBE_NOT_IMPLEMENTED_ERROR = 'not implemented'
