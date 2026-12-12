<template>
  <div class="task-detail">
    <!-- 顶部栏：返回聊天 + 任务 ID + 状态 + 操作按钮 -->
    <header class="td-header">
      <div class="td-header-left">
        <button
          type="button"
          class="td-back-btn"
          title="返回当前会话"
          @click="$emit('close')"
        >
          <Icon name="arrow-left" :size="13" />
          <span>返回对话</span>
        </button>
        <span class="td-divider" />
        <span class="td-status-pill" :style="taskStatusColorVars(task.status)">
          <span class="td-status-dot" />
          {{ statusLabel(task.status) }}
        </span>
        <span v-if="task.stage" class="td-tag">{{ stageLabel(task.stage) }}</span>
        <span class="td-id" :title="task.taskId">{{ task.taskId }}</span>
        <span v-if="task.archived" class="td-tag">已归档</span>
        <span v-if="task.revision" class="td-tag td-tag--muted">v{{ task.revision }}</span>
      </div>

      <div class="td-header-actions">
        <button
          v-if="task.executorSessionId"
          type="button"
          class="td-btn td-btn--accent"
          title="跳转到该任务关联的 Worker 会话"
          @click="$emit('open-session', task.executorSessionId)"
        >
          <Icon name="robot" :size="12" />
          <span>跳转 Worker 会话</span>
        </button>
        <button
          v-if="task.status === 'working' && task.executorSessionId"
          type="button"
          class="td-btn td-btn--warn"
          @click="$emit('action', task.taskId, 'stop_worker')"
        >
          中止 Worker
        </button>
        <button
          v-if="task.status === 'open' || task.status === 'working' || task.status === 'blocked'"
          type="button"
          class="td-btn"
          @click="$emit('action', task.taskId, 'done')"
        >
          标记完成
        </button>
        <button
          v-if="task.status === 'open' || task.status === 'working' || task.status === 'blocked'"
          type="button"
          class="td-btn td-btn--danger"
          @click="$emit('action', task.taskId, 'cancel')"
        >
          取消任务
        </button>
        <button
          v-if="task.status === 'done' || task.status === 'failed' || task.status === 'cancelled'"
          type="button"
          class="td-btn"
          @click="$emit('action', task.taskId, 'reopen')"
        >
          重开任务
        </button>
      </div>
    </header>

    <!-- 主体滚动区域 -->
    <div class="td-body">
      <!-- 目标标题与基础元信息 -->
      <section class="td-hero">
        <h2 class="td-goal">{{ task.goal }}</h2>
        <div class="td-meta-grid">
          <div class="td-meta-item">
            <span class="td-meta-label">等待方</span>
            <span class="td-meta-val">{{ orchestratorWaitingOnText }}</span>
          </div>
          <div v-if="task.parentTaskId" class="td-meta-item">
            <span class="td-meta-label">父任务</span>
            <button
              type="button"
              class="td-link-btn td-mono"
              @click="$emit('select-task', task.parentTaskId)"
            >
              {{ task.parentTaskId }}
            </button>
          </div>
          <template v-if="isOrchestratorRequirement && !task.executorSessionId">
            <div class="td-meta-item td-meta-item--wide">
              <span class="td-meta-label">{{ t('remote.taskDetailOrchestratorMode') }}</span>
              <span class="td-meta-val">
                {{
                  t('remote.taskDetailOrchestratorSummary', {
                    running: childRunningCount,
                    total: childTasks.length
                  })
                }}
              </span>
            </div>
          </template>
          <template v-else>
            <div class="td-meta-item">
              <span class="td-meta-label">执行 Agent</span>
              <span class="td-meta-val td-mono">{{ task.executorAgentId || '—' }}</span>
            </div>
            <div class="td-meta-item">
              <span class="td-meta-label">Worker 会话</span>
              <button
                v-if="task.executorSessionId"
                type="button"
                class="td-link-btn td-mono"
                :title="task.executorSessionId"
                @click="$emit('open-session', task.executorSessionId)"
              >
                {{ task.executorSessionId }}
                <Icon name="external-link" :size="11" />
              </button>
              <span v-else class="td-meta-val td-muted">尚未分配</span>
            </div>
          </template>
          <div v-if="task.executorCwd" class="td-meta-item td-meta-item--wide">
            <span class="td-meta-label">工作目录</span>
            <span class="td-meta-val td-mono" :title="task.executorCwd">{{ task.executorCwd }}</span>
          </div>
          <div class="td-meta-item">
            <span class="td-meta-label">创建时间</span>
            <span class="td-meta-val td-mono">{{ formatFullTime(task.createdAt) }}</span>
          </div>
          <div class="td-meta-item">
            <span class="td-meta-label">更新时间</span>
            <span class="td-meta-val td-mono">{{ formatFullTime(task.updatedAt) }}</span>
          </div>
          <div v-if="task.closedAt" class="td-meta-item">
            <span class="td-meta-label">结束时间</span>
            <span class="td-meta-val td-mono">{{ formatFullTime(task.closedAt) }}</span>
          </div>
          <div v-if="task.attempt.count > 0" class="td-meta-item">
            <span class="td-meta-label">派发次数</span>
            <span class="td-meta-val td-mono">
              {{ task.attempt.count }} 次
              <template v-if="task.attempt.confirmedAt"> · 已确认启动</template>
            </span>
          </div>
        </div>
      </section>

      <!-- 阻塞原因 / Attention 卡点 -->
      <section v-if="task.status === 'blocked' || task.blockedReason || task.attention" class="td-card td-card--warn">
        <div class="td-card-head">
          <Icon name="alert-triangle" :size="13" />
          <span>阻塞与卡点</span>
          <span class="td-chip td-chip--warn">{{ waitingOnLabel(task.waitingOn) }}</span>
        </div>
        <div v-if="task.blockedReason" class="td-card-text">{{ task.blockedReason }}</div>
        <div v-if="task.attention" class="td-attention-box">
          <div class="td-attention-head">
            <span class="td-tag">{{ attentionKindLabel(task.attention.kind) }}</span>
            <span v-if="task.attention.askedBy" class="td-muted">来源：{{ task.attention.askedBy }}</span>
            <span class="td-muted">{{ formatFullTime(task.attention.askedAt) }}</span>
          </div>
          <div class="td-attention-q">{{ task.attention.question }}</div>
          <div v-if="task.attention.options?.length" class="td-attention-opts">
            <span v-for="(opt, idx) in task.attention.options" :key="idx" class="td-opt-chip">
              {{ opt }}
            </span>
          </div>
        </div>
      </section>

      <!-- 失败信息 -->
      <section v-if="task.failure" class="td-card td-card--danger">
        <div class="td-card-head">
          <Icon name="x-circle" :size="13" />
          <span>失败详情</span>
          <span class="td-mono td-muted">{{ task.failure.code }}</span>
        </div>
        <div class="td-card-text">{{ task.failure.message }}</div>
        <div class="td-muted td-mono td-subtime">发生于 {{ formatFullTime(task.failure.at) }}</div>
      </section>

      <!-- 结单摘要 -->
      <section v-if="task.resolution" class="td-card td-card--done">
        <div class="td-card-head">
          <Icon name="check-circle" :size="13" />
          <span>结单摘要</span>
          <span class="td-tag">{{ resolutionKindLabel(task.resolution.kind) }}</span>
        </div>
        <div v-if="task.resolution.summary" class="td-card-text">{{ task.resolution.summary }}</div>
        <div v-if="task.resolution.reason" class="td-card-sub">原因：{{ task.resolution.reason }}</div>
        <div v-if="task.resolution.waiver" class="td-waiver-box">
          <div><strong>Checklist 豁免说明：</strong>{{ task.resolution.waiver }}</div>
          <div v-if="task.resolution.checklistPending" class="td-muted">
            未完成 {{ task.resolution.checklistPending.total - task.resolution.checklistPending.done }}/{{ task.resolution.checklistPending.total }} 项：
            {{ task.resolution.checklistPending.pending.join('、') }}
          </div>
        </div>
      </section>

      <!-- 验收标准与文件边界 -->
      <section v-if="task.acceptance || task.targetFiles?.length" class="td-section">
        <div v-if="task.acceptance" class="td-section-title">验收标准</div>
        <div v-if="task.acceptance" class="td-box td-pre">{{ task.acceptance }}</div>
        <div v-if="task.targetFiles?.length" class="td-section-title" style="margin-top: 8px">文件边界</div>
        <div v-if="task.targetFiles?.length" class="td-box td-pre">{{ task.targetFiles.join('\n') }}</div>
      </section>

      <!-- Checklist 进度与明细 -->
      <section class="td-section">
        <div class="td-section-head">
          <span class="td-section-title">Checklist 执行清单</span>
          <span v-if="task.checklist.length > 0" class="td-progress-text">
            {{ checklistDoneCount }} / {{ task.checklist.length }}（{{ checklistPercent }}%）
          </span>
        </div>
        <div v-if="task.checklist.length > 0" class="td-progress-bar">
          <div class="td-progress-fill" :style="{ width: `${checklistPercent}%` }" />
        </div>
        <div v-if="task.checklist.length === 0" class="td-empty-muted">未配置 Checklist 步骤</div>
        <ul v-else class="td-checklist">
          <li
            v-for="(item, idx) in task.checklist"
            :key="idx"
            class="td-check-row"
            :class="{ 'is-done': item.done }"
          >
            <span class="td-check-icon">{{ item.done ? '✓' : '○' }}</span>
            <span class="td-check-text">{{ item.text }}</span>
          </li>
        </ul>
      </section>

      <!-- 阶段流水线与分支会话（当存在子任务时展示） -->
      <section v-if="childTasks.length > 0" class="td-section">
        <div class="td-section-head">
          <span class="td-section-title">{{ t('remote.taskTreePipelineTitle') }}</span>
          <div class="td-pipeline-summary">
            <span class="td-progress-text">
              {{ t('remote.taskTreePipelineSummary', { total: childTasks.length, done: childDoneCount }) }}
            </span>
            <span v-if="childRunningCount > 0" class="td-chip td-chip--active">
              {{ t('remote.taskTreeBranchesRunning', { count: childRunningCount }) }}
            </span>
            <span v-if="childBlockedCount > 0" class="td-chip td-chip--warn">
              {{ t('remote.taskTreeBlockedCount', { count: childBlockedCount }) }}
            </span>
          </div>
        </div>

        <div class="td-pipeline-stages">
          <div
            v-for="group in groupedChildStages"
            :key="group.stage"
            class="td-stage-group"
          >
            <div class="td-stage-header">
              <span class="td-stage-badge">{{ stageLabel(group.stage) }}</span>
              <span class="td-stage-count">{{ group.doneCount }} / {{ group.tasks.length }}</span>
            </div>

            <div class="td-branch-grid">
              <div
                v-for="child in group.tasks"
                :key="child.taskId"
                class="td-branch-card"
                :class="{
                  'is-blocked': child.status === 'blocked',
                  'is-working': child.status === 'working',
                  'is-done': child.status === 'done'
                }"
              >
                <div class="td-branch-card-top">
                  <StatusBadge
                    kind="task"
                    size="xs"
                    :status="child.status"
                    :attention-kind="childAttentionKind(child)"
                  />
                  <span class="td-branch-title" :title="child.goal">{{ child.goal }}</span>
                </div>

                <div class="td-branch-meta">
                  <span v-if="worktreeShortName(child)" class="td-branch-wt td-mono" :title="child.refs?.worktreePath || child.executorCwd || ''">
                    <Icon name="diff" :size="11" />
                    <span class="td-branch-wt-text">{{ worktreeShortName(child) }}</span>
                  </span>
                  <span v-if="shouldShowChildSessionBadge(child)" class="td-branch-run">
                    <StatusBadge
                      kind="session"
                      size="xs"
                      :status="childSessionRunState(child)!"
                      :live-text="childSessionRetryText(child)"
                      :title="childSessionTitle(child)"
                    />
                  </span>
                  <span v-else-if="!child.executorSessionId" class="td-branch-nosess">
                    {{ t('remote.taskTreeNoSession') }}
                  </span>
                </div>

                <div v-if="childBlockedText(child)" class="td-branch-blocked" :title="childBlockedText(child)">
                  {{ childBlockedText(child) }}
                </div>

                <div class="td-branch-actions">
                  <button
                    type="button"
                    class="td-branch-btn"
                    @click="$emit('select-task', child.taskId)"
                  >
                    {{ t('remote.taskTreeViewDetail') }}
                  </button>
                  <button
                    v-if="child.executorSessionId"
                    type="button"
                    class="td-branch-btn td-branch-btn--accent"
                    @click="$emit('open-session', child.executorSessionId)"
                  >
                    <Icon name="robot" :size="11" />
                    <span>{{ t('remote.taskTreeOpenSession') }}</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- 关联需求与前置依赖（relatedTaskIds / dependsOn） -->
      <section v-if="showRelatedSection" class="td-section">
        <div class="td-section-title">{{ t('remote.taskTreeRelatedTitle') }}</div>
        <div class="td-box">
          <div v-if="showQueueStateLine" class="td-kv-line">
            <span class="td-muted">队列状态：</span>
            <span class="td-queue-state" :style="queueStateColorVars(task.queueState)">{{ task.queueText }}</span>
          </div>
          <div v-if="relatedTaskIds.length > 0" class="td-dep-row">
            <span class="td-muted td-dep-label">{{ t('remote.taskTreeRelatedTasks') }}：</span>
            <div class="td-dep-list">
              <button
                v-for="relId in relatedTaskIds"
                :key="relId"
                type="button"
                class="td-dep-chip td-mono"
                @click="$emit('select-task', relId)"
              >
                {{ taskShortLabel(relId) }}
              </button>
            </div>
          </div>
          <div v-if="task.dependsOn.length > 0" class="td-dep-row">
            <span class="td-muted td-dep-label">{{ t('remote.taskTreeDependsOn') }}：</span>
            <div class="td-dep-list">
              <button
                v-for="depId in task.dependsOn"
                :key="depId"
                type="button"
                class="td-dep-chip td-mono"
                @click="$emit('select-task', depId)"
              >
                {{ taskShortLabel(depId) }}
              </button>
            </div>
          </div>
          <div v-if="task.dependencyAlerts.length > 0" class="td-alert-list">
            <div v-for="(al, idx) in task.dependencyAlerts" :key="idx" class="td-alert-row">
              依赖 {{ al.ticketId }} 状态异常（{{ al.status }} · {{ al.code }}）
            </div>
          </div>
        </div>
      </section>

      <!-- 最近一轮 Worker 回复摘要 -->
      <section v-if="task.lastTurn" class="td-section">
        <div class="td-section-head">
          <span class="td-section-title">最近 Worker 轮次记录</span>
          <span class="td-muted td-mono">{{ formatFullTime(task.lastTurn.at) }}</span>
        </div>
        <div class="td-box">
          <div v-if="task.lastTurn.stopReason" class="td-kv-line">
            <span class="td-muted">停止原因：</span>
            <span class="td-mono">{{ task.lastTurn.stopReason }}</span>
          </div>
          <div v-if="task.lastTurn.error" class="td-kv-line td-text-danger">
            <span>错误：{{ task.lastTurn.error }}</span>
          </div>
          <div v-if="task.lastTurn.summary" class="td-pre td-turn-summary">{{ task.lastTurn.summary }}</div>
        </div>
      </section>

      <!-- 状态流转历史 -->
      <section class="td-section">
        <div class="td-section-head">
          <span class="td-section-title">状态流转历史</span>
          <span class="td-muted">{{ task.history.length }} 条</span>
        </div>
        <div v-if="task.history.length === 0" class="td-empty-muted">暂无状态流转记录</div>
        <ol v-else class="td-history">
          <li v-for="(entry, idx) in reversedHistory" :key="idx" class="td-history-row">
            <span class="td-history-dot" :style="taskStatusColorVars(entry.to)" />
            <div class="td-history-main">
              <div class="td-history-top">
                <span class="td-history-trans">
                  <template v-if="entry.from !== entry.to">
                    {{ statusLabel(entry.from) }} → <strong>{{ statusLabel(entry.to) }}</strong>
                  </template>
                  <template v-else>
                    <strong>{{ statusLabel(entry.to) }}</strong>
                  </template>
                </span>
                <span class="td-tag td-tag--muted">{{ actorLabel(entry.actor) }}</span>
                <span class="td-history-time td-mono">{{ formatFullTime(entry.at) }}</span>
              </div>
              <div v-if="entry.reason" class="td-history-reason">{{ entry.reason }}</div>
            </div>
          </li>
        </ol>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AgentMonitorEntry, AgentRunState } from '@shared/acp'
