<template>
  <div class="userscripts-settings">
    <header class="userscripts-head">
      <h2 class="userscripts-title">{{ t('userscripts.title') }}</h2>
      <p class="userscripts-desc">{{ t('userscripts.description') }}</p>
    </header>

    <div v-if="errorMsg" class="userscripts-error">{{ errorMsg }}</div>
    <div v-if="noticeMsg" class="userscripts-notice">{{ noticeMsg }}</div>

    <!-- Actions ------------------------------------------------------- -->
    <div class="userscripts-actions">
      <button class="us-btn us-btn-primary" :disabled="busy" @click="installFromFile">
        {{ t('userscripts.installFromFile') }}
      </button>
      <button class="us-btn" :disabled="busy" @click="openDir">{{ t('userscripts.openDir') }}</button>
      <button class="us-btn" :disabled="busy" @click="rescan">{{ t('userscripts.rescan') }}</button>
      <button class="us-btn" :disabled="busy" @click="showPaste = !showPaste">
        {{ showPaste ? t('userscripts.cancelPaste') : t('userscripts.pasteInstall') }}
      </button>
    </div>

    <!-- Paste import -------------------------------------------------- -->
    <div v-if="showPaste" class="userscripts-paste">
      <textarea
        v-model="pasteText"
        class="us-textarea"
        spellcheck="false"
        :placeholder="t('userscripts.pastePlaceholder')"
      />
      <div class="userscripts-paste-foot">
        <span class="userscripts-hint">{{ t('userscripts.pasteHint') }}</span>
        <button class="us-btn us-btn-primary" :disabled="busy || !pasteText.trim()" @click="installFromText">
          {{ t('userscripts.install') }}
        </button>
      </div>
    </div>

    <!-- List ---------------------------------------------------------- -->
    <div v-if="loading" class="userscripts-empty">{{ t('common.loading') }}</div>
    <div v-else-if="scripts.length === 0" class="userscripts-empty">
      <p>{{ t('userscripts.empty') }}</p>
      <p class="userscripts-hint">{{ t('userscripts.emptyHint') }}</p>
    </div>

    <div v-else class="userscripts-list">
      <div v-for="script in scripts" :key="script.id" class="us-card-wrap">
        <div class="us-card" :class="{ disabled: !script.enabled }">
          <div class="us-card-main">
            <div class="us-card-title-row">
              <span class="us-card-name">{{ script.meta.name }}</span>
              <span v-if="script.meta.version" class="us-card-version">v{{ script.meta.version }}</span>
              <span v-if="script.meta.namespace" class="us-card-ns">{{ script.meta.namespace }}</span>
            </div>
            <p v-if="script.meta.description" class="us-card-desc">{{ script.meta.description }}</p>
            <div class="us-card-meta">
              <span v-if="script.meta.author">{{ t('userscripts.author') }}: {{ script.meta.author }}</span>
              <span>{{ t('userscripts.matchCount', { count: script.meta.matches.length + script.meta.includes.length }) }}</span>
              <span>{{ t('userscripts.size', { size: formatSize(script.size) }) }}</span>
            </div>
            <div v-if="script.cacheError" class="us-card-warn">{{ script.cacheError }}</div>
          </div>

          <div class="us-card-actions">
            <label class="us-toggle" :title="t('userscripts.enable')">
              <input role="switch" type="checkbox" :checked="script.enabled" @change="toggle(script, $event)" />
              <span>{{ t('userscripts.enabled') }}</span>
            </label>
            <button class="us-btn us-btn-sm" :disabled="busy" @click="edit(script)">{{ t('common.edit') }}</button>
            <button class="us-btn us-btn-sm" :disabled="busy" @click="toggleHistory(script)">
              {{ expandedHistory[script.id] ? t('userscripts.history.hide') : t('userscripts.history.show', { count: backupCounts[script.id] ?? 0 }) }}
            </button>
            <button class="us-btn us-btn-sm" :disabled="busy" @click="refreshCache(script)">
              {{ t('userscripts.refreshCache') }}
            </button>
            <button class="us-btn us-btn-sm us-btn-danger" :disabled="busy" @click="remove(script)">
              {{ t('common.delete') }}
            </button>
          </div>
        </div>

        <div v-if="expandedHistory[script.id]" class="us-history-drawer">
          <div class="us-history-head">
            <span class="us-history-title">{{ t('userscripts.history.title', { name: script.meta.name }) }}</span>
            <button class="us-btn us-btn-sm" :disabled="busy" @click="createManualSnapshot(script)">
              {{ t('userscripts.history.snapshotNow') }}
            </button>
          </div>
          <div v-if="loadingHistory[script.id]" class="us-history-empty">{{ t('common.loading') }}</div>
          <div v-else-if="(historyByScript[script.id] ?? []).length === 0" class="us-history-empty">
            {{ t('userscripts.history.empty') }}
          </div>
          <div v-else class="us-history-list">
            <div v-for="bk in historyByScript[script.id]" :key="bk.backupId" class="us-history-row">
              <div class="us-history-meta">
                <span class="us-history-ver">{{ bk.version ? `v${bk.version}` : t('userscripts.history.noVersion') }}</span>
                <span class="us-history-time">{{ formatBackupTime(bk.createdAt) }}</span>
                <span v-if="bk.reason" class="us-history-reason">{{ formatBackupReason(bk.reason) }}</span>
                <span class="us-history-size">{{ formatSize(bk.size) }}</span>
              </div>
              <div class="us-history-actions">
                <button class="us-btn us-btn-sm" :disabled="busy" @click="previewBackup(bk)">
                  {{ previewingBackupId === bk.backupId ? t('common.collapse') : t('userscripts.history.preview') }}
                </button>
                <button class="us-btn us-btn-sm us-btn-primary" :disabled="busy" @click="restoreBackup(script, bk)">
                  {{ t('userscripts.history.restore') }}
                </button>
                <button class="us-btn us-btn-sm us-btn-danger" :disabled="busy" @click="deleteBackup(script, bk)">
                  {{ t('common.delete') }}
                </button>
              </div>
              <pre v-if="previewingBackupId === bk.backupId" class="us-history-preview">{{ previewSource }}</pre>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- Editor -------------------------------------------------------- -->
    <div v-if="editing" class="userscripts-editor">
      <div class="userscripts-editor-head">
        <span class="userscripts-editor-title">{{ editing.meta.name }}</span>
        <span class="userscripts-hint">{{ t('userscripts.editorHint') }}</span>
      </div>
      <textarea v-model="editorSource" class="us-textarea us-textarea-code" spellcheck="false" />
      <div class="userscripts-editor-foot">
        <button class="us-btn" :disabled="busy" @click="closeEditor">{{ t('common.cancel') }}</button>
        <button class="us-btn us-btn-primary" :disabled="busy" @click="saveEditor">{{ t('common.save') }}</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * @deprecated Phase 2 起油猴脚本管理迁到设置面板独立页
 * `components/settings/pages/UserscriptsPage.vue`（左侧脚本列表 + 右侧 Monaco 编辑器 +
 * 历史版本快照/预览/恢复/删除，route `extensions.userscripts`，注册于
 * `components/settings/modules/userscripts.ts`）。
 *
 * 本组件现在是**唯一**回退路径：仅当 `mir.settings.phase2.userscripts === '0'` 时，
 * `extensions.userscripts` 这条 route 会渲染它。旧 `PluginManager` 里的 userscripts tab
 * 已彻底删除（无条件，与 flag 无关），因此不会再从插件页进入本组件。
 * 请不要在它上面继续加功能：新需求请改 UserscriptsPage.vue。
 */
