<template>
  <div class="session-list" :class="{ 'session-list--compact': compact }">
    <!-- 过滤范围：全部 / 当前项目（Mirai 会话在 Mirai 页侧栏与列表搜索里） -->
    <div class="sl-scope-row">
      <button
        v-for="scope in scopeOptions"
        :key="scope.mode"
        type="button"
        class="sl-chip"
        :class="{ active: scopeMode === scope.mode }"
        @click="setScope(scope.mode)"
      >
        {{ scope.label }}
      </button>
      <button v-if="closable" type="button" class="sl-close" :title="t('acp.close', '关闭')" @click="emit('close')">✕</button>
    </div>

    <div class="sl-search">
      <Icon name="search" :size="12" class="sl-search-icon" />
      <input
        v-model="query"
        class="sl-search-input"
        :placeholder="t('acp.searchHistory', 'Search chat history…')"
        @input="onSearchInput"
      />
    </div>

    <!-- 搜索结果 -->
    <div v-if="query.trim()" class="sl-rows">
      <div v-if="searchResults.length === 0" class="sl-hint">{{ t('acp.searchEmpty', 'No matching chats') }}</div>
      <button
        v-for="hit in searchResults"
        :key="hit.sessionId"
        type="button"
        class="sl-row sl-row--hit"
        @click="pickSearchHit(hit, $event)"
      >
        <span class="sl-row-main">
          <span class="sl-title">{{ hit.title || hit.agentName }}</span>
          <span class="sl-snippet">{{ hit.snippet }}</span>
        </span>
        <span class="sl-time">{{ relativeTime(hit.updatedAt) }}</span>
      </button>
    </div>

    <!-- 分组列表 -->
    <div v-else class="sl-rows">
      <div v-if="groups.length === 0" class="sl-hint">{{ t('acp.historyEmpty', 'No sessions in this scope') }}</div>
      <div v-for="(group, index) in groups" :key="group.agentId" class="sl-group">
        <button type="button" class="sl-group-head" @click="toggleGroup(group.agentId, index)">
          <Icon :name="isGroupOpen(group.agentId, index) ? 'chevron-down' : 'chevron-right'" :size="11" />
          <span class="sl-group-name" :title="group.name">{{ group.name }}</span>
          <span class="sl-group-count">{{ group.entries.length }}</span>
        </button>
        <template v-if="isGroupOpen(group.agentId, index)">
          <div
            v-for="entry in group.entries"
            :key="entry.sessionId"
            class="sl-row"
            :class="{ 'sl-row--current': entry.sessionId === currentSessionId, 'sl-row--archived': entry.archived }"
            :title="`${titleOf(entry)}${entry.cwd ? ' — ' + entry.cwd : ''}`"
            role="button"
            tabindex="0"
            @click="emit('pick', entry, $event)"
            @keydown.enter.prevent="emit('pick', entry)"
          >
            <span class="sl-row-main">
              <span class="sl-title">{{ titleOf(entry) }}</span>
              <span v-if="basename(entry.cwd)" class="sl-cwd">{{ basename(entry.cwd) }}</span>
            </span>
            <span class="sl-time">{{ relativeTime(entry.lastActiveAt) }}</span>
            <span class="sl-row-actions">
              <button
                type="button"
                class="sl-icon-btn"
                :title="entry.archived ? t('acp.sessionPopover.unarchive', '取消归档') : t('acp.sessionPopover.archive', '归档')"
                :aria-label="entry.archived ? t('acp.sessionPopover.unarchive', '取消归档') : t('acp.sessionPopover.archive', '归档')"
                @click.stop="toggleArchive(entry)"
              >
                <Icon :name="entry.archived ? 'rotate' : 'bookmark'" :size="11" />
              </button>
              <button
                type="button"
                class="sl-icon-btn sl-icon-btn--danger"
                :title="t('acp.sessionsSection.forget')"
                :aria-label="t('acp.sessionsSection.forget')"
                @click.stop="forget(entry)"
              >
                <Icon name="trash" :size="11" />
              </button>
            </span>
          </div>
        </template>
      </div>
    </div>

    <div v-if="actionError" class="sl-error" :title="actionError">{{ actionError }}</div>
  </div>
</template>