import type {
  AssistantAttentionKind,
  AssistantTaskResolution,
  AssistantTaskStage,
  AssistantTaskStatus,
  AssistantTaskView,
  AssistantWaitingOn
} from '@shared/assistantTasks'
import Icon from '../ui/Icon.vue'
import StatusBadge from '../ui/StatusBadge.vue'
import { queueStateColorVars, taskStatusColorVars } from '@shared/statusColors'
import { useRemoteStore } from '../../stores/remote'
import { useAcpStore } from '../../stores/acp'

const props = defineProps<{
  task: AssistantTaskView
}>()

defineEmits<{
  (e: 'close'): void
  (e: 'open-session', sessionId: string): void
  (e: 'select-task', taskId: string): void
  (e: 'action', taskId: string, action: 'cancel' | 'reopen' | 'done' | 'stop_worker'): void
}>()

const { t } = useI18n()
const remoteStore = useRemoteStore()
const acpStore = useAcpStore()

const STAGE_ORDER: AssistantTaskStage[] = ['research', 'design', 'implement', 'verify', 'release']

const childTasks = computed<AssistantTaskView[]>(() => {
  const pid = props.task.taskId
  const childIdSet = new Set(props.task.refs?.childTaskIds ?? [])
  const seen = new Set<string>()
  const list: AssistantTaskView[] = []
  for (const item of remoteStore.allMergedTasks) {
    if (item.taskId === pid) continue
    const itemParent = item.refs?.parentTaskId ?? item.parentTaskId ?? null
    if (itemParent === pid || childIdSet.has(item.taskId)) {
      if (!seen.has(item.taskId)) {
        seen.add(item.taskId)
        list.push(item)
      }
    }
  }
  return list
})

