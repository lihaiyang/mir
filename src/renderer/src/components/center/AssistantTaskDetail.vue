<template>
  <div class="task-detail">
    <!-- 顶部栏：返回聊天 + 任务 ID + 状态 + 操作按钮 -->
    <header class="td-header">
      <div class="td-header-left">
        <button
          type="button"
          class="td-back-btn"
          :title="t('remote.taskDetailBackTitle')"
          @click="$emit('close')"
        >
          <Icon name="arrow-left" :size="13" />
          <span>{{ t('remote.taskDetailBack') }}</span>
        </button>
        <span class="td-divider" />
        <span class="td-status-pill" :style="taskStatusColorVars(task.status)">
          <span class="td-status-dot" />
          {{ statusLabel(task.status) }}
        </span>
        <span v-if="stageTag(task)" class="td-tag">{{ stageLabel(stageTag(task) ?? undefined) }}</span>
        <span class="td-id-wrap">
          <span class="td-id" :title="task.taskId">{{ task.taskId }}</span>
          <button
            type="button"
            class="td-copy-btn"
            :title="copiedKey === 'taskId' ? t('remote.taskDetailCopied') : t('remote.taskDetailCopy')"
            @click="copyText('taskId', task.taskId)"
          >
            <Icon :name="copiedKey === 'taskId' ? 'check' : 'copy'" :size="11" />
          </button>
        </span>
        <span v-if="task.archived" class="td-tag">{{ t('remote.taskDetailArchived') }}</span>
        <span v-if="task.revision" class="td-tag td-tag--muted">v{{ task.revision }}</span>
      </div>

      <div class="td-header-actions">
        <button
          v-if="task.executorSessionId"
          type="button"
          class="td-btn td-btn--accent"
          :title="t('remote.taskDetailOpenWorkerTitle')"
          @click="$emit('open-session', task.executorSessionId)"
        >
          <Icon name="robot" :size="12" />
          <span>{{ t('remote.taskDetailOpenWorker') }}</span>
        </button>
        <button
          v-if="task.status === 'open' || task.status === 'working' || task.status === 'blocked'"
          type="button"
          class="td-btn td-btn--warn"
          :disabled="actionLoading"
          @click="$emit('action', task.taskId, 'pause')"
        >
          {{ t('remote.taskDetailPauseTask') }}
        </button>
        <button
          v-if="task.status === 'paused'"
          type="button"
          class="td-btn td-btn--accent"
          :disabled="actionLoading"
          @click="$emit('action', task.taskId, 'resume')"
        >
          <Icon name="play" :size="12" />
          <span>{{ t('remote.taskDetailResumeTask') }}</span>
        </button>
        <button
          v-if="task.status === 'working' && task.executorSessionId"
          type="button"
          class="td-btn td-btn--warn"
          :disabled="actionLoading"
          @click="requestActionConfirm('stop_worker')"
        >
          {{ t('remote.taskDetailStopWorker') }}
        </button>
        <button
          v-if="task.status === 'open' || task.status === 'working' || task.status === 'blocked' || task.status === 'paused'"
          type="button"
          class="td-btn"
          :disabled="actionLoading"
          @click="onMarkDoneClick"
        >
          {{ t('remote.taskDetailMarkDone') }}
        </button>
        <button
          v-if="task.status === 'open' || task.status === 'working' || task.status === 'blocked' || task.status === 'paused'"
          type="button"
          class="td-btn td-btn--danger"
          :disabled="actionLoading"
          @click="requestActionConfirm('cancel')"
        >
          {{ t('remote.taskDetailCancelTask') }}
        </button>
        <button
          v-if="task.status === 'failed'"
          type="button"
          class="td-btn td-btn--accent"
          :disabled="actionLoading"
          @click="$emit('action', task.taskId, 'retry')"
        >
          <Icon name="rotate" :size="12" />
          <span>{{ t('remote.taskDetailRetryTask') }}</span>
        </button>
        <button
          v-if="task.status === 'done' || task.status === 'failed' || task.status === 'cancelled'"
          type="button"
          class="td-btn"
          :disabled="actionLoading"
          @click="$emit('action', task.taskId, 'reopen')"
        >
          {{ t('remote.taskDetailReopenTask') }}
        </button>
      </div>
    </header>

    <!-- 内联高影响/豁免确认条 -->
    <div v-if="pendingConfirmAction" class="td-confirm-bar">
      <div class="td-confirm-title">
        <template v-if="pendingConfirmAction === 'done'">
          {{ t('remote.taskDetailWaiverTitleDone', { count: pendingChecklistCount }) }}
        </template>
        <template v-else-if="pendingConfirmAction === 'cancel'">
          {{ t('remote.taskDetailWaiverTitleCancel') }}
        </template>
        <template v-else>
          {{ t('remote.taskDetailWaiverTitleStop') }}
        </template>
      </div>
      <div class="td-confirm-controls">
        <input
          v-if="pendingConfirmAction !== 'stop_worker'"
          v-model="waiverDraft"
          type="text"
          class="td-confirm-input"
          :placeholder="t('remote.taskDetailWaiverPlaceholder')"
          @keydown.enter.prevent="submitConfirmAction"
          @keydown.escape.prevent="cancelConfirmAction"
        />
        <button
          type="button"
          class="td-btn td-btn--accent"
          :disabled="actionLoading"
          @click="submitConfirmAction"
        >
          {{ t('remote.taskDetailWaiverConfirm') }}
        </button>
        <button
          type="button"
          class="td-btn"
          :disabled="actionLoading"
          @click="cancelConfirmAction"
        >
          {{ t('remote.taskDetailWaiverCancel') }}
        </button>
      </div>
    </div>

    <!-- 主体滚动区域 -->
    <div class="td-body">
      <!-- 父任务面包屑 -->
      <nav v-if="task.parentTaskId" class="td-breadcrumb" aria-label="Breadcrumb">
        <span class="td-breadcrumb-label">{{ t('remote.taskDetailParentBreadcrumb') }}</span>
        <button
          type="button"
          class="td-breadcrumb-link"
          @click="$emit('select-task', task.parentTaskId)"
        >
          <span class="td-mono">{{ task.parentTaskId }}</span>
          <span v-if="parentTaskGoal" class="td-breadcrumb-goal">· {{ parentTaskGoal }}</span>
        </button>
        <Icon name="chevron-right" :size="12" class="td-breadcrumb-sep" />
        <span class="td-breadcrumb-current">{{ task.goal }}</span>
      </nav>

      <!-- 目标标题与基础元信息 -->
      <section class="td-hero">
        <h2 class="td-goal">{{ task.goal }}</h2>

        <!-- 5 阶段水平流水线（requirement 或存在子任务时展示） -->
        <div v-if="showStagePipeline" class="td-h-pipeline">
          <div class="td-h-pipeline-title">{{ t('remote.taskDetailStagePipeline') }}</div>
          <div class="td-h-pipeline-track">
            <template v-for="(st, idx) in horizontalStageSteps" :key="st.stage">
              <div class="td-h-stage" :class="`is-${st.state}`">
                <span class="td-h-stage-dot" />
                <span class="td-h-stage-name">{{ shortStageLabel(st.stage) }}</span>
                <span v-if="st.total > 0" class="td-h-stage-count td-mono">{{ st.done }}/{{ st.total }}</span>
                <span v-else class="td-h-stage-pending">{{ t('remote.taskDetailStagePending') }}</span>
              </div>
              <span v-if="idx < horizontalStageSteps.length - 1" class="td-h-stage-arrow" aria-hidden="true">→</span>
            </template>
          </div>
        </div>

        <div class="td-meta-grid">
          <div class="td-meta-item">
            <span class="td-meta-label">{{ t('remote.taskDetailWaitingOn') }}</span>
            <span class="td-meta-val">{{ orchestratorWaitingOnText }}</span>
          </div>
          <div v-if="task.parentTaskId" class="td-meta-item">
            <span class="td-meta-label">{{ t('remote.taskDetailParentTask') }}</span>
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
              <span class="td-meta-label">{{ t('remote.taskDetailExecutorAgent') }}</span>
              <span class="td-meta-val td-mono">{{ task.executorAgentId || '—' }}</span>
            </div>
            <div class="td-meta-item">
              <span class="td-meta-label">{{ t('remote.taskDetailWorkerSession') }}</span>
              <div v-if="task.executorSessionId" class="td-copy-row">
                <button
                  type="button"
                  class="td-link-btn td-mono"
                  :title="task.executorSessionId"
                  @click="$emit('open-session', task.executorSessionId)"
                >
                  {{ task.executorSessionId }}
                  <Icon name="external-link" :size="11" />
                </button>
                <button
                  type="button"
                  class="td-copy-btn"
                  :title="copiedKey === 'sessionId' ? t('remote.taskDetailCopied') : t('remote.taskDetailCopy')"
                  @click="copyText('sessionId', task.executorSessionId)"
                >
                  <Icon :name="copiedKey === 'sessionId' ? 'check' : 'copy'" :size="11" />
                </button>
              </div>
              <span v-else class="td-meta-val td-muted">{{ t('remote.taskDetailUnassigned') }}</span>
            </div>
          </template>
          <div v-if="task.executorCwd" class="td-meta-item td-meta-item--wide">
            <span class="td-meta-label">{{ t('remote.taskDetailWorkingDir') }}</span>
            <div class="td-copy-row">
              <span class="td-meta-val td-mono" :title="task.executorCwd">{{ task.executorCwd }}</span>
              <button
                type="button"
                class="td-copy-btn"
                :title="copiedKey === 'cwd' ? t('remote.taskDetailCopied') : t('remote.taskDetailCopy')"
                @click="copyText('cwd', task.executorCwd)"
              >
                <Icon :name="copiedKey === 'cwd' ? 'check' : 'copy'" :size="11" />
              </button>
            </div>
          </div>
          <div class="td-meta-item">
            <span class="td-meta-label">{{ t('remote.taskDetailCreatedAt') }}</span>
            <span class="td-meta-val td-mono">{{ formatFullTime(task.createdAt) }}</span>
          </div>
          <div class="td-meta-item">
            <span class="td-meta-label">{{ t('remote.taskDetailUpdatedAt') }}</span>
            <span class="td-meta-val td-mono">{{ formatFullTime(task.updatedAt) }}</span>
          </div>
          <div v-if="task.closedAt" class="td-meta-item">
            <span class="td-meta-label">{{ t('remote.taskDetailClosedAt') }}</span>
            <span class="td-meta-val td-mono">{{ formatFullTime(task.closedAt) }}</span>
          </div>
          <div class="td-meta-item">
            <span class="td-meta-label">{{ t('remote.taskDetailDuration') }}</span>
            <span class="td-meta-val td-mono">{{ durationText }}</span>
          </div>
          <div v-if="task.attempt.count > 0" class="td-meta-item">
            <span class="td-meta-label">{{ t('remote.taskDetailDispatchCount') }}</span>
            <span class="td-meta-val td-mono">
              {{ t('remote.taskDetailDispatchTimes', { count: task.attempt.count }) }}
              <template v-if="task.attempt.confirmedAt">{{ t('remote.taskDetailDispatchConfirmed') }}</template>
            </span>
          </div>
        </div>
      </section>

      <!-- 已暂停提示条 -->
      <section v-if="task.status === 'paused'" class="td-card td-card--paused">
        <div class="td-card-head">
          <Icon name="pause" :size="13" />
          <span>{{ t('remote.taskDetailPausedSection') }}</span>
        </div>
        <div class="td-card-text">{{ t('remote.taskDetailPausedHint') }}</div>
      </section>

      <!-- 阻塞原因 / Attention 卡点 -->
      <section v-if="task.status === 'blocked' || task.blockedReason || task.attention" class="td-card td-card--warn">
        <div class="td-card-head">
          <Icon name="alert-triangle" :size="13" />
          <span>{{ t('remote.taskDetailBlockedSection') }}</span>
          <span class="td-chip td-chip--warn">{{ waitingOnLabel(task.waitingOn) }}</span>
        </div>
        <div v-if="task.blockedReason" class="td-card-text">{{ task.blockedReason }}</div>
        <div v-if="task.attention" class="td-attention-box">
          <div class="td-attention-head">
            <span class="td-tag">{{ attentionKindLabel(task.attention.kind) }}</span>
            <span v-if="task.attention.askedBy" class="td-muted">{{ t('remote.taskDetailAttentionSource', { source: task.attention.askedBy }) }}</span>
            <span class="td-muted">{{ formatFullTime(task.attention.askedAt) }}</span>
          </div>
          <div class="td-attention-q">{{ task.attention.question }}</div>
          <div v-if="task.attention.options?.length" class="td-attention-opts">
            <button
              v-for="(opt, idx) in task.attention.options"
              :key="idx"
              type="button"
              class="td-opt-chip"
              :disabled="actionLoading"
              @click="submitAttentionOption(opt)"
            >
              {{ opt }}
            </button>
          </div>
          <div class="td-attention-reply">
            <input
              v-model="attentionReply"
              type="text"
              class="td-attention-input"
              :disabled="actionLoading"
              :placeholder="t('remote.taskDetailAttentionPlaceholder')"
              @keydown.enter.prevent="submitAttentionReply"
            />
            <button
              type="button"
              class="td-btn td-btn--accent"
              :disabled="actionLoading || !attentionReply.trim()"
              @click="submitAttentionReply"
            >
              <Icon name="send" :size="12" />
              <span>{{ t('remote.taskDetailAttentionSubmit') }}</span>
            </button>
          </div>
        </div>
      </section>

      <!-- 失败信息 -->
      <section v-if="task.failure" class="td-card td-card--danger">
        <div class="td-card-head">
          <Icon name="x-circle" :size="13" />
          <span>{{ t('remote.taskDetailFailureTitle') }}</span>
          <span class="td-mono td-muted">{{ task.failure.code }}</span>
        </div>
        <div class="td-card-text">{{ task.failure.message }}</div>
        <div class="td-muted td-mono td-subtime">{{ t('remote.taskDetailFailureAt', { time: formatFullTime(task.failure.at) }) }}</div>
      </section>

      <!-- 结单摘要 -->
      <section v-if="task.resolution" class="td-card td-card--done">
        <div class="td-card-head">
          <Icon name="check-circle" :size="13" />
          <span>{{ t('remote.taskDetailResolutionTitle') }}</span>
          <span class="td-tag">{{ resolutionKindLabel(task.resolution.kind) }}</span>
        </div>
        <div v-if="task.resolution.summary" class="td-card-text">{{ task.resolution.summary }}</div>
        <div v-if="task.resolution.reason" class="td-card-sub">{{ t('remote.taskDetailResolutionReason', { reason: task.resolution.reason }) }}</div>
        <div v-if="task.resolution.waiver" class="td-waiver-box">
          <div><strong>{{ t('remote.taskDetailWaiverLabel') }}</strong>{{ task.resolution.waiver }}</div>
          <div v-if="task.resolution.checklistPending" class="td-muted">
            {{
              t('remote.taskDetailWaiverPending', {
                pending: task.resolution.checklistPending.total - task.resolution.checklistPending.done,
                total: task.resolution.checklistPending.total,
                items: task.resolution.checklistPending.pending.join('、')
              })
            }}
          </div>
        </div>
      </section>

      <!-- 验收标准与文件边界 -->
      <section v-if="task.acceptance || task.targetFiles?.length" class="td-section">
        <div v-if="task.acceptance" class="td-section-title">{{ t('remote.taskDetailAcceptance') }}</div>
        <div v-if="task.acceptance" class="td-box td-pre">{{ task.acceptance }}</div>
        <div v-if="task.targetFiles?.length" class="td-section-title" style="margin-top: 8px">{{ t('remote.taskDetailTargetFiles') }}</div>
        <div v-if="task.targetFiles?.length" class="td-box td-pre">{{ task.targetFiles.join('\n') }}</div>
      </section>

      <!-- Checklist 进度与明细 -->
      <section v-if="!(isOrchestratorRequirement && task.checklist.length === 0)" class="td-section">
        <div class="td-section-head">
          <span class="td-section-title">{{ t('remote.taskDetailChecklistTitle') }}</span>
          <span v-if="task.checklist.length > 0" class="td-progress-text">
            {{ checklistDoneCount }} / {{ task.checklist.length }}（{{ checklistPercent }}%）
          </span>
        </div>
        <div v-if="task.checklist.length > 0" class="td-progress-bar">
          <div class="td-progress-fill" :style="{ width: `${checklistPercent}%` }" />
        </div>
        <div v-if="task.checklist.length === 0" class="td-empty-muted">{{ t('remote.taskDetailChecklistEmpty') }}</div>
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
      <div v-else class="td-checklist-inline-empty">
        <span class="td-section-title">{{ t('remote.taskDetailChecklistTitle') }}</span>
        <span class="td-muted">· {{ t('remote.taskDetailChecklistEmpty') }}</span>
      </div>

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
            :class="[`is-stage-${group.stageState}`, { 'is-single': group.tasks.length === 1 }]"
          >
            <div class="td-stage-header">
              <div class="td-stage-header-left">
                <span class="td-stage-dot" />
                <span class="td-stage-badge">{{ stageLabel(group.stage) }}</span>
              </div>
              <span class="td-stage-count">{{ group.doneCount }} / {{ group.tasks.length }}</span>
            </div>

            <div class="td-branch-grid" :class="{ 'is-single': group.tasks.length === 1 }">
              <div
                v-for="child in group.tasks"
                :key="child.taskId"
                class="td-branch-card"
                :class="{
                  'is-single': group.tasks.length === 1,
                  'is-blocked': child.status === 'blocked',
                  'is-failed': child.status === 'failed',
                  'is-working': child.status === 'working',
                  'is-done': child.status === 'done'
                }"
              >
                <div class="td-branch-main">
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
                    <span v-if="child.executorAgentId" class="td-branch-agent td-mono">
                      {{ child.executorAgentId }}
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
                    <span class="td-branch-duration td-mono">{{ childDurationText(child) }}</span>
                  </div>

                  <div v-if="childIssueText(child)" class="td-branch-issue" :class="{ 'is-failed': child.status === 'failed' }" :title="childIssueText(child)">
                    {{ childIssueText(child) }}
                  </div>
                  <div v-else-if="childSummaryText(child)" class="td-branch-summary" :title="childSummaryText(child)">
                    {{ childSummaryText(child) }}
                  </div>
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
            <span class="td-muted">{{ t('remote.taskDetailQueueState') }}</span>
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
              {{ t('remote.taskDetailDepAlert', { ticketId: al.ticketId, status: al.status, code: al.code }) }}
            </div>
          </div>
        </div>
      </section>

      <!-- 最近一轮 Worker 回复摘要 -->
      <section v-if="task.lastTurn" class="td-section">
        <div class="td-section-head">
          <span class="td-section-title">{{ t('remote.taskDetailLastTurnTitle') }}</span>
          <span class="td-muted td-mono">{{ formatFullTime(task.lastTurn.at) }}</span>
        </div>
        <div class="td-box">
          <div v-if="task.lastTurn.stopReason" class="td-kv-line">
            <span class="td-muted">{{ t('remote.taskDetailStopReason') }}</span>
            <span class="td-mono">{{ task.lastTurn.stopReason }}</span>
          </div>
          <div v-if="task.lastTurn.error" class="td-kv-line td-text-danger">
            <span>{{ t('remote.taskDetailErrorPrefix', { error: task.lastTurn.error }) }}</span>
          </div>
          <div v-if="task.lastTurn.summary" class="td-pre td-turn-summary">{{ task.lastTurn.summary }}</div>
        </div>
      </section>

      <!-- 状态流转历史 -->
      <section class="td-section">
        <div class="td-section-head">
          <span class="td-section-title">{{ t('remote.taskDetailHistoryTitle') }}</span>
          <span class="td-muted">{{ t('remote.taskDetailHistoryCount', { count: task.history.length }) }}</span>
        </div>
        <div v-if="task.history.length === 0" class="td-empty-muted">{{ t('remote.taskDetailHistoryEmpty') }}</div>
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
import { computed, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AgentMonitorEntry, AgentRunState } from '@shared/acp'
import type {
  AssistantAttentionKind,
  AssistantTaskResolution,
  AssistantTaskStage,
  AssistantTaskStatus,
  AssistantTaskUiAction,
  AssistantTaskUiActionOptions,
  AssistantTaskView,
  AssistantWaitingOn
} from '@shared/assistantTasks'
import {
  ASSISTANT_TASK_STAGE_ORDER,
  sortTaskSteps,
  taskStageTagOf
} from '@shared/assistantTasks'
import Icon from '../ui/Icon.vue'
import StatusBadge from '../ui/StatusBadge.vue'
import { queueStateColorVars, taskStatusColorVars } from '@shared/statusColors'
import { useRemoteStore } from '../../stores/remote'
import { useAcpStore } from '../../stores/acp'

