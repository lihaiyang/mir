<template>
  <div ref="rootEl" class="acp-chat">
    <!-- 工作区 Agent 会话页顶栏（Mirai 页内嵌的 AcpChatTab 不渲染：hideHeaderActions / __remote__） -->
    <WorkspaceChatToolbar
      v-if="showWorkspaceToolbar"
      :project-id="props.tab.projectId"
      :project-path="toolbarProjectPath"
      :agent-name="agentName"
      :busy="busy"
      :status="sessionStatus"
      :creating="creating"
      @new-session="onToolbarNewSession"
    />

    <div class="acp-chat-body">
      <!-- 会话侧栏（与 Mirai 主页一致：点顶栏「会话 (N)」展开/收起；Mirai 内嵌实例不渲染） -->
      <aside
        v-if="showWorkspaceToolbar && wsSidebar.state.open"
        class="ws-session-sidebar mir-session-sidebar"
        :style="{ width: layout.workspaceSessionSidebarWidth + 'px' }"
        :aria-label="t('acp.workspaceToolbar.sessionsTitle', '当前项目的会话列表')"
      >
        <div class="ws-session-sidebar-head">
          <span class="ws-session-sidebar-title">{{ t('acp.workspaceToolbar.sessions', '会话') }}</span>
        </div>
        <AcpSessionList
          ref="sidebarListRef"
          class="ws-session-sidebar-list"
          :project-path="toolbarProjectPath"
          :scope-default="wsSidebarScopeDefault"
          :current-session-id="session?.sessionId"
          :closable="false"
          @pick="onSidebarPick"
        />
      </aside>
      <div
        v-if="showWorkspaceToolbar && wsSidebar.state.open"
        class="ws-sidebar-splitter mir-session-splitter"
        :class="{ dragging: wsSidebarResizing }"
        @mousedown="startWsSidebarResize"
      />

      <!-- 聊天主列：min-width:0 必须保留，否则长内容会把侧栏挤没或撑出横向滚动 -->
      <div class="acp-chat-main">
      <template v-if="session">
      <SessionHeader
        :session="session"
        :agent-name="agentName"
        :busy="busy"
        :metrics="sessionMetrics"
        :hide-actions="hideHeaderActions"
        :project-id="props.tab.projectId"
        @cancel="onCancel"
      />

      <div v-if="loading" class="chat-banner" :style="sessionStatusColorVars('loading')">
        <Icon name="rotate" :size="12" class-name="spin" />
        <span>
          {{
            items.length
              ? t('acp.chat.connectingWithHistory', 'Connecting agent in background — you can browse history…')
              : t('acp.chat.replaying', 'Loading session history…')
          }}
        </span>
      </div>
      <div v-else-if="sessionStatus !== 'active'" class="chat-banner" :style="sessionStatusColorVars(sessionStatus)">
        <Icon name="alert-triangle" :size="12" />
        <span>{{ sessionStatusNotice }}</span>
      </div>

      <div class="chat-body">
        <div ref="listEl" class="chat-list" @scroll="onScroll">
          <div v-if="!items.length" class="chat-empty">
            <Icon name="robot" :size="28" class="chat-empty-icon" />
            <div class="chat-empty-title">{{ agentName }}</div>
            <div class="chat-empty-hint">
              {{ t('acp.chat.emptyHint', 'Send a message to start the conversation') }}
            </div>

            <div v-if="availableCommands.length" class="chat-commands">
              <div class="chat-commands-label">{{ t('acp.chat.commandsTitle', 'Slash commands') }}</div>
              <div class="chat-command-chips">
                <button
                  v-for="command in availableCommands"
                  :key="command.name"
                  class="chat-command-chip"
                  type="button"
                  :title="command.description"
                  @click="seedComposer(`/${command.name} `)"
                 :aria-label="command.description">
                  <span class="chat-command-name">/{{ command.name }}</span>
                  <span class="chat-command-desc">{{ command.description }}</span>
                </button>
              </div>
            </div>
          </div>

          <template v-else>
            <div v-if="canLoadEarlier" class="history-window-bar">
              <button
                type="button"
                class="history-window-link"
                :disabled="loadingEarlier"
                @click="loadMoreHistory"
              >
                {{
                  t(
                    'acp.chat.loadEarlier',
                    'Load earlier messages ({count} more)',
                    { named: { count: loadEarlierCount } }
                  )
                }}
              </button>
              <span class="history-window-sep" aria-hidden="true">·</span>
              <button
                type="button"
                class="history-window-link"
                :disabled="loadingEarlier"
                @click="loadAllHistory"
              >
                {{ t('acp.chat.loadAllHistory', 'Load all') }}
              </button>
            </div>

            <template v-for="block in visibleBlocks" :key="block.key">
              <div
                v-if="block.kind === 'steps'"
                :data-steps-key="block.key"
                class="steps-group"
                :class="{ 'is-expanded': isStepGroupExpanded(block.key) }"
              >
                <div class="steps-header" :class="{ 'is-sticky': isStepGroupExpanded(block.key) }">
                  <button
                    type="button"
                    class="steps-toggle"
                    :aria-expanded="isStepGroupExpanded(block.key)"
                    @click="toggleStepGroup(block.key)"
                  >
                    <span class="steps-chevron" :class="{ 'is-open': isStepGroupExpanded(block.key) }">
                      <Icon name="chevron-right" :size="11" />
                    </span>
                    <span v-if="block.active" class="steps-working-fx" aria-hidden="true">
                      <span class="steps-orbit" />
                      <span class="steps-core" />
                    </span>
                    <span class="steps-stats" :class="{ 'is-active': block.active }" :title="stepsSummary(block)">{{ stepsSummary(block) }}</span>
                    <span v-if="showsBlockDuration(block)" class="steps-duration" :class="{ 'is-active': block.active }">
                      ·
                      <LiveStepDuration
                        :active="block.active"
                        :started-at="block.startedAt"
                        :base-ms="block.durationMs"
                      />
                    </span>
                  </button>
                </div>
                <div v-if="isStepGroupExpanded(block.key)" class="steps-items">
                  <template v-for="row in stepRenderRows(block)" :key="row.key">
                    <div
                      v-if="row.kind === 'gap'"
                      class="step-gap"
                      :class="{ 'is-live': row.live }"
                    >
                      <span class="step-gap-line" aria-hidden="true" />
                      <Icon
                        :name="row.live ? 'rotate' : 'timer'"
                        :size="11"
                        :class-name="row.live ? 'step-gap-icon spin' : 'step-gap-icon'"
                      />
                      <span class="step-gap-label">{{ row.label }}</span>
                      <span class="step-gap-duration">
                        <LiveStepDuration
                          :active="Boolean(row.live)"
                          :started-at="row.startedAt ?? 0"
                          :base-ms="row.durationMs"
                        />
                      </span>
                    </div>
                    <PlanCard v-else-if="row.item.kind === 'plan'" :entries="row.item.entries" />
                    <ToolCallCard
                      v-else-if="row.item.kind === 'tool'"
                      :tool-call="row.item.toolCall"
                      :duration-ms="row.item.durationMs"
                    />
                    <ChatMessage v-else :item="row.item" show-agent-duration />
                  </template>
                </div>
              </div>
              <div
                v-else-if="block.kind === 'background'"
                :data-steps-key="block.key"
                class="bg-turn"
                :class="{
                  'is-expanded': isStepGroupExpanded(block.key),
                  'is-alert': isBackgroundAlert(block)
                }"
              >
                <div class="bg-turn-header">
                  <button
                    type="button"
                    class="steps-toggle"
                    :aria-expanded="isStepGroupExpanded(block.key)"
                    @click="toggleStepGroup(block.key)"
                  >
                    <span class="steps-chevron" :class="{ 'is-open': isStepGroupExpanded(block.key) }">
                      <Icon name="chevron-right" :size="11" />
                    </span>
                    <span v-if="block.active" class="steps-working-fx" aria-hidden="true">
                      <span class="steps-orbit" />
                      <span class="steps-core" />
                    </span>
                    <span class="bg-turn-tag">{{ t('acp.chat.backgroundTag', '后台调度') }}</span>
                    <span
                      class="steps-summary"
                      :class="{ 'is-active': block.active }"
                      :title="backgroundTitle(block)"
                    >{{ backgroundTitle(block) }}</span>
                    <span
                      v-if="backgroundStats(block)"
                      class="steps-stats"
                      :class="{ 'is-active': block.active }"
                    >{{ backgroundStats(block) }}</span>
                    <span v-if="showsBlockDuration(block)" class="steps-duration" :class="{ 'is-active': block.active }">
                      ·
                      <LiveStepDuration
                        :active="block.active"
                        :started-at="block.startedAt"
                        :base-ms="block.durationMs"
                      />
                    </span>
                  </button>
                </div>
                <div v-if="isStepGroupExpanded(block.key)" class="steps-items bg-turn-items">
                  <div class="bg-turn-expanded-note">
                    <Icon name="layers" :size="11" />
                    <span>{{ t('acp.chat.backgroundExpandedNote', '后台调度过程 · 主会话与 Worker 的协调，非对你的回复') }}</span>
                  </div>
                  <pre v-if="block.trigger.wakeMeta?.detail" class="bg-turn-detail">{{ block.trigger.wakeMeta.detail }}</pre>
                  <template v-for="item in block.items" :key="item.id">
                    <PlanCard v-if="item.kind === 'plan'" :entries="item.entries" />
                    <ToolCallCard
                      v-else-if="item.kind === 'tool'"
                      :tool-call="item.toolCall"
                      :duration-ms="item.durationMs"
                    />
                    <ChatMessage v-else :item="item" show-agent-duration />
                  </template>
                </div>
              </div>
              <PlanCard v-else-if="block.item.kind === 'plan'" :entries="block.item.entries" />
              <ToolCallCard
                v-else-if="block.item.kind === 'tool'"
                :tool-call="block.item.toolCall"
                :duration-ms="block.item.durationMs"
              />
              <ChatMessage v-else :item="block.item" />
            </template>
          </template>
        </div>

        <button
          v-if="showJump"
          class="chat-jump"
          type="button"
          @click="jumpToLatest"
         :aria-label="t('acp.chat.jumpLatest', 'Jump to latest')">
          <Icon name="arrow-down" :size="12" />
          <span>{{ t('acp.chat.jumpLatest', 'Jump to latest') }}</span>
        </button>
      </div>

      <div v-if="pendingPermission" class="chat-permission">
        <PermissionCard :request="pendingPermission" />
      </div>

      <ChatComposer
        :session-id="session.sessionId"
        :cwd="session.cwd || projectStore.activeProject?.path"
        :disabled="composerDisabled"
        :busy="busy"
        :session-role="sessionRole"
        :is-main-assistant="isMainAssistant"
        :queued="queuedInputs"
        :queued-items="queuedItems"
        :available-commands="availableCommands"
        :placeholder="composerPlaceholder"
        :seed="composerSeed"
        @send="onSend"
        @cancel="onCancel"
        @withdraw="onWithdraw"
        @remove-queued="onRemoveQueued"
        @update-queued="onUpdateQueued"
        @reorder-queued="onReorderQueued"
        @promote-queued="onPromoteQueued"
        @set-queued-editing="onSetQueuedEditing"
      />
    </template>

    <!-- Stale/restored tab: no runtime session behind this tab id. -->
    <EmptyPaneHint
      v-else
      icon="robot"
      :title="t('acp.chat.noSessionTitle', 'Session not attached')"
      :subtitle="restorableSessionId
        ? t('acp.chat.restoreHint', 'This session is not attached yet after restart — click “Restore this session” to reconnect. Local history stays readable if the agent is unavailable.')
        : t('acp.chat.noSessionHint', 'This tab is not connected to an agent session. Start a new session to continue.')"
      offset-titlebar
    >
      <template v-if="!availableAgents.length" #meta>
        <div class="chat-missing-subhint">
          {{ t('acp.chat.noAgents', 'No agents configured yet — add one in the agent panel.') }}
        </div>
      </template>

      <template #actions>
        <!-- 历史 Tab：主按钮改为「恢复此会话」，新建会话降为次按钮 -->
        <button
          v-if="restorableSessionId"
          class="empty-pane-btn-primary"
          type="button"
          :disabled="restoring"
          :aria-label="restoring
            ? t('acp.chat.restoring', 'Restoring session…')
            : t('acp.chat.restoreSession', 'Restore this session')"
          @click="restoreSessionFromTab"
        >
          <Icon name="rotate" :size="13" />
          <span>{{ restoring
            ? t('acp.chat.restoring', 'Restoring session…')
            : t('acp.chat.restoreSession', 'Restore this session') }}</span>
        </button>
        <div v-if="availableAgents.length && !restorableSessionId" class="chat-agent-select-wrap">
          <select v-model="pickedAgentId" class="empty-pane-select chat-agent-select">
            <option v-for="agent in availableAgents" :key="agent.id" :value="agent.id">
              {{ agent.name }}
            </option>
          </select>
          <Icon name="chevron-down" :size="12" class-name="chat-agent-chevron" />
        </div>
        <button
          :class="restorableSessionId ? 'empty-pane-btn-secondary' : 'empty-pane-btn-primary'"
          type="button"
          :disabled="!pickedAgentId || creating"
          :aria-label="creating ? t('acp.chat.creating', 'Starting…') : t('acp.chat.startSession', 'Start session')"
          @click="startSession"
        >
          <Icon name="plus" :size="13" />
          <span>{{ creating ? t('acp.chat.creating', 'Starting…') : t('acp.chat.startSession', 'Start session') }}</span>
        </button>
        <button class="empty-pane-btn-secondary" type="button" @click="openAcpSettings">
          {{ t('acp.openSettings', 'ACP settings') }}
        </button>
      </template>

      <template #footer>
        <div v-if="createError" class="chat-missing-error">{{ createError }}</div>
        <div class="chat-missing-quick">
          <span class="chat-missing-quick-label">{{ t('acp.chat.orCreateLabel', '或新建：') }}</span>
          <button type="button" class="chat-missing-quick-link" @click="switchToNewTab('editor')">
            {{ t('tab.file', '文件') }}
          </button>
          <span class="chat-missing-quick-sep" aria-hidden="true">·</span>
          <button type="button" class="chat-missing-quick-link" @click="switchToNewTab('terminal')">
            {{ t('tab.terminal', '终端') }}
          </button>
          <span class="chat-missing-quick-sep" aria-hidden="true">·</span>
          <button type="button" class="chat-missing-quick-link" @click="switchToNewTab('browser')">
            {{ t('tab.browser', '浏览器') }}
          </button>
        </div>
      </template>
    </EmptyPaneHint>
      </div>

      <!-- 工作区侧就地预览幕布（Mirai 页由 RemotePanel 自己挂载，两边都只允许存在一个实例） -->
      <MirPreviewDrawer v-if="showWorkspaceToolbar && isActiveTabInProject" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onActivated, onDeactivated, onMounted, onUnmounted, provide, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import Icon from '../ui/Icon.vue'