const childDoneCount = computed(() => childTasks.value.filter((c) => c.status === 'done').length)
const childRunningCount = computed(() => childTasks.value.filter((c) => c.status === 'working').length)
const childBlockedCount = computed(() => childTasks.value.filter((c) => c.status === 'blocked').length)

const isOrchestratorRequirement = computed(
  () => props.task.kind === 'requirement' || (childTasks.value.length > 0 && !props.task.executorSessionId)
)

const orchestratorWaitingOnText = computed(() => {
  if (!isOrchestratorRequirement.value || props.task.executorSessionId) {
    return waitingOnLabel(props.task.waitingOn)
  }
  if (childRunningCount.value > 0) {
    return t('remote.taskDetailWaitingWorkerBranches', { count: childRunningCount.value })
  }
  const allChildrenTerminal =
    childTasks.value.length > 0 &&
    childTasks.value.every((c) => c.status === 'done' || c.status === 'cancelled' || c.status === 'failed')
  if (allChildrenTerminal && props.task.status === 'open') {
    return t('remote.taskDetailWaitingAssistantClose')
  }
  return waitingOnLabel(props.task.waitingOn)
})

const hasUnreadyDependsOn = computed(() => {
  if (props.task.dependsOn.length === 0) return false
  return (props.task.refs?.blockedBy?.length ?? 0) > 0 || props.task.queueState === 'waiting_dependency'
})

