<template>
  <div class="remote-panel">
    <!-- Mir 助理顶部会话控制栏 -->
    <div class="mir-toolbar">
      <div class="mir-toolbar-left">
        <button
          type="button"
          class="mir-tool-btn"
          :class="{ 'mir-tool-btn--primary': sidebarOpen }"
          :title="sidebarOpen ? '收起会话侧边栏' : '展开主会话与分支会话侧边栏'"
          @click="toggleSidebar"
        >
          <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.3">
            <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
            <path d="M6 2.5v11" />
          </svg>
          <span>会话 ({{ remoteStore.activeHistory.length }})</span>
        </button>

        <button
          v-if="remoteStore.isInBranch"
          type="button"
          class="mir-tool-btn mir-tool-btn--primary"
          :disabled="remoteStore.opening"
          title="返回 Mirai 全局唯一主会话"
          @click="remoteStore.backToPrimary()"
        >
          ← 返回主会话
        </button>

        <button
          v-if="backToTaskTarget"
          type="button"
          class="mir-tool-btn"
          :title="t('remote.backToTaskTitle', { goal: backToTaskTarget.goal || backToTaskTarget.taskId })"
          @click="returnToTask"
        >
          {{ t('remote.backToTask') }}
        </button>

        <button
          type="button"
          class="mir-tool-btn"
          :class="{ 'mir-tool-btn--primary': !remoteStore.isInBranch }"
          :disabled="remoteStore.opening"
          title="开启一个临时支线会话（不影响主会话）"
          @click="remoteStore.newSession()"
        >
          + 支线会话
        </button>

        <button
          v-if="remoteStore.currentCwd"
          type="button"
          class="mir-tool-btn"
          :title="'打开当前会话目录：' + remoteStore.currentCwd"
          @click="openSessionDir(remoteStore.currentCwd)"
        >
          <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.3">
            <path d="M1.8 3.5h4.3l1.3 1.5h6.8v7.5H1.8z" stroke-linejoin="round" />
          </svg>
          <span>打开目录 · {{ shortCwd(remoteStore.currentCwd) }}</span>
        </button>

        <button
          type="button"
          class="mir-tool-btn"
          title="查看与编辑 Mirai 跨会话长期记忆"
          @click="openMemoryModal"
        >
          <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.3">
            <path d="M4 2.5h8a1 1 0 0 1 1 1v10l-5-2.8L3 13.5v-10a1 1 0 0 1 1-1z" stroke-linejoin="round" />
          </svg>
          <span>记忆 ({{ memoryCount }})</span>
        </button>

        <button
          type="button"
          class="mir-tool-btn"
          :class="{ 'mir-tool-btn--primary': mirPreviewStore.open }"
          :title="mirPreviewStore.open ? t('mirPreview.close', '收起预览 (Esc)') : t('mirPreview.reopen', '展开就地预览')"
          @click="toggleMirPreview"
        >
          <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.3">
            <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
            <path d="M2 7.5h12" />
          </svg>
          <span>{{ t('mirPreview.toolbarBtn', '预览') }}<template v-if="mirPreviewStore.items.length > 0"> ({{ mirPreviewStore.items.length }})</template></span>
        </button>
      </div>

      <div class="mir-toolbar-right">
        <span
          class="policy-label"
          :title="remoteStore.isInBranch ? '当前处于临时支线会话中' : '当前处于 Mirai 全局唯一主会话'"
        >
          <span>{{ remoteStore.isInBranch ? '支线会话' : '主会话 · 常驻' }}</span>
        </span>
      </div>
    </div>

    <!-- 主体区域：左侧主/分支会话侧边栏 + 右侧聊天区 -->
    <div class="remote-body">
      <aside
        v-if="sidebarOpen"
        class="session-sidebar mir-session-sidebar"
        :class="[`ss-mode-${statusStyle}`, { 'ss--narrow': narrowSidebar }]"
        :style="{ width: layout.remoteSidebarWidth + 'px' }"
        aria-label="Mirai 会话侧边栏"
      >
        <!-- 顶部常驻：Mirai 主会话 -->
        <div class="sidebar-primary-pin">
          <div
            v-if="remoteStore.primaryEntry"
            role="button"
            tabindex="0"
            class="session-item session-item--main"
            :class="{ active: !schedulesStore.isEditingView && !remoteStore.selectedTaskId && remoteStore.primaryEntry.sessionId === remoteStore.sessionId }"
            :style="sessionRowStyle(remoteStore.primaryEntry.sessionId)"
            @click="pickHistory(remoteStore.primaryEntry.sessionId)"
            @keydown.enter="pickHistory(remoteStore.primaryEntry.sessionId)"
          >
            <div class="session-item-top session-item-top--main">
              <StatusBadge
                kind="session"
                :status="sessionRunState(remoteStore.primaryEntry.sessionId)"
                :live-text="sessionBadgeLiveText(remoteStore.primaryEntry.sessionId)"
                :title="sessionBadgeTitle(remoteStore.primaryEntry.sessionId)"
              />
              <span class="main-session-brand">
                <Icon name="sparkles" :size="12" class="main-session-icon" />
                <span class="session-title session-title--main">Mirai 主会话</span>
              </span>
              <span class="sidebar-section-badge">常驻</span>
            </div>
            <div class="session-meta">
              <span class="history-cwd" :title="remoteStore.primaryEntry.cwd">{{ shortCwd(remoteStore.primaryEntry.cwd) }}</span>
              <span>{{ formatTime(remoteStore.primaryEntry.lastActiveAt) }}</span>
            </div>
          </div>
          <div v-else class="sidebar-empty-inline">
            <button
              type="button"
              class="mir-tool-btn mir-tool-btn--primary"
              :disabled="remoteStore.opening"
              @click="remoteStore.backToPrimary()"
            >
              启动主会话
            </button>
          </div>
        </div>

        <div class="sidebar-head" :class="{ 'sidebar-head--searching': searchExpanded && !isGraphSectionTab(sectionTab) }">
          <template v-if="headShowsTabs">
            <div class="sidebar-tabs">
              <button
                type="button"
                class="history-tab"
                :class="{ active: historyTab === 'active' }"
                @click="setHistoryTab('active')"
              >
                进行中
              </button>
              <button
                type="button"
                class="history-tab"
                :class="{ active: historyTab === 'archived' }"
                @click="setHistoryTab('archived')"
              >
                已归档
              </button>
            </div>
          </template>
          <div v-else class="sidebar-search-inline">
            <svg class="sidebar-search-icon" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.45">
              <circle cx="7" cy="7" r="4.5" />
              <path d="M10.5 10.5L13.5 13.5" stroke-linecap="round" />
            </svg>
            <input
              ref="searchInputRef"
              v-model="searchQuery"
              type="text"
              class="sidebar-search-input"
              :placeholder="sectionTab === 'tasks' ? t('remote.searchTasksPlaceholder') : t('remote.searchBranchesPlaceholder')"
              :aria-label="sectionTab === 'tasks' ? t('remote.searchTasksPlaceholder') : t('remote.searchBranchesPlaceholder')"
              @keydown.escape.prevent="closeSearch"
              @blur="handleSearchBlur"
            />
            <button
              v-if="searchQuery"
              type="button"
              class="sidebar-search-clear"
              :title="t('remote.searchClear')"
              :aria-label="t('remote.searchClear')"
              @mousedown.prevent
              @click="clearSearchQuery"
            >
              ✕
            </button>
            <button
              type="button"
              class="sidebar-search-collapse"
              :title="t('remote.searchClose')"
              :aria-label="t('remote.searchClose')"
              @mousedown.prevent
              @click="closeSearch"
            >
              <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.45">
                <path d="M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5" stroke-linecap="round" />
              </svg>
            </button>
          </div>

          <!-- 常驻操作区：状态样式切换按钮在搜索展开时也要可用（设置项承诺「随时可切换」） -->
          <div class="sidebar-head-actions">
            <template v-if="headShowsTabs">
              <button
                v-if="!isGraphSectionTab(sectionTab)"
                type="button"
                class="sidebar-search-trigger"
                :class="{ active: hasSearchQuery }"
                :title="t('remote.searchOpen')"
                :aria-label="t('remote.searchOpen')"
                @click="openSearch"
              >
                <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.45">
                  <circle cx="7" cy="7" r="4.5" />
                  <path d="M10.5 10.5L13.5 13.5" stroke-linecap="round" />
                </svg>
                <span v-if="hasSearchQuery" class="sidebar-search-dot" />
              </button>
              <button type="button" class="pop-refresh" title="刷新会话列表" @click="remoteStore.refreshHistory()">刷新</button>
            </template>

            <!-- 状态样式快速循环切换：胶囊 → 圆点 → 色条（同时可在设置里修改） -->
            <button
              type="button"
              class="sidebar-search-trigger status-style-trigger"
              :title="statusStyleTitle"
              :aria-label="statusStyleTitle"
              @click="cycleStatusStyle"
            >
              <svg
                v-if="statusStyle === 'capsule'"
                viewBox="0 0 16 16"
                width="13"
                height="13"
                fill="none"
                stroke="currentColor"
                stroke-width="1.35"
              >
                <rect x="1.6" y="5.4" width="12.8" height="5.2" rx="2" />
                <circle cx="4.6" cy="8" r="1.1" fill="currentColor" stroke="none" />
                <path d="M7.4 8h4.8" stroke-linecap="round" />
              </svg>
              <svg
                v-else-if="statusStyle === 'dotText'"
                viewBox="0 0 16 16"
                width="13"
                height="13"
                fill="none"
                stroke="currentColor"
                stroke-width="1.35"
              >
                <circle cx="3.1" cy="8" r="1.9" fill="currentColor" stroke="none" />
                <path d="M7.2 8h5.4" stroke-linecap="round" />
              </svg>
              <svg
                v-else
                viewBox="0 0 16 16"
                width="13"
                height="13"
                fill="none"
                stroke="currentColor"
                stroke-width="1.35"
              >
                <rect x="1.4" y="3.2" width="2.4" height="9.6" rx="1.2" fill="currentColor" stroke="none" />
                <path d="M7.2 5.4h5.6M7.2 8h5.6M7.2 10.6h4" stroke-linecap="round" />
              </svg>
            </button>
          </div>
        </div>

        <div class="sidebar-scroll">
          <!-- 分支会话 / 任务 Tab 分区 -->
          <div class="sidebar-section">
            <div class="sidebar-section-head sidebar-section-head--tabs">
              <div class="sidebar-subtabs" role="tablist" aria-label="分支会话与任务">
                <button
                  type="button"
                  role="tab"
                  class="subtab-btn"
                  :aria-selected="sectionTab === 'branches'"
                  :class="{ active: sectionTab === 'branches' }"
                  @click="setSectionTab('branches')"
                >
                  <span>分支会话</span>
                  <span class="subtab-count">{{ displayedBranches.length }}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  class="subtab-btn"
                  :aria-selected="sectionTab === 'tasks'"
                  :class="{ active: sectionTab === 'tasks' }"
                  @click="setSectionTab('tasks')"
                >
                  <span>任务</span>
                  <span class="subtab-count">{{ displayedTasks.length }}</span>
                  <span
                    v-if="blockedTaskCount > 0"
                    class="subtab-alert-dot"
                    :title="`${blockedTaskCount} 个任务阻塞`"
                  />
                </button>
                <button
                  v-if="historyTab === 'active'"
                  type="button"
                  role="tab"
                  class="subtab-btn"
                  :aria-selected="sectionTab === 'dag'"
                  :class="{ active: sectionTab === 'dag' }"
                  @click="setSectionTab('dag')"
                >
                  <span>{{ t('remote.taskDagTabLabel') }}</span>
                  <span class="subtab-count">{{ dagTasks.length }}</span>
                </button>
                <button
                  v-if="historyTab === 'active'"
                  type="button"
                  role="tab"
                  class="subtab-btn"
                  :aria-selected="sectionTab === 'schedules'"
                  :class="{ active: sectionTab === 'schedules' }"
                  @click="setSectionTab('schedules')"
                >
                  <span>{{ t('schedules.tabLabel') }}</span>
                  <span class="subtab-count">{{ schedulesStore.enabledCount }}</span>
                </button>
                <button
                  v-if="historyTab === 'active'"
                  type="button"
                  role="tab"
                  class="subtab-btn"
                  :aria-selected="sectionTab === 'usage'"
                  :class="{ active: sectionTab === 'usage' }"
                  @click="setSectionTab('usage')"
                >
                  <span>{{ t('usage.title', '成本与用量') }}</span>
                </button>
              </div>
              <button
                v-if="sectionTab === 'branches' && historyTab === 'active'"
                type="button"
                class="sidebar-new-btn"
                :disabled="remoteStore.opening"
                title="新建支线会话"
                @click="remoteStore.newSession()"
              >
                + 新建
              </button>
              <div v-else-if="sectionTab === 'tasks'" class="sidebar-task-actions">
                <button
                  type="button"
                  class="sidebar-filter-toggle"
                  :class="{ active: showSubtasks }"
                  :title="showSubtasks ? t('remote.taskTopLevelOnlyTitle') : t('remote.taskShowSubtasksTitle')"
                  @click="toggleShowSubtasks"
                >
                  {{ showSubtasks ? t('remote.taskTopLevelOnly') : t('remote.taskShowSubtasks') }}
                </button>
                <button
                  type="button"
                  class="sidebar-new-btn"
                  title="刷新任务列表"
                  @click="refreshTasks()"
                >
                  刷新
                </button>
              </div>
              <div v-else-if="sectionTab === 'dag'" class="sidebar-task-actions">
                <button
                  type="button"
                  class="sidebar-new-btn"
                  title="刷新任务列表"
                  @click="refreshTasks()"
                >
                  刷新
                </button>
              </div>
              <button
                v-else-if="sectionTab === 'schedules' && historyTab === 'active'"
                type="button"
                class="sidebar-new-btn"
                :title="t('schedules.newBtnTitle')"
                @click="openCreateSchedule()"
              >
                {{ t('schedules.newBtn') }}
              </button>
            </div>

            <template v-if="sectionTab === 'branches'">
              <div v-if="displayedBranches.length === 0" class="history-empty">
                {{ hasSearchQuery ? t('remote.noSearchMatch') : historyTab === 'archived' ? '暂无已归档会话' : '暂无分支会话' }}
              </div>
              <div v-else-if="historyTab === 'archived'" class="history-grouped-list">
                <div v-for="group in groupedArchivedBranches" :key="group.key" class="history-group">
                  <button
                    type="button"
                    class="history-group-head"
                    :aria-expanded="isGroupExpanded('branches', group.key)"
                    @click="toggleGroupExpanded('branches', group.key)"
                  >
                    <svg
                      class="history-group-chevron"
                      :class="{ open: isGroupExpanded('branches', group.key) }"
                      viewBox="0 0 16 16"
                      width="11"
                      height="11"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.5"
                    >
                      <path d="M6 4l4 4-4 4" stroke-linecap="round" stroke-linejoin="round" />
                    </svg>
                    <span class="history-group-title">{{ t(group.labelKey) }}</span>
                    <span class="history-group-count">{{ group.items.length }}</span>
                  </button>
                  <div v-if="isGroupExpanded('branches', group.key)" class="history-list">
                    <div
                      v-for="entry in visibleGroupItems('branches', group.key, group.items)"
                      :key="entry.sessionId"
                      role="button"
                      tabindex="0"
                      class="session-item"
                      :class="{ active: !schedulesStore.isEditingView && !remoteStore.selectedTaskId && entry.sessionId === remoteStore.sessionId }"
                      :style="sessionRowStyle(entry.sessionId)"
                      @click="pickHistory(entry.sessionId)"
                      @keydown.enter="pickHistory(entry.sessionId)"
                    >
                      <div class="session-item-main">
                        <div class="session-item-top">
                          <StatusBadge
                            kind="session"
                            :status="sessionRunState(entry.sessionId)"
                            :live-text="sessionBadgeLiveText(entry.sessionId)"
                            :title="sessionBadgeTitle(entry.sessionId)"
                          />
                          <span class="session-title" :title="branchDisplayTitle(entry)">
                            {{ branchDisplayTitle(entry) }}
                          </span>
                          <span
                            v-if="isUserCreatedBranch(entry)"
                            class="session-origin-badge"
                            :title="t('remote.sessionOriginUserTitle')"
                          >
                            {{ t('remote.sessionOriginUser') }}
                          </span>
                          <span
                            v-if="branchAgentBadge(entry)"
                            class="session-agent-badge"
                            :title="`执行 Agent：${entry.agentId}`"
                          >
                            {{ branchAgentBadge(entry) }}
                          </span>
                          <span
                            v-if="branchRowUnread(entry) > 0"
                            class="session-unread-badge"
                            :title="t('leftPane.sessionUnread', { count: branchRowUnread(entry) })"
                          >
                            {{ acpUnreadStore.labelOf(branchRowUnread(entry)) }}
                          </span>
                        </div>
                        <div class="session-meta">
                          <span class="history-cwd" :title="entry.cwd">{{ shortCwd(entry.cwd) }}</span>
                          <span>{{ formatTime(entry.lastActiveAt) }}</span>
                        </div>
                      </div>
                      <div class="history-actions">
                        <button
                          v-if="entry.cwd"
                          type="button"
                          class="history-icon-btn"
                          title="打开会话目录"
                          @click.stop="openSessionDir(entry.cwd)"
                        >
                          <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3">
                            <path d="M1.8 3.5h4.3l1.3 1.5h6.8v7.5H1.8z" stroke-linejoin="round" />
                          </svg>
                        </button>
                        <button
                          type="button"
                          class="history-icon-btn"
                          :title="entry.archived ? '取消归档' : '归档会话'"
                          @click.stop="toggleArchive(entry)"
                        >
                          <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3">
                            <rect x="2" y="2.5" width="12" height="3" rx="0.8" />
                            <path d="M3 5.5v7.5h10V5.5M6.2 8.5h3.6" stroke-linecap="round" stroke-linejoin="round" />
                          </svg>
                        </button>
                        <button
                          type="button"
                          class="history-icon-btn history-icon-btn--danger"
                          title="删除会话"
                          @click.stop="removeSession(entry)"
                        >
                          <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3">
                            <path d="M3 4.5h10M6.2 4.5V3h3.6v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5" stroke-linecap="round" stroke-linejoin="round" />
                          </svg>
                        </button>
                      </div>
                    </div>
                    <button
                      v-if="remainingGroupCount('branches', group.key, group.items.length) > 0"
                      type="button"
                      class="history-group-more"
                      @click="showMoreInGroup('branches', group.key)"
                    >
                      {{ t('remote.showMore', { count: remainingGroupCount('branches', group.key, group.items.length) }) }}
                    </button>
                  </div>
                </div>
              </div>
              <div v-else class="history-list">
                <div
                  v-for="entry in displayedBranches"
                  :key="entry.sessionId"
                  role="button"
                  tabindex="0"
                  class="session-item"
                  :class="{ active: !schedulesStore.isEditingView && !remoteStore.selectedTaskId && entry.sessionId === remoteStore.sessionId }"
                  :style="sessionRowStyle(entry.sessionId)"
                  @click="pickHistory(entry.sessionId)"
                  @keydown.enter="pickHistory(entry.sessionId)"
                >
                  <div class="session-item-main">
                    <div class="session-item-top">
                      <StatusBadge
                        kind="session"
                        :status="sessionRunState(entry.sessionId)"
                        :live-text="sessionBadgeLiveText(entry.sessionId)"
                        :title="sessionBadgeTitle(entry.sessionId)"
                      />
                      <span class="session-title" :title="branchDisplayTitle(entry)">
                        {{ branchDisplayTitle(entry) }}
                      </span>
                      <span
                        v-if="isUserCreatedBranch(entry)"
                        class="session-origin-badge"
                        :title="t('remote.sessionOriginUserTitle')"
                      >
                        {{ t('remote.sessionOriginUser') }}
                      </span>
                      <span
                        v-if="branchAgentBadge(entry)"
                        class="session-agent-badge"
                        :title="`执行 Agent：${entry.agentId}`"
                      >
                        {{ branchAgentBadge(entry) }}
                      </span>
                      <span
                        v-if="branchRowUnread(entry) > 0"
                        class="session-unread-badge"
                        :title="t('leftPane.sessionUnread', { count: branchRowUnread(entry) })"
                      >
                        {{ acpUnreadStore.labelOf(branchRowUnread(entry)) }}
                      </span>
                    </div>
                    <div class="session-meta">
                      <span class="history-cwd" :title="entry.cwd">{{ shortCwd(entry.cwd) }}</span>
                      <span>{{ formatTime(entry.lastActiveAt) }}</span>
                    </div>
                  </div>
                  <div class="history-actions">
                    <button
                      v-if="entry.cwd"
                      type="button"
                      class="history-icon-btn"
                      title="打开会话目录"
                      @click.stop="openSessionDir(entry.cwd)"
                    >
                      <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3">
                        <path d="M1.8 3.5h4.3l1.3 1.5h6.8v7.5H1.8z" stroke-linejoin="round" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      class="history-icon-btn"
                      :title="entry.archived ? '取消归档' : '归档会话'"
                      @click.stop="toggleArchive(entry)"
                    >
                      <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3">
                        <rect x="2" y="2.5" width="12" height="3" rx="0.8" />
                        <path d="M3 5.5v7.5h10V5.5M6.2 8.5h3.6" stroke-linecap="round" stroke-linejoin="round" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      class="history-icon-btn history-icon-btn--danger"
                      title="删除会话"
                      @click.stop="removeSession(entry)"
                    >
                      <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3">
                        <path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5" stroke-linecap="round" stroke-linejoin="round" />
                      </svg>
                    </button>
                  </div>
                </div>
              </div>
            </template>

            <template v-else-if="sectionTab === 'tasks'">
              <div v-if="displayedTasks.length === 0" class="history-empty">
                <template v-if="remoteStore.coldTasksLoading">{{ t('remote.loadingColdTasks') }}</template>
                <template v-else-if="hasSearchQuery">{{ t('remote.noSearchMatch') }}</template>
                <template v-else>{{ historyTab === 'archived' ? '暂无已结束任务' : '暂无进行中任务' }}</template>
              </div>
              <div v-else-if="historyTab === 'archived'" class="history-grouped-list">
                <div v-for="group in groupedArchivedTasks" :key="group.key" class="history-group">
                  <button
                    type="button"
                    class="history-group-head"
                    :aria-expanded="isGroupExpanded('tasks', group.key)"
                    @click="toggleGroupExpanded('tasks', group.key)"
                  >
                    <svg
                      class="history-group-chevron"
                      :class="{ open: isGroupExpanded('tasks', group.key) }"
                      viewBox="0 0 16 16"
                      width="11"
                      height="11"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.5"
                    >
                      <path d="M6 4l4 4-4 4" stroke-linecap="round" stroke-linejoin="round" />
                    </svg>
                    <span class="history-group-title">{{ t(group.labelKey) }}</span>
                    <span class="history-group-count">{{ group.items.length }}</span>
                  </button>
                  <div v-if="isGroupExpanded('tasks', group.key)" class="history-list">
                    <div
                      v-for="task in visibleGroupItems('tasks', group.key, group.items)"
                      :key="task.taskId"
                      role="button"
                      tabindex="0"
                      class="session-item task-list-item"
                      :class="{ active: !schedulesStore.isEditingView && task.taskId === remoteStore.selectedTaskId }"
                      :style="taskRowStyle(task)"
                      @click="openTaskDetail(task.taskId)"
                      @keydown.enter="openTaskDetail(task.taskId)"
                      @keydown.space.prevent="openTaskDetail(task.taskId)"
                    >
                      <div class="session-item-main">
                        <div class="session-item-top">
                          <StatusBadge
                            kind="task"
                            :status="taskDisplayStatus(task)"
                            :attention-kind="taskDisplayAttentionKind(task)"
                            :title="taskBadgeTitle(task)"
                          />
                          <span class="session-title" :title="task.goal">{{ task.goal }}</span>
                          <span v-if="task.stage && task.kind !== 'requirement'" class="task-stage-tag">{{ taskStageLabel(task.stage) }}</span>
                          <span v-if="task.checklistProgress" class="task-progress-tag">{{ taskChecklistProgressText(task) }}</span>
                        </div>
                        <div v-if="taskRollupSummary(task)" class="task-rollup-row">
                          <span
                            class="task-rollup-pill"
                            :class="{
                              'is-blocked': taskRollupSummary(task)!.blocked > 0,
                              'is-running': taskRollupSummary(task)!.running > 0 && taskRollupSummary(task)!.blocked === 0
                            }"
                          >
                            {{ taskRollupSummary(task)!.pillText }}
                          </span>
                        </div>
                        <div class="session-meta session-meta--task">
                          <span class="history-cwd" :title="`${task.executorAgentId}${task.executorSessionId ? ' · ' + task.executorSessionId : ''}`">
                            {{ taskMetaText(task) }}
                          </span>
                          <span>{{ formatTime(task.closedAt ?? task.updatedAt) }}</span>
                        </div>
                        <div
                          v-if="task.queueText"
                          class="task-queue-row"
                          :style="queueStateColorVars(task.queueState)"
                          :title="task.queueText"
                        >
                          {{ task.queueText }}
                        </div>
                      </div>
                    </div>
                    <button
                      v-if="remainingGroupCount('tasks', group.key, group.items.length) > 0"
                      type="button"
                      class="history-group-more"
                      @click="showMoreInGroup('tasks', group.key)"
                    >
                      {{ t('remote.showMore', { count: remainingGroupCount('tasks', group.key, group.items.length) }) }}
                    </button>
                  </div>
                </div>
              </div>
              <div v-else class="history-list">
                <div
                  v-for="task in displayedTasks"
                  :key="task.taskId"
                  role="button"
                  tabindex="0"
                  class="session-item task-list-item"
                  :class="{ active: !schedulesStore.isEditingView && task.taskId === remoteStore.selectedTaskId }"
                  :style="taskRowStyle(task)"
                  @click="openTaskDetail(task.taskId)"
                  @keydown.enter="openTaskDetail(task.taskId)"
                  @keydown.space.prevent="openTaskDetail(task.taskId)"
                >
                  <div class="session-item-main">
                    <div class="session-item-top">
                      <StatusBadge
                        kind="task"
                        :status="taskDisplayStatus(task)"
                        :attention-kind="taskDisplayAttentionKind(task)"
                        :title="taskBadgeTitle(task)"
                      />
                      <span class="session-title" :title="task.goal">{{ task.goal }}</span>
                      <span v-if="task.stage && task.kind !== 'requirement'" class="task-stage-tag">{{ taskStageLabel(task.stage) }}</span>
                      <span v-if="task.checklistProgress" class="task-progress-tag">{{ taskChecklistProgressText(task) }}</span>
                    </div>
                    <div v-if="taskRollupSummary(task)" class="task-rollup-row">
                      <span
                        class="task-rollup-pill"
                        :class="{
                          'is-blocked': taskRollupSummary(task)!.blocked > 0,
                          'is-running': taskRollupSummary(task)!.running > 0 && taskRollupSummary(task)!.blocked === 0
                        }"
                      >
                        {{ taskRollupSummary(task)!.pillText }}
                      </span>
                    </div>
                    <div class="session-meta session-meta--task">
                      <span class="history-cwd" :title="`${task.executorAgentId}${task.executorSessionId ? ' · ' + task.executorSessionId : ''}`">
                        {{ taskMetaText(task) }}
                      </span>
                      <span>{{ formatTime(task.updatedAt) }}</span>
                    </div>
                    <div
                      v-if="task.queueText"
                      class="task-queue-row"
                      :style="queueStateColorVars(task.queueState)"
                      :title="task.queueText"
                    >
                      {{ task.queueText }}
                    </div>
                  </div>
                  <div v-if="isTerminalTask(task)" class="history-actions">
                    <button
                      type="button"
                      class="history-icon-btn"
                      :title="isTaskManuallyArchived(task.taskId) ? t('remote.unarchiveTaskTitle') : t('remote.archiveTaskTitle')"
                      @click.stop="toggleTaskManualArchive(task)"
                    >
                      <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3">
                        <rect x="2" y="2.5" width="12" height="3" rx="0.8" />
                        <path d="M3 5.5v7.5h10V5.5M6.2 8.5h3.6" stroke-linecap="round" stroke-linejoin="round" />
                      </svg>
                    </button>
                  </div>
                </div>
              </div>
              <button
                v-if="canLoadMoreColdTasks"
                type="button"
                class="cold-tasks-load-btn"
                :disabled="remoteStore.coldTasksLoading"
                @click="loadMoreColdTasks"
              >
                {{ remoteStore.coldTasksLoading ? t('remote.loadingColdTasks') : t('remote.loadMoreColdTasks') }}
              </button>
            </template>

            <template v-else-if="sectionTab === 'dag'">
              <div v-if="dagTasks.length === 0" class="history-empty">
                {{ t('remote.taskDagEmpty') }}
              </div>
              <div v-else class="history-list">
                <div
                  v-for="task in dagTasks"
                  :key="task.taskId"
                  role="button"
                  tabindex="0"
                  class="session-item task-list-item"
                  :class="{ active: task.taskId === remoteStore.selectedTaskId }"
                  :style="taskRowStyle(task)"
                  @click="openTaskDetail(task.taskId)"
                  @keydown.enter="openTaskDetail(task.taskId)"
                  @keydown.space.prevent="openTaskDetail(task.taskId)"
                >
                  <div class="session-item-main">
                    <div class="session-item-top">
                      <StatusBadge
                        kind="task"
                        :status="taskDisplayStatus(task)"
                        :attention-kind="taskDisplayAttentionKind(task)"
                        :title="taskBadgeTitle(task)"
                      />
                      <span class="session-title" :title="task.goal">{{ task.goal }}</span>
                    </div>
                    <div class="session-meta session-meta--task">
                      <span class="history-cwd">{{ taskMetaText(task) }}</span>
                      <span v-if="task.dependsOn.length > 0">{{ t('remote.taskDagDepCount', { count: task.dependsOn.length }) }}</span>
                    </div>
                  </div>
                </div>
              </div>
            </template>

            <template v-else-if="sectionTab === 'usage'">
              <!-- 用量排行（紧凑纯文字行：名称 + token 合计）；点击 → 中间详情聚焦该条 -->
              <div v-if="usageStore.rows.length === 0" class="history-empty">
                {{ t('usage.empty', '暂无用量记录：与 Agent 对话一轮后会自动出现。') }}
              </div>
              <div v-else class="history-list">
                <button
                  v-for="row in usageStore.rows"
                  :key="row.key"
                  type="button"
                  class="usage-side-row"
                  :class="{ active: usageStore.focus?.key === row.key }"
                  :title="row.key"
                  @click="usageStore.focusRow(usageStore.dimension, row.key)"
                >
                  <span class="usage-side-name">{{ row.label || row.key }}</span>
                  <span class="usage-side-val">{{ formatTokenCount(row.inputTokens + row.outputTokens) }}</span>
                </button>
              </div>
            </template>

            <template v-else>
              <div v-if="schedulesStore.sortedJobs.length === 0" class="history-empty">
                {{ t('schedules.emptyList') }}
              </div>
              <div v-else class="history-list">
                <div
                  v-for="job in schedulesStore.sortedJobs"
                  :key="job.id"
                  role="button"
                  tabindex="0"
                  class="session-item schedule-list-item"
                  :class="{ active: !schedulesStore.creatingNew && job.id === schedulesStore.selectedScheduleId, 'is-disabled': !job.enabled }"
                  :style="scheduleRowStyle(job)"
                  @click="openScheduleDetail(job.id)"
                  @keydown.enter="openScheduleDetail(job.id)"
                >
                  <div class="session-item-main">
                    <div class="session-item-top">
                      <StatusBadge
                        kind="schedule"
                        :status="scheduleBadgeStatus(job)"
                        :title="job.lastError || scheduleTimingText(job)"
                      />
                      <span class="session-title" :title="job.name">{{ job.name }}</span>
                      <span class="schedule-kind-tag">{{ scheduleKindLabel(job.kind) }}</span>
                    </div>
                    <div class="session-meta">
                      <span class="history-cwd">{{ scheduleMetaText(job) }}</span>
                      <span :title="job.cronExpr || job.naturalExpr || ''">{{ scheduleTimeBadge(job) }}</span>
                    </div>
                  </div>
                </div>
              </div>
            </template>
          </div>
        </div>
      </aside>
      <div
        v-if="sidebarOpen"
        class="sidebar-splitter mir-session-splitter"
        :class="{ dragging: resizingSidebar }"
        @mousedown="startSidebarResize"
      />

      <div class="remote-main">
        <div v-if="switchError" class="switch-error-banner" role="alert">
          <span>{{ switchError }}</span>
          <button type="button" class="history-icon-btn" title="关闭提示" @click="switchError = ''">✕</button>
        </div>
        <!-- 成本与用量看板（侧栏「成本与用量」Tab 的中间详情） -->
        <div v-if="sectionTab === 'usage'" class="remote-usage-wrap">
          <UsageDashboard />
        </div>
        <AssistantSchedulesPanel
          v-else-if="schedulesStore.isEditingView"
          :job="schedulesStore.selectedJob"
          :is-create="schedulesStore.creatingNew"
          @close="schedulesStore.closeEditor()"
          @open-session="openWorkerSession"
        />
        <AssistantTaskDetail
          v-else-if="remoteStore.selectedTask"
          :task="remoteStore.selectedTask"
          :action-loading="taskActionLoading"
          @close="remoteStore.selectTask(null)"
          @open-session="openWorkerSession"
          @select-task="openTaskDetail"
          @action="onTaskAction"
        />
        <TaskDagView
          v-else-if="remoteStore.taskDagOpen"
          :tasks="dagTasks"
          @select-task="openTaskDetail"
          @close="closeTaskDag"
        />
        <AcpChatTab
          v-else-if="remoteStore.sessionId"
          :tab="remoteStore.remoteTab"
          hide-header-actions
        />

        <div v-else class="remote-empty">
          <div class="remote-empty-card">
            <div class="remote-empty-title">Mirai · {{ BUILTIN_HARNESS_AGENT_ID }}</div>
            <p class="remote-empty-desc">
              {{
                remoteStore.opening
                  ? '正在准备会话…'
                  : '点击「+ 支线会话」或从左侧会话栏选择主会话 / 分支会话继续对话。'
              }}
            </p>
          </div>
        </div>
      </div>

      <MirPreviewDrawer />
    </div>

    <!-- Mirai 长期记忆编辑弹窗（与工作区项目记忆共用 MemoryEditorModal） -->
    <MemoryEditorModal
      :open="memoryOpen"
      :title="t('acp.projectMemory.globalTitle', 'Mirai 长期记忆')"
      :path="memoryPath"
      :draft="memoryDraft"
      :saving="memorySaving"
      :status-message="memoryStatusMsg"
      @update:draft="memoryDraft = $event"
      @save="saveMemory"
      @open-file="openMemoryFile"
      @close="memoryOpen = false"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { describeScheduleJob, type ScheduleLocale } from '@shared/scheduleNaturalLanguage'