import EmptyPaneHint from './EmptyPaneHint.vue'
import ChatMessage from './acp/ChatMessage.vue'
import ToolCallCard from './acp/ToolCallCard.vue'
import PlanCard from './acp/PlanCard.vue'
import PermissionCard from './acp/PermissionCard.vue'
import ChatComposer from './acp/ChatComposer.vue'
import SessionHeader from './acp/SessionHeader.vue'
import WorkspaceChatToolbar from '../acp/WorkspaceChatToolbar.vue'
import AcpSessionList from '../acp/AcpSessionList.vue'
import MirPreviewDrawer from './MirPreviewDrawer.vue'
import LiveStepDuration from './acp/LiveStepDuration.vue'
import { ACP_VIEW_ENTERED_AT_KEY } from './acp/useSmoothReveal'
import { decideSessionPick, shouldReuseChatTab, shouldShowWorkspaceToolbar } from '../../utils/sessionPick'
import { planChatRebind } from '../../utils/acpSessionLiveness'
import { useWorkspaceSessionSidebar, type WorkspaceSessionSidebarScope } from '../../composables/useWorkspaceSessionSidebar'
import { startDragShield } from '../../utils/dragShield'
import {
  createAutoScrollState,
  isScrollable,
  isStickToBottom,
  reduceAutoScroll,
  shouldAutoFollow,
  type AutoScrollEvent,
  type AutoScrollState
} from '../../utils/chatAutoScroll'
import { useAcpStore, type ChatItem, type NoticeChatItem } from '../../stores/acp'
import { useAcpUnreadStore } from '../../stores/acpUnread'
import { useLayoutStore } from '../../stores/layout'
import { useProjectStore } from '../../stores/projects'
import { useTabStore } from '../../stores/tabs'
import { useRemoteStore, REMOTE_PROJECT_ID } from '../../stores/remote'
import { useBrowserStore } from '../../stores/browser'
import { useWebPageStore } from '../../stores/webPages'
import { getActiveGlobalViewId, resolveTabTitle } from '../../plugins/registries'
import { openSettings } from '../../composables/useGlobalActions'
import type { Tab } from '../../stores/tabs'
import { getSelectableAgents } from '@shared/acp'
import type {
  AcpAgentConfig,
  AcpHistoryEntry,
  AcpPermissionRequest,
  AcpSessionMetrics,
  AcpSessionRole
} from '@shared/acp'
import { sessionStatusColorVars } from '@shared/statusColors'
import { isSilentBackgroundOrchestrationTurn } from '../../utils/backgroundTurn'
import { isExplicitSilentMarkerText, stripExplicitSilentMarkerLines } from '@shared/silentTurn'

const props = defineProps<{ tab: Tab; hideHeaderActions?: boolean }>()

const { t, locale } = useI18n()
const acpStore = useAcpStore()
const acpUnreadStore = useAcpUnreadStore()
const layout = useLayoutStore()
const projectStore = useProjectStore()
const tabStore = useTabStore()
const remoteStore = useRemoteStore()
const browserStore = useBrowserStore()
const webPageStore = useWebPageStore()

/** 默认只渲染尾部最近 50 个展示块，点击「加载更早消息」按步长向前展开。 */
const HISTORY_WINDOW_STEP = 50

const rootEl = ref<HTMLElement | null>(null)
const listEl = ref<HTMLElement | null>(null)
/**
 * 自动跟随状态机（纯函数在 utils/chatAutoScroll.ts，可单测）。
 * 「以用户操作为优先」：用户上滚意图立即脱离跟随，程序化写入的 scroll 事件不反改状态。
 */
const scrollState = ref<AutoScrollState>(createAutoScrollState())
/** 未读清零沿用的「在看底部」口径（距底 < 80px，与改造前 stick 一致） */
const stick = computed(() => isStickToBottom(scrollState.value))
const showJump = computed(() => scrollState.value.showJump)

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

function dispatchScroll(event: AutoScrollEvent): 'none' | 'scroll' {
  const { state, action } = reduceAutoScroll(scrollState.value, event)
  if (state !== scrollState.value) scrollState.value = state
  return action
}

/** 即将写 scrollTop：先置程序化窗口，随后自触发的 scroll 事件不会改动跟随状态 */
function markProgrammaticWrite(toBottom: boolean): void {
  dispatchScroll({ type: 'programmaticWrite', now: nowMs(), toBottom })
}
const visibleBlockCount = ref(HISTORY_WINDOW_STEP)
const creating = ref(false)
const createError = ref('')
const pickedAgentId = ref('')
const composerSeed = ref<{ text: string; key: number } | null>(null)
let seedCounter = 0

/**
 * 当前视图进入/切入会话的时间戳（ms）。
 * 子 ChatMessage 据此跳过已存在消息的打字机重播，只对之后新到达的内容启用平滑展开。
 */
const viewEnteredAt = ref(Date.now())
provide(ACP_VIEW_ENTERED_AT_KEY, viewEnteredAt)

const sessionId = computed(() => props.tab.acpSessionId ?? '')

const session = computed(() => {
  const id = sessionId.value
  if (!id) return null
  return acpStore.sessions[id]?.session ?? null
})

const sessionRole = computed<AcpSessionRole>(() => session.value?.role ?? 'worker')
const isMainAssistant = computed(() => sessionRole.value === 'assistant-main')

const items = computed(() => {
  const id = sessionId.value
  if (!id) return []
  return acpStore.sessions[id]?.items ?? []
})

const sessionMetrics = computed<AcpSessionMetrics | undefined>(() => {
  const id = sessionId.value
  if (!id) return undefined
  return acpStore.sessions[id]?.metrics
})

/** 将连续的思考/工具/计划步骤聚合成可折叠的过程组（类似 ChatGPT 的折叠设计） */
const STEP_GAP_MIN_MS = 200

type StepGapKind = 'initial-wait' | 'between-steps' | 'final-wait' | 'live-wait'

type StepTimelineGap = {
  id: string
  kind: StepGapKind
  afterIndex: number
  durationMs: number
  live?: boolean
  startedAt?: number
}

type StepRenderRow =
  | { kind: 'item'; key: string; item: ChatItem }
  | {
      kind: 'gap'
      key: string
      label: string
      durationMs: number
      live?: boolean
      /** 进行中的等待间隙的计时起点；由 LiveStepDuration 自己按心跳推进耗时 */
      startedAt?: number
    }

type DisplayBlock =
  | { kind: 'item'; key: string; item: ChatItem }
  | {
      /**
       * 主会话（assistant-main）里由后台唤醒触发的整轮「主会话 ↔ Worker」协调过程。
       * 默认折叠成一行，不刷消息流；用户点开才看得到完整思考/工具/回复。
       */
      kind: 'background'
      key: string
      trigger: NoticeChatItem
      items: ChatItem[]
      thoughtCount: number
      toolCount: number
      planCount: number
      messageCount: number
      durationMs: number
      startedAt: number
      active: boolean
    }
  | {
      kind: 'steps'
      key: string
      items: ChatItem[]
      gaps: StepTimelineGap[]
      thoughtCount: number
      toolCount: number
      planCount: number
      durationMs: number
      startedAt: number
      active: boolean
    }

const stepGroupExpanded = ref<Record<string, boolean>>({})

/** 需要用户留意的后台事件类型：折叠行用告警样式，但仍默认折叠 */
const BACKGROUND_ALERT_KINDS = new Set([
  'worker_error',
  'dispatch_failed',
  'dispatch_unconfirmed',
  'queue_blocked',
  'worker_cancelled',
  'startup_recovery',
  'watchdog_alert',
  'permission_request'
])

/**
 * 是否属于「主会话 ↔ Worker」的后台协调轮次：
 * 仅在主会话里，由系统唤醒（wakeMeta）触发的轮次算后台；用户亲自发起的轮次始终正常展示。
 */
function isBackgroundTrigger(item: ChatItem): boolean {
  return isMainAssistant.value && item.kind === 'notice' && Boolean(item.wakeMeta)
}

function isStepItem(item: ChatItem): boolean {
  return item.kind === 'thought' || item.kind === 'tool' || item.kind === 'plan'
}

function isEmptyAgentItem(item: ChatItem): boolean {
  if (item.kind !== 'agent') return false
  if (!item.text.trim()) return true
  if (isExplicitSilentMarkerText(item.text)) return true
  if (!item.streaming && stripExplicitSilentMarkerLines(item.text) === '') return true
  return false
}

function itemEndTimestamp(entry: ChatItem): number {
  if (entry.kind === 'thought' || entry.kind === 'tool' || entry.kind === 'agent') {
    if (entry.endedAt && entry.endedAt > 0) return entry.endedAt
    if (typeof entry.durationMs === 'number' && entry.durationMs > 0 && entry.at > 0) {
      return entry.at + entry.durationMs
    }
  }
  return entry.at || 0
}