const showQueueStateLine = computed(() => {
  if (!props.task.queueText) return false
  if (isOrchestratorRequirement.value && childTasks.value.length > 0 && !hasUnreadyDependsOn.value) {
    return false
  }
  return true
})

const showRelatedSection = computed(
  () =>
    relatedTaskIds.value.length > 0 ||
    props.task.dependsOn.length > 0 ||
    props.task.dependencyAlerts.length > 0 ||
    showQueueStateLine.value
)

const groupedChildStages = computed(() => {
  const buckets = new Map<AssistantTaskStage, AssistantTaskView[]>()
  for (const st of STAGE_ORDER) buckets.set(st, [])
  for (const child of childTasks.value) {
    const st: AssistantTaskStage = child.stage ?? 'implement'
    const arr = buckets.get(st)
    if (arr) arr.push(child)
    else buckets.set(st, [child])
  }
  return STAGE_ORDER.map((st) => {
    const tasks = buckets.get(st) ?? []
    return {
      stage: st,
      tasks,
      doneCount: tasks.filter((c) => c.status === 'done').length
    }
  }).filter((g) => g.tasks.length > 0)
})

const monitorBySessionId = computed<Record<string, AgentMonitorEntry>>(() => {
  const map: Record<string, AgentMonitorEntry> = {}
  for (const entry of acpStore.monitorEntries) map[entry.sessionId] = entry
  return map
})