import { BUILTIN_HARNESS_AGENT_ID } from '@shared/acp'
import type { AcpHistoryEntry, AgentMonitorEntry, AgentRunState } from '@shared/acp'
import type {
  AssistantTaskStage,
  AssistantTaskStatus,
  AssistantTaskUiAction,
  AssistantTaskUiActionOptions,
  AssistantTaskView
} from '@shared/assistantTasks'
import {
  agentRunStateColorVars,
  queueStateColorVars,
  scheduleBadgeColorVars,
  taskStatusColorVars
} from '@shared/statusColors'
import { formatTokenCount } from '@shared/tokenFormat'
import { HISTORY_TAIL_ITEMS, useAcpStore, type ChatItem } from '../../stores/acp'
import { useLayoutStore } from '../../stores/layout'
import { useAcpUnreadStore } from '../../stores/acpUnread'
import { useMirPreviewStore } from '../../stores/mirPreview'
import { useRemoteStore } from '../../stores/remote'
import { useSchedulesStore, type ScheduleJob, type ScheduleKind } from '../../stores/schedules'
import { useUsageStore } from '../../stores/usage'
import { useSettingsStore, type StatusStyle } from '../../stores/settings'
import { startDragShield, endDragShield } from '../../utils/dragShield'
import Icon from '../ui/Icon.vue'
import StatusBadge from '../ui/StatusBadge.vue'
import AcpChatTab from './AcpChatTab.vue'
import UsageDashboard from '../UsageDashboard.vue'
import AssistantTaskDetail from './AssistantTaskDetail.vue'
import TaskDagView from './TaskDagView.vue'
import AssistantSchedulesPanel from './AssistantSchedulesPanel.vue'
import MirPreviewDrawer from './MirPreviewDrawer.vue'
import MemoryEditorModal from './MemoryEditorModal.vue'

