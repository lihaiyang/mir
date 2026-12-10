<template>
  <div class="settings-overlay" :class="{ 'is-maximized': maximized }" @click.self="onBackdropClick">
    <div
      class="settings-overlay-panel"
      :class="{ 'is-maximized': maximized, 'is-interacting': isInteracting }"
      :style="panelStyle"
      role="dialog"
      aria-modal="true"
    >
      <div
        class="settings-overlay-header"
        @mousedown="startMove"
        @dblclick="toggleMaximize"
      >
        <span class="settings-overlay-title">
          {{ mode === 'settings' ? t('common.settings') : t('plugins.title') }}
        </span>
        <div class="settings-overlay-actions" @mousedown.stop @dblclick.stop>
          <button
            class="settings-overlay-btn"
            type="button"
            :title="maximized ? t('common.restore', 'Restore') : t('common.maximize', 'Maximize')"
            @click="toggleMaximize"
           :aria-label="maximized ? t('common.restore', 'Restore') : t('common.maximize', 'Maximize')">
            <Icon :name="maximized ? 'minimize' : 'maximize'" :size="13" />
          </button>
          <button
            class="settings-overlay-btn settings-overlay-close"
            type="button"
            :title="t('common.close')"
            @click="close"
           :aria-label="t('common.close')">
            <Icon name="x" :size="14" />
          </button>
        </div>
      </div>

      <div class="settings-overlay-body">
        <SettingsTab v-if="mode === 'settings'" />
        <PluginManager
          v-else
          :initial-tab="uiStore.pluginManagerTab"
          :initial-market-category="uiStore.pluginMarketCategory"
        />
      </div>

      <!-- 8-direction macOS-style resize handles when not maximized -->
      <template v-if="!maximized">
        <div class="resize-handle resize-n" @mousedown.prevent="startResize($event, 'n')" />
        <div class="resize-handle resize-s" @mousedown.prevent="startResize($event, 's')" />
        <div class="resize-handle resize-e" @mousedown.prevent="startResize($event, 'e')" />
        <div class="resize-handle resize-w" @mousedown.prevent="startResize($event, 'w')" />
        <div class="resize-handle resize-ne" @mousedown.prevent="startResize($event, 'ne')" />
        <div class="resize-handle resize-nw" @mousedown.prevent="startResize($event, 'nw')" />
        <div class="resize-handle resize-sw" @mousedown.prevent="startResize($event, 'sw')" />
        <div class="resize-handle resize-se" @mousedown.prevent="startResize($event, 'se')">
          <span class="resize-grip" aria-hidden="true" />
        </div>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useUIStore, type OverlayMode } from '../stores/ui'
import SettingsTab from './SettingsTab.vue'
import PluginManager from './PluginManager.vue'
import Icon from './ui/Icon.vue'

defineProps<{ mode: OverlayMode }>()
const emit = defineEmits<{ close: [] }>()

const { t } = useI18n()
const uiStore = useUIStore()

const SIZE_STORAGE_KEY = 'mir:settingsOverlaySize'
const MIN_W = 680
const MIN_H = 480
const EDGE_MARGIN = 12
type ResizeDir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

function loadInitialRect(): { x: number; y: number; width: number; height: number } {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const maxW = Math.max(MIN_W, vw - EDGE_MARGIN * 2)
  const maxH = Math.max(MIN_H, vh - EDGE_MARGIN * 2)
  let width = Math.min(1240, Math.round(vw * 0.94))
  let height = Math.min(860, Math.round(vh * 0.90))
  try {
    const raw = localStorage.getItem(SIZE_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as { width?: number; height?: number }
      if (typeof parsed.width === 'number' && typeof parsed.height === 'number') {
        width = Math.max(MIN_W, Math.min(maxW, parsed.width))
        height = Math.max(MIN_H, Math.min(maxH, parsed.height))
      }
    }
  } catch {
    // ignore
  }
  const x = Math.max(EDGE_MARGIN, Math.round((vw - width) / 2))
  const y = Math.max(EDGE_MARGIN, Math.round((vh - height) / 2))
  return { x, y, width, height }
}