function buildStepsBlock(
  stepItems: ChatItem[],
  turnStartedAt?: number,
  turnEndedAt?: number,
  turnActive?: boolean,
  hasTrailingReply?: boolean,
  turnKey?: string
): Extract<DisplayBlock, { kind: 'steps' }> {
  let thoughtCount = 0
  let toolCount = 0
  let planCount = 0
  let sumDurationMs = 0
  let active = Boolean(turnActive)
  let firstStepAt = Number.POSITIVE_INFINITY
  let lastStepEndAt = 0

  for (const entry of stepItems) {
    if (entry.at && entry.at < firstStepAt) firstStepAt = entry.at
    const endAt = itemEndTimestamp(entry)
    if (endAt > lastStepEndAt) lastStepEndAt = endAt
    if (entry.kind === 'thought') {
      thoughtCount += 1
      if (entry.streaming) active = true
      if (entry.durationMs) sumDurationMs += entry.durationMs
    } else if (entry.kind === 'tool') {
      toolCount += 1
      if (entry.toolCall.status === 'pending' || entry.toolCall.status === 'in_progress') active = true
      if (entry.durationMs) sumDurationMs += entry.durationMs
    } else if (entry.kind === 'plan') {
      planCount += 1
    } else if (entry.kind === 'agent') {
      if (entry.streaming) active = true
      if (entry.durationMs) sumDurationMs += entry.durationMs
    }
  }

  // 起点优先取本轮发起时间（用户消息发出 / prompt-start），保证模型首包前的等待也计入耗时
  const effectiveStart =
    turnStartedAt && turnStartedAt > 0
      ? Number.isFinite(firstStepAt)
        ? Math.min(turnStartedAt, firstStepAt)
        : turnStartedAt
      : Number.isFinite(firstStepAt)
        ? firstStepAt
        : 0

  // 终点：若步骤之后已经开始输出最终回复或本轮已结束，延续到最终回复起点 / 最后一个步骤结束，避免漏算最后一段推理与工具间隙
  const effectiveEnd = Math.max(lastStepEndAt, turnEndedAt && turnEndedAt > 0 ? turnEndedAt : 0)
  const wallDurationMs =
    effectiveStart > 0 && effectiveEnd >= effectiveStart ? effectiveEnd - effectiveStart : 0
  const durationMs = Math.max(wallDurationMs, sumDurationMs)

  // 计算每一步之间的隐形等待/响应间隙（不计入思考/工具数量统计）
  const gaps: StepTimelineGap[] = []
  const firstAt = stepItems[0]?.at ?? 0
  if (effectiveStart > 0 && firstAt > effectiveStart) {
    const initialGapMs = firstAt - effectiveStart
    if (initialGapMs >= STEP_GAP_MIN_MS) {
      gaps.push({
        id: `gap:init:${stepItems[0].id}`,
        kind: 'initial-wait',
        afterIndex: -1,
        durationMs: initialGapMs
      })
    }
  }

  let runningEndAt = itemEndTimestamp(stepItems[0])
  for (let i = 1; i < stepItems.length; i += 1) {
    const prev = stepItems[i - 1]
    const curr = stepItems[i]
    const currAt = curr.at || 0
    if (runningEndAt > 0 && currAt > runningEndAt) {
      const gapMs = currAt - runningEndAt
      if (gapMs >= STEP_GAP_MIN_MS) {
        gaps.push({
          id: `gap:mid:${prev.id}:${curr.id}`,
          kind: 'between-steps',
          afterIndex: i - 1,
          durationMs: gapMs
        })
      }
    }
    const currEnd = itemEndTimestamp(curr)
    if (currEnd > runningEndAt) runningEndAt = currEnd
  }

  // 最后一个步骤之后的时间去向：要么正在等待下一轮模型响应（live），要么已经进入最终回复/轮次结束
  const tailItem = stepItems[stepItems.length - 1]
  const tailStillStreaming = Boolean(
    tailItem &&
      ((tailItem.kind === 'thought' && tailItem.streaming) ||
        (tailItem.kind === 'agent' && tailItem.streaming) ||
        (tailItem.kind === 'tool' &&
          (tailItem.toolCall.status === 'pending' || tailItem.toolCall.status === 'in_progress')))
  )
  if (turnActive && !hasTrailingReply && !tailStillStreaming && lastStepEndAt > 0) {
    gaps.push({
      id: `gap:live:${tailItem?.id ?? 'end'}`,
      kind: 'live-wait',
      afterIndex: stepItems.length - 1,
      durationMs: 0,
      live: true,
      startedAt: lastStepEndAt
    })
  } else if (lastStepEndAt > 0 && effectiveEnd > lastStepEndAt) {
    const tailGapMs = effectiveEnd - lastStepEndAt
    if (tailGapMs >= STEP_GAP_MIN_MS) {
      gaps.push({
        id: `gap:tail:${tailItem?.id ?? 'end'}`,
        kind: 'final-wait',
        afterIndex: stepItems.length - 1,
        durationMs: tailGapMs
      })
    }
  }

  return {
    kind: 'steps',
    key: turnKey ?? `steps:${stepItems[0].id}`,
    items: stepItems,
    gaps,
    thoughtCount,
    toolCount,
    planCount,
    durationMs,
    startedAt: effectiveStart,
    active
  }
}

const displayBlocks = computed<DisplayBlock[]>(() => {
  const list = items.value
  const result: DisplayBlock[] = []
  const sessionState = sessionId.value ? acpStore.sessions[sessionId.value] : undefined
  const isTurnInFlight = Boolean(sessionState?.promptInFlight)
  const activeTurnStart = sessionState?.currentTurnStartedAt
  const lastTurnMetrics = sessionState?.metrics.lastTurn

  // 按用户消息（或 notice）切分轮次：同一轮次内的所有思考、工具、计划以及中间过程文本统一收进一个折叠组
  let turnStart = 0
  let turnTriggerItem: Extract<ChatItem, { kind: 'user' | 'notice' }> | undefined
  let turnBackground = false
  const flushTurn = (end: number, isLatestTurn: boolean) => {
    const isEmptySlice = turnStart >= end
    if (isEmptySlice && !(isLatestTurn && isTurnInFlight && !turnBackground)) return
    const slice = isEmptySlice ? [] : list.slice(turnStart, end)

    // 主会话后台协调轮次：唤醒通知 + 思考/工具/计划 + 中间过程叙述默认折叠成一行，不刷消息流；
    // - 纯后台中间调度轮次（继续派发了新任务且无 blocked/attention/error）：整轮（含 trailing 文本）全部折叠进后台块；
    // - 非纯后台中间调度轮次（如全部收口完成或需用户拍板）：过程步折叠，trailing 正式回复正常展示在主聊天流中。
    if (turnBackground && turnTriggerItem?.kind === 'notice') {
      const trigger = turnTriggerItem
      const silentIntermediate = isSilentBackgroundOrchestrationTurn(trigger, slice)
      let lastStepIdx = -1
      for (let i = 0; i < slice.length; i += 1) {
        if (isStepItem(slice[i])) lastStepIdx = i
      }
      const foldEnd = silentIntermediate ? slice.length : lastStepIdx === -1 ? 0 : lastStepIdx + 1
      const body = slice.slice(0, foldEnd).filter((item) => item !== trigger && !isEmptyAgentItem(item))
      const trailing = silentIntermediate
        ? []
        : slice.slice(foldEnd).filter((item) => item !== trigger && !isEmptyAgentItem(item))
      let thoughtCount = 0
      let toolCount = 0
      let planCount = 0
      let messageCount = 0
      let lastEnd = 0
      for (const item of body) {
        if (item.kind === 'thought') thoughtCount += 1
        else if (item.kind === 'tool') toolCount += 1
        else if (item.kind === 'plan') planCount += 1
        else if (item.kind === 'agent') messageCount += 1
        lastEnd = Math.max(lastEnd, itemEndTimestamp(item))
      }
      const trailingReplyAt = trailing.length > 0 && trailing[0].at > 0 ? trailing[0].at : undefined
      const startedAt = trigger.turnStartedAt || trigger.at || 0
      const endedAt =
        trigger.turnEndedAt && trigger.turnEndedAt > 0
          ? trigger.turnEndedAt
          : trailingReplyAt !== undefined
            ? trailingReplyAt
            : lastEnd > 0
              ? lastEnd
              : undefined
      result.push({
        kind: 'background',
        key: `bg:${trigger.id}`,
        trigger,
        items: body,
        thoughtCount,
        toolCount,
        planCount,
        messageCount,
        durationMs: startedAt > 0 && endedAt && endedAt > startedAt ? endedAt - startedAt : 0,
        startedAt,
        active: isLatestTurn && isTurnInFlight && trailing.length === 0
      })
      // 最终回复（答复用户）正常展示，不折叠
      for (const item of trailing) {
        result.push({ kind: 'item', key: item.id, item })
      }
      return
    }

    const triggerAt =
      turnTriggerItem?.turnStartedAt ||
      (turnTriggerItem && turnTriggerItem.at > 0 ? turnTriggerItem.at : undefined)
    const turnStartTime =
      isLatestTurn && activeTurnStart && activeTurnStart > 0
        ? triggerAt && triggerAt > 0
          ? triggerAt - activeTurnStart > 5_000
            ? triggerAt
            : Math.min(triggerAt, activeTurnStart)
          : activeTurnStart
        : triggerAt
    const turnStepsKey = turnTriggerItem ? `steps:turn:${turnTriggerItem.id}` : undefined

    let firstStepIdx = -1
    let lastStepIdx = -1
    for (let i = 0; i < slice.length; i += 1) {
      if (isStepItem(slice[i])) {
        if (firstStepIdx === -1) firstStepIdx = i
        lastStepIdx = i
      }
    }

    if (firstStepIdx === -1) {
      const nonEmptyItems = slice.filter((item) => !isEmptyAgentItem(item))
      const hasTrailingReply = nonEmptyItems.some((item) => item.kind === 'agent')
      if (isLatestTurn && isTurnInFlight && !hasTrailingReply) {
        const startedAt = turnStartTime ?? 0
        result.push({
          kind: 'steps',
          key: turnStepsKey ?? `steps:pending:${sessionId.value || 'session'}`,
          items: [],
          gaps: [
            {
              id: `gap:live:pending:${turnTriggerItem?.id ?? 'turn'}`,
              kind: 'live-wait',
              afterIndex: -1,
              durationMs: 0,
              live: true,
              startedAt
            }
          ],
          thoughtCount: 0,
          toolCount: 0,
          planCount: 0,
          durationMs: 0,
          startedAt,
          active: true
        })
      }
      for (const item of nonEmptyItems) {
        result.push({ kind: 'item', key: item.id, item })
      }
      return
    }

    const groupItems = slice.slice(0, lastStepIdx + 1).filter((item) => !isEmptyAgentItem(item))
    // 紧随步骤组之后的最终回复（若存在），其 `at` 可作为步骤组等待模型最终回复阶段的收尾时间
    let trailingReplyAt: number | undefined
    for (let i = lastStepIdx + 1; i < slice.length; i += 1) {
      const candidate = slice[i]
      if (!isEmptyAgentItem(candidate) && candidate.at > 0) {
        trailingReplyAt = candidate.at
        break
      }
    }
    const turnActive = isLatestTurn && isTurnInFlight && trailingReplyAt === undefined

    // 终点优先级：
    // 1. 紧随步骤组之后的最终回复起点 `trailingReplyAt`
    // 2. 该轮次用户/唤醒消息上持久化的 `turnEndedAt`（历史加载时也有效）
    // 3. 最新一轮刚完成且尚无最终回复时，用 `lastTurnMetrics.endedAt` 兜底，避免结束瞬间时间倒跳
    const persistedTurnEnd =
      turnTriggerItem?.turnEndedAt && turnTriggerItem.turnEndedAt > 0
        ? turnTriggerItem.turnEndedAt
        : turnTriggerItem?.turnDurationMs && turnTriggerItem.turnDurationMs > 0 && turnStartTime
          ? turnStartTime + turnTriggerItem.turnDurationMs
          : undefined
    const validLastTurnEnd =
      isLatestTurn &&
      !isTurnInFlight &&
      lastTurnMetrics?.endedAt &&
      lastTurnMetrics.endedAt > 0 &&
      (!turnStartTime || lastTurnMetrics.endedAt >= turnStartTime)
        ? lastTurnMetrics.endedAt
        : undefined
    const turnEndedAt = trailingReplyAt ?? persistedTurnEnd ?? validLastTurnEnd

    if (groupItems.length > 0) {
      result.push(
        buildStepsBlock(
          groupItems,
          turnStartTime,
          turnEndedAt,
          turnActive,
          trailingReplyAt !== undefined,
          turnStepsKey
        )
      )
    }
    for (let i = lastStepIdx + 1; i < slice.length; i += 1) {
      const item = slice[i]
      if (!isEmptyAgentItem(item)) {
        result.push({ kind: 'item', key: item.id, item })
      }
    }
  }

  for (let i = 0; i < list.length; i += 1) {
    const item = list[i]
    if (item.kind === 'user' || item.kind === 'notice') {
      flushTurn(i, false)
      const background = isBackgroundTrigger(item)
      turnTriggerItem =
        item.kind === 'user' || (item.kind === 'notice' && item.wakeMeta) ? item : undefined
      turnBackground = background
      // 后台轮次的触发通知并入折叠块，不单独占一行
      turnStart = background ? i : i + 1
      if (!background) result.push({ kind: 'item', key: item.id, item })
    }
  }
  flushTurn(list.length, true)
  return result
})