const props = defineProps<{
  task: AssistantTaskView
  actionLoading?: boolean
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'open-session', sessionId: string): void
  (e: 'select-task', taskId: string): void
  (e: 'action', taskId: string, action: AssistantTaskUiAction, opts?: AssistantTaskUiActionOptions): void
}>()

const { t } = useI18n()
const remoteStore = useRemoteStore()
const acpStore = useAcpStore()

// 阶段固定序的唯一实现：shared/assistantTasks.ts 的 ASSISTANT_TASK_STAGE_ORDER
const STAGE_ORDER: readonly AssistantTaskStage[] = ASSISTANT_TASK_STAGE_ORDER

const attentionReply = ref('')
const pendingConfirmAction = ref<'done' | 'cancel' | 'stop_worker' | null>(null)
const waiverDraft = ref('')
const copiedKey = ref<string | null>(null)
const nowTick = ref(Date.now())
let copiedTimer: ReturnType<typeof setTimeout> | null = null
let durationTimer: ReturnType<typeof setInterval> | null = null

watch(
  () => props.task.taskId,
  () => {
    attentionReply.value = ''
    pendingConfirmAction.value = null
    waiverDraft.value = ''
  }
)

function clearDurationTimer(): void {
  if (durationTimer) {
    clearInterval(durationTimer)
    durationTimer = null
  }
}

