<template>
  <div class="diff-tab">
    <div class="diff-toolbar">
      <div class="diff-view-btns" role="group" aria-label="Diff view mode">
        <button
          class="diff-view-btn"
          :class="{ active: viewMode === 'sideBySide' }"
          @click="viewMode = 'sideBySide'"
        >{{ $t('git.sideBySide') }}</button>
        <button
          class="diff-view-btn"
          :class="{ active: viewMode === 'inline' }"
          @click="viewMode = 'inline'"
        >{{ $t('git.inline') }}</button>
      </div>

      <span class="diff-file-name" :title="tab.diffFilePath || tab.title">
        <span v-if="effectiveMode === 'staged'" class="diff-mode-badge staged">{{ $t('git.staged') }}</span>
        <span v-else-if="effectiveMode === 'commit'" class="diff-mode-badge commit">{{ shortRef }}</span>
        <span class="diff-path-text">{{ tab.diffFilePath || tab.title }}</span>
      </span>

      <div class="diff-actions">
        <div class="diff-nav-group">
          <button
            class="diff-tool-btn"
            :title="$t('git.prevChange')"
            :aria-label="$t('git.prevChange')"
            @click="navigateDiff(-1)"
          >
            <Icon name="chevron-up" :size="14" />
          </button>
          <span v-if="changeCount > 0" class="diff-change-counter">{{ activeChangeIdx + 1 }}/{{ changeCount }}</span>
          <button
            class="diff-tool-btn"
            :title="$t('git.nextChange')"
            :aria-label="$t('git.nextChange')"
            @click="navigateDiff(1)"
          >
            <Icon name="chevron-down" :size="14" />
          </button>
        </div>

        <template v-if="isConflicted">
          <span class="diff-sep" />
          <button class="diff-tool-btn conflict" @click="resolveConflict('ours')">
            {{ $t('git.acceptOurs') }}
          </button>
          <button class="diff-tool-btn conflict" @click="resolveConflict('theirs')">
            {{ $t('git.acceptTheirs') }}
          </button>
          <button class="diff-tool-btn conflict" @click="resolveConflict('both')">
            {{ $t('git.acceptBoth') }}
          </button>
        </template>

        <template v-else-if="effectiveMode === 'working' || effectiveMode === 'staged'">
          <span class="diff-sep" />
          <button
            v-if="effectiveMode === 'working'"
            class="diff-tool-btn primary"
            :disabled="busy"
            @click="stageCurrent"
          >
            <Icon name="plus" :size="13" />
            <span>{{ $t('git.stage') }}</span>
          </button>
          <button
            v-if="effectiveMode === 'staged'"
            class="diff-tool-btn"
            :disabled="busy"
            @click="unstageCurrent"
          >
            <Icon name="minus" :size="13" />
            <span>{{ $t('git.unstage') }}</span>
          </button>
          <button
            v-if="effectiveMode === 'working'"
            class="diff-tool-btn danger"
            :disabled="busy"
            @click="discardCurrent"
          >
            <Icon name="rotate" :size="13" />
            <span>{{ confirmDiscard ? $t('git.confirmDiscard') : $t('git.discard') }}</span>
          </button>
        </template>
      </div>
    </div>

    <div ref="diffEl" class="diff-container" />
    <div v-if="loading" class="diff-loading">{{ $t('common.loading') }}</div>
    <div v-if="error" class="diff-error">{{ error }}</div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, onActivated, watch, nextTick } from 'vue'
import { useI18n } from 'vue-i18n'
import * as monaco from 'monaco-editor'
import { useProjectStore } from '../../stores/projects'
import { useSettingsStore } from '../../stores/settings'
import { useGitStore } from '../../stores/git'
import { ensureMirMonacoThemes, getMonacoThemeName } from '../../utils/monacoTheme'
import type { Tab } from '../../stores/tabs'
import type { GitConflictChoice } from '@shared/git'
import Icon from '../ui/Icon.vue'

const props = defineProps<{ tab: Tab }>()
const { t } = useI18n()

const projectStore = useProjectStore()
const settingsStore = useSettingsStore()
const gitStore = useGitStore()

