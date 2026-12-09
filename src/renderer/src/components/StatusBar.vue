<template>
  <div v-if="gitBranch || hasEditor || qqOnline || monitorVisible" class="status-bar">
    <div class="status-left">
      <span v-if="gitBranch" ref="branchEl" class="status-item git-branch clickable" @click="openBranchPicker">
        <Icon name="git-branch" :size="12" /> {{ gitBranch }}
      </span>
      <span v-if="gitAhead > 0" class="status-badge ahead">↑{{ gitAhead }}</span>
      <span v-if="gitBehind > 0" class="status-badge behind">↓{{ gitBehind }}</span>
      <span v-if="qqOnline" class="status-item qq-online" :title="qqTitle">
        <span class="qq-dot" /> QQ · {{ qqAgent }}
      </span>
    </div>
    <div class="status-right">
      <template v-if="hasEditor">
        <span class="status-item" :title="$t('status.lineColumn') + ' — click to go to line'" @click="goToLine">
          Ln {{ cursorLine }}, Col {{ cursorColumn }}
        </span>
        <span ref="languageEl" class="status-item clickable" :title="$t('status.language')" @click="openLanguagePicker">{{ language || 'Plain Text' }}</span>
        <span ref="encodingEl" class="status-item clickable" :title="$t('status.encoding')" @click="openEncodingPicker">{{ encoding }}</span>
        <span ref="lineEndingEl" class="status-item clickable" :title="$t('status.lineEnding')" @click="toggleLineEnding">{{ lineEnding }}</span>
      </template>
      <button
        v-if="monitorVisible"
        ref="monitorBtnEl"
        type="button"
        class="status-item clickable agent-monitor-trigger"
        :class="{
          'is-retrying': retryingCount > 0,
          'is-error': errorCount > 0,
          'is-running': runningCount > 0 && retryingCount === 0 && errorCount === 0
        }"
        :title="$t('status.agentMonitor.tooltip')"
        @click.stop="toggleMonitorPopover"
      >
        <span class="agent-monitor-dot" />
        <span class="agent-monitor-label">{{ monitorSummaryText }}</span>
      </button>
    </div>
  </div>

  <Teleport to="body">
    <div v-if="monitorOpen" class="agent-monitor-overlay" @mousedown.self="monitorOpen = false">
      <div class="agent-monitor-popover" :style="monitorPopoverStyle">
        <div class="amp-head">
          <span class="amp-title">{{ $t('status.agentMonitor.title') }}</span>
          <span class="amp-count">{{ displayedMonitorEntries.length }}</span>
          <button
            type="button"
            class="amp-close"
            :title="$t('common.close')"
            @click="monitorOpen = false"
          >
            <Icon name="x" :size="12" />
          </button>
        </div>

        <div v-if="displayedMonitorEntries.length === 0" class="amp-empty">
          {{ $t('status.agentMonitor.empty') }}
        </div>

        <div v-else class="amp-list">
          <div
            v-for="entry in displayedMonitorEntries"
            :key="entry.sessionId"
            class="amp-row"
            :class="`is-${entry.runState}`"
          >
            <div class="amp-row-top">
              <span class="amp-dot" :class="`dot-${entry.runState}`" />
              <span class="amp-name" :title="entry.title || entry.agentName">
                {{ entry.title || entry.agentName }}
              </span>
              <span v-if="entry.role" class="amp-role">{{ roleLabel(entry.role) }}</span>
              <span class="amp-state">{{ stateLabel(entry) }}</span>
            </div>

            <div class="amp-row-meta">
              <span class="amp-cwd" :title="entry.cwd">{{ shortCwd(entry.cwd) }}</span>
              <span v-if="entry.currentTool" class="amp-tool" :title="entry.currentTool">
                {{ entry.currentTool }}
              </span>
            </div>

            <div v-if="entry.retryInfo" class="amp-detail amp-detail--warn" :title="entry.retryInfo.lastError">
              {{ $t('status.agentMonitor.retryDetail', {
                attempt: entry.retryInfo.attempt,
                max: entry.retryInfo.maxAttempts,
                countdown: formatCountdown(entry.retryInfo.nextRetryAt)
              }) }} · {{ entry.retryInfo.lastError }}
            </div>
            <div v-else-if="entry.error" class="amp-detail amp-detail--error" :title="entry.error">
              {{ entry.error }}
            </div>

            <div class="amp-actions">
              <button
                v-if="entry.runState === 'retrying' || entry.runState === 'error'"
                type="button"
                class="amp-btn amp-btn--primary"
                @click="retryNow(entry.sessionId)"
              >
                {{ $t('status.agentMonitor.retryNow') }}
              </button>
              <button
                v-if="entry.runState === 'running' || entry.runState === 'retrying' || entry.runState === 'waiting_permission'"
                type="button"
                class="amp-btn amp-btn--danger"
                @click="cancelSession(entry.sessionId)"
              >
                {{ $t('status.agentMonitor.cancel') }}
              </button>
              <button
                type="button"
                class="amp-btn"
                @click="jumpToSession(entry)"
              >
                {{ $t('status.agentMonitor.inspect') }}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </Teleport>

  <StatusBarPicker
    v-if="showPicker && pickerTarget"
    :target="pickerTarget"
    :items="pickerItems"
    :current-value="pickerCurrentValue"
    :placeholder="pickerPlaceholder"
    filterable
    @select="onPickerSelect"
    @close="closePicker"
  >
    <template v-if="pickerMode === 'branch'" #footer>
      <div class="branch-footer">
        <input
          v-model="newBranchName"
          class="branch-input"
          :placeholder="$t('status.newBranchName')"
          @keydown.enter.prevent="createBranchFromPicker"
        />
        <button class="btn-primary branch-create-btn" @click="createBranchFromPicker">
          {{ $t('status.createAndSwitch') }}
        </button>
      </div>
    </template>
  </StatusBarPicker>

  <BranchSwitchConfirm
    v-if="showBranchConfirm"
    :branch="pendingBranch"
    @choice="onBranchConfirmChoice"
  />