const hiddenBlockCount = computed(() =>
  Math.max(0, displayBlocks.value.length - visibleBlockCount.value)
)

/**
 * 还在磁盘上、尚未载入内存的更早历史条数（本地快照尾部窗口裁剪的偏移量）。
 * 大于 0 时说明「加载更早消息」还需要向主进程按需翻页，而不是仅仅展开已载入的展示块。
 */
const unloadedItemCount = computed(() => {
  const id = sessionId.value
  if (!id) return 0
  return acpStore.sessions[id]?.historyHeadCount ?? 0
})

const canLoadEarlier = computed(() => hiddenBlockCount.value > 0 || unloadedItemCount.value > 0)

const loadEarlierCount = computed(() =>
  hiddenBlockCount.value > 0 ? hiddenBlockCount.value : unloadedItemCount.value
)

const visibleBlocks = computed<DisplayBlock[]>(() => {
  const all = displayBlocks.value
  if (all.length <= visibleBlockCount.value) return all
  return all.slice(all.length - visibleBlockCount.value)
})

let expandingHistory = false
/** 正在向磁盘要更早的历史（避免连点重复翻页） */
const loadingEarlier = ref(false)

interface ScrollAnchor {
  height: number
  top: number
}

function captureScrollAnchor(): ScrollAnchor {
  const el = listEl.value
  return { height: el?.scrollHeight ?? 0, top: el?.scrollTop ?? 0 }
}

/** 头部插入内容后把滚动位置锚回原来的内容位置，避免视觉跳动 */
function restoreScrollAnchor(anchor: ScrollAnchor): void {
  const container = listEl.value
  if (!container) return
  const delta = container.scrollHeight - anchor.height
  if (delta <= 0) return
  // 补偿写入也是程序化滚动：不置窗口会被 onScroll 当成用户滚动，反改跟随状态
  markProgrammaticWrite(false)
  container.scrollTop = anchor.top + delta
}

function endHistoryExpansion(): void {
  requestAnimationFrame(() => {
    expandingHistory = false
  })
}

function expandHistoryWindow(nextCount: number): void {
  const anchor = captureScrollAnchor()
  expandingHistory = true
  visibleBlockCount.value = nextCount
  void nextTick(() => {
    restoreScrollAnchor(anchor)
    endHistoryExpansion()
  })
}

/**
 * 「加载更早消息」：先用内存里已载入的展示块窗口，用尽后再向磁盘按需翻页。
 * （本地快照只载入尾部 HISTORY_TAIL_ITEMS 条，更早的历史不在内存里）
 */
async function loadMoreHistory(): Promise<void> {
  if (loadingEarlier.value) return
  if (hiddenBlockCount.value > 0) {
    expandHistoryWindow(visibleBlockCount.value + HISTORY_WINDOW_STEP)
    return
  }
  const id = sessionId.value
  if (!id || unloadedItemCount.value <= 0) return
  loadingEarlier.value = true
  expandingHistory = true
  const anchor = captureScrollAnchor()
  const beforeBlocks = displayBlocks.value.length
  try {
    const added = await acpStore.loadEarlierHistory(id)
    if (added > 0) {
      // 新载入的更早消息进内存后，displayBlocks 会重建；把新多出来的展示块一并通过可见窗口展开
      const grown = displayBlocks.value.length - beforeBlocks
      if (grown > 0) visibleBlockCount.value += grown
      await nextTick()
      restoreScrollAnchor(anchor)
    }
  } catch {
    // 读盘失败就保持现状（历史仍在磁盘上，下次点击可重试）
  } finally {
    loadingEarlier.value = false
    endHistoryExpansion()
  }
}

/** 「加载全部」：把磁盘上剩余的更早历史一次读完，并展开全部展示块 */
async function loadAllHistory(): Promise<void> {
  if (loadingEarlier.value) return
  const id = sessionId.value
  if (id && unloadedItemCount.value > 0) {
    loadingEarlier.value = true
    expandingHistory = true
    const anchor = captureScrollAnchor()
    try {
      await acpStore.loadEarlierHistory(id, unloadedItemCount.value)
    } catch {
      // 忽略：读不到就保持现状
    } finally {
      loadingEarlier.value = false
    }
    await nextTick()
    visibleBlockCount.value = displayBlocks.value.length
    await nextTick()
    restoreScrollAnchor(anchor)
    endHistoryExpansion()
    return
  }
  expandHistoryWindow(displayBlocks.value.length)
}

function isStepGroupExpanded(key: string): boolean {
  return Boolean(stepGroupExpanded.value[key])
}

function toggleStepGroup(key: string): void {
  const wasExpanded = isStepGroupExpanded(key)
  stepGroupExpanded.value[key] = !wasExpanded
  if (wasExpanded) {
    // Collapsing a long expanded block can shift scrollHeight dramatically; if sticky header was scrolled past,
    // keep the collapsed header in view when it was above the viewport top.
    void nextTick(() => {
      const container = listEl.value
      if (!container) return
      const el = container.querySelector<HTMLElement>(`[data-steps-key="${CSS.escape(key)}"]`)
      if (!el) return
      const containerRect = container.getBoundingClientRect()
      const elRect = el.getBoundingClientRect()
      if (elRect.top < containerRect.top) {
        markProgrammaticWrite(false)
        container.scrollTop += elRect.top - containerRect.top - 8
      }
    })
  }
}

/**
 * 折叠行是否要显示耗时区。
 * 与改造前一致：已知耗时 > 0，或者步骤仍在进行且有一个有效的起点（此时耗时由
 * LiveStepDuration 按心跳推进）才显示。这里不再读任何「当前时间」，是纯函数。
 */
function showsBlockDuration(
  block: Extract<DisplayBlock, { kind: 'steps' | 'background' }>
): boolean {
  return block.durationMs > 0 || (block.active && block.startedAt > 0)
}

function stepGapLabel(gap: StepTimelineGap): string {
  if (gap.kind === 'live-wait') {
    return t('acp.chat.waitingModelResponse', '正在等待模型响应…')
  }
  if (gap.kind === 'final-wait') {
    return t('acp.chat.waitFinalReply', '等待生成回复')
  }
  return t('acp.chat.waitModelResponse', '等待模型响应')
}

function buildStepRenderRows(block: Extract<DisplayBlock, { kind: 'steps' }>): StepRenderRow[] {
  const rows: StepRenderRow[] = []
  const byAfter = new Map<number, StepTimelineGap[]>()
  for (const gap of block.gaps) {
    const list = byAfter.get(gap.afterIndex)
    if (list) list.push(gap)
    else byAfter.set(gap.afterIndex, [gap])
  }

  const appendGaps = (afterIndex: number) => {
    const list = byAfter.get(afterIndex)
    if (!list) return
    for (const gap of list) {
      if (gap.live) {
        // 进行中的等待间隙：耗时持续增长，交给 LiveStepDuration 自己按心跳推进，
        // 这里只给出起点（不能再在渲染期读「当前时间」，否则父组件会被心跳驱动）
        rows.push({
          kind: 'gap',
          key: gap.id,
          label: stepGapLabel(gap),
          durationMs: 0,
          live: true,
          startedAt: gap.startedAt ?? 0
        })
        continue
      }
      if (gap.durationMs < STEP_GAP_MIN_MS) continue
      rows.push({
        kind: 'gap',
        key: gap.id,
        label: stepGapLabel(gap),
        durationMs: gap.durationMs
      })
    }
  }

  appendGaps(-1)
  for (let i = 0; i < block.items.length; i += 1) {
    const item = block.items[i]
    rows.push({ kind: 'item', key: item.id, item })
    appendGaps(i)
  }
  return rows
}

/**
 * stepRenderRows 的按 block 缓存。
 * 行内容现在只依赖 block 本身（不再读 liveNow），所以同一个 block 对象的结果是恒定的；
 * block 由 displayBlocks 重建，缓存随之失效，WeakMap 不阻碍 GC。
 * 唯一的外部依赖是 i18n 文案，切换语言时整体重建缓存。
 */
let stepRenderRowsCache = new WeakMap<object, StepRenderRow[]>()

watch(locale, () => {
  stepRenderRowsCache = new WeakMap<object, StepRenderRow[]>()
})

function stepRenderRows(block: Extract<DisplayBlock, { kind: 'steps' }>): StepRenderRow[] {
  const cached = stepRenderRowsCache.get(block)
  if (cached) return cached
  const rows = buildStepRenderRows(block)
  stepRenderRowsCache.set(block, rows)
  return rows
}

function stepsSummary(block: Extract<DisplayBlock, { kind: 'steps' }>): string {
  const parts: string[] = []
  if (block.thoughtCount > 0) {
    parts.push(
      block.active
        ? t('acp.chat.stepsThinking', '思考中')
        : t('acp.chat.stepsThought', { count: block.thoughtCount }, `思考 ${block.thoughtCount} 次`)
    )
  }
  if (block.toolCount > 0) {
    parts.push(t('acp.chat.stepsTools', { count: block.toolCount }, `调用 ${block.toolCount} 个工具`))
  }
  if (block.planCount > 0) {
    parts.push(t('acp.chat.stepsPlans', { count: block.planCount }, `计划 ${block.planCount} 项`))
  }
  if (parts.length === 0 && block.active) {
    return t('acp.chat.stepsThinking', '思考中')
  }
  return parts.join(' · ') || t('acp.chat.stepsDefault', '执行过程')
}

/**
 * 后台调度折叠行的标题（触发来源：watchdog 告警摘要 / 唤醒文本）。
 * 与统计区分开渲染：折叠行里标题是唯一可被截断的部分，统计区禁止被挤压。
 */
function backgroundTitle(block: Extract<DisplayBlock, { kind: 'background' }>): string {
  return block.trigger.wakeMeta?.summary || block.trigger.text || t('acp.chat.backgroundDefault', '后台调度')
}

/** 后台调度折叠行的统计区（工具 / 思考 / 回复），不可换行、不可收缩。 */
function backgroundStats(block: Extract<DisplayBlock, { kind: 'background' }>): string {
  const parts: string[] = []
  if (block.toolCount > 0) {
    parts.push(t('acp.chat.stepsTools', { count: block.toolCount }, `调用 ${block.toolCount} 个工具`))
  }
  if (block.thoughtCount > 0) {
    parts.push(t('acp.chat.stepsThought', { count: block.thoughtCount }, `思考 ${block.thoughtCount} 次`))
  }
  if (block.messageCount > 0) {
    parts.push(t('acp.chat.backgroundReplies', { count: block.messageCount }, `${block.messageCount} 条回复`))
  }
  return parts.join(' · ')
}

