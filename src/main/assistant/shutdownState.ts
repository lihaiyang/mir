/**
 * 进程退出状态（主进程内单例，供任务编排判定「本次退出是否计划内」）。
 *
 * 背景：MIR 应用热更新 / 用户退出时，`before-quit` 会 `shutdownAcp()` 杀掉所有 ACP agent
 * 子进程，挂起中的 `connection.prompt()` 会以 `ACP connection closed` reject。若把它当成
 * 普通派发失败写成 `blocked(waitingOn='environment')`，重启后的 `startupReconcile` 只扫
 * `working` / `open`，任务就会永久沉底（既没有 `startup_recovery` 唤醒，也不在 watchdog
 * 巡检候选集里）。
 *
 * 因此退出前先置位本标记：退出过程中一律保持 `working`（仅记 `lastTurn.error`），交由下次
 * 启动的 `startupReconcile` 走既有 `working → open + startup_recovery` 恢复路径。
 *
 * 本模块零依赖（不 import electron），便于自测直接断言。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type ShutdownReason = 'apply-update' | 'user-quit' | 'relaunch'

export const SHUTDOWN_RECORD_FILE = 'last-shutdown.json'

let shuttingDown = false
let shutdownReason: ShutdownReason = 'user-quit'
let shutdownMarkedAt: number | null = null

export function markShuttingDown(reason: ShutdownReason = 'user-quit'): void {
  shuttingDown = true
  shutdownReason = reason
  shutdownMarkedAt = Date.now()
}

export function isShuttingDown(): boolean {
  return shuttingDown
}

export function getShutdownReason(): ShutdownReason {
  return shutdownReason
}

export function getShutdownMarkedAt(): number | null {
  return shutdownMarkedAt
}

/** 仅供自测复位（生产代码不要调用）。 */
export function resetShutdownState(): void {
  shuttingDown = false
  shutdownReason = 'user-quit'
  shutdownMarkedAt = null
}

/**
 * 把本次退出原因落盘（一行 JSON），供下次启动排查「上次是不是被更新重启打断的」。
 * 任何失败都不得影响退出流程。
 */
export function recordShutdownReason(stateDir: string, reason: ShutdownReason, at = Date.now()): void {
  try {
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(stateDir, SHUTDOWN_RECORD_FILE), JSON.stringify({ reason, at }) + '\n', 'utf8')
  } catch {
    // 落盘失败不影响退出
  }
}

export function readShutdownRecord(stateDir: string): { reason: string; at: number } | null {
  try {
    const raw = readFileSync(join(stateDir, SHUTDOWN_RECORD_FILE), 'utf8')
    const parsed = JSON.parse(raw) as { reason?: unknown; at?: unknown }
    if (typeof parsed?.reason !== 'string') return null
    return { reason: parsed.reason, at: typeof parsed.at === 'number' ? parsed.at : 0 }
  } catch {
    return null
  }
}