const SIDEBAR_STORAGE_KEY = 'mir:assistant-sidebar-open'
const SECTION_TAB_STORAGE_KEY = 'mir:assistant-sidebar-section-tab'
const TASK_SHOW_SUBTASKS_KEY = 'mir:assistant-task-show-subtasks'
const MANUALLY_ARCHIVED_TASKS_KEY = 'mir:assistant-manually-archived-tasks'
const MANUALLY_ARCHIVED_TASKS_LIMIT = 200
const TASK_ARCHIVE_GRACE_MS = 2 * 60 * 60 * 1000

/**
 * 侧栏分区 Tab：分支会话 / 任务 / 依赖图(DAG) / 定时任务 / 成本与用量。
 *
 * 抽成具名类型（而非模板与脚本两处内联字面量）是为了让「新增 Tab」只改一处：
 * 之前 `'schedules'` 的特判散在搜索框 placeholder / 搜索按钮显隐 / `headShowsTabs` /
 * `openSearch` / `setHistoryTab` 共 5 处，新增 Tab 必漏改。
 */
type AssistantSidebarSectionTab = 'branches' | 'tasks' | 'dag' | 'schedules' | 'usage'

/**
 * 不吃侧栏关键词搜索的分区（图表类）。
 * 这些分区下搜索按钮隐藏、搜索框不展示，也不再触发归档关键词拉取。
 */