const diffEl = ref<HTMLDivElement | null>(null)
const viewMode = ref<'sideBySide' | 'inline'>('sideBySide')
const loading = ref(true)
const error = ref('')
const busy = ref(false)
const confirmDiscard = ref(false)
const changeCount = ref(0)
const activeChangeIdx = ref(0)

let confirmTimer: ReturnType<typeof setTimeout> | null = null
let diffEditor: monaco.editor.IStandaloneDiffEditor | null = null
let originalModel: monaco.editor.ITextModel | null = null
let modifiedModel: monaco.editor.ITextModel | null = null
let resizeObs: ResizeObserver | null = null

const effectiveMode = computed<'working' | 'staged' | 'commit'>(() => {
  if (props.tab.diffMode) return props.tab.diffMode
  return props.tab.diffStaged ? 'staged' : 'working'
})

const shortRef = computed(() => (props.tab.diffTargetRef || '').slice(0, 7))

const isConflicted = computed(() => {
  const fp = props.tab.diffFilePath
  if (!fp || effectiveMode.value === 'commit') return false
  return gitStore.status?.conflicted.includes(fp) ?? false
})

function detectLanguage(fp: string): string {
  const ext = fp.split('.').pop()?.toLowerCase() || ''
  const map: Record<string, string> = {
    ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript',
    vue: 'html', py: 'python', go: 'go', rs: 'rust', java: 'java',
    cpp: 'cpp', c: 'c', h: 'c', cs: 'csharp', rb: 'ruby',
    php: 'php', css: 'css', scss: 'scss', less: 'less',
    html: 'html', json: 'json', md: 'markdown', yaml: 'yaml', yml: 'yaml',
    sh: 'shell', bash: 'shell', toml: 'ini', xml: 'xml', sql: 'sql',
    kt: 'kotlin', swift: 'swift', dart: 'dart'
  }
  return map[ext] || 'plaintext'
}

async function loadContents(): Promise<{ original: string; modified: string }> {
  const fp = props.tab.diffFilePath!
  const project = projectStore.projects.find((p) => p.id === props.tab.projectId) || projectStore.activeProject
  if (!project) throw new Error('No active project')

  if (effectiveMode.value === 'commit') {
    const targetRef = props.tab.diffTargetRef || 'HEAD'
    const baseRef = props.tab.diffBaseRef || `${targetRef}~1`
    let original = ''
    let modified = ''
    try {
      original = await window.electronAPI.gitShowFile(project.path, baseRef, fp)
    } catch { /* root commit or new file */ }
    try {
      modified = await window.electronAPI.gitShowFile(project.path, targetRef, fp)
    } catch { /* deleted file */ }
    return { original, modified }
  }

  let original = ''
  try {
    original = await window.electronAPI.gitShowFile(project.path, 'HEAD', fp)
  } catch { /* new file */ }

  let modified = ''
  try {
    if (effectiveMode.value === 'staged') {
      modified = await window.electronAPI.gitShowFile(project.path, '', fp)
    } else {
      const { content } = await window.electronAPI.readFile(project.path + '/' + fp)
      modified = content
    }
  } catch { /* deleted file */ }

  return { original, modified }
}

function updateChangeStats() {
  if (!diffEditor) return
  const changes = diffEditor.getLineChanges() || []
  changeCount.value = changes.length
  if (activeChangeIdx.value >= changes.length) {
    activeChangeIdx.value = Math.max(0, changes.length - 1)
  }
}

function navigateDiff(delta: -1 | 1) {
  if (!diffEditor) return
  const changes = diffEditor.getLineChanges() || []
  changeCount.value = changes.length
  if (changes.length === 0) return
  const next = (activeChangeIdx.value + delta + changes.length) % changes.length
  activeChangeIdx.value = next
  const ch = changes[next]
  const line = ch.modifiedStartLineNumber > 0 ? ch.modifiedStartLineNumber : Math.max(1, ch.originalStartLineNumber)
  diffEditor.getModifiedEditor().revealLineInCenter(line)
}

