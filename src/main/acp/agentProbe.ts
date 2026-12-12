/**
 * 轻量探测外部/自定义 ACP Agent 启动命令是否可执行/可解析。
 *
 * 仅做可执行文件路径解析与占位符展开（不真正拉起长驻 ACP 子进程），
 * 避免对外部 CLI 产生副作用。
 */
import { accessSync, constants, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { AgentProbePayload, AgentProbeResult } from '../../shared/acp'
import { resolveExecutable } from '../../shared/commandPath'
import { expandPlaceholders } from './agentProcess'

function isExecutableFilePath(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) return false
    if (process.platform !== 'win32') {
      accessSync(filePath, constants.X_OK)
    }
    return true
  } catch {
    return false
  }
}

export function probeAgentCommand(payload: AgentProbePayload | undefined): AgentProbeResult {
  const rawCommand = typeof payload?.command === 'string' ? payload.command.trim() : ''
  if (!rawCommand) {
    return { ok: false, message: 'Command is empty' }
  }

  const expandedCommand = expandPlaceholders(rawCommand)
  const extraEnv: NodeJS.ProcessEnv = { ...process.env }
  if (payload?.env && typeof payload.env === 'object') {
    for (const [k, v] of Object.entries(payload.env)) {
      if (typeof v === 'string') {
        extraEnv[k] = expandPlaceholders(v)
      }
    }
  }

  // 若命令是绝对路径（含 {{EXEC_PATH}} 展开后）
  if (isAbsolute(expandedCommand)) {
    const resolved = resolveExecutable(expandedCommand, extraEnv)
    if (resolved && isExecutableFilePath(resolved)) {
      return { ok: true, resolvedPath: resolved }
    }
    if (isExecutableFilePath(expandedCommand)) {
      return { ok: true, resolvedPath: expandedCommand }
    }
    return { ok: false, message: `Executable not found: ${expandedCommand}` }
  }

  const resolved = resolveExecutable(expandedCommand, extraEnv)
  if (resolved) {
    return { ok: true, resolvedPath: resolved }
  }

  return {
    ok: false,
    message: `Command "${expandedCommand}" not found in PATH`
  }
}