function isGraphSectionTab(tab: AssistantSidebarSectionTab): boolean {
  return tab === 'dag' || tab === 'schedules' || tab === 'usage'
}

const { t, locale } = useI18n()
const acpStore = useAcpStore()
const acpUnreadStore = useAcpUnreadStore()
const layout = useLayoutStore()
const mirPreviewStore = useMirPreviewStore()
const remoteStore = useRemoteStore()
const schedulesStore = useSchedulesStore()
const usageStore = useUsageStore()
const settingsStore = useSettingsStore()

function toggleMirPreview(): void {
  if (mirPreviewStore.open) {
    mirPreviewStore.close()
  } else {
    mirPreviewStore.reopen()
  }
}

/**
 * 单条分支会话的未读轮次数（仅作次级提示）：走「分支行局部口径」
 * （`acpUnreadStore.branchRowUnread`）——
 * - 用户主动创建的分支（`origin === 'user'`）才显示角标；
 * - Mirai 自动创建 / 派发的分支（`origin === 'assistant'`）**不显示**；
 * - TTL（24h）/ 已归档 / 历史里已不存在的不计；
 * - **不做项目归属判定**（分支会话的 cwd 是 assistant workspace，不属于任何左栏项目）。
 *
 * **不**参与左栏任何汇总数字（Mirai 入口行只算主会话未读）。
 */
function branchRowUnread(entry: AcpHistoryEntry): number {
  return acpUnreadStore.branchRowUnread(entry)
}

watch(
  () => remoteStore.sessionId,
  (nextSid, prevSid) => {
    if (prevSid && nextSid && nextSid !== prevSid && mirPreviewStore.open) {
      mirPreviewStore.close()
    }
  }
)

/**
 * 会话未读清零条件之二：在 Mirai 会话栏切到某个会话、且 Mirai 面板处于激活态。
 * 覆盖 pickHistory / backToPrimary / newSession 等所有切换路径（它们都会改 sessionId）。
 * 聊天区自身滚到底的清零由 AcpChatTab 负责。
 */
watch(
  () => [remoteStore.sessionId, remoteStore.active] as const,
  ([sessionId, active]) => {
    if (active && sessionId) void acpUnreadStore.markRead(sessionId)
  },
  { immediate: true }
)
const sidebarOpen = ref(localStorage.getItem(SIDEBAR_STORAGE_KEY) !== 'false')
const resizingSidebar = ref(false)
let sidebarResizeStartX = 0
let sidebarResizeStartWidth = 268
const historyTab = ref<'active' | 'archived'>('active')
const storedSectionTab = localStorage.getItem(SECTION_TAB_STORAGE_KEY)
const sectionTab = ref<AssistantSidebarSectionTab>(
  storedSectionTab === 'tasks' || storedSectionTab === 'dag' || storedSectionTab === 'schedules' || storedSectionTab === 'usage'
    ? storedSectionTab
    : 'branches'
)
const showSubtasks = ref(localStorage.getItem(TASK_SHOW_SUBTASKS_KEY) === 'true')
function toggleShowSubtasks(): void {
  showSubtasks.value = !showSubtasks.value
  localStorage.setItem(TASK_SHOW_SUBTASKS_KEY, String(showSubtasks.value))
}
const memoryOpen = ref(false)
const memoryCount = ref(0)
const memoryPath = ref('')
const memoryDraft = ref('')
const memorySaving = ref(false)
const memoryStatusMsg = ref('')
const switchError = ref('')
const taskActionLoading = ref(false)
const tasksSnapshot = computed(() => remoteStore.tasksSnapshot)
const nowTick = ref(Date.now())
const manuallyArchivedTaskIds = ref<string[]>(loadManuallyArchivedTaskIds())
const searchQuery = ref('')
const searchExpanded = ref(false)
const searchInputRef = ref<HTMLInputElement | null>(null)
const hasSearchQuery = computed(() => searchQuery.value.trim().length > 0)
/** 头部是否显示「进行中/已归档」tab（否则显示内联搜索框） */
const headShowsTabs = computed(() => !searchExpanded.value || isGraphSectionTab(sectionTab.value))
/**
 * 窄侧栏（≤220px）才压缩行内留白，把省下来的宽度让给标题。
 *
 * 曾在上一轮提到 ≤300px，把 268px **默认宽**也当成窄档；实测这档只能多给标题
 * 12px（268 下容器 237 → 245、标题宽 155.79 → 167.79），而 8px 内边距观感更舒展，
 * 所以只留给真正拥挤的最小宽区间（200–220px）。回退到 ≤220 后，268/480 均走常规
 * 8px 内边距，徽章容器宽也随之变宽 8px（237/449），会话/定时行的状态文字得以保留。
 */
const narrowSidebar = computed(() => layout.remoteSidebarWidth <= 220)
let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null
let pollTimer: ReturnType<typeof setInterval> | null = null
let nowTickTimer: ReturnType<typeof setInterval> | null = null
let switchErrorTimer: ReturnType<typeof setTimeout> | null = null