watch(
  () => props.task.status,
  (status) => {
    clearDurationTimer()
    if (status === 'working') {
      nowTick.value = Date.now()
      durationTimer = setInterval(() => {
        nowTick.value = Date.now()
      }, 1000)
    }
  },
  { immediate: true }
)

onUnmounted(() => {
  if (copiedTimer) clearTimeout(copiedTimer)
  clearDurationTimer()
})

async function copyText(key: string, text: string): Promise<void> {
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
    copiedKey.value = key
    if (copiedTimer) clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => {
      copiedKey.value = null
    }, 1500)
  } catch {
    // ignore clipboard failures
  }
}

const pendingChecklistCount = computed(() => props.task.checklist.filter((c) => !c.done).length)

function onMarkDoneClick(): void {
  if (pendingChecklistCount.value > 0) {
    pendingConfirmAction.value = 'done'
    waiverDraft.value = ''
  } else {
    emit('action', props.task.taskId, 'done')
  }
}

function requestActionConfirm(action: 'cancel' | 'stop_worker'): void {
  pendingConfirmAction.value = action
  waiverDraft.value = ''
}

function cancelConfirmAction(): void {
  pendingConfirmAction.value = null
  waiverDraft.value = ''
}

function submitConfirmAction(): void {
  const act = pendingConfirmAction.value
  if (!act) return
  const waiver = waiverDraft.value.trim() || undefined
  pendingConfirmAction.value = null
  waiverDraft.value = ''
  if (act === 'done') {
    emit('action', props.task.taskId, 'done', waiver ? { waiver } : undefined)
  } else if (act === 'cancel') {
    emit('action', props.task.taskId, 'cancel', waiver ? { waiver, reason: waiver } : undefined)
  } else {
    emit('action', props.task.taskId, 'stop_worker')
  }
}