function isBackgroundAlert(block: Extract<DisplayBlock, { kind: 'background' }>): boolean {
  const kind = block.trigger.wakeMeta?.kind
  return Boolean(kind && BACKGROUND_ALERT_KINDS.has(kind))
}

const loading = computed(() => {
  const id = sessionId.value
  if (!id) return false
  const state = acpStore.sessions[id]
  return Boolean(state?.loading || state?.session.status === 'loading')
})

const busy = computed(() => {
  const id = sessionId.value
  if (!id) return false
  return acpStore.sessions[id]?.promptInFlight ?? false
})

const queuedInputs = computed(() => {
  const id = sessionId.value
  if (!id) return 0
  return acpStore.sessions[id]?.queuedInputs ?? 0
})

const queuedItems = computed(() => {
  const id = sessionId.value
  if (!id) return []
  return acpStore.sessions[id]?.queuedItems ?? []
})

const pendingPermission = computed<AcpPermissionRequest | null>(() => {
  const id = sessionId.value
  if (!id) return null
  return acpStore.pendingPermissionFor(id) ?? null
})

const availableCommands = computed(() => session.value?.availableCommands ?? [])

const agentName = computed(() => {
  const current = session.value
  if (!current) return props.tab.title
  return current.agentName || acpStore.configuredAgent(current.agentId)?.name || current.agentId
})

const sessionStatus = computed(() => session.value?.status ?? 'closed')

const composerDisabled = computed(() => loading.value || sessionStatus.value !== 'active')

const composerPlaceholder = computed(() => {
  if (loading.value || sessionStatus.value === 'loading') {
    return t('acp.chat.connectingPlaceholder', 'Connecting agent… you can browse history while waiting')
  }
  if (sessionRole.value === 'assistant-main') {
    return t(
      'acp.composer.placeholderMain',
      '交代任务、调度项目或随便聊聊…（/ 指令 · {\'@\'} 引用）'
    )
  }
  if (sessionRole.value === 'assistant-branch') {
    return t('acp.composer.placeholderBranch', '在这条支线里继续推演或排查…')
  }
  return t('acp.composer.placeholderWorker', '下达编码、排查或测试指令…')
})

const sessionStatusNotice = computed(() => {
  if (loading.value) return t('acp.chat.replaying', 'Loading session history…')
  if (sessionStatus.value === 'interrupted') {
    return t('acp.chat.interrupted', 'Session interrupted — send a message to continue')
  }
  if (sessionStatus.value === 'closed') {
    return t('acp.chat.closed', 'Session closed — reconnect the agent to continue')
  }
  return ''
})

const availableAgents = computed<AcpAgentConfig[]>(() =>
  getSelectableAgents(acpStore.config?.agents ?? [])
)

/**
 * Changes whenever new content may have been appended; used to follow the tail
 * while streaming without watching the whole item tree.
 */
const scrollSignal = computed(() => {
  const list = items.value
  const last = list[list.length - 1]
  let tail = 0
  if (last) {
    if (last.kind === 'tool') {
      tail = (last.toolCall.content?.length ?? 0) + (last.toolCall.status ?? '').length
    } else if (last.kind === 'plan') {
      tail = last.entries.length
    } else {
      tail = last.text.length
    }
  }
  return `${list.length}:${tail}:${pendingPermission.value ? 1 : 0}`
})

watch(
  availableAgents,
  (agents) => {
    if (pickedAgentId.value && agents.some((agent) => agent.id === pickedAgentId.value)) return
    const matched = agents.find((agent) => agent.name === props.tab.title)
    pickedAgentId.value = matched?.id ?? agents[0]?.id ?? ''
  },
  { immediate: true }
)

watch(scrollSignal, () => {
  maybeFollow()
})

watch(loading, (value) => {
  if (!value) maybeFollow()
})

watch(
  sessionId,
  (_nextId, prevId) => {
    // 就地改绑（所有项目除 __remote__ 复用同一 acp-chat tab）或切换会话时，复位上一个会话的错误提示
    createError.value = ''
    if (prevId) {
      const prevState = acpStore.sessions[prevId]
      const editingItem = prevState?.queuedItems.find((q) => q.editing)
      if (editingItem) {
        acpStore.setQueuedInputEditing(prevId, editingItem.inputId, false).catch(() => undefined)
      }
    }
    viewEnteredAt.value = Date.now()
    dispatchScroll({ type: 'sessionSwitch', now: nowMs() })
    visibleBlockCount.value = HISTORY_WINDOW_STEP
    // 后台调度轮次默认折叠：切换会话时清掉上一个会话的展开状态，避免新会话里意外展开
    stepGroupExpanded.value = {}
    scrollToBottom(true)
  },
  { flush: 'sync' }
)

watch(session, (next, prev) => {
  if (!prev && next) {
    viewEnteredAt.value = Date.now()
    dispatchScroll({ type: 'sessionSwitch', now: nowMs() })
    scrollToBottom(true)
  }
})

/**
 * 判断当前聊天视图在 CenterPane 中是否实际可见：
 * - Mir 助理页（REMOTE_PROJECT_ID）：由 CenterPane 的 `visibility: hidden` 切换显隐；
 * - 普通项目 Tab：项目层用 `visibility: hidden`，Tab 层用 `v-show`（display: none）。
 */
const isViewVisible = computed(() => {
  if (getActiveGlobalViewId()) return false
  if (props.tab.projectId === REMOTE_PROJECT_ID) {
    return remoteStore.active
  }
  const activeProject = projectStore.activeProject
  if (!activeProject || props.tab.projectId !== activeProject.id) return false
  const hasSelectedWebPage =
    Boolean(webPageStore.selectedWebPageId) &&
    webPageStore.webPages.some((w) => w.id === webPageStore.selectedWebPageId)
  if (browserStore.active || remoteStore.active || hasSelectedWebPage) {
    return false
  }
  const groups = tabStore.tabGroups[props.tab.projectId]
  if (!groups) return false
  for (const [gid, group] of Object.entries(groups)) {
    if (group.tabs.some((tab) => tab.id === props.tab.id)) {
      return tabStore.getGroupActiveTabId(props.tab.projectId, gid) === props.tab.id
    }
  }
  return false
})

let wasViewVisible = isViewVisible.value

function onViewBecomeVisible(): void {
  viewEnteredAt.value = Date.now()
  // 视图从 display:none 恢复时布局要一帧才稳，沿用 rAF 兜底（仅在跟随中才会真的写）
  maybeFollow(true)
}

function handleVisibilityChange(visible: boolean): void {
  if (!visible) {
    wasViewVisible = false
    return
  }
  if (wasViewVisible) return
  wasViewVisible = true
  onViewBecomeVisible()
}

watch(isViewVisible, (visible) => {
  handleVisibilityChange(visible)
})

/**
 * 会话未读清零条件之一：**滚到底（stick，阈值 80px）+ 该 tab 可见**。
 *
 * 这里把「当前可读」登记给 acpUnread store：登记为 true 的瞬间就清零一次，
 * 之后只要还盯着底部，新一轮结束也不会再累计（count 变化会再次触发清零），
 * 窗口重新获得焦点时 store 也会对登记过的会话兜底清一次。
 */
watch(
  () => (isViewVisible.value && stick.value ? sessionId.value : ''),
  (readableId, previousId) => {
    // 换会话 / 滚走时先把上一个会话注销，否则窗口 focus 会误清一个已经没人看的会话
    if (previousId && previousId !== readableId) acpUnreadStore.setReadable(previousId, false)
    if (readableId) acpUnreadStore.setReadable(readableId, true)
  },
  { immediate: true }
)

// 可读状态下又来了新一轮：立刻清掉（用户正看着，不该留红点）
watch(
  () => (isViewVisible.value && stick.value ? acpUnreadStore.countOf(sessionId.value) : 0),
  (count) => {
    if (count > 0) void acpUnreadStore.markRead(sessionId.value)
  }
)

onUnmounted(() => {
  acpUnreadStore.setReadable(sessionId.value, false)
})

/**
 * 「平滑呈现」动画只改 DOM，不改变 store 里的 items，所以 scrollSignal 不会动。
 * 用 MutationObserver 观察列表内容增长，在吸底状态下继续跟随。
 * 通过 watch(listEl) 绑定，避免挂载瞬间 session 尚未就绪导致 listEl 为 null 漏绑。
 */
let scrollFrame = 0
let scrollBottomFrame = 0

function followContentGrowth(): void {
  if (scrollFrame !== 0) return
  if (!shouldAutoFollow(scrollState.value, nowMs(), expandingHistory)) return
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = 0
    // rAF 回调里重新读一次条件：这一帧内用户可能已经滚轮/触摸（autoFollow 已置 false）
    if (!shouldAutoFollow(scrollState.value, nowMs(), expandingHistory)) return
    scrollToBottom()
  })
}

/* 用户意图监听（passive，绝不 preventDefault）：以用户的操作为优先 */
/** 列表真的可滚？（内容不满屏 / scrollTop=0 时不算可滚，不能把用户意图当「上滚脱离」） */
function canScrollList(el: HTMLElement | null): boolean {
  return !!el && isScrollable(el.scrollHeight, el.clientHeight)
}

function onListWheel(event: WheelEvent): void {
  // ctrl/meta + wheel 是触控板捏合缩放（或系统手势），不是滚动意图
  if (event.ctrlKey || event.metaKey) return
  if (event.deltaY >= 0) return
  if (!canScrollList(listEl.value)) return
  dispatchScroll({ type: 'userWheelUp', now: nowMs() })
}

function onListTouchMove(): void {
  if (!canScrollList(listEl.value)) return
  dispatchScroll({ type: 'userTouchDrag', now: nowMs() })
}

function onListPointerDown(): void {
  dispatchScroll({ type: 'userPointerDrag', now: nowMs() })
}

/** 松手 / 手势取消：立即结束用户意图窗口，长按拖选不会在 600ms 后被下一个 chunk 打断 */
function onListPointerEnd(): void {
  dispatchScroll({ type: 'userIntentEnd', now: nowMs() })
}

watch(
  listEl,
  (el, _, onCleanup) => {
    if (!el) return
    const observer = new MutationObserver(followContentGrowth)
    observer.observe(el, { childList: true, characterData: true, subtree: true })
    // 绑定在 listEl 上而不是 onMounted：listEl 在 v-if="session" 里，挂载瞬间可能还是 null
    el.addEventListener('wheel', onListWheel, { passive: true })
    el.addEventListener('touchmove', onListTouchMove, { passive: true })
    el.addEventListener('pointerdown', onListPointerDown, { passive: true })
    el.addEventListener('pointerup', onListPointerEnd, { passive: true })
    el.addEventListener('pointercancel', onListPointerEnd, { passive: true })
    onCleanup(() => {
      observer.disconnect()
      el.removeEventListener('wheel', onListWheel)
      el.removeEventListener('touchmove', onListTouchMove)
      el.removeEventListener('pointerdown', onListPointerDown)
      el.removeEventListener('pointerup', onListPointerEnd)
      el.removeEventListener('pointercancel', onListPointerEnd)
    })
  },
  { flush: 'post' }
)

/**
 * 兜底监测容器从不可见变为可见（例如 v-show 切换导致尺寸由 0 恢复为非 0 的场景）。
 * 统一经由 handleVisibilityChange 去重，仅在曾观测到不可见之后再次变为可见时触发。
 */
