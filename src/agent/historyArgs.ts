/**
 * harness 侧「调用者会话 id」注入的纯函数层（无 electron / 无 Pi SDK 依赖，便于单测）。
 *
 * 为什么需要它：`mir_history_search` / `mir_history_read` 是主进程桥工具（MCP `mir-ide`），
 * 而 MCP 垫片只带 `x-mir-role`，主进程拿不到「当前正在对话的 sessionId」。
 * 因此在 agent 进程里，调用这两个桥工具前把当前 `session.sessionId` 作为
 * `__callerSessionId` 塞进参数（模型不可见）；主进程侧读取后立即剥掉，再走正常分发。
 */

/** 需要注入调用者会话 id 的桥工具名 */
export const HISTORY_TOOL_NAMES: ReadonlySet<string> = new Set(['mir_history_search', 'mir_history_read'])

export const CALLER_SESSION_ARG_KEY = '__callerSessionId'

/** 给历史检索类工具注入调用者会话 id（其它工具原样返回） */
export function injectCallerSessionId(
  toolName: string,
  args: Record<string, unknown>,
  sessionId: string
): Record<string, unknown> {
  if (!HISTORY_TOOL_NAMES.has(toolName)) return args
  if (!sessionId) return args
  return { ...args, [CALLER_SESSION_ARG_KEY]: sessionId }
}

/** 主进程侧剥离注入键（绝不透传给具体工具实现） */
export function stripCallerSessionId(args: Record<string, unknown>): {
  callerSessionId: string
  args: Record<string, unknown>
} {
  const raw = args[CALLER_SESSION_ARG_KEY]
  const callerSessionId = typeof raw === 'string' ? raw : ''
  if (!(CALLER_SESSION_ARG_KEY in args)) return { callerSessionId: '', args }
  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) {
    if (key === CALLER_SESSION_ARG_KEY) continue
    next[key] = value
  }
  return { callerSessionId, args: next }
}
