<template>
  <!-- 左侧栏「项目 / 网页 / 浏览器」行（紧凑版：26px，无副标题）。
       展示数据全部由 LeftPane 的 rowView() 组装成 view，本组件只负责画 + 抛事件，
       不直接读 store —— 固定区与 Tab 列表复用同一份行实现。 -->
  <div
    class="left-item"
    :class="{ active: view.active, pinned: view.pinned, 'needs-auth': view.needsAuth }"
    :data-order-key="orderKey"
    draggable="true"
    @click="$emit('activate')"
    @contextmenu="$emit('menu', $event)"
    @dragstart="$emit('dragstart', $event)"
    @dragover="$emit('dragover', $event)"
    @dragleave="$emit('dragleave', $event)"
    @drop.stop="$emit('drop', $event)"
    @dragend="$emit('dragend')"
  >
    <span class="item-icon">
      <!-- 网页 / 浏览器项目：走公共 <SiteIcon>（favicon → 字母底板 → globe 三级回退）；
           其余行保持原有线性图标。 -->
      <SiteIcon
        v-if="view.isSite"
        :url="view.siteUrl"
        :title="view.title"
        :favicon="view.siteFavicon"
        :size="16"
      />
      <Icon v-else :name="view.icon" :size="16" />
    </span>
    <span
      v-if="!editing"
      class="item-name"
      @dblclick.stop="$emit('edit-start')"
    >{{ view.title }}</span>
    <input
      v-else
      ref="editInput"
      class="item-name-input"
      :value="editValue"
      @input="$emit('edit-input', ($event.target as HTMLInputElement).value)"
      @blur="$emit('edit-commit')"
      @keydown.enter="$emit('edit-commit')"
      @keydown.esc="$emit('edit-cancel')"
      @click.stop
    />
    <!-- 远程项目标记：纯文字小字（不要胶囊），紧跟在项目名后面 -->
    <span v-if="view.remoteTag" class="item-remote-tag">{{ view.remoteTag }}</span>
    <!-- 副标题只在「有功能状态」时渲染（远程项目的等待确认 / 需认证 / 超时）；
         普通路径 / URL 这类重复信息一律不再显示。 -->
    <span v-if="view.subtitle" class="item-subtitle" :title="view.subtitleTitle">{{ view.subtitle }}</span>
    <!-- 「N 个标签」灰 pill：与未读红角标是两回事，排在动作组左侧 -->
    <span
      v-if="view.tabCount > 0"
      class="item-tab-count"
      :title="view.tabCountTitle"
    >{{ view.tabCount }}</span>
    <!-- 行尾动作组（机器人 + 置顶）：常驻占位、只切 opacity —— hover 时零位移，
         不再用 padding-right 让位（那是行内文字横向抖动的根源）。 -->
    <span class="item-actions">
      <button
        v-if="view.canAgent"
        class="item-agent-btn"
        type="button"
        :title="view.agentTitle"
        :aria-label="view.agentTitle"
        @click.stop="$emit('agent')"
      >
        <Icon name="robot" :size="12" />
      </button>
      <button
        class="item-pin-btn"
        :class="{ pinned: view.pinned }"
        type="button"
        :title="view.pinTitle"
        :aria-label="view.pinTitle"
        @click.stop="$emit('pin')"
      >
        <Icon name="pin" :size="12" />
      </button>
    </span>
    <!-- 未读红角标：行的最后一个元素、贴右内边距 → 全左栏天然同列 -->
    <span
      v-if="view.unread > 0"
      class="item-unread"
      :title="view.unreadTitle"
    >{{ view.unreadLabel }}</span>
  </div>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import Icon from '../ui/Icon.vue'
import SiteIcon from '../ui/SiteIcon.vue'
import type { LeftItemRowView } from './sidebarModel'

const props = defineProps<{
  view: LeftItemRowView
  editing: boolean
  editValue: string
  /** 统一顺序里的 key（project:/webpage:/browser:）—— 落在根节点 data-order-key 上，
      固定区的 Mirai 落点与指示线定位靠它（不依赖属性透传，避免多根节点丢失）。 */
  orderKey?: string
}>()

defineEmits<{
  (e: 'activate'): void
  (e: 'menu', event: MouseEvent): void
  (e: 'edit-start'): void
  (e: 'edit-input', value: string): void
  (e: 'edit-commit'): void
  (e: 'edit-cancel'): void
  (e: 'agent'): void
  (e: 'pin'): void
  (e: 'dragstart', event: DragEvent): void
  (e: 'dragover', event: DragEvent): void
  (e: 'dragleave', event: DragEvent): void
  (e: 'drop', event: DragEvent): void
  (e: 'dragend'): void
}>()

const editInput = ref<HTMLInputElement | null>(null)