function submitAttentionOption(opt: string): void {
  const trimmed = opt.trim()
  if (!trimmed) return
  emit('action', props.task.taskId, 'answer_attention', { answer: trimmed })
  attentionReply.value = ''
}

function submitAttentionReply(): void {
  const trimmed = attentionReply.value.trim()
  if (!trimmed) return
  emit('action', props.task.taskId, 'answer_attention', { answer: trimmed })
  attentionReply.value = ''
}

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
  // 同一阶段内的步骤按共享口径排序：状态权重（working 在最上）→ createdAt 正序
  for (const child of sortTaskSteps(childTasks.value)) {
    const st: AssistantTaskStage = child.stage ?? 'implement'
    const arr = buckets.get(st)
    if (arr) arr.push(child)
    else buckets.set(st, [child])
  }
  return STAGE_ORDER.map((st) => {
    const tasks = buckets.get(st) ?? []
    const doneCount = tasks.filter((c) => c.status === 'done').length
    const hasBlocked = tasks.some((c) => c.status === 'blocked' || c.status === 'failed')
    const hasWorking = tasks.some((c) => c.status === 'working')
    let stageState: 'done' | 'running' | 'blocked' | 'pending' = 'pending'
    if (hasBlocked) stageState = 'blocked'
    else if (hasWorking) stageState = 'running'
    else if (tasks.length > 0 && doneCount === tasks.length) stageState = 'done'
    else if (doneCount > 0) stageState = 'running'
    return {
      stage: st,
      tasks,
      doneCount,
      stageState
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

function childIssueText(child: AssistantTaskView): string {
  if (child.status === 'blocked') {
    return child.attention?.question || child.blockedReason || ''
  }
  if (child.status === 'failed') {
    return child.failure?.message || child.lastTurn?.error || ''
  }
  return ''
}

function childSummaryText(child: AssistantTaskView): string {
  const raw = child.resolution?.summary || child.lastTurn?.summary || ''
  if (!raw) return ''
  return raw.replace(/\s+/g, ' ').trim()
}

function childDurationText(child: AssistantTaskView): string {
  const start = child.createdAt
  if (!start) return ''
  const end = child.closedAt ?? nowTick.value
  return formatDurationMs(end - start)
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

const parentTaskGoal = computed(() => {
  const pid = props.task.parentTaskId
  if (!pid) return ''
  return remoteStore.allMergedTasks.find((item) => item.taskId === pid)?.goal ?? ''
})

const showStagePipeline = computed(
  () => props.task.kind === 'requirement' || childTasks.value.length > 0
)

const horizontalStageSteps = computed(() => {
  const buckets = new Map<AssistantTaskStage, AssistantTaskView[]>()
  for (const st of STAGE_ORDER) buckets.set(st, [])
  for (const child of childTasks.value) {
    const st: AssistantTaskStage = child.stage ?? 'implement'
    const arr = buckets.get(st)
    if (arr) arr.push(child)
    else buckets.set(st, [child])
  }
  return STAGE_ORDER.map((st) => {
    const list = buckets.get(st) ?? []
    const total = list.length
    const done = list.filter((c) => c.status === 'done').length
    const blocked = list.some((c) => c.status === 'blocked' || c.status === 'failed')
    const working = list.some((c) => c.status === 'working')
    let state: 'done' | 'running' | 'blocked' | 'pending' = 'pending'
    if (total > 0) {
      if (blocked) state = 'blocked'
      else if (working) state = 'running'
      else if (done === total) state = 'done'
      else if (done > 0) state = 'running'
      else state = 'pending'
    }
    return { stage: st, total, done, state }
  })
})

function formatDurationMs(ms: number): string {
  const safe = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(safe / 3600)
  const mins = Math.floor((safe % 3600) / 60)
  const secs = safe % 60
  if (hours > 0) return `${hours}h ${mins}m ${secs}s`
  if (mins > 0) return `${mins}m ${secs}s`
  return `${secs}s`
}

const durationText = computed(() => {
  const start = props.task.createdAt
  if (!start) return '—'
  if (props.task.closedAt) {
    return formatDurationMs(props.task.closedAt - start)
  }
  return t('remote.taskDetailDurationRunning', { duration: formatDurationMs(nowTick.value - start) })
})

function shortStageLabel(stage: AssistantTaskStage): string {
  return t(`remote.taskStages.${stage}`)
}

function stageLabel(stage: AssistantTaskStage | undefined): string {
  return stage ? t(`remote.taskStageTitles.${stage}`) : ''
}

/** 只有 step 才展示阶段标签；需求单（stage 无业务语义）不展示 */
function stageTag(task: AssistantTaskView): AssistantTaskStage | null {
  return taskStageTagOf(task)
}

function statusLabel(status: AssistantTaskStatus): string {
  const keyMap: Record<AssistantTaskStatus, string> = {
    open: 'remote.status.taskOpen',
    working: 'remote.status.taskWorking',
    blocked: 'remote.status.taskBlocked',
    paused: 'remote.status.taskPaused',
    done: 'remote.status.taskDone',
    failed: 'remote.status.taskFailed',
    cancelled: 'remote.status.taskCancelled'
  }
  return keyMap[status] ? t(keyMap[status]) : status
}

function waitingOnLabel(w: AssistantWaitingOn): string {
  return t(`remote.taskWaitingOn.${w}`)
}

function attentionKindLabel(kind: AssistantAttentionKind): string {
  return t(`remote.taskAttentionKinds.${kind}`)
}

function resolutionKindLabel(kind: AssistantTaskResolution['kind']): string {
  return t(`remote.taskResolutionKinds.${kind}`)
}

function actorLabel(actor: 'assistant' | 'system' | 'user'): string {
  return t(`remote.taskActors.${actor}`)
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
  grid-column: 1 / -1;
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

.td-card--paused {
  border-color: color-mix(in srgb, var(--border-strong) 70%, transparent);
  background: color-mix(in srgb, var(--bg-hover) 55%, var(--bg-elevated));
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
  padding: 3px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-secondary);
  color: var(--text-primary);
  cursor: pointer;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease, color var(--transition-fast) ease;
}

.td-opt-chip:hover:not(:disabled) {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-strong);
}

.td-opt-chip:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.td-attention-reply {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 2px;
}

.td-attention-input,
.td-confirm-input {
  flex: 1;
  min-width: 0;
  height: 28px;
  padding: 0 9px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-secondary);
  color: var(--text-primary);
  font-size: 12px;
  outline: none;
}

.td-attention-input:focus,
.td-confirm-input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
}

.td-confirm-bar {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid color-mix(in srgb, var(--text-warning) 30%, transparent);
  background: color-mix(in srgb, var(--warning-soft) 55%, var(--bg-secondary));
}

.td-confirm-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
}