function loadManuallyArchivedTaskIds(): string[] {
  try {
    const raw = localStorage.getItem(MANUALLY_ARCHIVED_TASKS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((id): id is string => typeof id === 'string').slice(-MANUALLY_ARCHIVED_TASKS_LIMIT)
  } catch {
    return []
  }
}

function saveManuallyArchivedTaskIds(ids: string[]): void {
  const trimmed = ids.slice(-MANUALLY_ARCHIVED_TASKS_LIMIT)
  manuallyArchivedTaskIds.value = trimmed
  try {
    localStorage.setItem(MANUALLY_ARCHIVED_TASKS_KEY, JSON.stringify(trimmed))
  } catch {
    // ignore storage quota errors
  }
}

function isTerminalTask(task: AssistantTaskView): boolean {
  return task.status === 'done' || task.status === 'cancelled' || task.status === 'failed'
}

function isTaskManuallyArchived(taskId: string): boolean {
  return manuallyArchivedTaskIds.value.includes(taskId)
}

function isTaskInActiveView(task: AssistantTaskView, now: number): boolean {
  if (!isTerminalTask(task)) return true
  if (task.taskId === remoteStore.selectedTaskId) return true
  if (isTaskManuallyArchived(task.taskId)) return false
  const finishedAt = task.closedAt ?? task.updatedAt
  return finishedAt > now - TASK_ARCHIVE_GRACE_MS
}

function toggleTaskManualArchive(task: AssistantTaskView): void {
  if (!isTerminalTask(task)) return
  const exists = isTaskManuallyArchived(task.taskId)
  if (exists) {
    saveManuallyArchivedTaskIds(manuallyArchivedTaskIds.value.filter((id) => id !== task.taskId))
  } else {
    const next = [...manuallyArchivedTaskIds.value.filter((id) => id !== task.taskId), task.taskId]
    saveManuallyArchivedTaskIds(next)
    if (remoteStore.selectedTaskId === task.taskId) {
      remoteStore.selectTask(null)
    }
  }
}

type TimeGroupKey = 'today' | 'yesterday' | 'thisWeek' | 'earlier'
const TIME_GROUP_META: Array<{ key: TimeGroupKey; labelKey: string }> = [
  { key: 'today', labelKey: 'remote.groupToday' },
  { key: 'yesterday', labelKey: 'remote.groupYesterday' },
  { key: 'thisWeek', labelKey: 'remote.groupThisWeek' },
  { key: 'earlier', labelKey: 'remote.groupEarlier' }
]
const GROUP_PAGE_SIZE = 15

const groupExpandedState = ref<Record<string, boolean>>({
  'branches:today': true,
  'branches:yesterday': true,
  'branches:thisWeek': false,
  'branches:earlier': false,
  'tasks:today': true,
  'tasks:yesterday': true,
  'tasks:thisWeek': false,
  'tasks:earlier': false
})
const groupVisibleLimits = ref<Record<string, number>>({})

function groupKeyOf(section: 'branches' | 'tasks', key: TimeGroupKey): string {
  return `${section}:${key}`
}

function isGroupExpanded(section: 'branches' | 'tasks', key: TimeGroupKey): boolean {
  if (hasSearchQuery.value) return true
  return Boolean(groupExpandedState.value[groupKeyOf(section, key)])
}

function toggleGroupExpanded(section: 'branches' | 'tasks', key: TimeGroupKey): void {
  const k = groupKeyOf(section, key)
  groupExpandedState.value = {
    ...groupExpandedState.value,
    [k]: !groupExpandedState.value[k]
  }
}

function visibleLimitFor(section: 'branches' | 'tasks', key: TimeGroupKey): number {
  return groupVisibleLimits.value[groupKeyOf(section, key)] ?? GROUP_PAGE_SIZE
}

function visibleGroupItems<T>(section: 'branches' | 'tasks', key: TimeGroupKey, items: T[]): T[] {
  return items.slice(0, visibleLimitFor(section, key))
}

function remainingGroupCount(section: 'branches' | 'tasks', key: TimeGroupKey, total: number): number {
  return Math.max(0, total - visibleLimitFor(section, key))
}

function showMoreInGroup(section: 'branches' | 'tasks', key: TimeGroupKey): void {
  const k = groupKeyOf(section, key)
  const cur = groupVisibleLimits.value[k] ?? GROUP_PAGE_SIZE
  groupVisibleLimits.value = {
    ...groupVisibleLimits.value,
    [k]: cur + GROUP_PAGE_SIZE
  }
}

function resolveTimeGroupKey(ts: number, nowTs = Date.now()): TimeGroupKey {
  const d = new Date(nowTs)
  const startOfToday = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const startOfYesterday = startOfToday - 86_400_000
  const startOfWeek = startOfToday - 6 * 86_400_000
  if (ts >= startOfToday) return 'today'
  if (ts >= startOfYesterday) return 'yesterday'
  if (ts >= startOfWeek) return 'thisWeek'
  return 'earlier'
}

function groupByTime<T>(items: T[], getTs: (item: T) => number): Array<{ key: TimeGroupKey; labelKey: string; items: T[] }> {
  const nowTs = Date.now()
  const buckets: Record<TimeGroupKey, T[]> = {
    today: [],
    yesterday: [],
    thisWeek: [],
    earlier: []
  }
  for (const item of items) {
    buckets[resolveTimeGroupKey(getTs(item), nowTs)].push(item)
  }
  return TIME_GROUP_META.filter((m) => buckets[m.key].length > 0).map((m) => ({
    key: m.key,
    labelKey: m.labelKey,
    items: buckets[m.key]
  }))
}

function clearSearchQuery(): void {
  searchQuery.value = ''
  searchInputRef.value?.focus()
}

function openSearch(): void {
  if (isGraphSectionTab(sectionTab.value)) return
  searchExpanded.value = true
  void nextTick(() => {
    searchInputRef.value?.focus()
  })
}

function closeSearch(): void {
  searchExpanded.value = false
}

function handleSearchBlur(): void {
  if (searchQuery.value.trim() === '') {
    searchExpanded.value = false
  }
}

const childrenByParentId = computed<Map<string, AssistantTaskView[]>>(() => {
  const map = new Map<string, AssistantTaskView[]>()
  for (const task of remoteStore.allMergedTasks) {
    const pid = task.refs?.parentTaskId ?? task.parentTaskId ?? null
    if (!pid) continue
    const list = map.get(pid)
    if (list) list.push(task)
    else map.set(pid, [task])
  }
  return map
})

interface TaskRollupSummary {
  total: number
  done: number
  blocked: number
  paused: number
  running: number
  activeStage?: AssistantTaskStage
  pillText: string
  blockedAttentionKind?: 'question' | 'approval' | 'decision'
  blockedHint?: string
}

const tasksByIdMap = computed<Map<string, AssistantTaskView>>(() => {
  const map = new Map<string, AssistantTaskView>()
  for (const task of remoteStore.allMergedTasks) {
    map.set(task.taskId, task)
  }
  return map
})

function getChildTasksFor(task: AssistantTaskView): AssistantTaskView[] {
  const fromMap = childrenByParentId.value.get(task.taskId) ?? []
  const childIds = task.refs?.childTaskIds ?? []
  if (fromMap.length >= childIds.length) return fromMap
  const seen = new Set(fromMap.map((c) => c.taskId))
  const extra: AssistantTaskView[] = []
  for (const id of childIds) {
    if (seen.has(id)) continue
    const found = tasksByIdMap.value.get(id)
    if (found) extra.push(found)
  }
  return [...fromMap, ...extra]
}

function taskRollupSummary(task: AssistantTaskView): TaskRollupSummary | null {
  const children = getChildTasksFor(task)
  const backendRollup = (task as unknown as {
    rollup?: {
      total?: number
      totalSteps?: number
      done?: number
      doneCount?: number
      blocked?: number
      blockedCount?: number
      paused?: number
      pausedCount?: number
      running?: number
      working?: number
      workingCount?: number
      activeStage?: AssistantTaskStage
    }
  }).rollup

  const total =
    backendRollup?.totalSteps ??
    backendRollup?.total ??
    (children.length > 0 ? children.length : (task.refs?.childTaskIds?.length ?? 0))
  if (total <= 0) return null

  const done =
    backendRollup?.doneCount ??
    backendRollup?.done ??
    children.filter((c) => c.status === 'done').length
  const blockedChildren = children.filter((c) => c.status === 'blocked')
  const blocked =
    backendRollup?.blockedCount ??
    backendRollup?.blocked ??
    blockedChildren.length
  const paused =
    backendRollup?.pausedCount ??
    backendRollup?.paused ??
    children.filter((c) => c.status === 'paused').length
  const running =
    backendRollup?.workingCount ??
    backendRollup?.running ??
    backendRollup?.working ??
    children.filter((c) => c.status === 'working').length

  const activeStage =
    backendRollup?.activeStage ??
    blockedChildren.find((c) => c.stage)?.stage ??
    children.find((c) => c.status === 'working' && c.stage)?.stage ??
    children.find((c) => c.status === 'open' && c.stage)?.stage

  const parts: string[] = [t('remote.taskChildProgress', { done, total })]
  if (running > 0) parts.push(t('remote.taskChildRunningBranches', { count: running }))
  if (blocked > 0) parts.push(t('remote.taskChildBlockedCount', { count: blocked }))
  if (activeStage && running === 0 && blocked === 0) parts.push(taskStageLabel(activeStage))

  const attentionChild = blockedChildren.find((c) => c.attention)
  const blockedHint = attentionChild?.attention?.question || blockedChildren[0]?.blockedReason || undefined

  return {
    total,
    done,
    blocked,
    paused,
    running,
    activeStage,
    pillText: parts.join(' · '),
    blockedAttentionKind: attentionChild?.attention?.kind,
    blockedHint
  }
}

function taskDisplayStatus(task: AssistantTaskView): AssistantTaskStatus {
  const rollup = taskRollupSummary(task)
  if (!rollup) return task.status
  if (rollup.blocked > 0 || task.status === 'blocked') return 'blocked'
  if (rollup.running > 0 || task.status === 'working') return 'working'
  if (task.status === 'paused' || rollup.paused > 0) return 'paused'
  return task.status
}

function taskDisplayAttentionKind(task: AssistantTaskView): 'question' | 'approval' | 'decision' | undefined {
  if (task.status === 'blocked' && task.attention) return task.attention.kind
  const rollup = taskRollupSummary(task)
  if (rollup && rollup.blocked > 0) return rollup.blockedAttentionKind
  return undefined
}

/**
 * 依赖图视图的**唯一**数据源：既用于侧栏 subtab 计数，也直接传给
 * `<TaskDagView :tasks="dagTasks">`（两处必须同一口径，否则会出现「Tab 显示 3、
 * 图里画 10」）。
 *
 * 与 `allMergedTasks`（热存 + 已加载归档）同源，但只保留未终态或仍在宽限期内的
 * 任务，避免历史归档把图撑爆；`TaskDagView` 内部还有 MAX_GRAPH_NODES=200 的第二道护栏。
 */
const dagTasks = computed<AssistantTaskView[]>(() => {
  const now = nowTick.value
  return remoteStore.allMergedTasks.filter((t) => isTaskInActiveView(t, now))
})

const blockedTaskCount = computed(
  () => tasksSnapshot.value.tasks.filter((t) => taskDisplayStatus(t) === 'blocked').length
)

const TASK_STATUS_PRIORITY: Record<AssistantTaskStatus, number> = {
  blocked: 0,
  working: 1,
  paused: 2,
  open: 3,
  failed: 4,
  done: 5,
  cancelled: 6
}

function matchesTaskSearch(t: AssistantTaskView, q: string): boolean {
  const summary =
    t.resolution && typeof t.resolution === 'object' && 'summary' in t.resolution
      ? String((t.resolution as { summary?: string }).summary || '')
      : ''
  return (
    t.goal.toLowerCase().includes(q) ||
    t.taskId.toLowerCase().includes(q) ||
    (t.executorAgentId || '').toLowerCase().includes(q) ||
    (t.executorSessionId || '').toLowerCase().includes(q) ||
    (t.executorCwd || '').toLowerCase().includes(q) ||
    (t.blockedReason || '').toLowerCase().includes(q) ||
    summary.toLowerCase().includes(q)
  )
}

const displayedTasks = computed<AssistantTaskView[]>(() => {
  const q = searchQuery.value.trim().toLowerCase()
  const now = nowTick.value
  const source = historyTab.value === 'archived' ? remoteStore.allMergedTasks : tasksSnapshot.value.tasks
  const filteredByArchive =
    historyTab.value === 'archived'
      ? source.filter((t) => isTerminalTask(t) && !isTaskInActiveView(t, now))
      : source.filter((t) => isTaskInActiveView(t, now))

  const filtered = showSubtasks.value
    ? filteredByArchive
    : filteredByArchive.filter((t) => !t.refs?.parentTaskId && !t.parentTaskId)

  const matched = q
    ? filtered.filter((t) => {
        if (matchesTaskSearch(t, q)) return true
        // 若不显示子任务，顶层需求在关键词命中其任意子任务时也一并匹配展示
        if (!showSubtasks.value) {
          const children = getChildTasksFor(t)
          return children.some((c) => matchesTaskSearch(c, q))
        }
        return false
      })
    : filtered

  const indexMap = new Map<string, number>()
  matched.forEach((t, idx) => indexMap.set(t.taskId, idx))

  return [...matched].sort((a, b) => {
    if (historyTab.value === 'archived') {
      return (b.closedAt ?? b.updatedAt) - (a.closedAt ?? a.updatedAt)
    }
    const aTerminal = isTerminalTask(a) ? 1 : 0
    const bTerminal = isTerminalTask(b) ? 1 : 0
    if (aTerminal !== bTerminal) return aTerminal - bTerminal
    const pa = TASK_STATUS_PRIORITY[taskDisplayStatus(a)] ?? 9
    const pb = TASK_STATUS_PRIORITY[taskDisplayStatus(b)] ?? 9
    if (pa !== pb) return pa - pb
    // 同优先级桶内按 createdAt 降序 + 原索引保稳，避免并发更新时列表行在鼠标下频繁跳动
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt
    return (indexMap.get(a.taskId) ?? 0) - (indexMap.get(b.taskId) ?? 0)
  })
})

const groupedArchivedTasks = computed(() =>
  groupByTime(displayedTasks.value, (t) => t.closedAt ?? t.updatedAt)
)

const canLoadMoreColdTasks = computed(() => {
  if (historyTab.value !== 'archived' || sectionTab.value !== 'tasks') return false
  return remoteStore.coldTasksHasMore
})

const displayedBranches = computed(() => {
  const list =
    historyTab.value === 'archived'
      ? remoteStore.archivedBranchHistory
      : remoteStore.activeBranchHistory
  const q = searchQuery.value.trim().toLowerCase()
  if (!q) return list
  return list.filter(
    (entry) =>
      (entry.title || '').toLowerCase().includes(q) ||
      (entry.firstPrompt || '').toLowerCase().includes(q) ||
      (entry.cwd || '').toLowerCase().includes(q) ||
      entry.sessionId.toLowerCase().includes(q)
  )
})

const groupedArchivedBranches = computed(() =>
  groupByTime(displayedBranches.value, (entry) => entry.lastActiveAt)
)

watch(searchQuery, (val) => {
  if (searchDebounceTimer) clearTimeout(searchDebounceTimer)
  if (historyTab.value === 'archived' && sectionTab.value === 'tasks') {
    searchDebounceTimer = setTimeout(() => {
      void remoteStore.loadColdTasks({ query: val.trim() || undefined })
    }, 240)
  }
})

function toggleSidebar(): void {
  sidebarOpen.value = !sidebarOpen.value
  localStorage.setItem(SIDEBAR_STORAGE_KEY, String(sidebarOpen.value))
  if (sidebarOpen.value) {
    void remoteStore.refreshHistory()
  }
}

function onSidebarResizeMove(e: MouseEvent): void {
  if (!resizingSidebar.value) return
  const delta = e.clientX - sidebarResizeStartX
  layout.remoteSidebarWidth = Math.max(200, Math.min(480, Math.round(sidebarResizeStartWidth + delta)))
}

function stopSidebarResize(): void {
  if (!resizingSidebar.value) return
  resizingSidebar.value = false
  window.removeEventListener('mousemove', onSidebarResizeMove)
  void layout.doPersist()
}

function startSidebarResize(e: MouseEvent): void {
  e.preventDefault()
  resizingSidebar.value = true
  sidebarResizeStartX = e.clientX
  sidebarResizeStartWidth = layout.remoteSidebarWidth
  window.addEventListener('mousemove', onSidebarResizeMove)
  startDragShield({ cursor: 'col-resize', onEnd: stopSidebarResize })
}

/* --------------------------- 状态表达样式（可设置） --------------------------- */

const STATUS_STYLE_ORDER: StatusStyle[] = ['capsule', 'dotText', 'bar']
const STATUS_STYLE_LABEL_KEYS: Record<StatusStyle, string> = {
  capsule: 'settingsV2.appearance.statusStyleCapsule',
  dotText: 'settingsV2.appearance.statusStyleDotText',
  bar: 'settingsV2.appearance.statusStyleBar'
}

const statusStyle = computed<StatusStyle>(() => settingsStore.settings.statusStyle)
/** capsule / dotText 行内已有状态文字，第二行不再重复状态文案 */
const statusTextInline = computed(() => statusStyle.value !== 'bar')

function cycleStatusStyle(): void {
  const idx = STATUS_STYLE_ORDER.indexOf(statusStyle.value)
  const next = STATUS_STYLE_ORDER[(idx + 1) % STATUS_STYLE_ORDER.length]
  void settingsStore.update({ statusStyle: next })
}

const statusStyleTitle = computed(() =>
  t('remote.statusStyleSwitch', { name: t(STATUS_STYLE_LABEL_KEYS[statusStyle.value]) })
)

/* ------------------ 会话运行态：接主进程 monitorEntries 推送 ------------------ */

const monitorBySessionId = computed<Record<string, AgentMonitorEntry>>(() => {
  const map: Record<string, AgentMonitorEntry> = {}
  for (const entry of acpStore.monitorEntries) map[entry.sessionId] = entry
  return map
})

/**
 * 同一会话的多个来源（主进程监控推送 / 本地待授权 / 进行中的提问）取最需要注意的：
 * 等待授权 > 异常 > 重试中 > 进行中 > 空闲。
 */
const RUN_STATE_PRIORITY: Record<AgentRunState, number> = {
  waiting_permission: 0,
  error: 1,
  retrying: 2,
  running: 3,
  idle: 4
}

function sessionRunState(sid: string): AgentRunState {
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

/**
 * 重试中显示「重试 3/4」。进度来自主进程推送的 retryInfo，**不新增定时器**，
 * 因此不会为了秒级倒计时把整个列表重渲染（列表性能红线）。
 */
function sessionBadgeLiveText(sid: string): string | undefined {
  const info = monitorBySessionId.value[sid]?.retryInfo
  if (!info) return undefined
  return t('remote.status.retryProgress', { attempt: info.attempt, max: info.maxAttempts })
}

function sessionBadgeTitle(sid: string): string | undefined {
  const entry = monitorBySessionId.value[sid]
  if (!entry) return undefined
  if (entry.runState === 'error' && entry.error) return entry.error
  if (entry.runState === 'retrying' && entry.retryInfo?.lastError) return entry.retryInfo.lastError
  return entry.currentTool || undefined
}

/** bar 档：把 --status-color 提到行上，供 .session-item::before 画 3px 竖条 */
function sessionRowStyle(sid: string): Record<string, string> {
  return statusStyle.value === 'bar' ? agentRunStateColorVars(sessionRunState(sid)) : {}
}

function taskRowStyle(task: AssistantTaskView): Record<string, string> {
  return statusStyle.value === 'bar' ? taskStatusColorVars(taskDisplayStatus(task)) : {}
}

function scheduleRowStyle(job: ScheduleJob): Record<string, string> {
  return statusStyle.value === 'bar' ? scheduleBadgeColorVars(scheduleBadgeStatus(job)) : {}
}

/* ------------------------------ 任务 / 定时辅助 ------------------------------ */

/** blocked 且有 attention 时升级为「待你处理」，并按 kind 区分 提问 / 审批 / 决策 */
function taskAttentionKind(task: AssistantTaskView): 'question' | 'approval' | 'decision' | undefined {
  return taskDisplayAttentionKind(task)
}

function taskBadgeTitle(task: AssistantTaskView): string {
  const effectiveStatus = taskDisplayStatus(task)
  const label = taskStatusLabel(effectiveStatus)
  const rollup = taskRollupSummary(task)
  if (effectiveStatus === 'blocked') {
    const detail = task.attention?.question || task.blockedReason || rollup?.blockedHint
    return detail ? `${label} · ${detail}` : label
  }
  if (effectiveStatus === 'failed' && task.failure?.message) return `${label} · ${task.failure.message}`
  if (rollup) return `${label} · ${rollup.pillText}`
  return label
}

/** capsule / dotText 行内已有状态文字，第二行只留 agent 信息，避免重复 */
function taskMetaText(task: AssistantTaskView): string {
  const effectiveStatus = taskDisplayStatus(task)
  return statusTextInline.value
    ? task.executorAgentId
    : `${taskStatusLabel(effectiveStatus)} · ${task.executorAgentId}`
}

function scheduleBadgeStatus(job: ScheduleJob): string {
  if (!job.enabled) return 'paused'
  if (job.lastStatus === 'running') return 'running'
  if (job.lastStatus === 'error') return 'error'
  return 'enabled'
}

function scheduleMetaText(job: ScheduleJob): string {
  const timing = scheduleTimingText(job)
  if (statusTextInline.value) return timing
  return `${job.enabled ? t('schedules.enabled') : t('schedules.paused')} · ${timing}`
}

async function pickHistory(sessionId: string): Promise<void> {
  schedulesStore.closeEditor()
  remoteStore.selectTask(null)
  remoteStore.setTaskDagOpen(false)
  switchError.value = ''
  try {
    await remoteStore.switchSession(sessionId)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    // 若 Agent 不支持 session/load 或尚未连接，回退读取本地持久化历史并在主区域只读预览
    const entry = remoteStore.history.find((h) => h.sessionId === sessionId)
    if (entry) {
      // 只取尾部窗口（与 AcpChatTab 的本地快照预加载保持一致），更早历史走「加载更早消息」按需翻页
      const saved = await window.electronAPI
        .acpLoadChatItemsWindow(entry.sessionId, { tail: HISTORY_TAIL_ITEMS })
        .catch(() => null)
      if (saved && saved.items.length > 0) {
        const existing = acpStore.sessions[entry.sessionId]
        if (!existing) {
          acpStore.sessions[entry.sessionId] = {
            session: {
              sessionId: entry.sessionId,
              agentId: entry.agentId || saved.agentId,
              agentName: saved.agentName || acpStore.configuredAgent(entry.agentId)?.name || entry.agentId,
              cwd: entry.cwd || saved.cwd || '',
              role: entry.role,
              title: entry.role === 'assistant-main' ? undefined : (entry.title || saved.title),
              firstPrompt: entry.firstPrompt,
              createdAt: entry.createdAt ?? saved.updatedAt,
              updatedAt: entry.lastActiveAt ?? saved.updatedAt,
              status: 'closed',
              supportsLoad: Boolean(acpStore.runtimeFor(entry.agentId)?.capabilities?.loadSession),
              supportsResume: Boolean(acpStore.runtimeFor(entry.agentId)?.capabilities?.resumeSession),
              ...(saved.usage ? { usage: saved.usage } : {})
            },
            items: saved.items.map((item) => ({
              ...(item as unknown as ChatItem),
              replay: true
            })),
            historyHeadCount: saved.from,
            pendingPermissions: [],
            promptInFlight: false,
            queuedInputs: 0,
            queuedItems: [],
            loading: false,
            metrics: saved.metrics ?? {
              turns: 0,
              totalDurationMs: 0,
              totalModelDurationMs: 0,
              totalToolDurationMs: 0,
              totalToolCount: 0,
              totalInputTokens: 0,
              totalOutputTokens: 0
            }
          }
        }
        remoteStore.sessionId = entry.sessionId
        return
      }
    }
    switchError.value = `无法切换会话：${msg}`
    if (switchErrorTimer) clearTimeout(switchErrorTimer)
    switchErrorTimer = setTimeout(() => {
      switchError.value = ''
    }, 5000)
  }
}

function branchDisplayTitle(entry: AcpHistoryEntry): string {
  const task = remoteStore.latestTaskBySessionId.get(entry.sessionId)
  return entry.title || task?.goal || entry.firstPrompt || entry.sessionId.slice(0, 12)
}

function branchAgentBadge(entry: AcpHistoryEntry): string {
  // 主会话固定内置引擎：分支会话若跑在外部 Agent 上，展示其 agentId 作为区分
  if (entry.agentId && entry.agentId !== BUILTIN_HARNESS_AGENT_ID) {
    return entry.agentId
  }
  return ''
}

function isUserCreatedBranch(entry: AcpHistoryEntry): boolean {
  if (entry.origin === 'user') return true
  if (entry.origin === 'assistant') return false
  // 兼容旧历史（无 origin 字段）：非任务关联会话且 role 为 assistant-branch 视为用户自建
  return entry.role === 'assistant-branch' && !remoteStore.taskSessionIds.has(entry.sessionId)
}

async function openSessionDir(cwd: string): Promise<void> {
  if (!cwd) return
  await window.electronAPI.openPath(cwd)
}

async function toggleArchive(entry: AcpHistoryEntry): Promise<void> {
  await remoteStore.archiveSession(entry.sessionId, !entry.archived)
}

async function removeSession(entry: AcpHistoryEntry): Promise<void> {
  await remoteStore.deleteSession(entry.sessionId)
}

function shortCwd(cwd: string): string {
  const parts = cwd.split(/[/\\]/).filter(Boolean)
  return parts[parts.length - 1] || cwd
}

function formatTime(ts: number): string {
  const diff = Date.now() - ts
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  return new Date(ts).toLocaleDateString()
}

async function refreshMemory(): Promise<void> {
  try {
    const snap = await window.electronAPI.assistantMemoryGet()
    memoryCount.value = snap.count
    memoryPath.value = snap.path
    if (!memoryOpen.value) {
      memoryDraft.value = snap.content
    }
  } catch {
    // ignore
  }
}

async function openMemoryModal(): Promise<void> {
  memoryStatusMsg.value = ''
  const snap = await window.electronAPI.assistantMemoryGet()
  memoryCount.value = snap.count
  memoryPath.value = snap.path
  memoryDraft.value = snap.content || '# Mirai Memory\n\n'
  memoryOpen.value = true
}

async function saveMemory(): Promise<void> {
  memorySaving.value = true
  memoryStatusMsg.value = ''
  try {
    const snap = await window.electronAPI.assistantMemorySave(memoryDraft.value)
    memoryCount.value = snap.count
    memoryDraft.value = snap.content
    memoryStatusMsg.value = `已保存（共 ${snap.count} 条），新会话自动注入，当前会话可通过 mir_recall 读取最新内容。`
  } finally {
    memorySaving.value = false
  }
}

async function openMemoryFile(): Promise<void> {
  await window.electronAPI.assistantMemoryOpenFile()
}

async function refreshTasks(): Promise<void> {
  await remoteStore.refreshTasks()
  // 只有 `tasks` 分区会展示归档列表（`dag` subtab 仅在 historyTab === 'active' 时可见，
  // 且 setHistoryTab('archived') 会把 dag 切回 branches），因此这里只判 tasks。
  if (historyTab.value === 'archived' && sectionTab.value === 'tasks') {
    await remoteStore.loadColdTasks({ query: searchQuery.value.trim() || undefined })
  }
}

async function loadMoreColdTasks(): Promise<void> {
  await remoteStore.loadColdTasks({
    query: searchQuery.value.trim() || undefined,
    append: remoteStore.coldTasks.length > 0
  })
}

function setHistoryTab(tab: 'active' | 'archived'): void {
  historyTab.value = tab
  // 图表类分区（dag / schedules / usage）只属于「进行中」态（归档态下 tab 按钮也不渲染）
  if (tab === 'archived' && isGraphSectionTab(sectionTab.value)) {
    setSectionTab('branches')
  }
  if (tab === 'archived' && sectionTab.value === 'tasks') {
    void remoteStore.loadColdTasks({ query: searchQuery.value.trim() || undefined })
  }
}

function setSectionTab(tab: AssistantSidebarSectionTab): void {
  sectionTab.value = tab
  localStorage.setItem(SECTION_TAB_STORAGE_KEY, tab)
  // 依赖图视图与侧栏分区保持同步：只有 'dag' 分区才打开图视图。
  remoteStore.setTaskDagOpen(tab === 'dag')
  if (tab === 'dag') {
    // 进图前收口其它主区视图，避免「图 + 详情 / 定时编辑」叠在同一位置
    schedulesStore.closeEditor()
    remoteStore.selectTask(null)
  } else if (tab === 'usage') {
    searchExpanded.value = false
    void usageStore.refresh()
  } else if (tab === 'tasks') {
    void refreshTasks()
    if (historyTab.value === 'archived') {
      void remoteStore.loadColdTasks({ query: searchQuery.value.trim() || undefined })
    }
  } else if (tab === 'schedules') {
    searchExpanded.value = false
    void schedulesStore.refreshAll()
  }
}

/** 关闭依赖图：主区回落聊天，侧栏同步切回「任务」分区（避免高亮与主区不一致） */
function closeTaskDag(): void {
  remoteStore.setTaskDagOpen(false)
  if (sectionTab.value === 'dag') setSectionTab('tasks')
}

function openTaskDetail(taskId: string): void {
  schedulesStore.closeEditor()
  remoteStore.selectTask(taskId)
}

function openScheduleDetail(jobId: string): void {
  remoteStore.selectTask(null)
  remoteStore.setTaskDagOpen(false)
  schedulesStore.selectSchedule(jobId)
}

function openCreateSchedule(): void {
  remoteStore.selectTask(null)
  remoteStore.setTaskDagOpen(false)
  schedulesStore.startCreate()
}

function scheduleKindLabel(kind: ScheduleKind): string {
  if (kind === 'cron') return t('schedules.kindCronShort')
  if (kind === 'interval') return t('schedules.kindIntervalShort')
  if (kind === 'once') return t('schedules.kindOnceShort')
  return 'Webhook'
}

function formatShortFutureOrPast(ts: number): string {
  const diff = ts - Date.now()
  const abs = Math.abs(diff)
  if (abs < 60_000) return diff >= 0 ? t('schedules.inSoon') : t('schedules.justNow')
  if (abs < 3_600_000) {
    const mins = Math.floor(abs / 60_000)
    return diff >= 0 ? t('schedules.inMinutes', { count: mins }) : t('schedules.minutesAgo', { count: mins })
  }
  if (abs < 86_400_000) {
    const hrs = Math.floor(abs / 3_600_000)
    return diff >= 0 ? t('schedules.inHours', { count: hrs }) : t('schedules.hoursAgo', { count: hrs })
  }
  return new Date(ts).toLocaleDateString()
}

function scheduleTimingText(job: ScheduleJob): string {
  if (job.enabled && job.nextRunAt) {
    return `${t('schedules.nextShort')} ${formatShortFutureOrPast(job.nextRunAt)}`
  }
  if (job.lastRunAt) {
    return `${t('schedules.lastShort')} ${formatShortFutureOrPast(job.lastRunAt)}`
  }
  return t('schedules.neverRun')
}

function scheduleTimeBadge(job: ScheduleJob): string {
  const loc: ScheduleLocale = locale.value === 'en' ? 'en' : 'zh-CN'
  if (job.kind === 'webhook') return `#${job.runCount}`
  return describeScheduleJob(job, loc)
}

const backToTaskTarget = computed(() => {
  if (remoteStore.selectedTaskId || schedulesStore.isEditingView) return null
  const preferredId = remoteStore.returnToTaskId
  if (preferredId) {
    const found = remoteStore.allMergedTasks.find((task) => task.taskId === preferredId)
    if (found) return found
    return { taskId: preferredId, goal: '' }
  }
  if (!remoteStore.sessionId) return null
  const fallback = remoteStore.latestTaskBySessionId.get(remoteStore.sessionId)
  return fallback ?? null
})

function returnToTask(): void {
  const target = backToTaskTarget.value
  if (!target) return
  remoteStore.clearReturnToTaskId()
  openTaskDetail(target.taskId)
}

async function openWorkerSession(sessionId: string): Promise<void> {
  if (remoteStore.selectedTaskId) {
    remoteStore.setReturnToTaskId(remoteStore.selectedTaskId)
  }
  remoteStore.selectTask(null)
  await pickHistory(sessionId)
}

const TASK_STATUS_LABEL_KEYS: Record<AssistantTaskStatus, string> = {
  open: 'remote.status.taskOpen',
  working: 'remote.status.taskWorking',
  blocked: 'remote.status.taskBlocked',
  paused: 'remote.status.taskPaused',
  done: 'remote.status.taskDone',
  failed: 'remote.status.taskFailed',
  cancelled: 'remote.status.taskCancelled'
}

function taskStatusLabel(status: AssistantTaskStatus): string {
  const key = TASK_STATUS_LABEL_KEYS[status]
  return key ? t(key) : status
}

function taskStageLabel(stage: AssistantTaskStage | undefined): string {
  const map: Record<AssistantTaskStage, string> = {
    research: '调研',
    design: '设计',
    implement: '实现',
    verify: '验收',
    release: '合流'
  }
  return stage ? map[stage] ?? stage : ''
}

/**
 * 行内 checklist 进度 chip 的文案。
 *
 * main 侧 `checklistProgressText` 只产出裸 `N/M`；而滚动汇总 pill（`taskChildProgress`）
 * 一直写的是 `N/M 步骤` —— 两处并排出现时量纲不一致，这里统一成带「步骤」后缀的写法
 * （经 i18n，zh/en 齐平）。裸串解析不成 `N/M` 时原样回退，不丢信息。
 */
function taskChecklistProgressText(task: AssistantTaskView): string {
  const raw = task.checklistProgress ?? ''
  const m = /^(\d+)\/(\d+)$/.exec(raw)
  if (!m) return raw
  return t('remote.taskChecklistProgress', { done: m[1], total: m[2] })
}

async function onTaskAction(
  taskId: string,
  action: AssistantTaskUiAction,
  opts?: AssistantTaskUiActionOptions
): Promise<void> {
  if (taskActionLoading.value) return
  taskActionLoading.value = true
  switchError.value = ''
  try {
    const snap = await window.electronAPI.assistantTaskAction(taskId, action, opts)
    remoteStore.applyTasksSnapshot(snap)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    switchError.value = t('remote.taskActionFailed', { error: msg })
    if (switchErrorTimer) clearTimeout(switchErrorTimer)
    switchErrorTimer = setTimeout(() => {
      switchError.value = ''
    }, 5000)
  } finally {
    taskActionLoading.value = false
  }
}

onMounted(() => {
  schedulesStore.init()
  // 恢复上次停留的分区：上次停在 DAG 时把主区图视图一并打开，避免刷新后侧栏高亮 dag
  // 但主区仍显示聊天区。
  if (sectionTab.value === 'dag') remoteStore.setTaskDagOpen(true)
  void refreshMemory()
  void refreshTasks()
  pollTimer = setInterval(() => {
    void refreshMemory()
  }, 2000)
  nowTickTimer = setInterval(() => {
    nowTick.value = Date.now()
  }, 60_000)
})

onUnmounted(() => {
  if (resizingSidebar.value) {
    resizingSidebar.value = false
    window.removeEventListener('mousemove', onSidebarResizeMove)
    endDragShield()
  }
  if (pollTimer) clearInterval(pollTimer)
  pollTimer = null
  if (nowTickTimer) clearInterval(nowTickTimer)
  nowTickTimer = null
  if (switchErrorTimer) clearTimeout(switchErrorTimer)
  switchErrorTimer = null
  if (searchDebounceTimer) clearTimeout(searchDebounceTimer)
  searchDebounceTimer = null
})
</script>

<style scoped>
.remote-panel {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: var(--bg-primary);
}

.mir-toolbar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-secondary);
}

