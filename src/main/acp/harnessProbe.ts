/**
 * Harness 接口连通性测试（Phase 2 工作流 A）。
 *
 * 设置界面「模型与接口」页的「一键测试连接（测延迟）」按钮走这里：
 *   renderer → preload.acpTestHarnessEndpoint → ipcMain 'acp:test-harness-endpoint' → 本文件
 *
 * 设计要点：
 * 1. **强制超时**：AbortController + setTimeout，默认 {@link HARNESS_TEST_DEFAULT_TIMEOUT_MS}；
 *    超时一定中断请求，绝不让 IPC 悬挂（渲染层按钮会一直转圈）。
 * 2. **轻量请求**：只 GET 一次模型列表端点（`{baseUrl}/models` 或 `{baseUrl}/v1/models`），
 *    不建会话、不跑推理，避免测试动作产生计费。
 * 3. **不泄漏密钥**：API Key 只走 `Authorization: Bearer` 头，既不拼进 URL、也不写日志、
 *    更不会出现在返回的错误文案里（错误只包含状态码 / 网络错误原因）。
 * 4. 纯 Node 实现（fetch + AbortController），不 import electron，方便
 *    `scripts/harness-endpoint-probe-selftest.mjs` 用 esbuild 单独打包做离线自测。
 */
import {
  HARNESS_TEST_DEFAULT_TIMEOUT_MS,
  type HarnessEndpointTestPayload,
  type HarnessEndpointTestResult
} from '../../shared/mcpProbe'

/** 超时下限：再小也测不出真实延迟，只会一律报超时。 */
const MIN_TIMEOUT_MS = 1_000
/** 超时上限：渲染层可以传更小的值，但绝不允许把主进程挂到分钟级。 */
const MAX_TIMEOUT_MS = 60_000

/* --------------------------------- 工具 --------------------------------- */

function trimSlashes(value: string): string {
  return value.trim().replace(/\/+$/, '')
}

function normalizeTimeout(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(raw)))
  }
  return HARNESS_TEST_DEFAULT_TIMEOUT_MS
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  return typeof error === 'string' ? error : String(error)
}

function isAbortError(error: unknown): boolean {
  if (error instanceof Error) {
    return error.name === 'AbortError' || error.name === 'TimeoutError' || /abort|timeout/i.test(error.message)
  }
  return false
}

/**
 * 候选探测地址（按「最可能成功」排序）。
 *
 * - 地址已以 `/models` 结尾：直接用，不再拼版本段；
 * - 地址已带版本段（`/v1`、`/v1beta`）：补 `/models`；
 * - 裸域名：先试 `{base}/models`，再试 `{base}/v1/models`（OpenAI 兼容最常见）。
 */
export function harnessProbeCandidates(baseUrl: string): string[] {
  const base = trimSlashes(baseUrl)
  if (!base) return []
  const out: string[] = []
  const push = (url: string): void => {
    if (url && !out.includes(url)) out.push(url)
  }
  if (/\/models$/i.test(base)) {
    push(base)
    return out
  }
  push(`${base}/models`)
  if (!/\/v\d+(?:[a-z0-9.]*)?$/i.test(base)) push(`${base}/v1/models`)
  return out
}

interface ProbeAttempt {
  /** HTTP 状态码（拿到响应时才有） */
  status?: number
  /** 往返耗时（毫秒） */
  latencyMs: number
  /** 传输层失败原因（没拿到响应时才有） */
  transportError?: string
  /** 传输层失败是否因为超时 */
  timedOut?: boolean
}

async function probeOnce(url: string, apiKey: string | undefined, timeoutMs: number): Promise<ProbeAttempt> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  const startedAt = performance.now()
  try {
    const response = await fetch(url, { method: 'GET', headers, signal: controller.signal })
    const latencyMs = Math.round(performance.now() - startedAt)
    // 只要状态码，不需要响应体；显式取消，避免长连接挂着。
    void response.body?.cancel?.().catch(() => {})
    return { status: response.status, latencyMs }
  } catch (error) {
    const latencyMs = Math.round(performance.now() - startedAt)
    const timedOut = controller.signal.aborted || isAbortError(error)
    return {
      latencyMs,
      timedOut,
      transportError: timedOut ? `请求超时（${timeoutMs}ms）` : errorText(error)
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 测试接口连通性并返回延迟。
 *
 * 返回 `{ ok, latencyMs, status, error }`：
 * - 2xx → ok:true（附带 latencyMs / status）
 * - 401/403 → ok:false（鉴权失败，但仍带回 latencyMs / status，便于区分「网络不通」与「密钥错」）
 * - 404 → 继续试下一个候选地址；全部 404 → ok:false（地址可能不对）
 * - 5xx → ok:false（服务端错误）
 * - 传输层失败 / 超时 → ok:false（error 为可读原因）
 *
 * 任何情况下都不抛异常，也不把 apiKey 写进返回值。
 */
export async function testHarnessEndpoint(
  payload: HarnessEndpointTestPayload | undefined
): Promise<HarnessEndpointTestResult> {
  const baseUrl = typeof payload?.baseUrl === 'string' ? payload.baseUrl.trim() : ''
  const apiKey =
    typeof payload?.apiKey === 'string' && payload.apiKey.trim() ? payload.apiKey.trim() : undefined

  if (!baseUrl) return { ok: false, error: '请先填写接口地址' }
  if (!/^https?:\/\//i.test(baseUrl)) {
    return { ok: false, error: '接口地址需要以 http:// 或 https:// 开头' }
  }

  const timeoutMs = normalizeTimeout(payload?.timeoutMs)
  const candidates = harnessProbeCandidates(baseUrl)
  if (candidates.length === 0) return { ok: false, error: '没有可用的探测地址' }

  let lastAttempt: ProbeAttempt | undefined
  let sawNotFound = false
  let sawUnauthorized = false

  for (const url of candidates) {
    const attempt = await probeOnce(url, apiKey, timeoutMs)
    lastAttempt = attempt

    if (attempt.transportError) {
      // 超时没必要再试别的路径（同一主机，多试只会让按钮多转一个超时周期）。
      if (attempt.timedOut) {
        return { ok: false, latencyMs: attempt.latencyMs, error: attempt.transportError }
      }
      continue
    }

    const status = attempt.status ?? 0
    if (status === 401 || status === 403) {
      sawUnauthorized = true
      continue
    }
    if (status === 404) {
      sawNotFound = true
      continue
    }
    if (status >= 500) {
      return {
        ok: false,
        latencyMs: attempt.latencyMs,
        status,
        error: `服务端错误（HTTP ${status}），接口暂时不可用`
      }
    }
    if (status >= 200 && status < 300) {
      return { ok: true, latencyMs: attempt.latencyMs, status }
    }
    return {
      ok: false,
      latencyMs: attempt.latencyMs,
      status,
      error: `接口返回 HTTP ${status}`
    }
  }

  if (sawUnauthorized) {
    return {
      ok: false,
      latencyMs: lastAttempt?.latencyMs,
      status: 401,
      error: '鉴权失败（HTTP 401/403），请检查 API Key 是否正确、是否有权限'
    }
  }
  if (sawNotFound) {
    return {
      ok: false,
      latencyMs: lastAttempt?.latencyMs,
      status: 404,
      error: '接口返回 404，请确认地址是否为 OpenAI 兼容的 /v1 根地址'
    }
  }
  return {
    ok: false,
    latencyMs: lastAttempt?.latencyMs,
    error: lastAttempt?.transportError ?? '无法连接到接口，请检查地址与网络'
  }
}