.td-confirm-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.td-id-wrap,
.td-copy-row {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.td-copy-btn {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-faint);
  cursor: pointer;
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease;
}

.td-copy-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.td-breadcrumb {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 11px;
  color: var(--text-secondary);
  padding: 4px 8px;
  border-radius: var(--radius-sm);
  background: var(--bg-secondary);
  border: 1px solid var(--border-subtle);
}

.td-breadcrumb-label {
  color: var(--text-faint);
  flex-shrink: 0;
}

.td-breadcrumb-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--accent-strong);
  font-size: 11px;
  cursor: pointer;
  max-width: 360px;
}

.td-breadcrumb-link:hover {
  text-decoration: underline;
}

.td-breadcrumb-goal {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.td-breadcrumb-sep {
  color: var(--text-faint);
  flex-shrink: 0;
}

.td-breadcrumb-current {
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 320px;
}

.td-h-pipeline {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 11px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-secondary);
}

.td-h-pipeline-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-faint);
}

.td-h-pipeline-track {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.td-h-stage {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-primary);
  font-size: 11px;
  color: var(--text-secondary);
}

.td-h-stage-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--text-faint);
}

.td-h-stage.is-done {
  border-color: color-mix(in srgb, var(--text-success) 38%, transparent);
  color: var(--text-primary);
}