<script setup lang="ts">
/**
 * 会话列表（范围芯片 + 搜索 + 按 Agent 分组 + 点选/归档/遗忘）。
 *
 * 从右栏 `AcpAgentsPanel.vue` 的历史区抽出来，现在被三处复用：
 * 1. 工作区 Agent 会话页左侧会话侧栏（AcpChatTab，顶栏工具栏「会话 (N)」开合）；
 * 2. 工作区会话侧栏（useWorkspaceSessionSidebar；左栏「历史会话（N）」入口已于本版删除）；
 * 3. 老的右栏 AcpAgentsPanel（已不再注册，仅保留复用）。
 *
 * 组件只负责「展示 + 交互」，点选后做什么由调用方决定（emit('pick', entry, ev)）——
 * 因为调用点语义不同（就地恢复 / 切到已有 tab / 新开 tab）；`ev` 是原生点击事件，供调用方识别
 * ⌘/Ctrl/Alt + 点击（强制新开标签的逃生舱），不需要时可以只接第一个参数。
 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import Icon from '../ui/Icon.vue'
import { useAcpStore } from '../../stores/acp'
import { useProjectStore } from '../../stores/projects'
import type { AcpHistoryEntry } from '@shared/acp'

type ScopeMode = 'all' | 'project'

const props = withDefaults(defineProps<{
  /** 目标项目目录（scope='project' 时的过滤基准；缺省跟随当前激活项目） */
  projectPath?: string
  /** 初始过滤范围（缺省：有 projectPath 时用 project，否则 all） */
  scopeDefault?: ScopeMode
  /** 当前正在看的会话 id（列表里高亮） */
  currentSessionId?: string
  /** 紧凑排版（浮层里用） */
  compact?: boolean
  /** 是否显示右上角关闭按钮（内嵌面板里可以关掉） */
  closable?: boolean
}>(), { compact: false, closable: true })

const emit = defineEmits<{
  (e: 'pick', entry: AcpHistoryEntry, ev?: MouseEvent): void
  (e: 'close'): void
}>()

const { t, locale } = useI18n()
const acpStore = useAcpStore()
const projectStore = useProjectStore()

const scopeMode = ref<ScopeMode>(props.scopeDefault ?? (props.projectPath ? 'project' : 'all'))
const query = ref('')
const searchResults = ref<Array<{
  sessionId: string
  agentId: string
  agentName: string
  title?: string
  updatedAt: number
  snippet: string
}>>([])
const openGroups = ref<Record<string, boolean>>({})
const actionError = ref('')
let searchTimer: ReturnType<typeof setTimeout> | null = null

const effectiveProjectPath = computed(
  () => props.projectPath || projectStore.activeProject?.path || ''
)

const scopeOptions = computed<Array<{ mode: ScopeMode; label: string }>>(() => [
  { mode: 'all', label: t('acp.historyFilter.all', '全部') },
  { mode: 'project', label: t('acp.historyFilter.project', '当前项目') }
])

function setScope(mode: ScopeMode): void {
  scopeMode.value = mode
}

/** 供父组件（工作区会话侧栏）在左栏入口重新置开时强制对齐范围 */
defineExpose({ setScope })

const entries = computed<AcpHistoryEntry[]>(() =>
  acpStore.historyForScope(scopeMode.value, effectiveProjectPath.value || null)
)

interface Group {
  agentId: string
  name: string
  entries: AcpHistoryEntry[]
}

const groups = computed<Group[]>(() => {
  const map = new Map<string, AcpHistoryEntry[]>()
  for (const entry of entries.value) {
    const list = map.get(entry.agentId)
    if (list) list.push(entry)
    else map.set(entry.agentId, [entry])
  }
  const out: Group[] = []
  for (const [agentId, list] of map) {
    list.sort((a, b) => b.lastActiveAt - a.lastActiveAt)
    out.push({ agentId, name: acpStore.configuredAgent(agentId)?.name ?? agentId, entries: list })
  }
  out.sort((a, b) => (b.entries[0]?.lastActiveAt ?? 0) - (a.entries[0]?.lastActiveAt ?? 0))
  return out
})

function isGroupOpen(agentId: string, index: number): boolean {
  return openGroups.value[agentId] ?? index === 0
}

function toggleGroup(agentId: string, index: number): void {
  openGroups.value[agentId] = !isGroupOpen(agentId, index)
}

function basename(path: string | undefined): string {
  if (!path) return ''
  const parts = path.split(/[\\/]/).filter((part) => part.length > 0)
  return parts.length > 0 ? parts[parts.length - 1] : path
}

function titleOf(entry: AcpHistoryEntry): string {
  const raw = entry.title || entry.firstPrompt || t('acp.sessionsSection.unnamed')
  return raw.length > 120 ? `${raw.slice(0, 120)}…` : raw
}

function relativeTime(timestamp: number | undefined): string {
  if (!timestamp) return ''
  const diff = timestamp - Date.now()
  const abs = Math.abs(diff)
  const format = new Intl.RelativeTimeFormat(locale.value, { numeric: 'auto' })
  if (abs < 60_000) return format.format(Math.round(diff / 1000), 'second')
  if (abs < 3_600_000) return format.format(Math.round(diff / 60_000), 'minute')
  if (abs < 86_400_000) return format.format(Math.round(diff / 3_600_000), 'hour')
  return format.format(Math.round(diff / 86_400_000), 'day')
}

