<template>
  <div class="task-dag">
    <!-- 顶栏：返回 + 标题 + 一行纯文字统计（无胶囊 / 无重边框） -->
    <header class="dag-header">
      <div class="dag-header-left">
        <button
          type="button"
          class="dag-back-btn"
          :title="t('remote.taskDagBackTitle')"
          @click="$emit('close')"
        >
          <Icon name="arrow-left" :size="13" />
          <span>{{ t('remote.taskDagBack') }}</span>
        </button>
        <span class="dag-divider" />
        <span class="dag-title">{{ t('remote.taskDagTitle') }}</span>
        <span class="dag-stats">{{ statsText }}</span>
      </div>
    </header>

    <div class="dag-body">
      <div v-if="graph.nodes.length === 0" class="dag-empty">{{ t('remote.taskDagEmpty') }}</div>
      <template v-else>
        <!-- 提示行：环 / 悬空边 / 规模裁剪，一律纯文字 -->
        <div v-if="noticeText" class="dag-notice">{{ noticeText }}</div>
        <div class="dag-legend">
          <span class="dag-legend-item">{{ t('remote.taskDagLegendDep') }}</span>
          <span class="dag-legend-item">{{ t('remote.taskDagLegendParent') }}</span>
        </div>

        <div class="dag-canvas">
          <svg
            class="dag-svg"
            :width="graph.width"
            :height="graph.height"
            :viewBox="`0 0 ${graph.width} ${graph.height}`"
          >
            <defs>
              <marker
                id="dag-arrow"
                viewBox="0 0 8 8"
                refX="7"
                refY="4"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              >
                <path class="dag-arrow-head" d="M 0 1 L 7 4 L 0 7 z" />
              </marker>
            </defs>

            <!-- 边：依赖边实线箭头，父子边淡虚线 -->
            <path
              v-for="edge in renderedEdges"
              :key="edge.id"
              class="dag-edge"
              :class="[`is-${edge.kind}`, { 'is-pending': edge.pending, 'is-faded': edge.faded }]"
              :d="edge.d"
              fill="none"
              :marker-end="edge.kind === 'dep' ? 'url(#dag-arrow)' : undefined"
            />

            <!-- 节点：1px 描边 + 左侧 2px 状态竖条 + 两行文字 -->
            <g
              v-for="node in graph.nodes"
              :key="node.taskId"
              class="dag-node"
              :class="[`is-${node.status}`, { 'is-hover': hoverId === node.taskId }]"
              :data-task-id="node.taskId"
              :style="taskStatusColorVars(node.status)"
              role="button"
              tabindex="0"
              :aria-label="ariaLabelOf(node)"
              @click="$emit('select-task', node.taskId)"
              @keydown.enter.prevent="$emit('select-task', node.taskId)"
              @keydown.space.prevent="$emit('select-task', node.taskId)"
              @mouseenter="hoverId = node.taskId"
              @mouseleave="hoverId = null"
              @focus="hoverId = node.taskId"
              @blur="hoverId = null"
            >
              <rect
                class="dag-node-box"
                :class="{ 'is-attention': Boolean(node.attentionKind), 'is-cycle': node.isCycle }"
                :x="node.x"
                :y="node.y"
                :width="node.w"
                :height="node.h"
                rx="3"
              />
              <rect
                class="dag-node-bar"
                :x="node.x"
                :y="node.y"
                width="2"
                :height="node.h"
                rx="1"
              />
              <text class="dag-node-title" :x="node.x + 10" :y="node.y + 18">{{ node.title }}</text>
              <text class="dag-node-sub" :x="node.x + 10" :y="node.y + 34">{{ sublineOf(node) }}</text>
            </g>
          </svg>
        </div>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AssistantTaskView } from '@shared/assistantTasks'
import { taskStatusColorVars } from '@shared/statusColors'
import {
  buildTaskGraph,
  dagEdgePath,
  type TaskGraphEdge,
  type TaskGraphNode
} from '@shared/taskGraph'
import Icon from '../ui/Icon.vue'

const props = defineProps<{
  /** 渲染层 `useRemoteStore().allMergedTasks`（热存 + 归档合并） */
  tasks: readonly AssistantTaskView[]
}>()

const emit = defineEmits<{
  (e: 'select-task', taskId: string): void
  (e: 'close'): void
}>()

const { t } = useI18n()

/** 当前 hover / 聚焦的节点（用于高亮其入/出边，仅改 opacity） */
const hoverId = ref<string | null>(null)

// `emit` 只在模板里转发（@click / @keydown），此处显式引用以避开 noUnusedLocals 误报。
void emit

const graph = computed(() => buildTaskGraph(props.tasks))

const nodeById = computed(() => {
  const map = new Map<string, TaskGraphNode>()
  for (const node of graph.value.nodes) map.set(node.taskId, node)
  return map
})

interface RenderedEdge extends TaskGraphEdge {
  d: string
  faded: boolean
}