const rect = reactive(loadInitialRect())
const maximized = ref(false)
const isInteracting = ref(false)

const panelStyle = computed(() => {
  if (maximized.value) return {}
  return {
    left: `${rect.x}px`,
    top: `${rect.y}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`
  }
})

function toggleMaximize(): void {
  maximized.value = !maximized.value
}

function close() {
  emit('close')
}

let ignoreNextBackdropClick = false

function onBackdropClick(): void {
  if (ignoreNextBackdropClick) {
    ignoreNextBackdropClick = false
    return
  }
  close()
}

/* ── Window move (titlebar drag) ── */
let moveState: {
  startMouseX: number
  startMouseY: number
  startX: number
  startY: number
} | null = null

function startMove(e: MouseEvent): void {
  if (e.button !== 0 || maximized.value) return
  isInteracting.value = true
  moveState = {
    startMouseX: e.clientX,
    startMouseY: e.clientY,
    startX: rect.x,
    startY: rect.y
  }
  window.addEventListener('mousemove', onMoveDrag)
  window.addEventListener('mouseup', onInteractionEnd)
}

function onMoveDrag(e: MouseEvent): void {
  if (!moveState) return
  const dx = e.clientX - moveState.startMouseX
  const dy = e.clientY - moveState.startMouseY
  const maxX = Math.max(0, window.innerWidth - 120)
  const maxY = Math.max(0, window.innerHeight - 44)
  rect.x = Math.max(120 - rect.width, Math.min(maxX, moveState.startX + dx))
  rect.y = Math.max(0, Math.min(maxY, moveState.startY + dy))
}

/* ── macOS-style anchored 8-direction resize ── */
let resizeState: {
  dir: ResizeDir
  startMouseX: number
  startMouseY: number
  startX: number
  startY: number
  startW: number
  startH: number
} | null = null

function startResize(e: MouseEvent, dir: ResizeDir): void {
  if (e.button !== 0 || maximized.value) return
  isInteracting.value = true
  resizeState = {
    dir,
    startMouseX: e.clientX,
    startMouseY: e.clientY,
    startX: rect.x,
    startY: rect.y,
    startW: rect.width,
    startH: rect.height
  }
  window.addEventListener('mousemove', onResizeMove)
  window.addEventListener('mouseup', onInteractionEnd)
}

function onResizeMove(e: MouseEvent): void {
  const st = resizeState
  if (!st) return
  const dx = e.clientX - st.startMouseX
  const dy = e.clientY - st.startMouseY
  const vw = window.innerWidth
  const vh = window.innerHeight

  // Horizontal: anchor opposite edge
  if (st.dir.includes('e')) {
    const maxW = vw - EDGE_MARGIN - st.startX
    rect.width = Math.max(MIN_W, Math.min(maxW, st.startW + dx))
  } else if (st.dir.includes('w')) {
    const rightEdge = st.startX + st.startW
    const nextX = Math.max(EDGE_MARGIN, Math.min(rightEdge - MIN_W, st.startX + dx))
    rect.x = nextX
    rect.width = rightEdge - nextX
  }

  // Vertical: anchor opposite edge
  if (st.dir.includes('s')) {
    const maxH = vh - EDGE_MARGIN - st.startY
    rect.height = Math.max(MIN_H, Math.min(maxH, st.startH + dy))
  } else if (st.dir.includes('n')) {
    const bottomEdge = st.startY + st.startH
    const nextY = Math.max(EDGE_MARGIN, Math.min(bottomEdge - MIN_H, st.startY + dy))
    rect.y = nextY
    rect.height = bottomEdge - nextY
  }
}