.td-h-stage.is-done .td-h-stage-dot {
  background: var(--text-success);
}

.td-h-stage.is-running {
  border-color: color-mix(in srgb, var(--accent-strong) 45%, transparent);
  background: var(--accent-soft);
  color: var(--accent-strong);
  font-weight: 600;
}

.td-h-stage.is-running .td-h-stage-dot {
  background: var(--accent-strong);
}

.td-h-stage.is-blocked {
  border-color: color-mix(in srgb, var(--text-warning) 45%, transparent);
  background: var(--warning-soft);
  color: var(--text-warning);
  font-weight: 600;
}

.td-h-stage.is-blocked .td-h-stage-dot {
  background: var(--text-warning);
}

.td-h-stage.is-pending {
  opacity: 0.7;
}

.td-h-stage-count,
.td-h-stage-pending {
  font-size: 10px;
  color: var(--text-faint);
}

.td-h-stage-arrow {
  font-size: 11px;
  color: var(--text-faint);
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

.td-checklist-inline-empty {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  padding: 2px 0;
}

.td-stage-group {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px 10px 14px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-secondary);
  transition: border-color var(--transition-fast) ease, background var(--transition-fast) ease;
}

.td-stage-group::before {
  content: '';
  position: absolute;
  left: 0;
  top: 10px;
  bottom: 10px;
  width: 2.5px;
  border-radius: 0 2px 2px 0;
  background: var(--border-color);
}