const renderedEdges = computed<RenderedEdge[]>(() => {
  const hover = hoverId.value
  const list: RenderedEdge[] = []
  for (const edge of graph.value.edges) {
    const from = nodeById.value.get(edge.from)
    const to = nodeById.value.get(edge.to)
    if (!from || !to) continue
    list.push({
      ...edge,
      d: dagEdgePath(from, to, edge.kind),
      faded: hover !== null && edge.from !== hover && edge.to !== hover
    })
  }
  return list
})

/** 节点副行：具体文案（卡点问题 / 阻塞原因）优先，否则回落到 i18n key */
function sublineOf(node: TaskGraphNode): string {
  if (node.sublineText) return node.sublineText
  return t(node.sublineKey, node.sublineParams ?? {})
}

/**
 * 无障碍标签：必须用**已翻译**文案。
 *
 * 曾经直接拼 `node.sublineKey`，屏幕阅读器会把 `remote.taskWaitingOn.none`
 * 这类 i18n key 原样念出来，对读屏用户毫无意义。
 */
function ariaLabelOf(node: TaskGraphNode): string {
  return `${node.goal}（${sublineOf(node)}）`
}

/** 顶栏统计：节点 N · 层 L · 并行度 P · 运行中 W · 可派发 R · 卡点 B */
const statsText = computed(() =>
  t('remote.taskDagStats', {
    nodes: graph.value.stats.total,
    layers: graph.value.layerCount,
    width: graph.value.maxWidth,
    working: graph.value.stats.working,
    ready: graph.value.stats.ready,
    blocked: graph.value.stats.blocked
  })
)

/** 环 / 悬空边 / 裁剪 三合一提示（有则显示，全部纯文字） */
const noticeText = computed(() => {
  const parts: string[] = []
  const g = graph.value
  if (g.cycleNodeIds.length > 0) {
    parts.push(t('remote.taskDagCycleNote', { count: g.cycleNodeIds.length }))
  }
  if (g.danglingEdges.length > 0) {
    parts.push(t('remote.taskDagDanglingNote', { count: g.danglingEdges.length }))
  }
  if (g.truncated) {
    parts.push(t('remote.taskDagTruncated', { shown: g.nodes.length, total: g.nodes.length + g.omittedCount }))
  }
  return parts.join(' · ')
})
</script>

<style scoped>
.task-dag {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-primary);
  color: var(--text-primary);
}

.dag-header {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-secondary);
  flex-wrap: wrap;
}

.dag-header-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex-wrap: wrap;
}

.dag-back-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease, color var(--transition-fast) ease;
}

.dag-back-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.dag-divider {
  width: 1px;
  height: 14px;
  background: var(--border-subtle);
}

.dag-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
}

/* 统计行：纯文字，等宽数字，不用胶囊/徽章 */
.dag-stats {
  font-size: 11px;
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--text-faint);
}

.dag-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 14px 18px 24px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.dag-empty {
  font-size: 12px;
  color: var(--text-faint);
}

.dag-notice {
  font-size: 11px;
  color: var(--text-warning);
}

.dag-legend {
  display: flex;
  align-items: center;
  gap: 14px;
  font-size: 11px;
  color: var(--text-faint);
}

.dag-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.dag-canvas {
  min-width: 0;
  min-height: 0;
}

.dag-svg {
  display: block;
}

/* ------------------------------- 边 ------------------------------- */

.dag-arrow-head {
  fill: var(--text-faint);
}

.dag-edge {
  stroke: var(--border-strong);
  stroke-width: 1.2;
  opacity: 0.85;
  transition: opacity var(--transition-fast) ease;
}

.dag-edge.is-dep {
  stroke: var(--text-faint);
}

.dag-edge.is-dep.is-pending {
  stroke-dasharray: 4 3;
  opacity: 0.7;
}

.dag-edge.is-parent {
  stroke: var(--border-subtle);
  stroke-dasharray: 2 3;
  opacity: 0.9;
}

/* hover 时非关联边只降透明度，不做位移/缩放 */
.dag-edge.is-faded {
  opacity: 0.18;
}

/* ------------------------------ 节点 ------------------------------ */

.dag-node {
  cursor: pointer;
  outline: none;
}

.dag-node-box {
  fill: var(--bg-secondary);
  stroke: var(--border-subtle);
  stroke-width: 1;
}

.dag-node-box.is-attention {
  stroke: var(--status-border, var(--border-subtle));
}

.dag-node-box.is-cycle {
  stroke-dasharray: 3 2;
  stroke: var(--text-warning);
}

.dag-node-bar {
  fill: var(--status-bar, var(--border-strong));
}

.dag-node.is-hover .dag-node-box {
  stroke: var(--status-color, var(--border-strong));
  fill: var(--bg-hover);
}

.dag-node-title {
  font-size: 12px;
  fill: var(--text-primary);
  pointer-events: none;
}

.dag-node-sub {
  font-size: 10px;
  fill: var(--status-color, var(--text-faint));
  pointer-events: none;
}
</style>