async function stageCurrent() {
  const fp = props.tab.diffFilePath
  const project = projectStore.projects.find((p) => p.id === props.tab.projectId) || projectStore.activeProject
  if (!fp || !project) return
  busy.value = true
  try {
    await window.electronAPI.gitStage(project.path, fp)
    await gitStore.refreshAll(project.path)
    window.dispatchEvent(new CustomEvent('git-refreshed'))
  } finally {
    busy.value = false
  }
}

async function unstageCurrent() {
  const fp = props.tab.diffFilePath
  const project = projectStore.projects.find((p) => p.id === props.tab.projectId) || projectStore.activeProject
  if (!fp || !project) return
  busy.value = true
  try {
    await window.electronAPI.gitUnstage(project.path, fp)
    await gitStore.refreshAll(project.path)
    window.dispatchEvent(new CustomEvent('git-refreshed'))
  } finally {
    busy.value = false
  }
}

async function discardCurrent() {
  const fp = props.tab.diffFilePath
  const project = projectStore.projects.find((p) => p.id === props.tab.projectId) || projectStore.activeProject
  if (!fp || !project) return
  if (!confirmDiscard.value) {
    confirmDiscard.value = true
    if (confirmTimer) clearTimeout(confirmTimer)
    confirmTimer = setTimeout(() => { confirmDiscard.value = false }, 2500)
    return
  }
  confirmDiscard.value = false
  busy.value = true
  try {
    await window.electronAPI.gitDiscardFiles(project.path, [fp])
    await gitStore.refreshAll(project.path)
    window.dispatchEvent(new CustomEvent('git-refreshed'))
    await refreshDiff()
  } finally {
    busy.value = false
  }
}

async function resolveConflict(choice: GitConflictChoice) {
  const fp = props.tab.diffFilePath
  const project = projectStore.projects.find((p) => p.id === props.tab.projectId) || projectStore.activeProject
  if (!fp || !project) return
  busy.value = true
  try {
    await window.electronAPI.gitResolveConflict(project.path, fp, choice)
    window.dispatchEvent(new CustomEvent('mir-notification', {
      detail: { type: 'success', text: t('git.conflictResolved', { file: fp }) }
    }))
    await gitStore.refreshAll(project.path)
    window.dispatchEvent(new CustomEvent('git-refreshed'))
    await refreshDiff()
  } finally {
    busy.value = false
  }
}

onMounted(async () => {
  const fp = props.tab.diffFilePath
  if (!fp) {
    error.value = 'No file path'
    loading.value = false
    return
  }

  const lang = detectLanguage(fp)

  try {
    const { original, modified } = await loadContents()

    await nextTick()
    if (!diffEl.value) return

    const tabId = props.tab.id
    const origUri = monaco.Uri.parse(`git-original://${tabId}/${fp}`)
    const modUri = monaco.Uri.parse(`git-modified://${tabId}/${fp}`)

    originalModel = monaco.editor.getModel(origUri)
    if (!originalModel) {
      originalModel = monaco.editor.createModel(original, lang, origUri)
    } else {
      originalModel.setValue(original)
    }
    modifiedModel = monaco.editor.getModel(modUri)
    if (!modifiedModel) {
      modifiedModel = monaco.editor.createModel(modified, lang, modUri)
    } else {
      modifiedModel.setValue(modified)
    }

    ensureMirMonacoThemes(monaco)
    diffEditor = monaco.editor.createDiffEditor(diffEl.value, {
      theme: getMonacoThemeName(settingsStore.settings.themePreset, settingsStore.settings.theme),
      fontSize: settingsStore.settings.fontSize,
      automaticLayout: false,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      renderWhitespace: 'none',
      readOnly: true,
      renderSideBySide: true
    })

    diffEditor.setModel({
      original: originalModel,
      modified: modifiedModel
    })

    diffEditor.onDidUpdateDiff(() => {
      updateChangeStats()
    })
    updateChangeStats()

    resizeObs = new ResizeObserver(() => {
      requestAnimationFrame(() => diffEditor?.layout())
    })
    resizeObs.observe(diffEl.value)

    loading.value = false
  } catch (e: unknown) {
    error.value = e instanceof Error ? e.message : String(e)
    loading.value = false
  }
})