watch(
  rootEl,
  (el, _, onCleanup) => {
    if (!el || typeof IntersectionObserver === 'undefined') return
    let observerSawHidden = false
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1]
      if (!entry) return
      if (!entry.isIntersecting) {
        observerSawHidden = true
        handleVisibilityChange(false)
      } else if (observerSawHidden) {
        observerSawHidden = false
        if (isViewVisible.value) handleVisibilityChange(true)
      }
    })
    observer.observe(el)
    onCleanup(() => {
      observer.disconnect()
    })
  },
  { flush: 'post' }
)

onMounted(() => {
  acpStore.init().catch(() => undefined)
  scrollToBottom(true)
})

/*
 * 这里不再持有 liveNow / 定时器。
 * 之前这里每 100ms 写一次 liveNow，而模板里的耗时、stepRenderRows 都读它，
 * 导致整个 AcpChatTab 每 100ms 全量重渲染；现在耗时由 <LiveStepDuration> 自己订阅全局
 * 心跳（composables/useLiveClock，单例、500ms、无订阅者自动停表），父组件不再参与重渲染。
 */

onUnmounted(() => {
  if (scrollFrame !== 0) cancelAnimationFrame(scrollFrame)
  scrollFrame = 0
  if (scrollBottomFrame !== 0) cancelAnimationFrame(scrollBottomFrame)
  scrollBottomFrame = 0
  window.removeEventListener('mousemove', onWsSidebarResizeMove)
})

onDeactivated(() => {
  handleVisibilityChange(false)
})

onActivated(() => {
  if (isViewVisible.value) handleVisibilityChange(true)
})

function scrollToBottom(withRafFallback = false): void {
  void nextTick(() => {
    const el = listEl.value
    if (!el || !scrollState.value.autoFollow) return
    markProgrammaticWrite(true)
    el.scrollTop = el.scrollHeight
    if (!withRafFallback) return
    if (scrollBottomFrame !== 0) cancelAnimationFrame(scrollBottomFrame)
    scrollBottomFrame = requestAnimationFrame(() => {
      scrollBottomFrame = 0
      const current = listEl.value
      if (!current || !scrollState.value.autoFollow) return
      markProgrammaticWrite(true)
      current.scrollTop = current.scrollHeight
    })
  })
}

/**
 * 所有「内容增长 → 要不要跟」路径的唯一入口：
 * 只有 `autoFollow && !expandingHistory && now > userIntentUntil` 才滚，否则完全不碰 scrollTop。
 */
function maybeFollow(withRafFallback = false): void {
  const action = dispatchScroll({ type: 'contentGrow', now: nowMs(), expandingHistory })
  if (action === 'scroll') scrollToBottom(withRafFallback)
}

function onScroll(): void {
  const el = listEl.value
  if (!el) return
  const distance = el.scrollHeight - el.scrollTop - el.clientHeight
  // 程序化写入自触发的 scroll 在 reducer 里被直接忽略（不改 autoFollow / showJump）
  dispatchScroll({ type: 'scroll', now: nowMs(), distance })
}

function jumpToLatest(): void {
  dispatchScroll({ type: 'clickJumpLatest', now: nowMs() })
  scrollToBottom()
}

function seedComposer(text: string): void {
  seedCounter += 1
  composerSeed.value = { text, key: seedCounter }
}

function onSend(payload: {
  text: string
  images: Array<{ data: string; mimeType: string; name?: string }>
  mode: 'auto' | 'steer' | 'preempt' | 'defer'
}): void {
  const current = session.value
  if (!current || (!payload.text && payload.images.length === 0)) return
  dispatchScroll({ type: 'sendOwnMessage', now: nowMs() })
  acpStore
    .sendPrompt(current.sessionId, payload.text, [], payload.images, payload.mode)
    .catch(() => undefined)
  scrollToBottom()
}

function onWithdraw(): void {
  const current = session.value
  if (!current) return
  acpStore.withdrawInputs(current.sessionId).catch(() => undefined)
}

function onRemoveQueued(inputId: string): void {
  const current = session.value
  if (!current) return
  acpStore.removeQueuedInput(current.sessionId, inputId).catch(() => undefined)
}

function onUpdateQueued(payload: { inputId: string; text: string }): void {
  const current = session.value
  if (!current) return
  acpStore.updateQueuedInput(current.sessionId, payload.inputId, payload.text).catch(() => undefined)
}

function onReorderQueued(orderedInputIds: string[]): void {
  const current = session.value
  if (!current) return
  acpStore.reorderQueuedInputs(current.sessionId, orderedInputIds).catch(() => undefined)
}

function onPromoteQueued(inputId: string): void {
  const current = session.value
  if (!current) return
  acpStore.promoteQueuedInput(current.sessionId, inputId).catch(() => undefined)
}

function onSetQueuedEditing(payload: { inputId: string; editing: boolean }): void {
  const current = session.value
  if (!current) return
  acpStore
    .setQueuedInputEditing(current.sessionId, payload.inputId, payload.editing)
    .catch(() => undefined)
}

function onCancel(): void {
  const current = session.value
  if (!current) return
  acpStore.cancelPrompt(current.sessionId).catch(() => undefined)
}

async function startSession(): Promise<void> {
  const agentId = pickedAgentId.value
  if (!agentId || creating.value) return
  creating.value = true
  createError.value = ''
  try {
    const detail = await acpStore.createSession(agentId, projectStore.activeProject?.path, undefined, props.tab.projectId)
    if (acpStore.hasChatTab(detail.sessionId)) {
      // createSession opened (or focused) its own chat tab; drop this stale one.
      if (props.tab.acpSessionId !== detail.sessionId) {
        tabStore.closeTab(props.tab.projectId, props.tab.id).catch(() => undefined)
      }
    } else {
      // No tab could be opened automatically (e.g. no project) — reuse this tab.
      tabStore.updateTab(props.tab.projectId, props.tab.id, {
        acpSessionId: detail.sessionId,
        title: detail.agentName || detail.agentId
      }).catch(() => undefined)
    }
  } catch (error) {
    createError.value = error instanceof Error ? error.message : String(error)
  } finally {
    creating.value = false
  }
}

/** 这个 Tab 带着一个「重启后还没挂回」的历史会话 id */
const restorableSessionId = computed(() => props.tab.acpSessionId ?? '')
const restoring = ref(false)

/**
 * 手动「恢复此会话」：按 acp-history 反查 agentId / cwd 后重新 loadSession。
 * 恢复失败时**保留 Tab**，回落到本地 acp-chats 快照只读浏览（openLocalHistory）。
 */
async function restoreSessionFromTab(): Promise<void> {
  const sid = restorableSessionId.value
  if (!sid || restoring.value) return
  restoring.value = true
  createError.value = ''
  const meta = acpStore.restoreMetaFor(sid, props.tab.projectId)
  const localEntry = {
    sessionId: sid,
    agentId: meta.agentId,
    agentName: meta.agentName,
    title: meta.title,
    cwd: meta.cwd,
    createdAt: meta.createdAt,
    lastActiveAt: meta.updatedAt,
    projectId: props.tab.projectId
  }
  try {
    if (meta.agentId) {
      // 透传 projectId：嵌套/非激活项目下避免按 cwd 匹配出重复 Tab
      await acpStore.loadSession(meta.agentId, sid, meta.cwd, { projectId: props.tab.projectId })
      return
    }
    const ok = await acpStore.openLocalHistory(localEntry)
    if (!ok) createError.value = t('acp.noAgentConfigured')
  } catch (error) {
    // 恢复失败：tab 不关，先试本地快照，实在没有才报错
    const ok = await acpStore.openLocalHistory(localEntry).catch(() => false)
    if (!ok) createError.value = error instanceof Error ? error.message : String(error)
  } finally {
    restoring.value = false
  }
}

/**
 * 懒挂载：历史 Tab 变为可见（切到它 / 切回它的项目）时，才真正去 loadSession。
 * 启动时不会一次性拉起 N 个 Agent 进程。
 */
/** 这个 tab 是否是「当前激活项目里正在显示的那个 tab」 */
const isActiveTabInProject = computed(() => {
  if (props.tab.projectId !== projectStore.activeProjectId) return false
  const groups = tabStore.tabGroups[props.tab.projectId] ?? {}
  for (const group of Object.values(groups)) {
    if (group.activeTabId === props.tab.id) return true
  }
  return false
})

const tabVisible = computed(() => Boolean(props.tab.acpSessionId) && isActiveTabInProject.value)

watch(
  [tabVisible, () => acpStore.initialized],
  ([visible, ready]) => {
    if (!visible || !ready) return
    const sid = props.tab.acpSessionId
    if (!sid) return
    void acpStore.restoreTabSession(sid, { projectId: props.tab.projectId, activate: false })
  },
  { immediate: true }
)

function openAcpSettings(): void {
  openSettings()
  // The ui store registers the `mir-settings-section` listener at app boot,
  // so this can be dispatched synchronously — no setTimeout race.
  window.dispatchEvent(new CustomEvent('mir-settings-section', { detail: 'acp' }))
}

/* --------------------------- 工作区顶栏工具栏 --------------------------- */

/**
 * 顶栏工具栏守卫：
 * - Mirai 页内嵌的 `<AcpChatTab :tab="remoteStore.remoteTab" hide-header-actions />` 不渲染（否则双份工具栏）；
 * - `__remote__` 项目（RemotePanel 的会话所属项目）同样不渲染。
 */
const showWorkspaceToolbar = computed(() =>
  shouldShowWorkspaceToolbar(Boolean(props.hideHeaderActions), props.tab.projectId, REMOTE_PROJECT_ID)
)

/** 顶栏用的项目目录（虚拟项目 mir-workspace 也照常给出，仅「打开目录」按钮会隐藏） */
const toolbarProjectPath = computed(() => {
  const project = projectStore.projects.find((p) => p.id === props.tab.projectId) ?? null
  return project?.path ?? ''
})

/* --------------------------- 工作区会话侧栏 --------------------------- */

const wsSidebar = useWorkspaceSessionSidebar()
const sidebarListRef = ref<InstanceType<typeof AcpSessionList> | null>(null)
const wsSidebarResizing = ref(false)
let wsSidebarResizeStartX = 0
let wsSidebarResizeStartWidth = 268

/**
 * 侧栏列表的默认范围：openFor 显式带了范围时用它（左栏「历史会话（N）」入口已删除，
 * 该入口不再调用），否则跟随当前 tab 的项目语境（有项目目录 → project，否则 all）。
 */
const wsSidebarScopeDefault = computed<WorkspaceSessionSidebarScope>(() =>
  wsSidebar.state.scope ?? (toolbarProjectPath.value ? 'project' : 'all')
)

// 每次 openFor 都会自增 requestId：同一范围重复打开时也把列表范围重新对齐
watch(
  () => wsSidebar.state.requestId,
  () => {
    if (!wsSidebar.state.open) return
    const scope = wsSidebar.state.scope
    if (scope) sidebarListRef.value?.setScope(scope)
  }
)

function onWsSidebarResizeMove(e: MouseEvent): void {
  if (!wsSidebarResizing.value) return
  const delta = e.clientX - wsSidebarResizeStartX
  layout.workspaceSessionSidebarWidth = Math.max(200, Math.min(480, Math.round(wsSidebarResizeStartWidth + delta)))
}

function stopWsSidebarResize(): void {
  if (!wsSidebarResizing.value) return
  wsSidebarResizing.value = false
  window.removeEventListener('mousemove', onWsSidebarResizeMove)
  void layout.doPersist()
}

function startWsSidebarResize(e: MouseEvent): void {
  e.preventDefault()
  wsSidebarResizing.value = true
  wsSidebarResizeStartX = e.clientX
  wsSidebarResizeStartWidth = layout.workspaceSessionSidebarWidth
  window.addEventListener('mousemove', onWsSidebarResizeMove)
  startDragShield({ cursor: 'col-resize', onEnd: stopWsSidebarResize })
}

/**
 * 顶栏「＋ 新会话」：
 * - 当前 tab 还是空会话 → 新会话由 openChatTab 开好 tab 后关掉这个空壳；
 * - 当前 tab 已有活跃会话 → 新开一个 acp-chat tab（**新建一律新开标签**，只有用户手动点「新建 Agent」才新开；
 *   切换已有会话则是就地复用当前标签，见 onSidebarPick）。
 */
