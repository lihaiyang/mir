/**
 * 把一个可能夹带 Vue 响应式代理的对象图「就地解包」成纯对象，供 IPC 结构化克隆使用。
 *
 * 为什么不能只用 `toRaw(...)`：
 * Vue 的响应式 setter 只把**被赋的那个值**解一层（`value = toRaw(value)`），但通过代理**读**出来的
 * 嵌套对象仍然是代理。像 store 里的 `existing.toolCall = { ...existing.toolCall }`（把代理属性摊平
 * 后再赋回去）就会把嵌套代理（如 `toolCall.content` 数组）留在原始对象图里。
 * 这种对象直接进 `ipcRenderer.invoke` 会抛 `DataCloneError`，所以必须在发送前递归解包。
 *
 * 成本：一次纯遍历，且在「没有残留代理」的常见情况下**不分配任何新容器**（返回原对象），
 * 因此对 8945 条 / 59.5MB 的 items 仍远低于改造前 `JSON.parse(JSON.stringify(...))` 的
 * 「stringify 59MB + parse 59MB」两次全量分配。
 *
 * 注意：只递归普通对象与数组；Date / Map / Set 等交给结构化克隆自己处理。
 */
import { toRaw } from 'vue'

export function unwrapReactiveDeep<T>(value: T): T {
  const raw = toRaw(value) as unknown

  if (Array.isArray(raw)) {
    let out: unknown[] | null = null
    for (let i = 0; i < raw.length; i += 1) {
      const current = raw[i]
      const next = unwrapReactiveDeep(current)
      if (next !== current) {
        if (!out) out = raw.slice()
        out[i] = next
      }
    }
    return (out ?? raw) as T
  }

  if (raw && typeof raw === 'object') {
    const proto = Object.getPrototypeOf(raw)
    if (proto === Object.prototype || proto === null) {
      const source = raw as Record<string, unknown>
      let out: Record<string, unknown> | null = null
      for (const key of Object.keys(source)) {
        const current = source[key]
        const next = unwrapReactiveDeep(current)
        if (next !== current) {
          if (!out) out = { ...source }
          out[key] = next
        }
      }
      return (out ?? raw) as T
    }
  }

  return raw as T
}