const RUN_STATE_PRIORITY: Record<AgentRunState, number> = {
  waiting_permission: 0,
  error: 1,
  retrying: 2,
  running: 3,
  idle: 4
}

function childSessionRunState(child: AssistantTaskView): AgentRunState | null {
  const sid = child.executorSessionId
  if (!sid) return null
  const candidates: AgentRunState[] = []
  const monitored = monitorBySessionId.value[sid]
  if (monitored) candidates.push(monitored.runState)
  const state = acpStore.sessions[sid]
  if (state) {
    if (state.pendingPermissions.length > 0) candidates.push('waiting_permission')
    if (state.promptInFlight) candidates.push('running')
  }
  if (candidates.length === 0) return 'idle'
  return candidates.reduce((acc, cur) => (RUN_STATE_PRIORITY[cur] < RUN_STATE_PRIORITY[acc] ? cur : acc))
}

function shouldShowChildSessionBadge(child: AssistantTaskView): boolean {
  const runState = childSessionRunState(child)
  if (!runState) return false
  // 异常/需干预态始终展示
  if (runState === 'waiting_permission' || runState === 'retrying' || runState === 'error') {
    return true
  }
  // 卡片顶部已展示“进行中”，会话也是 running 时不重复渲染同义胶囊
  if (child.status === 'working' && runState === 'running') {
    return false
  }
  // 已完成/已取消/失败的终态子步骤不再展示 idle 会话胶囊
  if ((child.status === 'done' || child.status === 'cancelled' || child.status === 'failed') && runState === 'idle') {
    return false
  }
  return true
}