async function onToolbarNewSession(): Promise<void> {
  if (creating.value) return
  const projectId = props.tab.projectId
  const cwd = toolbarProjectPath.value || undefined
  const emptyTab = !session.value
  creating.value = true
  createError.value = ''
  try {
    // 显式传 projectId：避免 resolveChatProject 按 cwd 猜错项目，把标签开到别的项目
    const detail = await acpStore.startQuickSession(cwd, undefined, projectId)
    if (!detail) {
      createError.value = t('acp.noAgentConfigured')
      return
    }
    if (emptyTab && props.tab.acpSessionId !== detail.sessionId) {
      tabStore.closeTab(projectId, props.tab.id).catch(() => undefined)
    }
  } catch (error) {
    createError.value = error instanceof Error ? error.message : String(error)
  } finally {
    creating.value = false
  }
}

/**
 * 把「点选的历史会话」就地挂进**当前 tab**（`props.tab`，改绑目标固定为点击发生所在的 tab）：
 * - ② 当前 tab 是空会话 / 未连接 → 就地恢复；
 * - ③' 当前 tab 已有活跃会话且项目允许复用（`shouldReuseChatTab`：所有项目，除 `__remote__`）→ 就地改绑。
 *
 * 改绑时若目标会话**仍存活**（`planChatRebind` → `rebind-only`）则只 `updateTab` + `setActiveTab`，
 * 不重发 `session/load`；不存活 / 未知才走 `loadSession`（失败回落本地快照）。
 *
 * 返回 false 表示被守卫拦下，调用方退回「新开一个 acp-chat tab」。
 */
async function openIntoCurrentTab(entry: AcpHistoryEntry): Promise<boolean> {
  // 守卫：当前 tab 绑定的会话还有待确认的权限请求时绝不改绑——改绑后权限卡片会随旧会话一起
  // 从界面上消失，旧会话就静默卡死了。退回新开 tab，让旧会话（及其权限卡片）留在原 tab。
  const currentSid = props.tab.acpSessionId ?? ''
  const pendingPermissions = currentSid ? (acpStore.sessions[currentSid]?.pendingPermissions ?? []) : []
  if (pendingPermissions.length > 0) return false
  // 目标会话是否仍存活（与 restoreTabSession 共用同一口径，避免判定分叉）
  const plan = planChatRebind(acpStore.sessions[entry.sessionId])
  // 先把本 tab 绑到目标 session（openChatTab 才能找回本 tab，而不是另开一个）
  await tabStore
    .updateTab(props.tab.projectId, props.tab.id, {
      acpSessionId: entry.sessionId,
      title: entry.title || entry.agentId
    })
    .catch(() => undefined)
  if (plan === 'rebind-only') {
    // 目标会话还挂在活着的 Agent 上：只改绑 + 激活，绝不重发 session/load
    // （主进程 loadSession 会覆盖原 runtime，可能打断仍在跑的那一轮；
    // 对 capabilities.loadSession === false 的 Agent 还会直接抛错，把活会话退化成只读本地快照）。
    await tabStore.setActiveTab(props.tab.projectId, props.tab.id).catch(() => undefined)
    return true
  }
  try {
    await acpStore.loadSession(entry.agentId, entry.sessionId, entry.cwd, {
      projectId: props.tab.projectId
    })
  } catch (error) {
    // 恢复失败不关 tab，回落本地快照只读浏览
    const ok = await acpStore
      .openLocalHistory({ ...entry, projectId: props.tab.projectId })
      .catch(() => false)
    if (!ok) createError.value = error instanceof Error ? error.message : String(error)
  }
  return true
}

/**
 * 会话侧栏里点选一条历史会话，分支（`decideSessionPick`）：
 * ① 该 session 已经在某个 tab 打开 → 切过去（跨项目先切 activeProject，setActiveTab 不会切项目）；
 * ② 当前 tab 是空会话 / 未连接 → 就地恢复；
 * ③' 当前 tab 已有活跃会话 + `shouldReuseChatTab(项目)`（所有项目，除 `__remote__`）→ 就地改绑当前 tab（同一个标签切换会话）；
 * ③ 当前 tab 已有活跃会话 + `reuseCurrentTab` 为 false（`__remote__` / 守卫拦下 / ⌘⌃⌥ 点击逃生舱）→ 新开一个 acp-chat tab。
 *
 * 用户口径：「切换已有会话 = 复用当前 agent 标签（就地改绑）；只有手动点「新建 Agent」才新开标签」。
 * `ev` 是 AcpSessionList 透传的原生点击事件：⌘/Ctrl/Alt + 点击是逃生舱（强制新开标签，不走就地改绑）。
 */
async function onSidebarPick(entry: AcpHistoryEntry, ev?: MouseEvent): Promise<void> {
  createError.value = ''
  // 逃生舱：⌘/Ctrl/Alt + 点击 → 强制新开标签（普通点击仍就地改绑）
  const forceNewTab = Boolean(ev && (ev.metaKey || ev.ctrlKey || ev.altKey))
  const openTabs: Array<{ projectId: string; tabId: string }> = []
  for (const project of projectStore.projects) {
    for (const tab of tabStore.getAllTabs(project.id)) {
      if (tab.type === 'acp-chat' && tab.acpSessionId === entry.sessionId) {
        openTabs.push({ projectId: project.id, tabId: tab.id })
      }
    }
  }
  let action = decideSessionPick({
    openTabs,
    currentProjectId: props.tab.projectId,
    hasSession: Boolean(session.value),
    reuseCurrentTab: shouldReuseChatTab(props.tab.projectId)
  })
  // 逃生舱：把「就地改绑」降级为「新开一个 acp-chat tab」（① activate / ② restore-here 不受影响）
  if (forceNewTab && action.kind === 'rebind-here') action = { kind: 'open-new-tab' }
  if (action.kind === 'activate') {
    // ① 切到已打开的 tab
    if (action.projectId !== projectStore.activeProjectId) {
      await projectStore.setActiveProject(action.projectId)
    }
    await tabStore.setActiveTab(action.projectId, action.tabId)
    return
  }

  if (action.kind === 'restore-here' || action.kind === 'rebind-here') {
    // ② 空 tab 就地恢复 / ③' 复用当前 tab 就地改绑
    const handled = await openIntoCurrentTab(entry)
    if (handled) return
    // 被守卫拦下（当前会话还有挂起的权限请求）：退回下面「新开一个 acp-chat tab」
  }

  // ③ 当前 tab 已有活跃会话（⌘⌃⌥ 点击逃生舱 / `__remote__` / 改绑被守卫拦下）：新开一个 acp-chat tab
  try {
    await acpStore.loadSession(entry.agentId, entry.sessionId, entry.cwd, {
      projectId: props.tab.projectId
    })
  } catch (error) {
    const ok = await acpStore
      .openLocalHistory({ ...entry, projectId: props.tab.projectId })
      .catch(() => false)
    if (!ok) createError.value = error instanceof Error ? error.message : String(error)
  }
}

async function switchToNewTab(type: 'editor' | 'terminal' | 'browser'): Promise<void> {
  const projectId = props.tab.projectId
  const project = projectStore.projects.find((p) => p.id === projectId) ?? projectStore.activeProject
  const extra: Partial<Tab> = {
    title: resolveTabTitle(type)
  }
  if (type === 'terminal' && project?.path) extra.terminalCwd = project.path
  if (type === 'browser') extra.browserUrl = 'https://www.google.com'
  await tabStore.addTab(projectId, type, extra)
  tabStore.closeTab(projectId, props.tab.id).catch(() => undefined)
}
</script>

<style scoped>
.acp-chat {
  position: relative;
  height: 100%;
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: var(--bg-primary);
}

/* 顶栏以下的整块区域：左侧会话侧栏 + 分栏条 + 聊天主列（横向 flex，与 Mirai 主页
   .remote-body 同构）；就地预览幕布（position:absolute; top:0）相对它定位，横跨整个 body。 */
.acp-chat-body {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: row;
}

/* 聊天主列：min-width:0 必须保留——否则长内容（代码块/表格）会把侧栏或分屏挤爆。 */
.acp-chat-main {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  position: relative;
}

/* 侧栏骨架（flex 纵向 / border-right / bg-secondary）来自 assets/main.css 的
   .mir-session-sidebar，与 Mirai 主页侧栏共用；这里只补内部布局。 */
.ws-session-sidebar {
  overflow: hidden;
}

.ws-session-sidebar-head {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  padding: 8px 10px 0;
  min-width: 0;
}

.ws-session-sidebar-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ws-session-sidebar :deep(.session-list) {
  flex: 1;
  min-height: 0;
  background: transparent;
}

.chat-banner {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-shrink: 0;
  padding: 7px var(--space-5);
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-secondary);
  font-size: var(--text-xs);
  /* 颜色来自 :style="sessionStatusColorVars(...)" 的统一映射：
     loading → 进行中（蓝）、interrupted → 需注意（黄）、closed → 未激活（灰） */
  color: var(--status-color, var(--text-faint));
}

.chat-body {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
}

.chat-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 max(var(--space-6), calc((100% - 920px) / 2)) var(--space-6);
}

.chat-list::before {
  content: '';
  display: block;
  height: var(--space-5);
}

.history-window-bar {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 2px 0 12px;
  font-size: var(--text-xs);
  color: var(--text-faint);
}

.history-window-link {
  border: none;
  background: transparent;
  padding: 0;
  color: var(--text-faint);
  font-size: inherit;
  cursor: pointer;
  transition: color var(--transition-fast) ease;
}

.history-window-link:hover {
  color: var(--text-secondary);
  text-decoration: underline;
}

/* 正在向磁盘加载更早历史（大快照翻页需要一点时间）：明确禁用态，避免用户以为是点击没生效 */
.history-window-link:disabled {
  color: var(--text-faint);
  opacity: 0.55;
  cursor: progress;
  text-decoration: none;
}

.history-window-link:disabled:hover {
  color: var(--text-faint);
  text-decoration: none;
}

.history-window-sep {
  opacity: 0.5;
  user-select: none;
}

.steps-group {
  margin: 4px 0 8px;
}
.steps-header {
  display: flex;
  align-items: center;
  min-width: 0;
}
/* .chat-list 顶部间距通过 ::before 占位实现而非 padding-top，
   因此 sticky 头部 top: 0 可真正紧贴滚动视口顶边，不会在上方留出透底缝隙。 */
