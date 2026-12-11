/**
 * 「请先从左栏添加一个项目」引导提示的共享状态。
 *
 * 背景：这条提示原本只走 `mir-notification` → NotificationToast，而 toast 受
 * 设置里的 `showNotificationToasts` 开关约束（默认 false）。于是默认配置下
 * 在欢迎页按 ⌘T 是「零反应」—— 用户既没建出终端，也看不到任何原因。
 *
 * 现在改成两段式：
 *  - 首选：渲染进欢迎页的引导位（CenterPane），属于"用户此刻就该看到"的语义，
 *    完全不经过 toast 开关；
 *  - 兜底：欢迎页此刻没显示（浏览器 / 独立网页 / 远程面板占着中间区）时，用
 *    `force: true` 的 toast 硬穿透该开关，保证任何情况下都有可见反馈。
 *
 * CenterPane 通过 setNoProjectHintSurface() 报告引导位是否在场，App 据此选择路径，
 * 避免两边同时弹一遍。
 */
import { ref } from 'vue'

const surfaceReady = ref(false)
const visible = ref(false)
let hideTimer: ReturnType<typeof setTimeout> | null = null

function clearTimer(): void {
  if (hideTimer) {
    clearTimeout(hideTimer)
    hideTimer = null
  }
}

/** 欢迎页引导位是否已挂载（可作为提示的内联落点）。 */
export function setNoProjectHintSurface(ready: boolean): void {
  surfaceReady.value = ready
  if (!ready) visible.value = false
}

export function isNoProjectHintSurfaceReady(): boolean {
  return surfaceReady.value
}

export function showNoProjectHint(autoHideMs = 10000): void {
  visible.value = true
  clearTimer()
  hideTimer = setTimeout(() => {
    visible.value = false
    hideTimer = null
  }, autoHideMs)
}

export function dismissNoProjectHint(): void {
  clearTimer()
  visible.value = false
}

/** 供组件使用（CenterPane 渲染引导位，App 负责触发）。 */
export function useNoProjectHint() {
  return {
    noProjectHintVisible: visible,
    showNoProjectHint,
    dismissNoProjectHint,
    setNoProjectHintSurface
  }
}
