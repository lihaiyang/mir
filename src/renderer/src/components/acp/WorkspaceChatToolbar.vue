<template>
  <div ref="rootEl" class="ws-toolbar">
    <div class="ws-toolbar-left">
      <!-- 会话 (N)：当前项目的会话数（不含已归档），点开下拉会话浮层 -->
      <div class="ws-popover-anchor">
        <button
          type="button"
          class="mir-tool-btn"
          :class="{ 'mir-tool-btn--primary': popoverOpen }"
          :title="t('acp.workspaceToolbar.sessionsTitle', '查看当前项目的会话列表')"
          @click="togglePopover"
        >
          <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.3">
            <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
            <path d="M6 2.5v11" />
          </svg>
          <span>{{ t('acp.workspaceToolbar.sessions', '会话') }} ({{ sessionCount }})</span>
        </button>

        <div v-if="popoverOpen" class="ws-popover">
          <AcpSessionList
            :project-path="projectPath"
            :scope-default="projectPath ? 'project' : 'all'"
            :current-session-id="currentSessionId"
            compact
            @pick="onPick"
            @close="closePopover"
          />
        </div>
      </div>

      <!-- ＋ 新会话（对应 Mirai 顶栏的「+ 支线会话」） -->
      <button
        type="button"
        class="mir-tool-btn"
        :disabled="creating"
        :title="t('acp.workspaceToolbar.newSessionTitle', '在当前项目里新建一个 Agent 会话')"
        @click="emit('new-session')"
      >
        ＋ {{ t('acp.workspaceToolbar.newSession', '新会话') }}
      </button>

      <!-- 打开目录 · <项目名>（虚拟项目 mir-workspace 不是真实目录，隐藏） -->
      <button
        v-if="showOpenDir"
        type="button"
        class="mir-tool-btn"
        :title="t('acp.workspaceToolbar.openDirTitle', '在系统文件管理器中打开：') + projectPath"
        @click="openDir"
      >
        <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.3">
          <path d="M1.8 3.5h4.3l1.3 1.5h6.8v7.5H1.8z" stroke-linejoin="round" />
        </svg>
        <span>{{ t('acp.workspaceToolbar.openDir', '打开目录') }} · {{ projectName }}</span>
      </button>

      <!-- 记忆 (N)：当前项目的项目记忆（~/.mir/project-memory/<slug>-<hash8>.md）
           虚拟项目（mir-workspace，path 是 home）不是真实目录 → 不启用项目记忆，按钮隐藏 -->
      <button
        v-if="showProjectMemory"
        type="button"
        class="mir-tool-btn"
        :class="{ 'mir-tool-btn--primary': memoryOpen }"
        :title="t('acp.projectMemory.buttonTitle', '查看与编辑当前项目的项目记忆')"
        @click="openMemoryModal"
      >
        <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.3">
          <path d="M4 2.5h8a1 1 0 0 1 1 1v10l-5-2.8L3 13.5v-10a1 1 0 0 1 1-1z" stroke-linejoin="round" />
        </svg>
        <span>{{ t('acp.workspaceToolbar.memory', '记忆') }} ({{ memoryCount }})</span>
      </button>

      <!-- 预览：复用 Mirai 的就地预览幕布（mirPreviewStore） -->
      <button
        type="button"
        class="mir-tool-btn"
        :class="{ 'mir-tool-btn--primary': mirPreviewStore.open }"
        :title="mirPreviewStore.open
          ? t('mirPreview.close', '收起预览 (Esc)')
          : t('mirPreview.reopen', '展开就地预览')"
        @click="toggleMirPreview"
      >
        <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.3">
          <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
          <path d="M2 7.5h12" />
        </svg>
        <span>{{ t('mirPreview.toolbarBtn', '预览') }}<template v-if="mirPreviewStore.items.length > 0"> ({{ mirPreviewStore.items.length }})</template></span>
      </button>
    </div>

    <div class="ws-toolbar-right">
      <span class="ws-agent" :title="agentName">
        <span class="ws-agent-dot" :class="{ 'is-busy': busy }" />
        <span class="ws-agent-name">{{ agentName }}</span>
      </span>
      <span class="ws-status">{{ statusLabel }}</span>
    </div>

    <!-- 项目记忆编辑弹窗（与 Mirai 全局记忆共用 MemoryEditorModal） -->
    <MemoryEditorModal
      :open="memoryOpen"
      :title="t('acp.projectMemory.projectTitle', '项目记忆')"
      :path="memoryPath"
      :draft="memoryDraft"
      :saving="memorySaving"
      :status-message="memoryStatusMsg"
      :header="PROJECT_MEMORY_DOC_HEADER"
      :placeholder="projectMemoryPlaceholder"
      :hint="t('acp.projectMemory.projectHint', '项目记忆只在本项目的会话里自动注入（~/.mir/project-memory/），不会写进项目仓库。')"
      @update:draft="memoryDraft = $event"
      @save="saveMemory"
      @open-file="openMemoryFile"
      @close="memoryOpen = false"
    />
  </div>