.td-stage-group.is-stage-done::before {
  background: color-mix(in srgb, var(--text-success) 70%, transparent);
}

.td-stage-group.is-stage-running::before {
  background: var(--accent-strong);
}

.td-stage-group.is-stage-blocked::before {
  background: var(--text-warning);
}

.td-stage-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  border-bottom: 1px solid var(--border-subtle);
  padding-bottom: 6px;
}

.td-stage-header-left {
  display: inline-flex;
  align-items: center;
  gap: 7px;
}

.td-stage-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--text-faint);
  flex-shrink: 0;
}

.td-stage-group.is-stage-done .td-stage-dot {
  background: var(--text-success);
}

.td-stage-group.is-stage-running .td-stage-dot {
  background: var(--accent-strong);
}

.td-stage-group.is-stage-blocked .td-stage-dot {
  background: var(--text-warning);
}

.td-stage-badge {
  font-size: 11px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: var(--radius-xs);
  background: var(--bg-tertiary);
  color: var(--text-primary);
}

.td-stage-group.is-stage-running .td-stage-badge {
  background: var(--accent-soft);
  color: var(--accent-strong);
}

.td-stage-group.is-stage-blocked .td-stage-badge {
  background: var(--warning-soft);
  color: var(--text-warning);
}

.td-stage-count {
  font-size: 11px;
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--text-faint);
}