// 进入重命名态时选中文本（焦点由行内 input 自己拿，父组件不再持有 ref）
watch(
  () => props.editing,
  (on) => {
    if (on) nextTick(() => editInput.value?.select())
  }
)
</script>

<style scoped>
/* ── 紧凑行：26px（padding 3px 10px + margin 1px 2px 1px 8px + gap 8px）── */
.left-item {
  position: relative;
  display: flex;
  align-items: center;
  padding: 3px 10px;
  cursor: pointer;
  border-radius: var(--radius-sm);
  margin: 1px 2px 1px 8px;
  gap: 8px;
  min-height: 26px;
  flex-wrap: nowrap;
  overflow: hidden;
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease;
}
.left-item:hover { background: var(--bg-hover); }
.left-item.active {
  background: var(--bg-active);
  color: var(--text-primary);
}
.left-item.active::after {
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
.left-item.drag-source { opacity: 0.4; }
/* Drop indicator: an absolutely-positioned line that does NOT change the
   item's box, so it cannot shift layout mid-drag and disrupt the drop. */
.left-item.drop-above::before,
.left-item.drop-below::before {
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
.left-item.drop-above::before { top: 0; }
.left-item.drop-below::before { bottom: 0; }

/* Pinned rows echo the fixed browser entry: accent icon, kept in the top group. */
.left-item.pinned .item-icon { color: var(--accent-strong); }

.item-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  color: var(--text-faint);
  flex-shrink: 0;
}
.left-item.active .item-icon { color: var(--accent-strong); }

.item-name {
  flex: 0 1 auto;
  min-width: 40px;
  font-family: var(--font-ui);
  font-size: var(--text-sm);
  line-height: 1.35;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.left-item.active .item-name { font-weight: 600; }

.item-name-input {
  flex: 1 1 auto;
  min-width: 0;
  font-family: var(--font-ui);
  font-size: var(--text-sm);
  line-height: var(--leading-sm);
  padding: 1px 6px;
  background: var(--bg-tertiary);
  border: 1px solid var(--accent);
  color: var(--text-primary);
  border-radius: var(--radius-xs);
}

/* 副标题 = 仅功能状态文字（远程认证/超时等），不再放路径 / URL */
.item-subtitle {
  flex: 0 1 auto;
  min-width: 0;
  margin-left: 2px;
  font-size: var(--text-xs);
  line-height: var(--leading-xs);
  font-weight: 400;
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 「需要认证 · 点击连接」：只改文字颜色（纯文字，不加胶囊/边框） */
.left-item.needs-auth .item-subtitle { color: var(--accent); }

.item-remote-tag {
  flex-shrink: 0;
  font-size: var(--text-3xs);
  line-height: 1;
  color: var(--text-faint);
  margin-left: 4px;
  white-space: nowrap;
}

.item-tab-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 5px;
  border-radius: var(--radius-pill);
  background: var(--bg-tertiary);
  color: var(--text-faint);
  font-size: var(--text-2xs);
  font-weight: 600;
  line-height: 1;
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}
.left-item.active .item-tab-count {
  background: var(--bg-primary);
  color: var(--text-accent);
}

/* 未读通知计数：红 pill（与 Mirai 入口行共用同一份尺寸/字重） */
.item-unread {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 5px;
  border-radius: var(--radius-pill);
  background: var(--text-danger, #f53f3f);
  color: var(--text-on-accent);
  font-size: var(--text-3xs);
  font-weight: 700;
  line-height: 1;
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}

/* 行尾动作组：**在流内、常驻占位**（margin-left:auto 把它顶到行尾），
   只切 opacity / pointer-events → hover 时行内文字零位移。
   固定行常驻 pin（accent 色）作为状态提示；机器人按钮只在 hover / 键盘聚焦时出现。 */
.item-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  margin-left: auto;
  flex-shrink: 0;
  pointer-events: none;
}
.left-item:hover .item-actions,
.left-item:has(:focus-visible) .item-actions,
.left-item.pinned .item-actions { pointer-events: auto; }

/* 隐藏的机器人按钮不可点（pinned 行 hover 前 group 已 pointer-events:auto） */
.item-agent-btn { pointer-events: none; }

.item-agent-btn,
.item-pin-btn {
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
.left-item:hover .item-agent-btn,
.left-item:has(:focus-visible) .item-agent-btn,
.left-item:hover .item-pin-btn,
.left-item:has(:focus-visible) .item-pin-btn,
.item-pin-btn.pinned { opacity: 1; pointer-events: auto; }
.item-pin-btn.pinned { color: var(--accent-strong); }
.item-agent-btn:hover,
.item-pin-btn:hover { background: var(--bg-tertiary); color: var(--text-primary); }
.item-agent-btn:hover { color: var(--accent-strong); }
.item-pin-btn.pinned:hover { color: var(--accent-strong); }
</style>
