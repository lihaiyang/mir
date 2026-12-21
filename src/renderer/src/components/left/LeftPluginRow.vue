<template>
  <!-- 左侧栏「插件（全局视图）」行（紧凑版：26px，无副标题、无 hairline 边框）。
       固定区与插件 Tab 列表共用同一份实现。 -->
  <div
    class="left-plugin-item"
    :class="{ active: view.active, pinned: view.pinned }"
    role="button"
    tabindex="0"
    :title="view.label"
    :data-order-key="orderKey"
    :draggable="draggable ? 'true' : 'false'"
    @click="$emit('activate')"
    @keydown.enter="$emit('activate')"
    @contextmenu="$emit('menu', $event)"
    @dragstart="$emit('dragstart', $event)"
    @dragover="$emit('dragover', $event)"
    @dragleave="$emit('dragleave', $event)"
    @drop="onDrop"
    @dragend="$emit('dragend')"
  >
    <span class="left-plugin-icon" :class="{ 'is-emoji': view.isEmoji }">
      <Icon :name="view.icon" :size="view.isEmoji ? 11 : 16" />
    </span>
    <span class="left-plugin-name">{{ view.label }}</span>
    <!-- 行尾动作组（齿轮 + 图钉）：在流内、常驻占位（margin-left:auto），只切 opacity → 零位移 -->
    <span class="left-plugin-actions">
      <button
        v-if="view.hasSettings"
        class="left-plugin-gear"
        type="button"
        :title="view.settingsTitle"
        :aria-label="view.settingsTitle"
        @click.stop="$emit('settings')"
      >
        <Icon name="settings" :size="12" />
      </button>
      <button
        class="left-plugin-pin"
        :class="{ pinned: view.pinned }"
        type="button"
        :title="view.pinTitle"
        :aria-label="view.pinTitle"
        @click.stop="$emit('pin')"
      >
        <Icon name="pin" :size="12" />
      </button>
    </span>
    <!-- 角标（红未读 / 灰「N 个标签」pill）：行的最后一个元素、贴右内边距 -->
    <span
      v-if="view.badge"
      class="left-plugin-badge"
      :class="view.badgeClass"
    >{{ view.badge }}</span>
  </div>
</template>

<script setup lang="ts">
import Icon from '../ui/Icon.vue'
import type { LeftPluginRowView } from './sidebarModel'

const props = defineProps<{
  view: LeftPluginRowView
  /** 固定区行可拖（Tab 列表里的插件行不可拖） */
  draggable?: boolean
  /** 统一顺序里的 key（plugin:<id>）—— 落在根节点 data-order-key 上 */
  orderKey?: string
}>()

const emit = defineEmits<{
  (e: 'activate'): void
  (e: 'menu', event: MouseEvent): void
  (e: 'settings'): void
  (e: 'pin'): void
  (e: 'dragstart', event: DragEvent): void
  (e: 'dragover', event: DragEvent): void
  (e: 'dragleave', event: DragEvent): void
  (e: 'drop', event: DragEvent): void
  (e: 'dragend'): void
}>()

/**
 * 只有固定区（draggable=true）的行才接管 drop（阻止冒泡 → 重排固定区）。
 * 插件 Tab 下方「未固定」的插件行没有 drop 监听，若也 stop 掉，OS 拖进来的文件 /
 * 浏览器标签就冒泡不到 .left-pane-inner 的 onDrop，导入/添加功能会失效。
 */
function onDrop(e: DragEvent): void {
  if (!props.draggable) return
  e.stopPropagation()
  emit('drop', e)
}
</script>

<style scoped>
.left-plugin-item {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 1px 2px 1px 8px;
  padding: 3px 10px;
  min-height: 26px;
  border-radius: var(--radius-sm);
  color: var(--text-primary);
  cursor: pointer;
  overflow: hidden;
  transition: background var(--transition-fast) ease;
}
.left-plugin-item:hover { background: var(--bg-hover); }
.left-plugin-item.active { background: var(--bg-active); }
.left-plugin-item.active::after {
  content: '';
  position: absolute;
  left: 3px;
  top: 50%;
  transform: translateY(-50%);
  width: 2.5px;
  height: 13px;
  border-radius: var(--radius-pill);
  background: var(--accent);
}
/* 拖拽中：半透明源行 + 落点处的 2px accent 插入指示线。
   指示线绝对定位、不改变行盒 → 拖拽中零布局跳动。 */
.left-plugin-item.drag-source { opacity: 0.4; }
.left-plugin-item.drop-above::before,
.left-plugin-item.drop-below::before {
  content: '';
  position: absolute;
  left: 4px;
  right: 4px;
  height: 2px;
  background: var(--accent-strong);
  border-radius: var(--radius-pill);
  pointer-events: none;
  z-index: 2;
}
.left-plugin-item.drop-above::before { top: 0; }
.left-plugin-item.drop-below::before { bottom: 0; }

.left-plugin-icon {
  width: 18px;
  height: 18px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: var(--text-secondary);
}
.left-plugin-item.active .left-plugin-icon { color: var(--accent-strong); }
.left-plugin-item.pinned .left-plugin-icon { color: var(--accent-strong); }
/* 插件 registerGlobal 传的 emoji（不在 icons.ts 里的 name）：套 18×18 圆角底板，
   让它与线性图标有同一视觉重量。 */
.left-plugin-icon.is-emoji {
  border-radius: 5px;
  background: var(--bg-tertiary);
  box-shadow: inset 0 0 0 1px var(--border-subtle);
}
.left-plugin-icon.is-emoji :deep(.mir-icon-emoji) {
  padding: 0;
  background: transparent;
  box-shadow: none;
}

.left-plugin-name {
  flex: 0 1 auto;
  min-width: 0;
  font-family: var(--font-ui);
  font-size: var(--text-sm);
  font-weight: 500;
  line-height: 1.35;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.left-plugin-item.active .left-plugin-name { font-weight: 600; }

.left-plugin-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  margin-left: auto;
  flex-shrink: 0;
  pointer-events: none;
}
.left-plugin-item:hover .left-plugin-actions,
.left-plugin-item:focus-visible .left-plugin-actions,
.left-plugin-item.pinned .left-plugin-actions { pointer-events: auto; }

.left-plugin-gear,
.left-plugin-pin {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-faint);
  cursor: pointer;
  opacity: 0;
  flex-shrink: 0;
  transition: opacity var(--transition-fast) ease, color var(--transition-fast) ease, background var(--transition-fast) ease;
}
.left-plugin-item:hover .left-plugin-gear,
.left-plugin-item:focus-visible .left-plugin-gear,
.left-plugin-item:hover .left-plugin-pin,
.left-plugin-item:focus-visible .left-plugin-pin,
.left-plugin-pin.pinned { opacity: 1; }
.left-plugin-pin.pinned { color: var(--accent-strong); }
.left-plugin-gear:hover,
.left-plugin-pin:hover { background: var(--bg-tertiary); color: var(--text-primary); }
.left-plugin-pin.pinned:hover { color: var(--accent-strong); }

.left-plugin-badge {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: var(--text-3xs);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.left-plugin-badge.is-danger {
  background: var(--text-danger, #f53f3f);
  color: var(--text-on-accent);
  font-weight: 700;
  min-width: 16px;
  height: 16px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0 5px;
  line-height: 1;
}
.left-plugin-badge.is-accent {
  background: var(--accent-soft);
  color: var(--accent);
}
</style>