.td-branch-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
  gap: 8px;
}

.td-branch-grid.is-single {
  grid-template-columns: minmax(0, 1fr);
}

.td-branch-card {
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-width: 0;
  padding: 9px 11px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-primary);
  transition: border-color var(--transition-fast) ease, box-shadow var(--transition-fast) ease, background var(--transition-fast) ease;
}

.td-branch-card.is-single {
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 10px 12px;
}

.td-branch-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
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
  background: color-mix(in srgb, var(--warning-soft) 35%, var(--bg-elevated));
}

.td-branch-card.is-failed {
  border-color: color-mix(in srgb, var(--text-danger) 38%, transparent);
  background: color-mix(in srgb, var(--danger-soft) 32%, var(--bg-elevated));
}

.td-branch-card.is-done {
  background: color-mix(in srgb, var(--bg-primary) 92%, var(--bg-secondary));
}

.td-branch-card-top {
  display: flex;
  align-items: center;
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

.td-branch-card.is-single .td-branch-title {
  -webkit-line-clamp: 1;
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
  border-radius: var(--radius-xs);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: 10px;
  min-width: 0;
  max-width: 240px;
  flex: 0 1 auto;
}

.td-branch-wt-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.td-branch-agent {
  font-size: 10px;
  padding: 1px 5px;
  border-radius: var(--radius-xs);
  background: var(--bg-tertiary);
  color: var(--text-faint);
}

.td-branch-duration {
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  color: var(--text-faint);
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

.td-branch-issue {
  font-size: 11px;
  line-height: 1.4;
  color: var(--text-warning);
  padding: 3px 7px;
  border-radius: var(--radius-xs);
  background: var(--warning-soft);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.td-branch-issue.is-failed {
  color: var(--text-danger);
  background: var(--danger-soft);
}

.td-branch-summary {
  font-size: 11px;
  line-height: 1.4;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.td-branch-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.td-branch-card:not(.is-single) .td-branch-actions {
  margin-top: auto;
  padding-top: 2px;
}

.td-branch-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 9px;
  font-size: 11px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-color);
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  white-space: nowrap;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease, color var(--transition-fast) ease;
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

@media (max-width: 640px) {
  .td-branch-card.is-single {
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
  }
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