</template>

<script setup lang="ts">
import { computed, nextTick, ref, onMounted, onUnmounted, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import * as monaco from 'monaco-editor'
import type { AgentMonitorEntry } from '@shared/acp'
import { useProjectStore } from '../stores/projects'
import { useTabStore } from '../stores/tabs'
import { useAcpStore } from '../stores/acp'
import { useRemoteStore } from '../stores/remote'
import { useBrowserStore } from '../stores/browser'
import { useWebPageStore } from '../stores/webPages'
import { setActiveGlobalViewId } from '../plugins/registries'
import StatusBarPicker from './StatusBarPicker.vue'
import BranchSwitchConfirm from './BranchSwitchConfirm.vue'
import Icon from './ui/Icon.vue'
import type { PickerItem } from './StatusBarPicker.vue'
// GitStatus is an ambient global declared in src/renderer/env.d.ts — the
// renderer must not import main-process source (separate TS project).

const { t } = useI18n()
const projectStore = useProjectStore()
const tabStore = useTabStore()
const acpStore = useAcpStore()
const remoteStore = useRemoteStore()
const browserStore = useBrowserStore()
const webPageStore = useWebPageStore()

const hasEditor = ref(false)
const language = ref('')
const encoding = ref('UTF-8')
const lineEnding = ref('LF')
const cursorLine = ref(1)
const cursorColumn = ref(1)
const gitBranch = ref<string | null>(null)
const gitAhead = ref(0)
const gitBehind = ref(0)
const qqOnline = ref(false)
const qqAgent = ref('mir-harness')
const qqTitle = ref('QQ 机器人已连接')
let disposeRemoteEvent: (() => void) | null = null

const monitorBtnEl = ref<HTMLElement | null>(null)
const monitorOpen = ref(false)
const monitorPopoverStyle = ref<Record<string, string>>({ right: '12px', bottom: '32px' })
const monitorNow = ref(Date.now())
let monitorTickTimer: number | null = null

const monitorEntries = computed<AgentMonitorEntry[]>(() => acpStore.monitorEntries)
const runningCount = computed(
  () => monitorEntries.value.filter((e) => e.runState === 'running' || e.runState === 'waiting_permission').length
)
const retryingCount = computed(
  () => monitorEntries.value.filter((e) => e.runState === 'retrying').length
)
const errorCount = computed(
  () => monitorEntries.value.filter((e) => e.runState === 'error').length
)
const monitorVisible = computed(() => monitorEntries.value.length > 0)

const displayedMonitorEntries = computed(() => {
  const rank: Record<AgentMonitorEntry['runState'], number> = {
    error: 0,
    retrying: 1,
    waiting_permission: 2,
    running: 3,
    idle: 4
  }
  return [...monitorEntries.value].sort((a, b) => {
    const diff = rank[a.runState] - rank[b.runState]
    if (diff !== 0) return diff
    return b.lastActivityAt - a.lastActivityAt
  })
})

const monitorSummaryText = computed(() => {
  const parts: string[] = []
  if (runningCount.value > 0) parts.push(t('status.agentMonitor.badgeRunning', { count: runningCount.value }))
  if (retryingCount.value > 0) parts.push(t('status.agentMonitor.badgeRetrying', { count: retryingCount.value }))
  if (errorCount.value > 0) parts.push(t('status.agentMonitor.badgeError', { count: errorCount.value }))
  if (parts.length === 0) {
    return t('status.agentMonitor.badgeIdle', { count: monitorEntries.value.length })
  }
  return `Agents: ${parts.join(' · ')}`
})

function shortCwd(cwd: string): string {
  const parts = cwd.split(/[/\\]/).filter(Boolean)
  return parts[parts.length - 1] || cwd
}

function roleLabel(role: NonNullable<AgentMonitorEntry['role']>): string {
  if (role === 'assistant-main') return t('status.agentMonitor.roleMain')
  if (role === 'assistant-branch') return t('status.agentMonitor.roleBranch')
  return t('status.agentMonitor.roleWorker')
}

function formatCountdown(nextRetryAt: number): string {
  const sec = Math.max(0, Math.ceil((nextRetryAt - monitorNow.value) / 1000))
  if (sec >= 60) {
    const min = Math.floor(sec / 60)
    const rem = sec % 60
    return rem ? `${min}m${rem}s` : `${min}m`
  }
  return `${sec}s`
}

function stateLabel(entry: AgentMonitorEntry): string {
  if (entry.runState === 'retrying') {
    const countdown = entry.retryInfo ? formatCountdown(entry.retryInfo.nextRetryAt) : ''
    return countdown
      ? t('status.agentMonitor.stateRetryingCountdown', { countdown })
      : t('status.agentMonitor.stateRetrying')
  }
  if (entry.runState === 'waiting_permission') return t('status.agentMonitor.statePermission')
  if (entry.runState === 'running') return t('status.agentMonitor.stateRunning')
  if (entry.runState === 'error') return t('status.agentMonitor.stateError')
  return t('status.agentMonitor.stateIdle')
}

function updateMonitorPopoverPosition(): void {
  const rect = monitorBtnEl.value?.getBoundingClientRect()
  if (!rect) {
    monitorPopoverStyle.value = { right: '12px', bottom: '32px' }
    return
  }
  const right = Math.max(8, window.innerWidth - rect.right)
  const bottom = Math.max(28, window.innerHeight - rect.top + 6)
  monitorPopoverStyle.value = {
    right: `${right}px`,
    bottom: `${bottom}px`
  }
}

function toggleMonitorPopover(): void {
  monitorOpen.value = !monitorOpen.value
  if (monitorOpen.value) {
    monitorNow.value = Date.now()
    void acpStore.refreshAgentMonitor().catch(() => undefined)
    void nextTick(updateMonitorPopoverPosition)
  }
}

async function retryNow(sessionId: string): Promise<void> {
  try {
    await acpStore.retryAgentNow(sessionId)
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    window.dispatchEvent(new CustomEvent('mir-notification', { detail: { type: 'error', text: msg } }))
  }
}

async function cancelSession(sessionId: string): Promise<void> {
  await acpStore.cancelPrompt(sessionId).catch(() => undefined)
}

async function jumpToSession(entry: AgentMonitorEntry): Promise<void> {
  monitorOpen.value = false
  const isAssistant =
    entry.role === 'assistant-main' ||
    (entry.role === 'assistant-branch' && /\/\.mir\/(assistant-workspace|workspaces\/mir-[^/]+)\/?$/.test(entry.cwd.replace(/\\/g, '/')))
  if (isAssistant) {
    setActiveGlobalViewId(null)
    browserStore.deactivate()
    webPageStore.selectWebPage(null)
    await projectStore.setActiveProject(null)
    remoteStore.activate()
    await remoteStore.switchSession(entry.sessionId).catch(() => undefined)
    return
  }

  remoteStore.deactivate()
  setActiveGlobalViewId(null)
  browserStore.deactivate()
  webPageStore.selectWebPage(null)
  const matchedProject =
    projectStore.projects.find((p) => entry.cwd && (entry.cwd === p.path || entry.cwd.startsWith(`${p.path}/`))) ??
    projectStore.activeProject ??
    projectStore.projects[0]
  if (matchedProject) {
    await projectStore.setActiveProject(matchedProject.id)
  }
  await acpStore.openChatTab(entry.sessionId)
}

watch(
  () => monitorOpen.value && retryingCount.value > 0,
  (active) => {
    if (active && monitorTickTimer === null) {
      monitorNow.value = Date.now()
      monitorTickTimer = window.setInterval(() => {
        monitorNow.value = Date.now()
      }, 1000)
    } else if (!active && monitorTickTimer !== null) {
      window.clearInterval(monitorTickTimer)
      monitorTickTimer = null
    }
  },
  { immediate: true }
)

const languageEl = ref<HTMLElement | null>(null)
const encodingEl = ref<HTMLElement | null>(null)
const lineEndingEl = ref<HTMLElement | null>(null)
const branchEl = ref<HTMLElement | null>(null)

const pickerTarget = ref<HTMLElement | null>(null)
const pickerItems = ref<PickerItem[]>([])
const pickerCurrentValue = ref('')
const pickerPlaceholder = ref('')
const pickerMode = ref<'language' | 'encoding' | 'branch'>('language')
const showPicker = ref(false)
const showBranchConfirm = ref(false)
const pendingBranch = ref('')
const newBranchName = ref('')

function activeEditorTabId(): string | null {
  const pid = projectStore.activeProjectId
  return pid ? tabStore.getActiveTabId(pid) : null
}

function goToLine() {
  window.dispatchEvent(new CustomEvent('statusbar-goto-line', { detail: { tabId: activeEditorTabId() } }))
}

function formatLanguage(lang: string): string {
  const map: Record<string, string> = {
    typescript: 'TypeScript', javascript: 'JavaScript', python: 'Python',
    go: 'Go', rust: 'Rust', java: 'Java', cpp: 'C++', c: 'C',
    csharp: 'C#', ruby: 'Ruby', php: 'PHP', css: 'CSS', scss: 'SCSS',
    less: 'Less', html: 'HTML', json: 'JSON', markdown: 'Markdown',
    yaml: 'YAML', shell: 'Shell', bash: 'Shell', sql: 'SQL', xml: 'XML',
    kotlin: 'Kotlin', swift: 'Swift', dart: 'Dart', vue: 'Vue',
    plaintext: 'Plain Text', diff: 'Diff'
  }
  return map[lang.toLowerCase()] || lang
}

function detectLanguageFromFile(fp: string): string {
  if (!fp) return ''
  const ext = fp.split('.').pop()?.toLowerCase() || ''
  const map: Record<string, string> = {
    ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript',
    vue: 'vue', py: 'python', go: 'go', rs: 'rust', java: 'java',
    cpp: 'cpp', c: 'c', h: 'c', cs: 'csharp', rb: 'ruby', php: 'php',
    css: 'css', scss: 'scss', less: 'less', html: 'html', json: 'json',
    md: 'markdown', yaml: 'yaml', yml: 'yaml', sh: 'shell', bash: 'shell',
    sql: 'sql', xml: 'xml', kt: 'kotlin', swift: 'swift', dart: 'dart'
  }
  return formatLanguage(map[ext] || '')
}

function activeTabChanged() {
  const pid = projectStore.activeProjectId
  if (!pid) {
    hasEditor.value = false
    return
  }
  const tab = tabStore.getActiveTab(pid)
  if (!tab) {
    hasEditor.value = false
    return
  }
  if (tab.type === 'editor' || tab.type === 'file') {
    const fp = tab.filePath || tab.editorActiveFile || ''
    const lower = fp.toLowerCase()
    if (lower.endsWith('.pdf') || lower.endsWith('.docx') || lower.endsWith('.doc')) {
      hasEditor.value = false
      return
    }
    hasEditor.value = true
    language.value = formatLanguage(tab.languageOverride || detectLanguageFromFile(fp))
    encoding.value = (tab.encoding || 'UTF-8').toUpperCase()
    lineEnding.value = (tab.lineEnding || 'lf').toUpperCase()
  } else if (tab.type === 'diff') {
    hasEditor.value = true
    language.value = 'Diff'
    encoding.value = 'UTF-8'
    lineEnding.value = 'LF'
  } else {
    hasEditor.value = false
  }
}

function onCursorChange(e: Event) {
  const detail = (e as CustomEvent).detail
  if (detail?.line != null) cursorLine.value = detail.line
  if (detail?.column != null) cursorColumn.value = detail.column
}

function onEditorActive(e: Event) {
  const detail = (e as CustomEvent).detail
  if (detail?.active != null) hasEditor.value = detail.active
  if (detail?.language != null) language.value = formatLanguage(detail.language)
  if (detail?.encoding != null) encoding.value = String(detail.encoding).toUpperCase()
  if (detail?.lineEnding != null) lineEnding.value = String(detail.lineEnding).toUpperCase()
}

function onGitInfo(e: Event) {
  const detail = (e as CustomEvent).detail
  gitBranch.value = detail?.branch ?? null
  gitAhead.value = detail?.ahead ?? 0
  gitBehind.value = detail?.behind ?? 0
}

async function loadGitStatus() {
  const p = projectStore.activeProject
  if (!p) return
  try {
    const s = await window.electronAPI.gitStatus(p.path)
    if (s) {
      gitBranch.value = s.branch
      gitAhead.value = s.ahead ?? 0
      gitBehind.value = s.behind ?? 0
    } else {
      gitBranch.value = null
      gitAhead.value = 0
      gitBehind.value = 0
    }
  } catch { /* ignore */ }
}

onMounted(() => {
  window.addEventListener('statusbar-cursor', onCursorChange)
  window.addEventListener('statusbar-editor', onEditorActive)
  window.addEventListener('statusbar-git', onGitInfo)
  window.addEventListener('statusbar-init', activeTabChanged)
  activeTabChanged()
  loadGitStatus()
  void window.electronAPI.remoteGetState().then((snap) => {
    qqOnline.value = snap.qq.loggedIn && snap.qq.ready
    qqAgent.value = snap.qq.activeAgentId || snap.config.defaultAgentId || 'mir-harness'
    qqTitle.value = snap.qq.appId ? `QQ 机器人在线 (${snap.qq.appId})` : 'QQ 机器人已连接'
  }).catch(() => {})
  disposeRemoteEvent = window.electronAPI.onRemoteEvent((event) => {
    if (event.type === 'qq-status') {
      qqOnline.value = event.status.loggedIn && event.status.ready
      qqAgent.value = event.status.activeAgentId || 'mir-harness'
      qqTitle.value = event.status.appId ? `QQ 机器人在线 (${event.status.appId})` : 'QQ 机器人已连接'
    }
  })
})

onUnmounted(() => {
  window.removeEventListener('statusbar-cursor', onCursorChange)
  window.removeEventListener('statusbar-editor', onEditorActive)
  window.removeEventListener('statusbar-git', onGitInfo)
  window.removeEventListener('statusbar-init', activeTabChanged)
  disposeRemoteEvent?.()
  disposeRemoteEvent = null
  if (monitorTickTimer !== null) {
    window.clearInterval(monitorTickTimer)
    monitorTickTimer = null
  }
})

watch(() => projectStore.activeProjectId, activeTabChanged)
watch(
  () => {
    const pid = projectStore.activeProjectId
    return pid ? tabStore.getActiveTabId(pid) : null
  },
  activeTabChanged
)

// --- Pickers ---

function openLanguagePicker() {
  if (!languageEl.value) return
  const langs = monaco.languages.getLanguages().map(l => ({
    value: l.id,
    label: l.aliases?.[0] ? `${l.aliases[0]} (${l.id})` : l.id
  }))
  pickerItems.value = langs.sort((a, b) => a.label.localeCompare(b.label))
  pickerCurrentValue.value = formatLanguageToMonacoId(language.value)
  pickerPlaceholder.value = t('status.selectLanguage')
  pickerMode.value = 'language'
  pickerTarget.value = languageEl.value
  showPicker.value = true
}

function openEncodingPicker() {
  if (!encodingEl.value) return
  const encodings = [
    { value: 'utf-8', label: 'UTF-8' },
    { value: 'utf-8-bom', label: 'UTF-8 with BOM' },
    { value: 'gbk', label: 'GBK' },
    { value: 'gb2312', label: 'GB2312' },
    { value: 'gb18030', label: 'GB18030' },
    { value: 'big5', label: 'Big5' },
    { value: 'shift_jis', label: 'Shift_JIS' },
    { value: 'euc-kr', label: 'EUC-KR' },
    { value: 'latin1', label: 'Latin1' }
  ]
  pickerItems.value = encodings
  pickerCurrentValue.value = encoding.value.toLowerCase()
  pickerPlaceholder.value = t('status.selectEncoding')
  pickerMode.value = 'encoding'
  pickerTarget.value = encodingEl.value
  showPicker.value = true
}

function toggleLineEnding() {
  const next = lineEnding.value === 'LF' ? 'crlf' : 'lf'
  window.dispatchEvent(new CustomEvent('editor-set-line-ending', { detail: { tabId: activeEditorTabId(), lineEnding: next } }))
}

function formatLanguageToMonacoId(displayName: string): string {
  const map: Record<string, string> = {
    typescript: 'typescript', javascript: 'javascript', python: 'python',
    go: 'go', rust: 'rust', java: 'java', 'c++': 'cpp', c: 'c',
    'c#': 'csharp', ruby: 'ruby', php: 'php', css: 'css', scss: 'scss',
    less: 'less', html: 'html', json: 'json', markdown: 'markdown',
    yaml: 'yaml', shell: 'shell', sql: 'sql', xml: 'xml',
    kotlin: 'kotlin', swift: 'swift', dart: 'dart', vue: 'vue',
    'plain text': 'plaintext', diff: 'diff'
  }
  return map[displayName.toLowerCase()] || displayName
}

function onPickerSelect(value: string) {
  showPicker.value = false
  if (pickerMode.value === 'language') {
    window.dispatchEvent(new CustomEvent('editor-set-language', { detail: { tabId: activeEditorTabId(), language: value } }))
  } else if (pickerMode.value === 'encoding') {
    window.dispatchEvent(new CustomEvent('editor-set-encoding', { detail: { tabId: activeEditorTabId(), encoding: value } }))
  } else if (pickerMode.value === 'branch') {
    handleBranchSwitch(value)
  }
}

function closePicker() {
  showPicker.value = false
}

async function openBranchPicker() {
  if (!branchEl.value || !projectStore.activeProject) return
  try {
    const r = await window.electronAPI.gitBranches(projectStore.activeProject.path)
    pickerItems.value = r.all.map(b => ({ value: b, label: b }))
    pickerCurrentValue.value = gitBranch.value || ''
    pickerPlaceholder.value = t('status.switchBranch')
    pickerMode.value = 'branch'
    pickerTarget.value = branchEl.value
    newBranchName.value = ''
    showPicker.value = true
  } catch (e) {
    window.dispatchEvent(new CustomEvent('mir-notification', {
      detail: { type: 'error', text: 'Failed to load branches' }
    }))
  }
}

async function createBranchFromPicker() {
  const name = newBranchName.value.trim()
  if (!name || !projectStore.activeProject) return
  showPicker.value = false
  try {
    await window.electronAPI.gitCreateBranch(projectStore.activeProject.path, name)
    await refreshGitStatus()
    window.dispatchEvent(new CustomEvent('git-refreshed'))
    window.dispatchEvent(new CustomEvent('mir-notification', {
      detail: { type: 'success', text: `Switched to new branch ${name}` }
    }))
  } catch (e: any) {
    window.dispatchEvent(new CustomEvent('mir-notification', {
      detail: { type: 'error', text: e.message || 'Failed to create branch' }
    }))
  }
}

async function handleBranchSwitch(branch: string) {
  if (branch === gitBranch.value) return
  const project = projectStore.activeProject
  if (!project) return

  try {
    const status = await window.electronAPI.gitStatus(project.path)
    if (!status) return
    const dirty = status.staged.length + status.modified.length + status.notAdded.length + status.deleted.length + status.renamed.length + status.conflicted.length > 0

    if (dirty) {
      pendingBranch.value = branch
      showBranchConfirm.value = true
      return
    }

    await doBranchSwitch(branch)
  } catch (e: any) {
    window.dispatchEvent(new CustomEvent('mir-notification', {
      detail: { type: 'error', text: e.message || 'Failed to switch branch' }
    }))
  }
}

async function onBranchConfirmChoice(choice: 'stash' | 'discard' | 'cancel') {
  showBranchConfirm.value = false
  if (choice === 'cancel') return
  await doBranchSwitch(pendingBranch.value, choice)
}

async function doBranchSwitch(branch: string, mode?: 'stash' | 'discard') {
  const project = projectStore.activeProject
  if (!project) return

  try {
    if (mode === 'stash') {
      await window.electronAPI.gitStashPush(project.path, `WIP before switching to ${branch}`)
      await window.electronAPI.gitCheckout(project.path, branch)
      await window.electronAPI.gitStashPop(project.path).catch((err: any) => {
        window.dispatchEvent(new CustomEvent('mir-notification', {
          detail: { type: 'warning', text: err?.message || 'Stash pop failed. Resolve conflicts manually.' }
        }))
      })
    } else if (mode === 'discard') {
      await window.electronAPI.gitCheckoutDiscard(project.path)
      await window.electronAPI.gitCheckout(project.path, branch)
    } else {
      await window.electronAPI.gitCheckout(project.path, branch)
    }

    await refreshGitStatus()
    window.dispatchEvent(new CustomEvent('git-refreshed'))
    window.dispatchEvent(new CustomEvent('mir-notification', {
      detail: { type: 'success', text: `Switched to ${branch}` }
    }))
  } catch (e: any) {
    window.dispatchEvent(new CustomEvent('mir-notification', {
      detail: { type: 'error', text: e.message || 'Failed to switch branch' }
    }))
  }
}

async function refreshGitStatus() {
  const project = projectStore.activeProject
  if (!project) return
  try {
    const s = await window.electronAPI.gitStatus(project.path)
    if (s) {
      gitBranch.value = s.branch
      gitAhead.value = s.ahead ?? 0
      gitBehind.value = s.behind ?? 0
      window.dispatchEvent(new CustomEvent('statusbar-git', {
        detail: { branch: s.branch, ahead: s.ahead ?? 0, behind: s.behind ?? 0 }
      }))
    } else {
      gitBranch.value = null
      gitAhead.value = 0
      gitBehind.value = 0
      window.dispatchEvent(new CustomEvent('statusbar-git', {
        detail: { branch: null, ahead: 0, behind: 0 }
      }))
    }
  } catch { /* ignore */ }
}
</script>

<style scoped>
.status-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 26px;
  padding: 0 16px;
  background: transparent;
  font-size: var(--text-xs);
  line-height: var(--leading-xs);
  letter-spacing: 0.01em;
  color: var(--text-faint);
  flex-shrink: 0;
  user-select: none;
}