</template>

<script setup lang="ts">
/**
 * 工作区 Agent 会话页（acp-chat tab）顶栏工具栏。
 *
 * 把 Mirai 主页顶栏那一行工具栏按「工作区语境」搬过来：
 * 会话 (N) / ＋ 新会话 / 打开目录 · <项目名> / 记忆 (N)（项目记忆） / 预览 + 右端 Agent 状态。
 * 按钮样式复用 assets/main.css 的 `.mir-tool-btn`（与 RemotePanel 同一份）。
 *
 * 注意：本组件只负责「展示 + 本地浮层/弹窗」，点选会话后要做什么由父组件（AcpChatTab）决定，
 * 因为三个分支（切已有 tab / 就地恢复 / 新开 tab）都要动 tabStore。
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import AcpSessionList from './AcpSessionList.vue'
import MemoryEditorModal from '../center/MemoryEditorModal.vue'
import { useAcpStore } from '../../stores/acp'
import { useMirPreviewStore } from '../../stores/mirPreview'
import { useProjectStore } from '../../stores/projects'
import { shouldShowProjectMemory } from '../../utils/sessionPick'
import { PROJECT_MEMORY_DOC_HEADER } from '@shared/projectMemory'
import type { AcpHistoryEntry } from '@shared/acp'

const props = defineProps<{
  projectId: string
  /** 项目目录（虚拟项目为空串） */
  projectPath?: string
  agentName: string
  busy: boolean
  /** 会话状态：active / loading / closed / interrupted */
  status?: string
  currentSessionId?: string
  creating?: boolean
}>()

const emit = defineEmits<{
  (e: 'new-session'): void
  (e: 'pick-session', entry: AcpHistoryEntry): void
}>()

const { t } = useI18n()
const acpStore = useAcpStore()
const mirPreviewStore = useMirPreviewStore()
const projectStore = useProjectStore()

const rootEl = ref<HTMLElement | null>(null)
const popoverOpen = ref(false)

const project = computed(() => projectStore.projects.find((p) => p.id === props.projectId) ?? null)
const isVirtualProject = computed(() => Boolean(project.value?.virtual))
const projectPath = computed(() => props.projectPath || project.value?.path || '')
const projectName = computed(() => {
  if (isVirtualProject.value) return t('leftPane.mirWorkspace', 'Mirai 工作区')
  return project.value?.name || projectPath.value
})
/**
 * 虚拟项目（mir-workspace）的 path 是用户 home 目录（见 stores/projects.ts 的 createMirWorkspaceProject），
 * 不是真实项目目录：不显示「打开目录」，也不启用项目记忆（否则会把项目记忆键到 home，
 * `<用户名>-<hash8>.md`，与「在 home 下开真实项目」互相覆盖）。
 */
const showOpenDir = computed(() => !isVirtualProject.value && Boolean(projectPath.value))
const showProjectMemory = computed(() => shouldShowProjectMemory(project.value, projectPath.value))

/** 当前项目的会话数：不含已归档（activeOnly），避免把归档会话也算进「活跃会话」 */
const sessionCount = computed(() =>
  acpStore.historyCountForProject(projectPath.value, { activeOnly: true })
)

const statusLabel = computed(() => {
  if (props.busy) return t('acp.workspaceToolbar.statusRunning', '运行中')
  switch (props.status) {
    case 'active':
      return t('acp.workspaceToolbar.statusIdle', '空闲')
    case 'loading':
      return t('acp.workspaceToolbar.statusLoading', '连接中')
    case 'interrupted':
      return t('acp.workspaceToolbar.statusInterrupted', '已中断')
    case 'closed':
      return t('acp.workspaceToolbar.statusClosed', '未连接')
    default:
      return t('acp.workspaceToolbar.statusIdle', '空闲')
  }
})

/* ------------------------------ 会话浮层 ------------------------------ */

function togglePopover(): void {
  popoverOpen.value = !popoverOpen.value
}

function closePopover(): void {
  popoverOpen.value = false
}

function onPick(entry: AcpHistoryEntry): void {
  popoverOpen.value = false
  emit('pick-session', entry)
}

function onDocumentPointerDown(e: MouseEvent): void {
  if (!popoverOpen.value) return
  const root = rootEl.value
  if (root && e.target instanceof Node && root.contains(e.target)) return
  closePopover()
}

function onDocumentKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && popoverOpen.value) {
    e.stopPropagation()
    closePopover()
  }
}

/* ------------------------------ 其它按钮 ------------------------------ */

async function openDir(): Promise<void> {
  if (!projectPath.value) return
  await window.electronAPI.openPath(projectPath.value)
}