function onInteractionEnd(): void {
  if (resizeState) {
    try {
      localStorage.setItem(
        SIZE_STORAGE_KEY,
        JSON.stringify({ width: rect.width, height: rect.height })
      )
    } catch {
      // ignore
    }
  }
  if (resizeState || moveState) {
    ignoreNextBackdropClick = true
    setTimeout(() => {
      ignoreNextBackdropClick = false
    }, 50)
  }
  moveState = null
  resizeState = null
  isInteracting.value = false
  window.removeEventListener('mousemove', onMoveDrag)
  window.removeEventListener('mousemove', onResizeMove)
  window.removeEventListener('mouseup', onInteractionEnd)
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    e.stopPropagation()
    close()
  }
}

onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  onInteractionEnd()
})
</script>

<style scoped>
.settings-overlay {
  position: fixed;
  inset: 0;
  z-index: 2000;
  background: var(--overlay);
  backdrop-filter: blur(6px);
  animation: overlay-in var(--transition-base) ease;
}
.settings-overlay-panel {
  position: fixed;
  display: flex;
  flex-direction: column;
  background: var(--bg-primary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-xl);
  box-shadow: var(--shadow-3);
  overflow: hidden;
  animation: modal-in var(--transition-base) var(--ease-out);
}
.settings-overlay-panel.is-interacting {
  user-select: none;
}
.settings-overlay-panel.is-maximized {
  left: 12px !important;
  top: 12px !important;
  width: calc(100vw - 24px) !important;
  height: calc(100vh - 24px) !important;
  border-radius: var(--radius-lg);
}
.settings-overlay-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 44px;
  padding: 0 10px 0 18px;
  background: var(--bg-secondary);
  border-bottom: 1px solid var(--border-hairline);
  flex-shrink: 0;
  user-select: none;
  cursor: grab;
  -webkit-app-region: no-drag;
}
.settings-overlay-header:active {
  cursor: grabbing;
}
.settings-overlay-title {
  font-size: var(--text-md);
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--text-primary);
}
.settings-overlay-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  cursor: default;
}
.settings-overlay-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
  cursor: pointer;
}
.settings-overlay-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.settings-overlay-body {
  flex: 1;
  min-height: 0;
  overflow: hidden;
}
.settings-overlay-body :deep(.settings-tab),
.settings-overlay-body :deep(.plugin-manager) {
  height: 100%;
}

/* 8-direction resize handles */
.resize-handle {
  position: absolute;
  z-index: 20;
}
.resize-n {
  top: 0;
  left: 12px;
  right: 12px;
  height: 8px;
  cursor: ns-resize;
}
.resize-s {
  bottom: 0;
  left: 12px;
  right: 12px;
  height: 8px;
  cursor: ns-resize;
}
.resize-e {
  top: 12px;
  right: 0;
  bottom: 12px;
  width: 8px;
  cursor: ew-resize;
}
.resize-w {
  top: 12px;
  left: 0;
  bottom: 12px;
  width: 8px;
  cursor: ew-resize;
}
.resize-nw {
  top: 0;
  left: 0;
  width: 14px;
  height: 14px;
  cursor: nwse-resize;
}
.resize-ne {
  top: 0;
  right: 0;
  width: 14px;
  height: 14px;
  cursor: nesw-resize;
}
.resize-sw {
  bottom: 0;
  left: 0;
  width: 14px;
  height: 14px;
  cursor: nesw-resize;
}
.resize-se {
  right: 0;
  bottom: 0;
  width: 16px;
  height: 16px;
  cursor: nwse-resize;
  display: flex;
  align-items: flex-end;
  justify-content: flex-end;
  padding: 3px;
}
.resize-grip {
  width: 8px;
  height: 8px;
  border-right: 2px solid var(--text-faint);
  border-bottom: 2px solid var(--text-faint);
  opacity: 0.65;
  border-bottom-right-radius: 2px;
}
.resize-se:hover .resize-grip {
  border-color: var(--accent);
  opacity: 1;
}
</style>