.steps-header.is-sticky {
  position: sticky;
  top: 0;
  z-index: 4;
  margin: 0 -10px;
  padding: 6px 10px;
  background: var(--bg-primary);
  border-bottom: 1px solid var(--border-subtle);
  border-radius: 0;
}
.steps-toggle {
  /* 折叠行即一行 flex：chevron / 胶囊 / 标题 / 统计 / 耗时全部在同一行。
     min-width:0 是必须的——flex 子项默认 min-width:auto，CJK 的
     min-content 是单字宽，会让标题一路缩到把文字折成两行。 */
  display: flex;
  flex: 1 1 auto;
  min-width: 0;
  max-width: 100%;
  align-items: center;
  justify-content: flex-start;
  gap: 6px;
  padding: 3px 6px;
  margin-left: -6px;
  border-radius: var(--radius-sm);
  background: transparent;
  border: none;
  color: var(--text-faint);
  font-size: var(--text-xs);
  cursor: pointer;
  /* button 的 UA 默认是 text-align:center —— 标题一旦折行，第二行会居中，
     看起来就像“孤零零一行被居中”。这里显式复位为左对齐。 */
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  transition: color var(--transition-fast) ease, background var(--transition-fast) ease;
}
.steps-toggle:hover,
.steps-toggle:not(:disabled):hover {
  color: var(--text-secondary);
  background: var(--bg-hover);
  border-radius: var(--radius-sm);
}
.steps-chevron {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  /* 固定尺寸：旋转动画（is-open）期间不参与重排，收起/展开不抖动 */
  width: 11px;
  height: 11px;
  transition: transform var(--transition-fast) ease;
}
.steps-chevron.is-open { transform: rotate(90deg); }
.steps-working-fx {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  flex-shrink: 0;
}
.steps-orbit {
  position: absolute;
  inset: 0;
  border-radius: 50%;
  border: 1.5px solid transparent;
  border-top-color: var(--text-accent);
  border-right-color: color-mix(in srgb, var(--text-accent) 45%, transparent);
  animation: steps-spin 0.85s cubic-bezier(0.55, 0.25, 0.45, 0.75) infinite;
}
.steps-core {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--text-accent);
  box-shadow: 0 0 6px var(--text-accent);
  animation: steps-pulse 1.2s ease-in-out infinite;
}
@keyframes steps-spin {
  to { transform: rotate(360deg); }
}
@keyframes steps-pulse {
  0%, 100% { transform: scale(0.75); opacity: 0.6; }
  50% { transform: scale(1.15); opacity: 1; }
}
.steps-summary {
  /* 标题：唯一允许被压缩的部分，超长省略号，绝不换行 */
  flex: 1 1 auto;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: 500;
}
.steps-summary.is-active {
  color: var(--text-secondary);
}
/* 展开态：完整提示词可以多行阅读（单行约束只作用于折叠标题行） */
.bg-turn.is-expanded .steps-summary {
  white-space: normal;
  overflow: visible;
  overflow-wrap: break-word;
}
.steps-stats {
  /* 统计区：永远和标题同行、贴右，不换行不被挤压 */
  flex: 0 0 auto;
  white-space: nowrap;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}
.steps-stats.is-active {
  color: var(--text-secondary);
}
/* 「执行过程」步骤行没有标题，统计区就是整行内容：空间不足时让它自己省略，
   而不是折成两行或被裁掉；后台调度行有标题可缩，统计区始终 flex:0 0 auto。 */
.steps-group .steps-stats {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.steps-duration {
  flex: 0 0 auto;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  opacity: 0.75;
}
.steps-duration.is-active {
  color: var(--text-accent);
  opacity: 0.95;
}
/* ── 「思考中」悬浮条（block.active 时才渲染 .steps-working-fx）：
   ① 紧贴上方：空隙来自「上方元素」的 margin-bottom/padding-bottom 与自身 margin-top，
      这里只收与悬浮条相邻的那一处（:has(+ …)），不影响其它兄弟节点的间距；
      悬浮条与下方仍保留 .steps-group 自身的 margin-bottom。
   ② 低对比加强：底色深一档、左侧强调条、图标与文字加粗、耗时用强调色。
      不加高、不加粗边框、不加阴影与新动画，仍是一条细条。 ── */
.steps-group:has(.steps-working-fx) {
  margin-top: 0;
}
:is(.steps-group, .bg-turn, .tool-card, .plan-card, .chat-message):has(+ .steps-group:has(.steps-working-fx)) {
  margin-bottom: 0;
  padding-bottom: 0;
}
.steps-group:has(+ .steps-group:has(.steps-working-fx)) .steps-items > :last-child {
  margin-bottom: 0;
  padding-bottom: 0;
}
.steps-group:has(+ .steps-group:has(.steps-working-fx)) .steps-items > :last-child :deep(.tool-body),
.steps-group:has(+ .steps-group:has(.steps-working-fx)) .steps-items > :last-child :deep(.thought-body),
:is(.tool-card, .chat-message):has(+ .steps-group:has(.steps-working-fx)) :deep(.tool-body),
:is(.tool-card, .chat-message):has(+ .steps-group:has(.steps-working-fx)) :deep(.thought-body) {
  margin-bottom: 0;
}
/* 左侧强调条放在 .steps-toggle 上（而不是 .steps-header）：
   toggle 自带 padding-left，不会与 chevron 重叠，且只加宽不高度，不改变行高。 */
.steps-group:has(.steps-working-fx) > .steps-header {
  background: color-mix(in srgb, var(--accent-soft) 40%, var(--bg-secondary));
}
.steps-group:has(.steps-working-fx) > .steps-header:not(.is-sticky) {
  border-radius: var(--radius-sm);
}
.steps-group:has(.steps-working-fx) > .steps-header.is-sticky {
  background: var(--bg-secondary);
  background-image: linear-gradient(
    color-mix(in srgb, var(--accent-soft) 40%, transparent),
    color-mix(in srgb, var(--accent-soft) 40%, transparent)
  );
}
.steps-group:has(.steps-working-fx) .steps-toggle {
  border-left: 2px solid color-mix(in srgb, var(--text-accent) 70%, transparent);
  /* 左上/左下改成 2px：避免 2px 竖线跟着 8px 圆角拐弯成一段弧线，保证强调条是干净的一竖 */
  border-top-left-radius: 2px;
  border-bottom-left-radius: 2px;
  /* 原来 padding-left: 6px，加 2px 边框后保持 6px，内容仅右移 2px，不与 chevron 重叠、不改行高 */
  padding-left: 6px;
}
.steps-group:has(.steps-working-fx) .steps-orbit {
  border-width: 2px;
}
.steps-group:has(.steps-working-fx) .steps-stats.is-active {
  font-weight: 600;
}
.steps-group:has(.steps-working-fx) .steps-duration.is-active {
  color: var(--accent-strong);
  opacity: 1;
}
/* ── 主会话后台协调轮次：默认折叠成一行，不刷消息流 ── */
.bg-turn {
  margin: 2px 0 6px;
}
.bg-turn-header {
  display: flex;
  align-items: center;
  min-width: 0;
}
.bg-turn-tag {
  flex-shrink: 0;
  white-space: nowrap;
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--border-subtle);
  background: var(--bg-secondary);
  color: var(--text-faint);
  font-size: var(--text-3xs);
  letter-spacing: 0.02em;
}
.bg-turn.is-alert .bg-turn-tag {
  border-color: color-mix(in srgb, var(--text-warning) 45%, transparent);
  color: var(--text-warning);
}
.bg-turn.is-alert .steps-summary {
  color: var(--text-warning);
}
.bg-turn.is-alert .steps-stats {
  color: var(--text-warning);
}
.bg-turn-detail {
  margin: 0 0 6px;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  background: var(--bg-secondary);
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  white-space: pre-wrap;
  word-break: break-word;
}

.steps-items {
  margin-top: 6px;
  padding-left: var(--space-3);
  border-left: 1px solid var(--border-subtle);
}
.steps-items :deep(.tool-card),
.steps-items :deep(.chat-message) {
  padding-left: 0;
  padding-right: 0;
}
/* ── 后台轮次展开态：与普通对话明显区分（灰底 + 虚线边框 + 顶部说明条） ── */
.bg-turn-items {
  margin-top: 6px;
  margin-left: 0;
  padding: 8px 10px 10px;
  border-left: none;
  border: 1px dashed color-mix(in srgb, var(--text-faint) 45%, transparent);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--bg-secondary) 70%, transparent);
}
.bg-turn-items :deep(.tool-card),
.bg-turn-items :deep(.chat-message),
.bg-turn-items :deep(.plan-card) {
  padding-left: 0;
  padding-right: 0;
  opacity: 0.82;
}
.bg-turn-items :deep(.chat-message .agent-text),
.bg-turn-items :deep(.chat-message .bubble) {
  color: var(--text-secondary);
}
.bg-turn-expanded-note {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 8px;
  padding-bottom: 6px;
  border-bottom: 1px dashed color-mix(in srgb, var(--text-faint) 35%, transparent);
  color: var(--text-faint);
  font-size: var(--text-xs);
  letter-spacing: 0.01em;
}
.bg-turn.is-alert .bg-turn-items {
  border-color: color-mix(in srgb, var(--text-warning) 45%, transparent);
  background: color-mix(in srgb, var(--text-warning) 7%, var(--bg-secondary));
}
.bg-turn.is-alert .bg-turn-expanded-note {
  color: var(--text-warning);
  border-bottom-color: color-mix(in srgb, var(--text-warning) 30%, transparent);
}
.step-gap {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2px var(--space-1);
  margin: 1px 0;
  font-size: var(--text-xs);
  color: var(--text-faint);
  opacity: 0.72;
}
.step-gap.is-live {
  color: var(--text-secondary);
  opacity: 0.92;
}
.step-gap-line {
  width: 10px;
  border-top: 1px dashed var(--border-strong);
  flex-shrink: 0;
}
.step-gap-icon {
  flex-shrink: 0;
  opacity: 0.85;
}
.step-gap.is-live .step-gap-icon {
  color: var(--text-accent);
}
.step-gap-label {
  white-space: nowrap;
}
.step-gap-duration {
  font-family: var(--font-mono);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.step-gap.is-live .step-gap-duration {
  color: var(--text-accent);
}

.chat-jump {
  position: absolute;
  left: 50%;
  bottom: var(--space-3);
  transform: translateX(-50%);
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 6px 12px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-pill);
  background: color-mix(in srgb, var(--bg-elevated) 88%, transparent);
  backdrop-filter: blur(8px);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  box-shadow: var(--shadow-2);
  z-index: 10;
}
.chat-jump:hover { color: var(--text-primary); background: var(--bg-hover); }

.chat-permission {
  flex-shrink: 0;
  padding-top: var(--space-1);
}

/* ── empty conversation ── */
.chat-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 64px var(--space-4) var(--space-2);
  text-align: center;
}
.chat-empty-icon { color: var(--text-faint); opacity: 0.7; }
.chat-empty-title {
  margin-top: var(--space-3);
  font-size: var(--text-lg);
  font-weight: 600;
  color: var(--text-primary);
}
.chat-empty-hint {
  margin-top: var(--space-1);
  font-size: var(--text-sm);
  color: var(--text-faint);
}

.chat-commands {
  margin-top: var(--space-5);
  width: 100%;
  max-width: 560px;
  text-align: left;
}
.chat-commands-label {
  margin-bottom: var(--space-2);
  font-size: var(--text-xs);
  color: var(--text-faint);
  text-transform: uppercase;
  letter-spacing: 0.06em;
}
.chat-command-chips {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.chat-command-chip {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  width: 100%;
  padding: 10px var(--space-3);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-secondary);
  text-align: left;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease, box-shadow var(--transition-fast) ease;
}
.chat-command-chip:hover { border-color: var(--border-color); background: var(--bg-elevated); box-shadow: var(--shadow-1); }
.chat-command-name {
  flex-shrink: 0;
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  color: var(--accent-strong);
}
.chat-command-desc {
  flex: 1;
  min-width: 0;
  font-size: var(--text-xs);
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ── missing session (uses EmptyPaneHint) ── */
.chat-missing-subhint {
  font-size: var(--text-xs);
  color: var(--text-faint);
}
.chat-missing-error {
  font-size: var(--text-xs);
  color: var(--text-danger);
  margin-bottom: var(--space-2);
}

.chat-agent-select-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
}

.chat-agent-select {
  appearance: none;
  padding-right: 28px !important;
}

.chat-agent-chevron {
  position: absolute;
  right: 10px;
  pointer-events: none;
  color: var(--text-faint);
}

.chat-missing-quick {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: var(--text-xs);
  color: var(--text-faint);
}

.chat-missing-quick-label {
  color: var(--text-faint);
}

.chat-missing-quick-link {
  padding: 2px 6px;
  border-radius: var(--radius-xs);
  font-size: var(--text-xs);
  color: var(--text-secondary);
  transition: color var(--transition-fast) ease, background var(--transition-fast) ease;
}

.chat-missing-quick-link:hover {
  color: var(--text-primary);
  background: var(--bg-hover);
}

.chat-missing-quick-sep {
  color: var(--border-strong);
  user-select: none;
}

.spin { animation: spin 1.1s linear infinite; }
@keyframes spin {
  to { transform: rotate(360deg); }
}
</style>