import { ref, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import type { UserScriptBackupEntry, UserScriptDetail, UserScriptSummary } from '@shared/userscripts'

const { t } = useI18n()

const emit = defineEmits<{
  updated: [count: number]
}>()

const scripts = ref<UserScriptSummary[]>([])
const loading = ref(true)
const busy = ref(false)
const errorMsg = ref('')
const noticeMsg = ref('')

const showPaste = ref(false)
const pasteText = ref('')

const editing = ref<UserScriptDetail | null>(null)
const editorSource = ref('')

const expandedHistory = ref<Record<string, boolean>>({})
const loadingHistory = ref<Record<string, boolean>>({})
const historyByScript = ref<Record<string, UserScriptBackupEntry[]>>({})
const backupCounts = ref<Record<string, number>>({})
const previewingBackupId = ref<string | null>(null)
const previewSource = ref('')

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function clearMessages(): void {
  errorMsg.value = ''
  noticeMsg.value = ''
}

async function run<T>(fn: () => Promise<T>): Promise<T | null> {
  clearMessages()
  busy.value = true
  try {
    return await fn()
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : String(e)
    return null
  } finally {
    busy.value = false
  }
}

async function refreshBackupCounts(): Promise<void> {
  try {
    const all = await window.electronAPI.userscriptsListBackups()
    const counts: Record<string, number> = {}
    for (const bk of all) {
      counts[bk.scriptId] = (counts[bk.scriptId] ?? 0) + 1
    }
    backupCounts.value = counts
  } catch {
    // ignore
  }
}

async function fetchHistory(scriptId: string): Promise<void> {
  loadingHistory.value[scriptId] = true
  try {
    const list = await window.electronAPI.userscriptsListBackups(scriptId)
    historyByScript.value[scriptId] = list
    backupCounts.value[scriptId] = list.length
  } finally {
    loadingHistory.value[scriptId] = false
  }
}

async function toggleHistory(script: UserScriptSummary): Promise<void> {
  const next = !expandedHistory.value[script.id]
  expandedHistory.value[script.id] = next
  if (next) {
    await fetchHistory(script.id)
  }
}

async function createManualSnapshot(script: UserScriptSummary): Promise<void> {
  const created = await run(() => window.electronAPI.userscriptsBackup(script.id))
  if (!created) return
  noticeMsg.value = t('userscripts.history.snapshotCreated', { name: script.meta.name })
  await fetchHistory(script.id)
}

async function previewBackup(bk: UserScriptBackupEntry): Promise<void> {
  if (previewingBackupId.value === bk.backupId) {
    previewingBackupId.value = null
    previewSource.value = ''
    return
  }
  const detail = await run(() => window.electronAPI.userscriptsBackupDetail(bk.backupId))
  if (!detail) return
  previewingBackupId.value = bk.backupId
  previewSource.value = detail.source
}

async function restoreBackup(script: UserScriptSummary, bk: UserScriptBackupEntry): Promise<void> {
  const restored = await run(() => window.electronAPI.userscriptsRestoreBackup(bk.backupId))
  if (!restored) return
  previewingBackupId.value = null
  previewSource.value = ''
  noticeMsg.value = t('userscripts.history.restored', {
    name: restored.meta.name,
    version: bk.version ? `v${bk.version}` : bk.backupId
  })
  await Promise.all([load(), fetchHistory(script.id)])
}

async function deleteBackup(script: UserScriptSummary, bk: UserScriptBackupEntry): Promise<void> {
  if (!window.confirm(t('userscripts.history.deleteConfirm'))) return
  const ok = await run(async () => {
    await window.electronAPI.userscriptsDeleteBackup(bk.backupId)
    return true
  })
  if (!ok) return
  if (previewingBackupId.value === bk.backupId) {
    previewingBackupId.value = null
    previewSource.value = ''
  }
  await fetchHistory(script.id)
}

function formatBackupTime(ts: number): string {
  return new Date(ts).toLocaleString()
}

function formatBackupReason(reason: string): string {
  const map: Record<string, string> = {
    'before-save': t('userscripts.history.reasonSave'),
    'before-reinstall': t('userscripts.history.reasonReinstall'),
    'before-restore': t('userscripts.history.reasonRestore'),
    'before-remove': t('userscripts.history.reasonRemove'),
    manual: t('userscripts.history.reasonManual')
  }
  return map[reason] ?? reason
}

async function load(): Promise<void> {
  loading.value = true
  try {
    scripts.value = await window.electronAPI.userscriptsList()
    emit('updated', scripts.value.length)
    void refreshBackupCounts()
    for (const id of Object.keys(expandedHistory.value)) {
      if (expandedHistory.value[id]) {
        void fetchHistory(id)
      }
    }
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
}

async function installFromFile(): Promise<void> {
  const added = await run(() => window.electronAPI.userscriptsInstallFromFile())
  if (!added) return
  if (added.length === 0) return
  noticeMsg.value = t('userscripts.installed', { count: added.length })
  await load()
}

async function installFromText(): Promise<void> {
  const text = pasteText.value
  const summary = await run(() => window.electronAPI.userscriptsInstall(text))
  if (!summary) return
  pasteText.value = ''
  showPaste.value = false
  noticeMsg.value = t('userscripts.installedOne', { name: summary.meta.name })
  await load()
}

async function openDir(): Promise<void> {
  await run(() => window.electronAPI.userscriptsOpenDir())
}

async function rescan(): Promise<void> {
  const list = await run(() => window.electronAPI.userscriptsRescan())
  if (list) scripts.value = list
}

async function toggle(script: UserScriptSummary, event: Event): Promise<void> {
  const enabled = (event.target as HTMLInputElement).checked
  const updated = await run(() => window.electronAPI.userscriptsSetEnabled(script.id, enabled))
  if (updated) await load()
}

async function refreshCache(script: UserScriptSummary): Promise<void> {
  const updated = await run(() => window.electronAPI.userscriptsRefreshCache(script.id))
  if (!updated) return
  noticeMsg.value = updated.cacheError
    ? updated.cacheError
    : t('userscripts.cacheReady', { name: updated.meta.name })
  await load()
}

async function remove(script: UserScriptSummary): Promise<void> {
  if (!window.confirm(t('userscripts.confirmRemove', { name: script.meta.name }))) return
  const done = await run(async () => {
    await window.electronAPI.userscriptsRemove(script.id)
    return true
  })
  if (!done) return
  if (editing.value?.id === script.id) closeEditor()
  await load()
}

async function edit(script: UserScriptSummary): Promise<void> {
  const detail = await run(() => window.electronAPI.userscriptsDetail(script.id))
  if (!detail) return
  editing.value = detail
  editorSource.value = detail.source
}

function closeEditor(): void {
  editing.value = null
  editorSource.value = ''
}

async function saveEditor(): Promise<void> {
  const current = editing.value
  if (!current) return
  const saved = await run(() => window.electronAPI.userscriptsSave(current.id, editorSource.value))
  if (!saved) return
  noticeMsg.value = t('userscripts.saved', { name: saved.meta.name })
  closeEditor()
  await load()
}

onMounted(load)
</script>

<style scoped>
.userscripts-settings {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
  max-width: 100%;
  color: var(--text-primary);
  font-size: var(--text-md);
}

.userscripts-head {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.userscripts-title {
  font-size: var(--text-lg);
  font-weight: 600;
}
.userscripts-desc {
  font-size: var(--text-sm);
  color: var(--text-secondary);
  line-height: 1.5;
}

.userscripts-error,
.userscripts-notice {
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-sm);
  font-size: var(--text-sm);
  line-height: 1.5;
  word-break: break-word;
}
.userscripts-error {
  color: var(--text-danger);
  background: var(--danger-soft);
}
.userscripts-notice {
  color: var(--text-secondary);
  background: var(--bg-hover);
}

.userscripts-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.us-btn {
  padding: 5px 10px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  background: var(--bg-secondary, transparent);
  color: var(--text-primary);
  font-size: var(--text-sm);
  cursor: pointer;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease;
}
.us-btn:hover:not(:disabled) {
  background: var(--bg-hover);
}
.us-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
.us-btn-primary {
  border-color: var(--accent);
  color: var(--text-accent);
}
.us-btn-sm {
  padding: 3px 8px;
  font-size: var(--text-xs);
}
.us-btn-danger:hover:not(:disabled) {
  border-color: var(--text-danger);
  color: var(--text-danger);
}

.userscripts-paste {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.userscripts-paste-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.us-textarea {
  width: 100%;
  min-height: 110px;
  padding: var(--space-2);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  background: var(--bg-input, transparent);
  color: var(--text-primary);
  font-family: var(--font-mono, monospace);
  font-size: var(--text-sm);
  line-height: 1.5;
  resize: vertical;
  box-sizing: border-box;
}
.us-textarea-code {
  min-height: 320px;
  white-space: pre;
  overflow: auto;
}

.userscripts-hint {
  color: var(--text-secondary);
  font-size: var(--text-xs);
  line-height: 1.5;
}

.userscripts-empty {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-4) 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
}

.userscripts-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.us-card {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-3);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md, 6px);
  background: var(--bg-secondary, transparent);
}
.us-card.disabled {
  opacity: 0.6;
}
.us-card-main {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1;
}
.us-card-title-row {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  flex-wrap: wrap;
  min-width: 0;
}
.us-card-name {
  font-weight: 600;
  font-size: var(--text-md);
  word-break: break-word;
}
.us-card-version,
.us-card-ns {
  color: var(--text-secondary);
  font-size: var(--text-xs);
}
.us-card-desc {
  color: var(--text-secondary);
  font-size: var(--text-sm);
  line-height: 1.5;
  word-break: break-word;
}
.us-card-meta {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
  color: var(--text-secondary);
  font-size: var(--text-xs);
}
.us-card-warn {
  color: var(--text-warning);
  font-size: var(--text-xs);
  line-height: 1.5;
  word-break: break-word;
}