.mir-toolbar-left,
.mir-toolbar-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

/* .mir-tool-btn / --primary / :disabled 已提到 assets/main.css，与工作区 Agent 会话顶栏共用 */

.remote-body {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
}

/* .session-sidebar / .sidebar-splitter 的骨架（纵向 flex、border-right、bg-secondary、
   6px 拖拽条 + -3px 负 margin + hairline ::after）已提到 assets/main.css 的
   .mir-session-sidebar / .mir-session-splitter，与工作区 Agent 会话侧栏共用同一份声明。 */

.sidebar-primary-pin {
  flex-shrink: 0;
  padding: 6px 6px;
  border-bottom: 1px solid var(--border-subtle);
}

.sidebar-head {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-height: 36px;
  padding: 5px 10px;
  border-bottom: 1px solid var(--border-subtle);
}

.sidebar-head--searching {
  padding: 5px 8px;
}

.sidebar-tabs {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  min-width: 0;
}

.sidebar-head-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.sidebar-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px 6px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.sidebar-section {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.sidebar-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 0 4px 2px;
}

.sidebar-section-head--tabs {
  flex-wrap: wrap;
  row-gap: 4px;
  padding-bottom: 4px;
  border-bottom: 1px solid var(--border-subtle);
  margin-bottom: 2px;
}

