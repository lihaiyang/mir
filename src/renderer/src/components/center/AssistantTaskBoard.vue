<template>
  <div class="task-board">
    <div class="task-board-head">
      <div class="task-board-summary">
        <span class="summary-chip" :style="taskStatusColorVars('working')">进行中 {{ workingCount }}</span>
        <span class="summary-chip" :style="taskStatusColorVars('blocked')">卡点 {{ blockedCount }}</span>
        <span class="summary-chip" :style="taskStatusColorVars('open')">待派发 {{ openCount }}</span>
        <span class="summary-chip" :style="taskStatusColorVars('done')">已完成 {{ doneCount }}</span>
        <span v-if="snapshot.archivedCount > 0" class="summary-muted">已归档 {{ snapshot.archivedCount }}</span>
      </div>
      <div class="task-board-filters">
        <button
          v-for="tab in filterTabs"
          :key="tab.id"
          type="button"
          class="filter-btn"
          :class="{ active: filter === tab.id }"
          @click="filter = tab.id"
        >
          {{ tab.label }}
        </button>
        <button type="button" class="filter-btn" @click="$emit('refresh')">刷新</button>
      </div>
    </div>

    <div v-if="filteredTasks.length === 0" class="task-board-empty">
      暂无{{ filter === 'all' ? '' : '匹配的' }}任务记录。对 Mir 助手派发跨 Agent 任务后，会自动在这里持续跟踪进度。
    </div>

    <div v-else class="task-list">
      <div
        v-for="task in filteredTasks"
        :key="task.taskId"
        class="task-card"
        :class="`task-card--${task.status}`"
        :style="taskStatusColorVars(task.status)"
      >
        <div class="task-card-top">
          <div class="task-status-wrap">
            <span class="status-badge">{{ statusLabel(task.status) }}</span>
            <span class="task-id">{{ task.taskId }}</span>
            <span v-if="task.checklistProgress" class="progress-badge">步骤 {{ task.checklistProgress }}</span>
          </div>
          <div class="task-meta-right">
            <span class="executor-tag">{{ task.executorAgentId }}</span>
            <span v-if="task.executorSessionId" class="session-tag" :title="task.executorSessionId">
              {{ task.executorSessionId.slice(0, 10) }}
            </span>
            <span class="time-tag">{{ formatTime(task.updatedAt) }}</span>
          </div>
        </div>

        <div class="task-goal">{{ task.goal }}</div>
        <div v-if="task.acceptance" class="task-acceptance">验收：{{ task.acceptance }}</div>

        <div v-if="task.status === 'blocked' && task.blockedReason" class="task-blocked-box">
          <strong>阻塞原因（{{ task.waitingOn }}）：</strong>{{ task.blockedReason }}
        </div>

        <div v-if="task.dependsOn.length > 0" class="task-deps">
          前置依赖：{{ task.dependsOn.join(', ') }}
          <span v-if="task.queueText" class="task-queue-text" :style="queueStateColorVars(task.queueState)">
            · {{ task.queueText }}
          </span>
        </div>

        <div v-if="task.checklist.length > 0" class="task-checklist">
          <div v-for="(step, idx) in task.checklist" :key="idx" class="check-item" :class="{ done: step.done }">
            <span>{{ step.done ? '✓' : '○' }}</span>
            <span>{{ step.text }}</span>
          </div>
        </div>

        <div class="task-actions">
          <button
            v-if="task.status === 'working' && task.executorSessionId"
            type="button"
            class="task-btn task-btn--warn"
            @click="$emit('action', task.taskId, 'stop_worker')"
          >
            中止 Worker
          </button>
          <button
            v-if="task.status === 'open' || task.status === 'working' || task.status === 'blocked'"
            type="button"
            class="task-btn"
            @click="$emit('action', task.taskId, 'done')"
          >
            标记完成
          </button>
          <button
            v-if="task.status === 'open' || task.status === 'working' || task.status === 'blocked'"
            type="button"
            class="task-btn task-btn--danger"
            @click="$emit('action', task.taskId, 'cancel')"
          >
            取消任务
          </button>
          <button
            v-if="task.status === 'done' || task.status === 'failed' || task.status === 'cancelled'"
            type="button"
            class="task-btn"
            @click="$emit('action', task.taskId, 'reopen')"
          >
            重开
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import type { AssistantTasksSnapshot, AssistantTaskStatus } from '@shared/assistantTasks'
import { queueStateColorVars, taskStatusColorVars } from '@shared/statusColors'

const props = defineProps<{ snapshot: AssistantTasksSnapshot }>()
defineEmits<{
  (e: 'refresh'): void
  (e: 'action', taskId: string, action: 'cancel' | 'reopen' | 'done' | 'stop_worker'): void
}>()

const filter = ref<'active' | 'blocked' | 'done' | 'all'>('active')
const filterTabs = [
  { id: 'active' as const, label: '活跃' },
  { id: 'blocked' as const, label: '阻塞' },
  { id: 'done' as const, label: '已结束' },
  { id: 'all' as const, label: '全部' }
]

const workingCount = computed(() => props.snapshot.tasks.filter((t) => t.status === 'working').length)
const blockedCount = computed(() => props.snapshot.tasks.filter((t) => t.status === 'blocked').length)
const openCount = computed(() => props.snapshot.tasks.filter((t) => t.status === 'open').length)
const doneCount = computed(
  () => props.snapshot.tasks.filter((t) => t.status === 'done' || t.status === 'failed' || t.status === 'cancelled').length
)

