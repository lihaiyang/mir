export type MacEditAction = 'copy' | 'paste' | 'cut' | 'selectAll' | 'undo' | 'redo'

export interface MacEditKeyEventLike {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  defaultPrevented: boolean
  target: EventTarget | null
}

export function isMacEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false
  const el = target as {
    tagName?: string
    readOnly?: boolean
    disabled?: boolean
    isContentEditable?: boolean
  }
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : ''
  if (tag === 'INPUT' || tag === 'TEXTAREA') {
    return !el.readOnly && !el.disabled
  }
  return Boolean(el.isContentEditable)
}

export function hasNonEmptySelection(selectionText: string | undefined | null): boolean {
  return typeof selectionText === 'string' && selectionText.length > 0
}

/**
 * 仅在 macOS 渲染进程/webview 冒泡阶段且事件未被页面或组件消费（!defaultPrevented）时，
 * 计算是否需要由主进程执行 webContents 级编辑兜底（copy / paste / cut / selectAll / undo / redo）。
 */
export function resolveMacEditFallbackAction(
  event: MacEditKeyEventLike,
  selectionText?: string | null
): MacEditAction | null {
  if (event.defaultPrevented) return null
  if (!event.metaKey || event.ctrlKey || event.altKey) return null

  const key = event.key.toLowerCase()
  const editable = isMacEditableTarget(event.target)

  if (!event.shiftKey) {
    if (key === 'c') {
      return editable || hasNonEmptySelection(selectionText) ? 'copy' : null
    }
    if (key === 'v') return editable ? 'paste' : null
    if (key === 'x') return editable ? 'cut' : null
    if (key === 'a') return editable ? 'selectAll' : null
    if (key === 'z') return editable ? 'undo' : null
    return null
  }

  if (key === 'z') return editable ? 'redo' : null
  return null
}