.sidebar-subtabs {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex-wrap: wrap;
}

.sidebar-task-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-left: auto;
  flex-shrink: 0;
}

.subtab-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 1px 4px;
  border: none;
  background: transparent;
  color: var(--text-faint, var(--text-secondary));
  font-size: var(--text-2xs);
  font-weight: 500;
  cursor: pointer;
  transition: color var(--transition-fast) ease;
}

.subtab-btn:hover {
  color: var(--text-primary);
}

.subtab-btn.active {
  color: var(--text-primary);
  font-weight: 600;
}

.subtab-btn.active::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: -4px;
  height: 1.5px;
  border-radius: 1px;
  background: var(--accent-strong);
}

.subtab-count {
  font-size: var(--text-3xs);
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}

.subtab-btn.active .subtab-count {
  color: var(--text-secondary);
}

.subtab-alert-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--text-warning);
  flex-shrink: 0;
}

.sidebar-section-title {
  font-size: var(--text-2xs);
  font-weight: 600;
  color: var(--text-secondary);
}

.sidebar-section-badge {
  font-size: var(--text-3xs);
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  background: var(--accent-soft);
  color: var(--accent-strong);
}

.sidebar-new-btn {
  border: none;
  background: transparent;
  color: var(--accent-strong);
  font-size: var(--text-2xs);
  padding: 2px 5px;
  border-radius: var(--radius-xs);
  cursor: pointer;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease, color var(--transition-fast) ease;
}

.sidebar-new-btn:hover {
  background: var(--bg-hover);
}

.sidebar-new-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.sidebar-empty-inline {
  padding: 6px;
}

.session-item {
  position: relative;
  width: 100%;
  text-align: left;
  padding: 5px 8px;
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-primary);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease;
}

.session-item--main {
  position: relative;
  overflow: hidden;
  flex-direction: column;
  align-items: stretch;
  gap: 3px;
  padding: 8px 10px 8px 12px;
  border-color: color-mix(in srgb, var(--accent) 24%, var(--border-subtle));
  background: linear-gradient(
    135deg,
    color-mix(in srgb, var(--accent) 8%, var(--bg-elevated)) 0%,
    color-mix(in srgb, var(--accent) 3%, var(--bg-elevated)) 100%
  );
  box-shadow:
    0 1px 2px color-mix(in srgb, var(--bg-sunken) 45%, transparent),
    inset 0 1px 0 color-mix(in srgb, var(--text-primary) 5%, transparent);
  transition:
    background var(--transition-fast) ease,
    border-color var(--transition-fast) ease,
    box-shadow var(--transition-fast) ease;
}

.session-item--main::before {
  content: '';
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 3px;
  border-radius: var(--radius-sm) 0 0 var(--radius-sm);
  background: linear-gradient(180deg, var(--accent-strong) 0%, var(--accent) 100%);
  pointer-events: none;
}

.session-item--main:hover {
  border-color: color-mix(in srgb, var(--accent) 42%, var(--border-color));
  background: linear-gradient(
    135deg,
    color-mix(in srgb, var(--accent) 12%, var(--bg-elevated)) 0%,
    color-mix(in srgb, var(--accent) 5%, var(--bg-hover)) 100%
  );
  box-shadow: var(--shadow-1);
}

.session-item--main.active {
  border-color: color-mix(in srgb, var(--accent-strong) 62%, var(--accent));
  background: linear-gradient(
    135deg,
    color-mix(in srgb, var(--accent) 18%, var(--bg-elevated)) 0%,
    color-mix(in srgb, var(--accent) 9%, var(--bg-elevated)) 100%
  );
  box-shadow:
    0 0 0 1px color-mix(in srgb, var(--accent) 22%, transparent),
    var(--shadow-1);
}

.session-item--main.active:hover {
  border-color: var(--accent-strong);
  background: linear-gradient(
    135deg,
    color-mix(in srgb, var(--accent) 21%, var(--bg-elevated)) 0%,
    color-mix(in srgb, var(--accent) 11%, var(--bg-elevated)) 100%
  );
}

.session-item--main:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--accent-ring);
}

.session-item-top--main {
  align-items: center;
}

.main-session-brand {
  flex: 1;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.main-session-icon {
  color: var(--accent-strong);
  flex-shrink: 0;
  opacity: 0.92;
}

.session-item--main.active .main-session-icon {
  opacity: 1;
}

.session-title--main {
  font-weight: 600;
  letter-spacing: -0.005em;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  display: block;
  -webkit-line-clamp: unset;
}

.session-item-top--main .sidebar-section-badge {
  margin-left: auto;
  flex-shrink: 0;
  font-weight: 600;
  letter-spacing: 0.01em;
  border: 1px solid color-mix(in srgb, var(--accent-strong) 28%, transparent);
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  color: var(--accent-strong);
}

.session-item--main.active .sidebar-section-badge {
  background: color-mix(in srgb, var(--accent) 22%, transparent);
  border-color: color-mix(in srgb, var(--accent-strong) 45%, transparent);
}

.session-item:hover {
  background: var(--bg-hover);
}

.session-item.active {
  background: var(--accent-soft);
  border-color: var(--accent);
}

.session-item-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

/* ---- bar 档：整行左侧 3px 语义色竖条 ---- */
/*
 * 竖条颜色用 `--status-bar`（行级 :style 由 taskStatusColorVars /
 * agentRunStateColorVars / scheduleBadgeColorVars 一起写，见 STATUS_TONE_BAR_VAR）：
 * 「进行中」= --text-accent（对行底对比 7.17–8.05、ΔE 49–61），
 * 「空闲」= --border-strong（中性发丝线，不再给每个空闲行排一条彩色条）。
 * 两者的 ΔE 从改前的 17.47–26.02 提到 33.03–48.52（最小值在 mist/dark，
 * 此前备注写的 33.87 是 verdigris/dark 那一行，属误引）、ΔL* 32.69–45.04。
 * 竖条宽度恒为 3px（空闲档用 --border-strong 而不是 transparent 占位），
 * 切换状态时行内容不会左右位移。
 */
.ss-mode-bar .session-item::before {
  content: '';
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 3px;
  border-radius: var(--radius-sm) 0 0 var(--radius-sm);
  background: var(--status-bar, var(--status-color, transparent));
  pointer-events: none;
}

/* 选中态本身带 accent 描边 + 底色：竖条降低存在感，避免两种强调糊在一起 */
.ss-mode-bar .session-item.active::before {
  opacity: 0.55;
}

/* 队列卡住时（dependency_alert / blocked）才上色，其余保持中性 */
/* 队列卡住时（dependency_alert / blocked）才上色；中性值由
   queueStateColorVars() 显式写入 --status-color（见 shared/statusColors.ts）。 */
.task-queue-text {
  color: var(--status-color, var(--text-secondary));
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sidebar-task-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.sidebar-filter-toggle {
  border: 1px solid var(--border-subtle);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-3xs);
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  cursor: pointer;
  white-space: nowrap;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease, color var(--transition-fast) ease;
}

.sidebar-filter-toggle:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.sidebar-filter-toggle.active {
  background: var(--accent-soft);
  border-color: color-mix(in srgb, var(--accent-strong) 45%, transparent);
  color: var(--accent-strong);
}

.task-rollup-row {
  padding-left: 13px;
  display: flex;
  align-items: center;
  gap: 6px;
}

.task-rollup-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: var(--text-3xs);
  line-height: 1.35;
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}