.status-left,
.status-right {
  display: flex;
  align-items: center;
  gap: 4px;
}

.status-item {
  cursor: default;
  padding: 2px 7px;
  border-radius: var(--radius-xs);
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-weight: 500;
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease;
}

.status-item:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.status-item.clickable {
  cursor: pointer;
}

.git-branch {
  font-weight: 600;
  color: var(--accent-strong);
  background: var(--accent-soft);
}

.status-badge {
  font-size: var(--text-xs);
  font-weight: 600;
  padding: 0 5px;
}

.ahead { color: var(--text-success); }
.behind { color: var(--text-warning); }

.qq-online {
  color: #10b981;
  font-weight: 500;
}

.qq-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #10b981;
  display: inline-block;
}

.branch-footer {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.branch-input {
  width: 100%;
  padding: 7px 10px;
  font-size: var(--text-sm);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  color: var(--text-primary);
  outline: none;
}

.branch-input:focus { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft); }

.branch-create-btn {
  width: 100%;
  padding: 7px 10px;
  font-size: var(--text-sm);
}

.agent-monitor-trigger {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
.agent-monitor-trigger.is-running {
  color: var(--text-accent);
}
.agent-monitor-trigger.is-retrying {
  color: var(--text-warning, #f59e0b);
  background: color-mix(in srgb, var(--text-warning, #f59e0b) 12%, transparent);
}
.agent-monitor-trigger.is-error {
  color: var(--text-danger, #ef4444);
  background: color-mix(in srgb, var(--text-danger, #ef4444) 14%, transparent);
}
.agent-monitor-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  flex-shrink: 0;
}
.agent-monitor-label {
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.agent-monitor-overlay {
  position: fixed;
  inset: 0;
  z-index: 1000;
}
.agent-monitor-popover {
  position: fixed;
  width: 360px;
  max-height: 420px;
  display: flex;
  flex-direction: column;
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-panel);
  overflow: hidden;
}
.amp-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-secondary);
}
.amp-title {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-primary);
}
.amp-count {
  font-size: 11px;
  padding: 0 6px;
  border-radius: var(--radius-pill);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
}
.amp-close {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: var(--radius-xs);
  color: var(--text-faint);
}
.amp-close:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.amp-empty {
  padding: 20px;
  text-align: center;
  font-size: var(--text-xs);
  color: var(--text-faint);
}
.amp-list {
  flex: 1;
  overflow-y: auto;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.amp-row {
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-secondary);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.amp-row.is-retrying {
  border-color: color-mix(in srgb, var(--text-warning, #f59e0b) 45%, transparent);
}
.amp-row.is-error {
  border-color: color-mix(in srgb, var(--text-danger, #ef4444) 45%, transparent);
}
.amp-row-top {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.amp-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--text-faint);
}
.amp-dot.dot-running { background: var(--text-accent); }
.amp-dot.dot-retrying { background: var(--text-warning, #f59e0b); }
.amp-dot.dot-waiting_permission { background: #a855f7; }
.amp-dot.dot-error { background: var(--text-danger, #ef4444); }
.amp-dot.dot-idle { background: var(--text-success, #10b981); }
.amp-name {
  flex: 1;
  min-width: 0;
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.amp-role {
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  flex-shrink: 0;
}
.amp-state {
  font-size: 11px;
  font-weight: 500;
  color: var(--text-secondary);
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}
.amp-row-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  color: var(--text-faint);
  min-width: 0;
}
.amp-cwd {
  font-family: var(--font-mono);
  flex-shrink: 0;
}
.amp-tool {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-secondary);
}
.amp-detail {
  font-size: 11px;
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.amp-detail--warn { color: var(--text-warning, #f59e0b); }
.amp-detail--error { color: var(--text-danger, #ef4444); }
.amp-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  margin-top: 2px;
}
.amp-btn {
  padding: 2px 8px;
  font-size: 11px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-color);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  cursor: pointer;
}
.amp-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.amp-btn--primary {
  border-color: var(--accent);
  color: var(--accent-strong);
  background: var(--accent-soft);
}
.amp-btn--danger:hover {
  border-color: var(--text-danger, #ef4444);
  color: var(--text-danger, #ef4444);
}
</style>
