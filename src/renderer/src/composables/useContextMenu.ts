import { reactive } from 'vue'

export interface MenuItemDef {
  label?: string
  icon?: string
  action?: () => void | Promise<void>
  danger?: boolean
  disabled?: boolean
  separator?: boolean
  /**
   * 勾选型菜单项（开关类）：`true` 显示 ✓、`false` 不显示图标；
   * 不传则按普通菜单项渲染（用 `icon`）。
   */
  checked?: boolean
}

const menu = reactive({
  visible: false,
  x: 0,
  y: 0,
  items: [] as MenuItemDef[]
})

function show(e: MouseEvent, items: MenuItemDef[]) {
  e.preventDefault()
  e.stopPropagation()
  menu.visible = true
  menu.items = items
  // keep menu inside viewport
  const vw = window.innerWidth
  const vh = window.innerHeight
  const estimatedW = 200
  const estimatedH = items.length * 32
  menu.x = Math.min(e.clientX, vw - estimatedW)
  menu.y = Math.min(e.clientY, vh - estimatedH)
}

function close() {
  menu.visible = false
}

async function execute(item: MenuItemDef) {
  close()
  if (item.action) await item.action()
}

export function useContextMenu() {
  return { menu, show, close, execute }
}