.us-card-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-2);
  flex-shrink: 0;
}
.us-toggle {
  display: flex;
  align-items: center;
  gap: 5px;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  cursor: pointer;
  white-space: nowrap;
}

.us-card-wrap {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.us-history-drawer {
  padding: 10px 12px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md, 6px);
  background: var(--bg-secondary, transparent);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.us-history-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.us-history-title {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-secondary);
}
.us-history-empty {
  font-size: var(--text-xs);
  color: var(--text-secondary);
  padding: 4px 0;
}
.us-history-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.us-history-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary, rgba(128, 128, 128, 0.08));
}
.us-history-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
.us-history-ver {
  font-weight: 600;
  font-family: var(--font-mono, monospace);
  color: var(--text-accent);
}
.us-history-reason {
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--bg-secondary, transparent);
}
.us-history-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}
.us-history-preview {
  width: 100%;
  max-height: 220px;
  overflow: auto;
  margin: 4px 0 0;
  padding: 8px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-primary);
  color: var(--text-primary);
  font-family: var(--font-mono, monospace);
  font-size: var(--text-xs);
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-all;
}
.userscripts-editor {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md, 6px);
}
.userscripts-editor-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
}
.userscripts-editor-title {
  font-weight: 600;
  font-size: var(--text-md);
}
.userscripts-editor-foot {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
}
</style>
