<template>
  <div
    class="sa-item"
    :class="{ 'is-expanded': expanded, 'is-active': active, 'is-muted': muted }"
  >
    <!-- 摘要行：整行可点，点开后在**紧下方**就地展开编辑区（同一时刻只展开一个） -->
    <div
      class="sa-summary"
      role="button"
      tabindex="0"
      :aria-expanded="expanded"
      @click="emit('toggle')"
      @keydown.enter.prevent="emit('toggle')"
      @keydown.space.prevent="emit('toggle')"
    >
      <Icon
        :name="expanded ? 'chevron-down' : 'chevron-right'"
        :size="12"
        class="sa-chevron"
      />
      <slot name="summary" />
    </div>

    <div v-if="expanded" class="sa-body">
      <slot />
    </div>
  </div>
</template>

<script setup lang="ts">
import Icon from '../../ui/Icon.vue'

withDefaults(
  defineProps<{
    expanded: boolean
    /** 当前展开项的高亮（视觉上等价于旧主从布局里的「选中行」）。 */
    active?: boolean
    /** 条目被停用（enabled === false）时压暗摘要文字。 */
    muted?: boolean
  }>(),
  {
    active: false,
    muted: false
  }
)

const emit = defineEmits<{ toggle: [] }>()
</script>

<style scoped>
/*
 * 主从 → 就地展开（accordion）的通用外壳。
 *
 * 旧的三页（模型 / 智能体 / MCP）都是「左列表 + 右详情」两列，列表高度 = 内容高度，
 * 详情高度 ≥ 670px，宽面板下左下角会留下 500×500 量级的纯背景空白，而且整页单容器
 * 滚动时列表会先滚出视口，边看边切根本做不到。改成单列 + 就地展开后：
 * - 列表条目只占一行（≤44px），摘要信息保留；
 * - 展开区带 `border-top` + 比卡片略浅的底色（`--bg-tertiary`），视觉上明确属于该条目；
 * - 页面高度 = 各 Section 之和，不再有「一列撑高、另一列留白」。
 */
.sa-item {
  border-bottom: 1px solid var(--border-subtle);
}

.sa-item:last-child {
  border-bottom: none;
}

.sa-summary {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  min-height: 40px;
  padding: 5px 14px 5px 8px;
  cursor: pointer;
  text-align: left;
  transition: background var(--transition-fast) ease;
}

.sa-summary:hover {
  background: var(--bg-hover);
}

.sa-summary:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

.sa-item.is-active > .sa-summary {
  background: var(--accent-soft);
  box-shadow: inset 2px 0 0 var(--accent);
}

.sa-item.is-active > .sa-summary:hover {
  background: var(--accent-soft);
}

.sa-item.is-muted .sa-summary {
  opacity: 0.62;
}

.sa-chevron {
  flex-shrink: 0;
  color: var(--text-faint);
}

.sa-body {
  background: var(--bg-tertiary);
  border-top: 1px solid var(--border-subtle);
  box-shadow: inset 0 1px 0 var(--border-hairline);
}
</style>