onActivated(() => {
  nextTick(() => diffEditor?.layout())
})

watch(viewMode, (mode) => {
  diffEditor?.updateOptions({ renderSideBySide: mode === 'sideBySide' })
})

watch(
  () => [settingsStore.settings.themePreset, settingsStore.settings.theme] as const,
  ([preset, base]) => {
    ensureMirMonacoThemes(monaco)
    monaco.editor.setTheme(getMonacoThemeName(preset, base))
  }
)

watch(() => settingsStore.settings.fontSize, (s) => {
  diffEditor?.updateOptions({ fontSize: s })
})

async function refreshDiff() {
  if (effectiveMode.value === 'commit') return
  if (!props.tab.diffFilePath || !originalModel || !modifiedModel) return
  try {
    const { original, modified } = await loadContents()
    originalModel.setValue(original)
    modifiedModel.setValue(modified)
  } catch { /* ignore */ }
}

onMounted(() => {
  window.addEventListener('git-refreshed', refreshDiff)
})

onBeforeUnmount(() => {
  if (confirmTimer) clearTimeout(confirmTimer)
  window.removeEventListener('git-refreshed', refreshDiff)
  resizeObs?.disconnect()
  diffEditor?.dispose()
  originalModel?.dispose()
  modifiedModel?.dispose()
})
</script>

<style scoped>
.diff-tab {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  background: var(--bg-primary);
  position: relative;
}

.diff-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 12px;
  background: var(--bg-secondary);
  border-bottom: 1px solid var(--border-color);
  flex-shrink: 0;
  min-height: 36px;
}

.diff-view-btns {
  display: flex;
  background: var(--bg-sunken);
  border-radius: var(--radius-sm);
  padding: 2px;
  gap: 2px;
  border: 1px solid var(--border-subtle);
}

.diff-view-btn {
  padding: 3px 9px;
  font-size: var(--text-xs);
  border-radius: calc(var(--radius-sm) - 2px);
  color: var(--text-secondary);
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease;
}

.diff-view-btn.active {
  background: var(--bg-elevated);
  color: var(--text-primary);
  box-shadow: var(--shadow-1);
}

.diff-file-name {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  min-width: 0;
  font-size: var(--text-xs);
  color: var(--text-secondary);
  font-family: var(--font-mono);
}

.diff-path-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.diff-mode-badge {
  font-family: var(--font-sans);
  font-size: var(--text-3xs);
  font-weight: 600;
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  flex-shrink: 0;
}

.diff-mode-badge.staged {
  background: var(--success-soft);
  color: var(--text-success);
}

.diff-mode-badge.commit {
  background: var(--accent-soft);
  color: var(--text-accent);
  font-family: var(--font-mono);
}

.diff-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.diff-nav-group {
  display: flex;
  align-items: center;
  gap: 2px;
}

.diff-change-counter {
  font-size: var(--text-2xs);
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
  padding: 0 4px;
}

.diff-sep {
  width: 1px;
  height: 16px;
  background: var(--border-color);
  margin: 0 2px;
}

.diff-tool-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 8px;
  border-radius: var(--radius-xs);
  font-size: var(--text-xs);
  color: var(--text-secondary);
  background: transparent;
  border: 1px solid transparent;
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease, transform var(--transition-fast) ease;
}

.diff-tool-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.diff-tool-btn:active:not(:disabled) {
  transform: scale(0.96);
}

.diff-tool-btn.primary {
  background: var(--accent-soft);
  color: var(--text-accent);
}

.diff-tool-btn.danger {
  color: var(--text-danger);
}

.diff-tool-btn.danger:hover:not(:disabled) {
  background: var(--danger-soft);
}

.diff-tool-btn.conflict {
  background: var(--warning-soft);
  color: var(--text-warning);
  font-weight: 500;
}

.diff-container {
  flex: 1;
  min-height: 0;
}

.diff-loading,
.diff-error {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: var(--text-base);
  color: var(--text-secondary);
}

.diff-error {
  color: var(--text-danger);
}
</style>