const filteredTasks = computed(() => {
  const list = props.snapshot.tasks
  if (filter.value === 'active') return list.filter((t) => t.status === 'open' || t.status === 'working' || t.status === 'blocked')
  if (filter.value === 'blocked') return list.filter((t) => t.status === 'blocked')
  if (filter.value === 'done') return list.filter((t) => t.status === 'done' || t.status === 'failed' || t.status === 'cancelled')
  return list
})

function statusLabel(status: AssistantTaskStatus): string {
  const map: Record<AssistantTaskStatus, string> = {
    open: '待派发',
    working: '进行中',
    blocked: '卡点阻塞',
    done: '已完成',
    failed: '失败',
    cancelled: '已取消'
  }
  return map[status]
}

function formatTime(ts: number): string {
  const diff = Date.now() - ts
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  return new Date(ts).toLocaleDateString()
}
</script>

<style scoped>
.task-board {
  flex-shrink: 0;
  max-height: 44vh;
  display: flex;
  flex-direction: column;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-secondary);
}

.task-board-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--border-subtle);
  flex-wrap: wrap;
}

.task-board-summary,
.task-board-filters {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.summary-chip {
  font-size: var(--text-2xs);
  padding: 2px 7px;
  border-radius: var(--radius-pill);
  /* 颜色来自 :style="taskStatusColorVars(...)" 的统一映射 */
  color: var(--status-color, var(--text-secondary));
  background: var(--status-soft, var(--bg-tertiary));
}

.summary-muted {
  font-size: var(--text-2xs);
  color: var(--text-faint);
}

.filter-btn {
  font-size: var(--text-2xs);
  padding: 3px 8px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-subtle);
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease, color var(--transition-fast) ease;
}

.filter-btn.active {
  color: var(--text-primary);
  border-color: var(--accent);
  background: var(--accent-soft);
}

.task-board-empty {
  padding: 18px 14px;
  font-size: 12px;
  color: var(--text-faint);
  text-align: center;
}

.task-list {
  overflow-y: auto;
  padding: 8px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.task-card {
  padding: 9px 11px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-primary);
  display: flex;
  flex-direction: column;
  gap: 5px;
  transition: border-color var(--transition-fast) ease, box-shadow var(--transition-fast) ease;
}

.task-card:hover {
  border-color: var(--border-strong);
  box-shadow: var(--shadow-1);
}

.task-card--blocked {
  border-color: var(--status-border);
}

.task-card--working {
  border-color: var(--status-border);
}

.task-card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.task-status-wrap,
.task-meta-right {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: var(--text-2xs);
}

.status-badge {
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  font-size: var(--text-2xs);
  font-weight: 600;
  color: var(--status-color, var(--text-secondary));
  background: var(--status-soft, var(--bg-tertiary));
}

.task-id,
.time-tag,
.session-tag {
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
}

.executor-tag,
.progress-badge {
  padding: 1px 5px;
  border-radius: var(--radius-xs);
  font-size: var(--text-2xs);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-subtle);
}

.task-goal {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-primary);
}

.task-acceptance,
.task-deps {
  font-size: 11px;
  color: var(--text-secondary);
}

/*
 * 队列卡住时（dependency_alert / blocked）才上色，其余保持中性。
 *
 * 注意：`var()` 的 fallback 在这里**不能**作为保险。CSS 自定义属性默认继承，
 * 父级 `.task-card` 已用 `taskStatusColorVars(task.status)` 写了 `--status-color`，
 * 子元素必然继承到它，**永远不会走 fallback**（Chrome 实测：写
 * `var(--status-color, var(--text-secondary))` 且无内联值时仍渲染成 working 的蓝色）。
 * 真正断开继承的是 `queueStateColorVars()` 对中性值也**显式**写入
 * `--status-color`（见 shared/statusColors.ts）。这里保留 fallback 只是给
 * 组件被单独复用、不在 `.task-card` 内时的兑底。
 */
.task-queue-text {
  color: var(--status-color, var(--text-secondary));
  font-weight: 500;
}

.task-blocked-box {
  font-size: 11px;
  padding: 5px 8px;
  border-radius: 5px;
  background: color-mix(in srgb, var(--warning-soft) 65%, var(--bg-primary));
  border: 1px solid color-mix(in srgb, var(--text-warning) 28%, transparent);
  color: var(--text-warning);
}

.task-checklist {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-left: 2px;
}

.check-item {
  display: flex;
  gap: 6px;
  font-size: 11px;
  color: var(--text-secondary);
}

.check-item.done {
  text-decoration: line-through;
  opacity: 0.65;
}

.task-actions {
  display: flex;
  gap: 6px;
  margin-top: 2px;
}

.task-btn {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 4px;
  border: 1px solid var(--border-subtle);
  background: transparent;
  color: var(--text-primary);
  cursor: pointer;
}

.task-btn:hover {
  background: var(--bg-hover);
}

.task-btn--warn {
  color: var(--text-warning);
  border-color: color-mix(in srgb, var(--text-warning) 40%, transparent);
}

.task-btn--danger {
  color: var(--text-danger);
  border-color: color-mix(in srgb, var(--text-danger) 40%, transparent);
}
</style>