function childSessionRetryText(child: AssistantTaskView): string | undefined {
  const sid = child.executorSessionId
  if (!sid) return undefined
  const info = monitorBySessionId.value[sid]?.retryInfo
  if (!info) return undefined
  return t('remote.status.retryProgress', { attempt: info.attempt, max: info.maxAttempts })
}

function childSessionTitle(child: AssistantTaskView): string | undefined {
  const sid = child.executorSessionId
  if (!sid) return undefined
  const entry = monitorBySessionId.value[sid]
  if (!entry) return sid
  if (entry.runState === 'error' && entry.error) return entry.error
  if (entry.runState === 'retrying' && entry.retryInfo?.lastError) return entry.retryInfo.lastError
  return entry.currentTool ? `${sid} · ${entry.currentTool}` : sid
}

function childAttentionKind(child: AssistantTaskView): 'question' | 'approval' | 'decision' | undefined {
  if (child.status !== 'blocked' || !child.attention) return undefined
  return child.attention.kind
}

function worktreeShortName(child: AssistantTaskView): string {
  const wt = child.refs?.worktreePath || child.executorCwd
  if (!wt) return ''
  const parts = wt.split(/[/\\]/).filter(Boolean)
  return parts[parts.length - 1] || wt
}

function childBlockedText(child: AssistantTaskView): string {
  if (child.status !== 'blocked') return ''
  return child.attention?.question || child.blockedReason || ''
}

const relatedTaskIds = computed<string[]>(() => {
  const raw = (props.task as unknown as { relatedTaskIds?: unknown }).relatedTaskIds
  if (!Array.isArray(raw)) return []
  return raw.filter((id): id is string => typeof id === 'string' && id.length > 0 && id !== props.task.taskId)
})

function taskShortLabel(taskId: string): string {
  const found = remoteStore.allMergedTasks.find((t) => t.taskId === taskId)
  if (found?.goal) {
    const shortGoal = found.goal.length > 28 ? found.goal.slice(0, 28) + '…' : found.goal
    return `${taskId} · ${shortGoal}`
  }
  return taskId
}

const checklistDoneCount = computed(() => props.task.checklist.filter((i) => i.done).length)
const checklistPercent = computed(() => {
  const total = props.task.checklist.length
  if (!total) return 0
  return Math.round((checklistDoneCount.value / total) * 100)
})

const reversedHistory = computed(() => [...props.task.history].reverse())

function stageLabel(stage: AssistantTaskStage | undefined): string {
  const map: Record<AssistantTaskStage, string> = {
    research: '调研阶段',
    design: '设计阶段',
    implement: '实现阶段',
    verify: '独立验收',
    release: '合流发布'
  }
  return stage ? map[stage] ?? stage : ''
}

function statusLabel(status: AssistantTaskStatus): string {
  const map: Record<AssistantTaskStatus, string> = {
    open: '待派发',
    working: '进行中',
    blocked: '阻塞中',
    done: '已完成',
    failed: '失败',
    cancelled: '已取消'
  }
  return map[status] ?? status
}

function waitingOnLabel(w: AssistantWaitingOn): string {
  const map: Record<AssistantWaitingOn, string> = {
    assistant: 'Mir 主会话',
    worker: 'Worker 执行中',
    user: '等待用户确认',
    approval: '等待权限审批',
    environment: '环境/会话异常',
    dependency: '前置依赖任务',
    none: '无'
  }
  return map[w] ?? w
}

function attentionKindLabel(kind: AssistantAttentionKind): string {
  const map: Record<AssistantAttentionKind, string> = {
    question: '提问',
    approval: '权限审批',
    decision: '待决策'
  }
  return map[kind] ?? kind
}

function resolutionKindLabel(kind: AssistantTaskResolution['kind']): string {
  const map: Record<AssistantTaskResolution['kind'], string> = {
    done: '正常完成',
    cancelled: '已取消',
    merged: '已合并',
    control: '人工操作',
    cascade_cancel: '级联取消'
  }
  return map[kind] ?? kind
}

function actorLabel(actor: 'assistant' | 'system' | 'user'): string {
  if (actor === 'assistant') return 'Mir 助手'
  if (actor === 'user') return '用户'
  return '系统'
}

function formatFullTime(ts: number): string {
  if (!ts) return '—'
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
</script>

<style scoped>
.task-detail {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-primary);
  color: var(--text-primary);
}

.td-header {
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

.td-header-left,
.td-header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex-wrap: wrap;
}