function toggleMirPreview(): void {
  if (mirPreviewStore.open) mirPreviewStore.close()
  else mirPreviewStore.reopen()
}

/* ------------------------------ 项目记忆 ------------------------------ */

const memoryOpen = ref(false)
const memoryCount = ref(0)
const memoryPath = ref('')
const memoryDraft = ref('')
const memorySaving = ref(false)
const memoryStatusMsg = ref('')

/** 项目记忆弹窗的占位文案（带真实换行，不能写在模板属性里的 &#10; 实体） */
const projectMemoryPlaceholder = computed(() => t('acp.projectMemory.projectPlaceholder'))

async function refreshMemoryCount(): Promise<void> {
  if (!showProjectMemory.value) {
    memoryCount.value = 0
    memoryPath.value = ''
    return
  }
  try {
    const snap = await window.electronAPI.assistantProjectMemoryGet(projectPath.value)
    memoryCount.value = snap.count
    memoryPath.value = snap.path
    if (!memoryOpen.value) memoryDraft.value = snap.content
  } catch {
    // ignore：项目记忆读不到不影响工具栏其它按钮
  }
}

async function openMemoryModal(): Promise<void> {
  if (!showProjectMemory.value) return
  memoryStatusMsg.value = ''
  try {
    const snap = await window.electronAPI.assistantProjectMemoryGet(projectPath.value)
    memoryCount.value = snap.count
    memoryPath.value = snap.path
    memoryDraft.value = snap.content || PROJECT_MEMORY_DOC_HEADER
    memoryOpen.value = true
  } catch (e) {
    memoryStatusMsg.value = e instanceof Error ? e.message : String(e)
  }
}

async function saveMemory(): Promise<void> {
  if (!showProjectMemory.value) return
  memorySaving.value = true
  memoryStatusMsg.value = ''
  try {
    const snap = await window.electronAPI.assistantProjectMemorySave(projectPath.value, memoryDraft.value)
    memoryCount.value = snap.count
    memoryDraft.value = snap.content
    memoryStatusMsg.value = t(
      'acp.projectMemory.saved',
      '已保存（共 {count} 条），本项目新会话自动注入，当前会话可通过 mir_recall(scope="project") 读取最新内容。',
      { named: { count: snap.count } }
    )
  } catch (e) {
    memoryStatusMsg.value = e instanceof Error ? e.message : String(e)
  } finally {
    memorySaving.value = false
  }
}

async function openMemoryFile(): Promise<void> {
  if (!showProjectMemory.value) return
  try {
    await window.electronAPI.assistantProjectMemoryOpenFile(projectPath.value)
  } catch (e) {
    memoryStatusMsg.value = e instanceof Error ? e.message : String(e)
  }
}

function onWindowFocus(): void {
  // 回到窗口时补拉一次（弹窗在别的 tab 里保存过 / 外部改了记忆文件）
  if (!memoryOpen.value) void refreshMemoryCount()
}

onMounted(() => {
  document.addEventListener('mousedown', onDocumentPointerDown, true)
  document.addEventListener('keydown', onDocumentKeydown, true)
  window.addEventListener('focus', onWindowFocus)
  void refreshMemoryCount()
})

onUnmounted(() => {
  document.removeEventListener('mousedown', onDocumentPointerDown, true)
  document.removeEventListener('keydown', onDocumentKeydown, true)
  window.removeEventListener('focus', onWindowFocus)
})

// 项目切换（同一工具栏实例复用在不同项目）时重新拉项目记忆计数
watch(projectPath, () => {
  popoverOpen.value = false
  memoryOpen.value = false
  memoryStatusMsg.value = ''
  void refreshMemoryCount()
})

// 一轮对话结束（prompt-end → busy 由 true 转 false）时刷新计数：
// 模型本轮可能调了 mir_remember(scope="project")，计数不能等下次开窗才变。
watch(
  () => props.busy,
  (now, before) => {
    if (before && !now) void refreshMemoryCount()
  }
)
</script>

<style scoped>
.ws-toolbar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-secondary);
}

.ws-toolbar-left,
.ws-toolbar-right {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.ws-popover-anchor {
  position: relative;
}

.ws-popover {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  width: 340px;
  max-height: 60vh;
  display: flex;
  flex-direction: column;
  z-index: 60;
  border: 1px solid var(--border-color);
  border-radius: 10px;
  box-shadow: var(--shadow-3);
  overflow: hidden;
  background: var(--bg-elevated, var(--bg-secondary));
}

.ws-agent {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: var(--text-xs);
  color: var(--text-secondary);
  min-width: 0;
}

.ws-agent-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--status-color, var(--text-faint));
  flex-shrink: 0;
}

.ws-agent-dot.is-busy {
  background: var(--accent);
}

.ws-agent-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ws-status {
  font-size: var(--text-xs);
  color: var(--text-faint);
  flex-shrink: 0;
}
</style>