.task-rollup-pill.is-running {
  background: var(--accent-soft);
  color: var(--text-accent, var(--accent-strong));
}

.task-rollup-pill.is-blocked {
  background: var(--warning-soft);
  color: var(--text-warning);
}

.task-stage-tag {
  flex-shrink: 0;
  font-size: var(--text-3xs);
  padding: 1px 5px;
  border-radius: var(--radius-xs);
  background: var(--accent-soft);
  color: var(--accent-strong);
}

.task-progress-tag {
  flex-shrink: 0;
  font-size: var(--text-3xs);
  font-family: var(--font-mono);
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}

.schedule-list-item.is-disabled {
  opacity: 0.68;
}

.schedule-kind-tag {
  flex-shrink: 0;
  font-size: var(--text-3xs);
  padding: 1px 5px;
  border-radius: var(--radius-xs);
  background: var(--bg-hover);
  color: var(--text-secondary);
}

.session-item-top {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  min-width: 0;
  /*
   * 状态徽章按「行内可用宽度」降级（见 StatusBadge.vue 的 @container 规则）：
   * 窄行先隐去徽章文字、再只留圆点，保证标题永远优先、行高不被撑高。
   * 只用 inline-size containment，不改变自身宽高计算（宽度仍由父级决定）。
   */
  container-type: inline-size;
}

/*
 * 窄侧栏（≤220px）压缩行内留白，把省下来的宽度全部让给标题。
 * 只改左右内边距与间距、不碰行高与字号，视觉上仅是列表更贴边一点。
 *
 * 注意：这一档会把 StatusBadge 的容器宽 +8px（padding 8→4、gap 7→5），所以
 * 220 → 221 处容器宽是「反向下跳 7px」（实测 197 → 190）。徽章的文字/图标隐藏阈值
 * 因此不能落在 [190, 197]（详见 StatusBadge.vue 窄行降级注释），否则会出现
 * 「侧栏拉宽反而隐文字」的中间态。
 */
.ss--narrow .session-item {
  padding-left: 4px;
  padding-right: 4px;
}

.ss--narrow .session-item--main {
  padding-left: 8px;
  padding-right: 6px;
}

.ss--narrow .session-item-top {
  gap: 5px;
}

.session-title {
  flex: 1;
  min-width: 0;
  font-size: var(--text-xs);
  font-weight: 500;
  line-height: 1.35;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  white-space: normal;
  word-break: break-word;
}

.session-origin-badge {
  flex-shrink: 0;
  font-size: var(--text-3xs);
  line-height: 1.4;
  padding: 0 5px;
  border-radius: var(--radius-xs);
  border: 1px solid color-mix(in srgb, var(--accent-strong) 28%, transparent);
  background: var(--accent-soft);
  color: var(--accent-strong);
}

.session-agent-badge {
  flex-shrink: 0;
  font-size: var(--text-3xs);
  padding: 1px 5px;
  border-radius: var(--radius-xs);
  background: var(--bg-hover);
  color: var(--text-secondary);
}

/**
 * 单条分支会话的未读小角标（次级提示）：只在这个会话确实有未读时出现，
 * **不汇总进左栏任何数字**（左栏 Mirai 行只算主会话未读，见 stores/acpUnread.ts）。
 * 仅用户自建分支显示，Mirai 自动派发的（origin='assistant'）不显示。
 * 没有它的话，「用户手动开的分支会话」的未读在左栏里无处可寻。
 */
.session-unread-badge {
  flex-shrink: 0;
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
  font-variant-numeric: tabular-nums;
}

.switch-error-banner {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 12px;
  font-size: var(--text-xs);
  color: var(--text-danger);
  background: var(--danger-soft);
  border-bottom: 1px solid color-mix(in srgb, var(--text-danger) 25%, transparent);
}

.session-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-left: 13px;
  font-size: var(--text-2xs);
  color: var(--text-secondary);
}

.task-queue-row {
  padding-left: 13px;
  font-size: var(--text-2xs);
  color: var(--status-color, var(--text-secondary));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.session-meta > span:last-child {
  flex-shrink: 0;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.remote-main {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

/* 成本与用量看板：中间详情容器（滚动交给内部，避免整页跟着撑开） */
.remote-usage-wrap {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 10px 14px 16px;
}

/* 侧栏用量行：紧凑纯文字（无边框/无胶囊/无背景块），右侧数值右对齐 */
.usage-side-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 2px 8px;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-2xs);
  text-align: left;
  cursor: pointer;
}

.usage-side-row:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.usage-side-row.active {
  color: var(--text-primary);
  font-weight: 600;
}

.usage-side-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.usage-side-val {
  flex-shrink: 0;
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--text-faint);
}

.usage-side-row.active .usage-side-val {
  color: var(--text-secondary);
}

.history-tab {
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-2xs);
  font-weight: 500;
  padding: 3px 7px;
  border-radius: var(--radius-xs);
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease, color var(--transition-fast) ease;
}

.history-tab:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.history-tab.active {
  background: var(--accent-soft);
  color: var(--text-primary);
}

.pop-refresh {
  border: none;
  background: transparent;
  color: var(--accent-strong);
  font-size: var(--text-2xs);
  padding: 3px 4px;
  border-radius: var(--radius-xs);
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease, color var(--transition-fast) ease;
}

.pop-refresh:hover {
  background: var(--bg-hover);
}

.sidebar-search-trigger {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  flex-shrink: 0;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease, color var(--transition-fast) ease;
}

.sidebar-search-trigger:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.sidebar-search-trigger.active {
  background: var(--accent-soft);
  color: var(--accent-strong);
}

.sidebar-search-dot {
  position: absolute;
  top: 3px;
  right: 3px;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--accent-strong);
}

.status-style-trigger {
  /* 侧栏头部在自定义标题栏体系内，按钮必须显式退出拖拽区域才能点击 */
  -webkit-app-region: no-drag;
}

.status-style-trigger svg {
  display: block;
}

.history-empty {
  padding: 16px 8px;
  text-align: center;
  font-size: var(--text-xs);
  color: var(--text-secondary);
}

.history-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.sidebar-search-inline {
  position: relative;
  display: flex;
  align-items: center;
  gap: 5px;
  width: 100%;
  min-width: 0;
  padding: 0 6px;
  height: 26px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-input, var(--bg-primary));
  transition: border-color var(--transition-fast) ease, background var(--transition-fast) ease, box-shadow var(--transition-fast) ease;
}

.sidebar-search-inline:focus-within {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
}

.sidebar-search-icon {
  flex-shrink: 0;
  color: var(--text-faint, var(--text-secondary));
  pointer-events: none;
}

.sidebar-search-input {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  color: var(--text-primary);
  font-size: 11.5px;
  line-height: 1.4;
  outline: none;
}

.sidebar-search-input::placeholder {
  color: var(--text-faint, var(--text-secondary));
}

.sidebar-search-clear,
.sidebar-search-collapse {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-faint, var(--text-secondary));
  font-size: var(--text-3xs);
  line-height: 1;
  cursor: pointer;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease, color var(--transition-fast) ease;
}

.sidebar-search-clear:hover,
.sidebar-search-collapse:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.history-grouped-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.history-group {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.history-group-head {
  display: flex;
  align-items: center;
  gap: 5px;
  width: 100%;
  padding: 4px 6px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-2xs);
  font-weight: 600;
  cursor: pointer;
  text-align: left;
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease;
}

.history-group-head:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.history-group-chevron {
  flex-shrink: 0;
  color: var(--text-faint, var(--text-secondary));
  transition: transform 0.15s ease;
}

.history-group-chevron.open {
  transform: rotate(90deg);
}

.history-group-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.history-group-count {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  background: var(--bg-hover);
  color: var(--text-faint, var(--text-secondary));
  font-size: var(--text-3xs);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}

.history-group-more,
.cold-tasks-load-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  margin-top: 2px;
  padding: 5px 8px;
  border: 1px dashed var(--border-subtle);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-2xs);
  cursor: pointer;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease, color var(--transition-fast) ease;
}

.history-group-more:hover:not(:disabled),
.cold-tasks-load-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--accent, var(--accent-strong));
  color: var(--text-primary);
}

.cold-tasks-load-btn {
  margin-top: 6px;
}

.cold-tasks-load-btn:disabled {
  opacity: 0.6;
  cursor: wait;
}

.history-actions {
  position: absolute;
  right: 6px;
  top: 50%;
  transform: translateY(-50%);
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 2px 3px;
  border-radius: var(--radius-sm);
  background: var(--bg-elevated, var(--bg-secondary));
  border: 1px solid var(--border-subtle);
  box-shadow: var(--shadow-1);
  opacity: 0;
  pointer-events: none;
  transition: opacity var(--transition-fast) ease;
}

.session-item:hover .history-actions,
.session-item:focus-within .history-actions {
  opacity: 1;
  pointer-events: auto;
}

.history-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease, color var(--transition-fast) ease;
}

.history-icon-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.history-icon-btn--danger:hover {
  color: var(--text-danger);
  background: var(--danger-soft);
}

.history-cwd {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.policy-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--text-2xs);
  color: var(--text-secondary);
}

.policy-select {
  padding: 3px 6px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-subtle);
  background: var(--bg-input, transparent);
  color: var(--text-primary);
  font-size: var(--text-2xs);
}

.remote-empty {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}

.remote-empty-card {
  width: 100%;
  max-width: 420px;
  padding: 24px;
  border-radius: 12px;
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 10px;
}

.remote-empty-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
}

.remote-empty-desc {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-secondary);
}


/* -------------------------------------------------------------------------- */
/* 任务行徽章的宽度修正（全宽度生效，只管宽度、不再隐藏状态文字）                */
/*                                                                             */
/* 历史：这里曾有一条 `@container (max-width: 460px) .session-item-top:         */
/* :has(.task-stage-tag) :deep(.sb-txt) { display: none }`，把带「阶段」标签的   */
/* 任务行状态文字抹掉。但 `normalizeStage` 缺省返回 implement，所以**所有 step    */
/* 任务行**都命中（含单步、无进度 chip 的行），只有需求单（无 stage 标签）留字 —— */
/* 而需求单恰恰是最挤的一类（多一行 `.task-rollup-row`），判据选错了对象。现已     */
/* 删除：状态文字在任务行默认显示，唯一的隐藏入口回归 StatusBadge.vue 自己的     */
/* `@container (max-width: 200px) .sb-txt { display: none }`（极窄档，与会话/定时  */
/* 行共用同一条断点）。宽度矩阵（侧栏 200/267/268/269/479/480 × 三档样式 × 两类   */
/* 行）的逐格实测与取舍见下的 min-width 说明与提交说明。                     */
/*                                                                             */
/* 放在样式末尾：容器查询/`:has()` 都不提升特异性，靠后才会覆盖前面的基础规则。   */
/* -------------------------------------------------------------------------- */
@container (max-width: 460px) {
  /*
   * 必须写 `:deep(.sb)`：`.sb` 是子组件 StatusBadge 的根元素，带的是**徽章自己的**
   * scope id。裸写 `.sb` 会被编译成 `.sb[data-v-…]`（RemotePanel 的 scope id），
   * 与徽章根元素的 scope id 不同 → **永不命中**，`min-width: 22px` 一直生效。
   * 实测任务行胶囊档徽章恒为 22px（应是内容宽 18px = 8px 圆点 + 2×5px 内边距），
   * 白白多占 4px。`:deep()` 编译成 `[data-v-…] .sb`（不带 scope 属性），才能命中。
   *
   * 下限用 `min-content` 而不是 `0`：胶囊档 min-content 正好 = 18px（圆点 + 内边距），
   * 该省掉的 4px 省掉；dotText / bar 档 min-content 仍 = 圆点 + 图标（27 / 23px），
   * 极端挤压时也不会把图标裁掉 —— 换成 `0` 会让这两档被 flex 压到 14 / 11px
   * （headless 实测）把图标整个裁没，那是新的回归。
   *
   * 恢复显示状态文字后这条下限更重要：`.sb-txt` 自己 `min-width: 0`，所以
   * min-content 不会把文字宽度算进去 —— 极端挤压时文字被省略（省略号），
   * 圆点与形状图标这一层语义永远留住。
   */
  .session-item-top:has(.task-stage-tag) :deep(.sb) {
    min-width: min-content;
  }
}
</style>