.td-back-btn {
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

.td-back-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.td-divider {
  width: 1px;
  height: 14px;
  background: var(--border-subtle);
}

.td-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: var(--radius-pill);
  font-size: 11px;
  font-weight: 600;
  /* 颜色来自 :style="taskStatusColorVars(...)" 的统一映射 */
  background: var(--status-soft, var(--bg-tertiary));
  color: var(--status-color, var(--text-secondary));
}

.td-status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}

.td-id {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-faint);
}

.td-tag {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
}

.td-tag--muted {
  color: var(--text-faint);
}

.td-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  font-size: 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: transparent;
  color: var(--text-primary);
  cursor: pointer;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease, color var(--transition-fast) ease;
}

.td-btn:hover {
  background: var(--bg-hover);
}

.td-btn--accent {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-strong);
}

.td-btn--accent:hover {
  background: var(--accent);
  color: var(--text-on-accent);
}

.td-btn--warn {
  color: var(--text-warning);
  border-color: color-mix(in srgb, var(--text-warning) 45%, transparent);
}

.td-btn--danger {
  color: var(--text-danger);
  border-color: color-mix(in srgb, var(--text-danger) 45%, transparent);
}

.td-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 18px 22px 28px;
  display: flex;
  flex-direction: column;
  gap: 16px;
  max-width: 920px;
  width: 100%;
  margin: 0 auto;
}

.td-hero {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--border-subtle);
}

.td-goal {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.45;
  color: var(--text-primary);
  word-break: break-word;
}

.td-meta-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
  gap: 8px 16px;
}

.td-meta-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.td-meta-item--wide {
  grid-column: span 2;
}

.td-meta-label {
  font-size: 11px;
  color: var(--text-faint);
}

.td-meta-val {
  font-size: 12px;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.td-mono {
  font-family: var(--font-mono);
}

.td-muted {
  color: var(--text-faint);
}

.td-link-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--accent-strong);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.td-link-btn:hover {
  text-decoration: underline;
}

.td-card {
  padding: 11px 13px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-secondary);
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.td-card--warn {
  border-color: color-mix(in srgb, var(--text-warning) 32%, transparent);
  background: color-mix(in srgb, var(--warning-soft) 45%, var(--bg-elevated));
}

.td-card--danger {
  border-color: color-mix(in srgb, var(--text-danger) 32%, transparent);
  background: color-mix(in srgb, var(--danger-soft) 45%, var(--bg-elevated));
}

.td-card--done {
  border-color: color-mix(in srgb, var(--text-success) 28%, transparent);
  background: color-mix(in srgb, var(--success-soft) 45%, var(--bg-elevated));
}

.td-card-head {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
}

.td-chip {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 4px;
  font-weight: 500;
}

.td-chip--warn {
  color: var(--text-warning);
  background: var(--warning-soft);
}

.td-card-text {
  font-size: 13px;
  line-height: 1.55;
  color: var(--text-primary);
  white-space: pre-wrap;
  word-break: break-word;
}

.td-card-sub {
  font-size: 12px;
  color: var(--text-secondary);
}

.td-subtime {
  font-size: 11px;
}

.td-attention-box {
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  background: var(--bg-primary);
  border: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.td-attention-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
}

.td-attention-q {
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-primary);
  white-space: pre-wrap;
}

.td-attention-opts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.td-opt-chip {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  color: var(--text-secondary);
}

.td-waiver-box {
  padding: 7px 9px;
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-subtle);
  font-size: 12px;
  color: var(--text-secondary);
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.td-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.td-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.td-section-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
}

.td-progress-text {
  font-size: 11px;
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);
}

.td-progress-bar {
  height: 4px;
  border-radius: 999px;
  background: var(--bg-tertiary);
  overflow: hidden;
}

.td-progress-fill {
  height: 100%;
  background: var(--accent-strong);
  transition: width 0.2s ease;
}

.td-box {
  padding: 10px 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-secondary);
  font-size: 12px;
  line-height: 1.55;
  color: var(--text-primary);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.td-pre {
  white-space: pre-wrap;
  word-break: break-word;
}

.td-turn-summary {
  max-height: 220px;
  overflow-y: auto;
  color: var(--text-secondary);
}

.td-empty-muted {
  font-size: 12px;
  color: var(--text-faint);
  padding: 6px 0;
}

.td-checklist {
  list-style: none;
  margin: 0;
  padding: 0;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-secondary);
  overflow: hidden;
}

.td-check-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 7px 11px;
  font-size: 12px;
  line-height: 1.45;
  border-bottom: 1px solid var(--border-subtle);
}

.td-check-row:last-child {
  border-bottom: none;
}

