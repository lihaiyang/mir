/**
 * 左侧栏「固定区（项目 / 插件混排）+ 普通列表」的拖拽状态机。
 *
 * 从 LeftPane.vue 抽出来的原因：拖拽状态放在普通变量里（不能是 reactive ref，
 * 否则 dragStart/dragOver 期间触发 Vue 重渲染会在 Electron 里吞掉 drop 事件），
 * 抽成独立模块后离屏 Electron DOM 测试可以直接驱动同一份生产代码，而不是复刻一套。
 *
 * 只依赖 DOM 事件与 sidebarModel 的口径（orderKey），不读 store。
 */

export type DragGroup = 'pinned' | 'normal'

/** 可拖拽行：固定区条目（项目/插件混排）与普通列表行都归一到这一个形状。 */
export interface DragRow {
  key: string
  idx: number
  group: DragGroup
}

export interface PinnedDragOptions {
  /** 固定区当前顺序的 key 列表（含 `plugin:` 前缀）；Mirai 不在其中 */
  pinnedKeys: () => readonly string[]
  reorderPinned: (fromKey: string, toKey: string) => void
  reorderNormal: (fromKey: string, toKey: string) => void
}

export interface PinnedDragController {
  dragStart(e: DragEvent, row: DragRow): void
  dragOver(e: DragEvent, row: DragRow): void
  dragLeave(e: DragEvent): void
  dragDrop(row: DragRow): void
  dragEnd(): void
  /** 拖到 Mirai 行上：只可能落在固定区第一位（Mirai 之后） */
  dragOverMirai(e: DragEvent): void
  dragDropMirai(): void
  /** 父级 onDrop（丢在空白处）也要置位，避免 dragEnd 兜底把行挪到最后悬停的位置 */
  markDropHandled(): void
  clearIndicator(): void
}

/** 固定区行元素带 data-order-key（由 LeftPane 透传到两个行组件的根节点）。 */
function findPinnedRowEl(key: string): HTMLElement | null {
  // JSON.stringify 负责加引号并转义，避免 key 里的引号/反斜杠破坏选择器
  const sel = `.left-pinned [data-order-key=${JSON.stringify(key)}]`
  return document.querySelector(sel) as HTMLElement | null
}

export function createPinnedDragController(opts: PinnedDragOptions): PinnedDragController {
  let fromIdx = -1
  let fromKey = ''
  let fromGroup: DragGroup | '' = ''
  let lastDropKey = ''
  let lastDropGroup: DragGroup | '' = ''
  let lastDropTarget: HTMLElement | null = null
  let dropHandled = false

  function clearIndicator(): void {
    if (lastDropTarget) {
      lastDropTarget.classList.remove('drop-above', 'drop-below')
      lastDropTarget = null
    }
  }

  function resetState(): void {
    fromIdx = -1
    fromKey = ''
    fromGroup = ''
    lastDropKey = ''
    lastDropGroup = ''
    dropHandled = false
  }

  /** 把指示线挂到目标行上；above = 插到目标上方，否则下方 */
  function paintIndicator(el: HTMLElement, above: boolean): void {
    if (lastDropTarget !== el) {
      clearIndicator()
      lastDropTarget = el
    }
    el.classList.toggle('drop-above', above)
    el.classList.toggle('drop-below', !above)
  }

  function dragStart(e: DragEvent, row: DragRow): void {
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move'
      // 非空 payload：部分 Chromium 在 DataTransfer 没有任何数据时不会启动可用的拖拽会话
      e.dataTransfer.setData('text/plain', 'mir-reorder')
    }
    fromIdx = row.idx
    fromKey = row.key
    fromGroup = row.group
    lastDropKey = ''
    lastDropGroup = ''
    lastDropTarget = null
    dropHandled = false
    // body 打标 → 内嵌 <webview> 变 click-through，避免它抢走宿主拖拽会话
    document.body.classList.add('mir-dragging')
    const el = e.currentTarget as HTMLElement | null
    if (el?.classList) el.classList.add('drag-source')
  }

  function dragOver(e: DragEvent, row: DragRow): void {
    // 固定区与普通列表是两个互不相通的排序组：固定 / 取消固定是显式动作（图钉 / 右键），
    // 拖拽不会跨组改 pin 状态。
    if (fromGroup !== row.group) {
      lastDropKey = ''
      lastDropGroup = ''
      clearIndicator()
      return
    }
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
    lastDropKey = row.key
    lastDropGroup = row.group
    const el = e.currentTarget as HTMLElement
    // 指示线镜像重排语义：向下拖（fromIdx < idx）插到目标下方，向上拖插到目标上方
    paintIndicator(el, fromIdx > row.idx)
  }

  function dragLeave(e: DragEvent): void {
    // 只是移到同一行的子元素上时不要清指示线
    const related = e.relatedTarget as Node | null
    const current = e.currentTarget as HTMLElement
    if (related && current.contains(related)) return
    if (lastDropTarget === current) clearIndicator()
  }

  function dragDrop(row: DragRow): void {
    if (fromGroup === row.group && fromKey && fromKey !== row.key) {
      if (row.group === 'pinned') opts.reorderPinned(fromKey, row.key)
      else opts.reorderNormal(fromKey, row.key)
    }
    dropHandled = true
    resetState()
    clearIndicator()
  }

  function dragEnd(): void {
    // 安全网：drop 没在目标上触发时（例如被 webview 吞掉），用最后悬停的同组行收尾
    if (
      !dropHandled && fromKey && lastDropKey &&
      fromKey !== lastDropKey && fromGroup === lastDropGroup
    ) {
      if (fromGroup === 'pinned') opts.reorderPinned(fromKey, lastDropKey)
      else opts.reorderNormal(fromKey, lastDropKey)
    }
    resetState()
    clearIndicator()
    document.body.classList.remove('mir-dragging')
    // 固定区行与普通行都要清（drop 之后 fromGroup 已重置，不能按它选选择器，
    // 否则插件行的 drag-source（opacity 0.4）会残留）
    document.querySelectorAll('.left-item.drag-source, .left-plugin-item.drag-source')
      .forEach((el) => el.classList.remove('drag-source'))
  }

  function dragOverMirai(e: DragEvent): void {
    if (fromGroup !== 'pinned' || !fromKey) return
    const firstKey = opts.pinnedKeys()[0]
    // Mirai 恒在第一位：拖动项只能是「第一个固定项」时没有落点（不能插到 Mirai 之前）
    if (!firstKey || firstKey === fromKey) {
      clearIndicator()
      return
    }
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
    lastDropKey = firstKey
    lastDropGroup = 'pinned'
    const el = findPinnedRowEl(firstKey)
    if (el) paintIndicator(el, true)
  }

  function dragDropMirai(): void {
    const firstKey = opts.pinnedKeys()[0]
    if (fromGroup === 'pinned' && fromKey && firstKey && fromKey !== firstKey) {
      opts.reorderPinned(fromKey, firstKey)
    }
    dropHandled = true
    resetState()
    clearIndicator()
  }

  return {
    dragStart,
    dragOver,
    dragLeave,
    dragDrop,
    dragEnd,
    dragOverMirai,
    dragDropMirai,
    markDropHandled: () => { dropHandled = true },
    clearIndicator
  }
}
