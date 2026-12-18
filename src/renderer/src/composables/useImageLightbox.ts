import { reactive } from 'vue'

/**
 * 图片放大查看（lightbox）全局单例。
 *
 * 会话消息里的图片（用户贴图 / Markdown 图片 / 工具结果里的 Markdown 图片）与输入框
 * 贴图缩略图，都通过 `useImageLightbox().open(src, alt)` 打开同一个全屏遮罩，
 * 由 `<ImageLightbox />`（挂在 App.vue，Teleport 到 body）负责渲染。
 *
 * 设计取舍：
 * - 模块级 `reactive` 单例（与 `useContextMenu` 同构）：任何组件都能直接 open，不需要
 *   层层传 emit / provide，也不进 pinia（不进 devtools 持久化，避免把 base64 图片写进快照）。
 * - 全局 `keydown`（Escape 关闭 / +/-/0 缩放）在**首次 open 时绑定、close 时解绑**：
 *   平时不挂监听，不给全局键盘处理添负担；`capture: true` 保证比 App.vue 的
 *   `handleGlobalKey`（冒泡阶段）更早拿到事件，避免打开/关闭快捷键误触。
 * - 无按钮条 / 胶囊 / 工具栏（用户偏好：轻量纯文字），交互只有：点遮罩关闭、滚轮缩放、键盘。
 */

export interface ImageLightboxState {
  visible: boolean
  src: string
  alt: string
  /** 相对「自适应显示尺寸」的缩放倍率（1 = 自适应居中） */
  scale: number
  offsetX: number
  offsetY: number
}

export const IMAGE_LIGHTBOX_MIN_SCALE = 0.5
export const IMAGE_LIGHTBOX_MAX_SCALE = 5
export const IMAGE_LIGHTBOX_ZOOM_STEP = 0.25

const state = reactive<ImageLightboxState>({
  visible: false,
  src: '',
  alt: '',
  scale: 1,
  offsetX: 0,
  offsetY: 0
})

let keysBound = false

function clampScale(value: number): number {
  if (!Number.isFinite(value)) return 1
  return Math.min(IMAGE_LIGHTBOX_MAX_SCALE, Math.max(IMAGE_LIGHTBOX_MIN_SCALE, value))
}

function onKeydown(event: KeyboardEvent): void {
  if (!state.visible) return
  switch (event.key) {
    case 'Escape':
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    case '+':
    case '=':
      event.preventDefault()
      event.stopPropagation()
      zoomBy(IMAGE_LIGHTBOX_ZOOM_STEP)
      return
    case '-':
    case '_':
      event.preventDefault()
      event.stopPropagation()
      zoomBy(-IMAGE_LIGHTBOX_ZOOM_STEP)
      return
    case '0':
      event.preventDefault()
      event.stopPropagation()
      reset()
      return
    default:
      return
  }
}

function bindKeys(): void {
  if (keysBound || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  window.addEventListener('keydown', onKeydown, true)
  keysBound = true
}

function unbindKeys(): void {
  if (!keysBound || typeof window === 'undefined' || typeof window.removeEventListener !== 'function') return
  window.removeEventListener('keydown', onKeydown, true)
  keysBound = false
}

function reset(): void {
  state.scale = 1
  state.offsetX = 0
  state.offsetY = 0
}

function open(src: string, alt = ''): void {
  const value = (src || '').trim()
  if (!value) return
  state.src = value
  state.alt = alt || ''
  reset()
  state.visible = true
  bindKeys()
}

function close(): void {
  if (!state.visible) return
  state.visible = false
  state.src = ''
  state.alt = ''
  reset()
  unbindKeys()
}

function zoomBy(delta: number): void {
  if (!state.visible) return
  state.scale = clampScale(state.scale + delta)
}

/** 全局键盘是否应让位给 lightbox（App.vue 的 handleGlobalKey 开头短路用）。 */
export function imageLightboxIsOpen(): boolean {
  return state.visible
}

export function useImageLightbox(): {
  state: ImageLightboxState
  open: (src: string, alt?: string) => void
  close: () => void
  zoomBy: (delta: number) => void
  reset: () => void
} {
  return { state, open, close, zoomBy, reset }
}