function onSearchInput(): void {
  if (searchTimer) clearTimeout(searchTimer)
  const q = query.value.trim()
  if (!q) {
    searchResults.value = []
    return
  }
  searchTimer = setTimeout(async () => {
    try {
      searchResults.value = await acpStore.searchChats(q)
    } catch {
      searchResults.value = []
    }
  }, 200)
}

/** 搜索命中：先按本地快照找历史条目，找不到就用命中信息拼一个最小条目 */
function pickSearchHit(
  hit: {
    sessionId: string
    agentId: string
    agentName: string
    title?: string
    updatedAt: number
  },
  ev?: MouseEvent
): void {
  const known = acpStore.history.find((h) => h.sessionId === hit.sessionId)
  if (known) {
    emit('pick', known, ev)
    return
  }
  emit(
    'pick',
    {
      sessionId: hit.sessionId,
      agentId: hit.agentId,
      cwd: '',
      title: hit.title,
      createdAt: hit.updatedAt,
      lastActiveAt: hit.updatedAt
    } as AcpHistoryEntry,
    ev
  )
}

async function toggleArchive(entry: AcpHistoryEntry): Promise<void> {
  actionError.value = ''
  try {
    await acpStore.archiveSession(entry.agentId, entry.sessionId, !entry.archived)
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : String(e)
  }
}

async function forget(entry: AcpHistoryEntry): Promise<void> {
  actionError.value = ''
  try {
    await acpStore.forgetSession(entry.agentId, entry.sessionId)
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : String(e)
  }
}

watch(
  () => props.scopeDefault,
  (next) => {
    if (next) scopeMode.value = next
  }
)
</script>

<style scoped>
.session-list {
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: var(--bg-elevated, var(--bg-secondary));
  color: var(--text-primary);
  font-size: 12px;
}

.sl-scope-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px 6px;
}

.sl-chip {
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--border-subtle);
  background: transparent;
  color: var(--text-secondary);
  font-size: 11px;
  cursor: pointer;
}

.sl-chip.active {
  border-color: var(--accent);
  color: var(--accent-strong);
}

.sl-close {
  margin-left: auto;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  font-size: 12px;
  line-height: 1;
  padding: 2px 4px;
  border-radius: var(--radius-xs);
}

.sl-close:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.sl-search {
  position: relative;
  display: flex;
  align-items: center;
  padding: 0 10px 8px;
}

.sl-search-icon {
  position: absolute;
  left: 18px;
  color: var(--text-faint);
  pointer-events: none;
}

.sl-search-input {
  width: 100%;
  min-width: 0;
  padding: 5px 8px 5px 26px;
  font-size: 12px;
  border-radius: 6px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-input);
  color: var(--text-primary);
  outline: none;
}

.sl-search-input:focus {
  border-color: var(--accent);
}

.sl-rows {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 6px 8px;
}

.sl-hint {
  padding: 10px 6px;
  font-size: 11px;
  color: var(--text-faint);
}

.sl-group + .sl-group {
  margin-top: 4px;
}

.sl-group-head {
  display: flex;
  align-items: center;
  gap: 5px;
  width: 100%;
  padding: 4px 6px;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: 11px;
  cursor: pointer;
  text-align: left;
}

.sl-group-head:hover {
  background: var(--bg-hover);
}

.sl-group-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sl-group-count {
  margin-left: auto;
  color: var(--text-faint);
}

.sl-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 5px 8px;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-primary);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}

.sl-row:hover {
  background: var(--bg-hover);
}

.sl-row--current {
  background: var(--bg-active, var(--bg-hover));
  box-shadow: inset 2px 0 0 var(--accent);
}

.sl-row--archived .sl-title {
  color: var(--text-faint);
}

.sl-row-main {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.sl-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sl-cwd,
.sl-snippet {
  color: var(--text-faint);
  font-size: 11px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sl-snippet {
  flex-basis: 100%;
}

.sl-row--hit .sl-row-main {
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
}

.sl-time {
  flex-shrink: 0;
  color: var(--text-faint);
  font-size: 11px;
}

.sl-row-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.sl-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
}

.sl-icon-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.sl-icon-btn--danger:hover {
  color: var(--text-danger);
  background: var(--danger-soft);
}

.sl-error {
  padding: 4px 10px 8px;
  font-size: 11px;
  color: var(--text-danger);
}

.session-list--compact .sl-row {
  padding: 4px 8px;
}
</style>