.td-check-row.is-done {
  color: var(--text-faint);
}

.td-check-row.is-done .td-check-text {
  text-decoration: line-through;
}

.td-check-icon {
  flex-shrink: 0;
  width: 14px;
  text-align: center;
  color: var(--text-accent);
  font-weight: 600;
}

.td-check-row.is-done .td-check-icon {
  color: var(--text-success);
}

.td-kv-line {
  display: flex;
  align-items: baseline;
  gap: 6px;
  font-size: 12px;
}

.td-text-danger {
  color: var(--text-danger);
}

.td-dep-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.td-dep-chip {
  padding: 2px 8px;
  border-radius: 5px;
  border: 1px solid var(--border-color);
  background: var(--bg-primary);
  color: var(--accent-strong);
  font-size: 11px;
  cursor: pointer;
}

.td-dep-chip:hover {
  background: var(--bg-hover);
}

.td-alert-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.td-alert-row {
  font-size: 12px;
  color: var(--text-warning);
}

/* 队列卡住时（dependency_alert / blocked）才上色；中性值由
   queueStateColorVars() 显式写入 --status-color（见 shared/statusColors.ts）。 */
.td-queue-state {
  color: var(--status-color, var(--text-secondary));
  font-weight: 500;
}

.td-history {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.td-history-row {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 8px 11px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-secondary);
}

.td-history-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  margin-top: 5px;
  flex-shrink: 0;
  /* 颜色来自 :style="taskStatusColorVars(...)" 的统一映射 */
  background: var(--status-color, var(--text-faint));
}

.td-history-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.td-history-top {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
}

.td-history-trans {
  color: var(--text-primary);
}

.td-history-time {
  margin-left: auto;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--text-faint);
}

.td-history-reason {
  font-size: 12px;
  color: var(--text-secondary);
  line-height: 1.45;
  word-break: break-word;
}

/* 阶段流水线与分支会话 */
.td-pipeline-summary {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.td-chip--active {
  background: var(--accent-soft);
  color: var(--text-accent, var(--accent-strong));
}

.td-pipeline-stages {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.td-stage-group {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-secondary);
}

.td-stage-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  border-bottom: 1px solid var(--border-subtle);
  padding-bottom: var(--space-1);
}

.td-stage-badge {
  font-size: 11px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 4px;
  background: var(--accent-soft);
  color: var(--accent-strong);
}

.td-stage-count {
  font-size: 11px;
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--text-faint);
}

.td-branch-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(250px, 1fr));
  gap: 8px;
}

.td-branch-card {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 9px 11px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-primary);
  transition: border-color var(--transition-fast) ease, box-shadow var(--transition-fast) ease;
}

.td-branch-card:hover {
  border-color: var(--border-strong);
  box-shadow: var(--shadow-1);
}

.td-branch-card.is-working {
  border-color: color-mix(in srgb, var(--accent-strong) 40%, transparent);
}

.td-branch-card.is-blocked {
  border-color: color-mix(in srgb, var(--text-warning) 38%, transparent);
  background: color-mix(in srgb, var(--warning-soft) 40%, var(--bg-elevated));
}

.td-branch-card.is-done {
  opacity: 0.88;
}

.td-branch-card-top {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  min-width: 0;
}

.td-branch-title {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  font-weight: 500;
  line-height: 1.4;
  color: var(--text-primary);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}

.td-branch-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 11px;
}

.td-branch-wt {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: 10px;
  min-width: 0;
  max-width: 100%;
  flex: 0 1 auto;
}

.td-branch-wt-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.td-branch-run {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
}

.td-branch-run :deep(.sb),
.td-branch-card-top :deep(.sb) {
  flex-shrink: 0;
  max-width: none;
}

.td-branch-nosess {
  font-size: 10px;
  color: var(--text-faint);
}

.td-branch-blocked {
  font-size: 11px;
  line-height: 1.4;
  color: var(--text-warning);
  padding: 4px 7px;
  border-radius: 4px;
  background: var(--warning-soft);
  word-break: break-word;
}

.td-branch-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: auto;
  padding-top: 2px;
}

.td-branch-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  font-size: 11px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
}

.td-branch-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.td-branch-btn--accent {
  border-color: color-mix(in srgb, var(--accent-strong) 45%, transparent);
  background: var(--accent-soft);
  color: var(--accent-strong);
}

.td-branch-btn--accent:hover {
  background: var(--accent);
  color: var(--text-on-accent);
}

.td-dep-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  flex-wrap: wrap;
}

.td-dep-label {
  font-size: 11px;
  line-height: 22px;
  flex-shrink: 0;
}
</style>
