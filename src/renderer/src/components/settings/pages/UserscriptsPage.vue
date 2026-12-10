<template>
  <SettingPage
    :title="t('settingsV2.nav.userscripts')"
    :subtitle="t('settingsV2.ext.subtitle')"
    :breadcrumbs="[
      { label: t('settingsV2.groups.extensions') },
      { label: t('settingsV2.nav.userscripts') }
    ]"
    width="wide"
    :compact="compact"
    setting-id="extensions.userscripts"
  >
    <template #actions>
      <span class="us-count">{{ t('settingsV2.ext.listCount', { count: scripts.length }) }}</span>
    </template>

    <!-- 安装 / 目录工具条 -->
    <div
      ref="installEl"
      class="us-bar"
      data-setting-id="extensions.userscripts.install"
      :class="{ 'us-pulse': installPulse }"
    >
      <button type="button" class="us-btn us-btn-primary" :disabled="busy" @click="installFromFile">
        <Icon name="upload" :size="13" />
        <span>{{ t('settingsV2.ext.importFile') }}</span>
      </button>
      <button type="button" class="us-btn" :disabled="busy" @click="showPaste = !showPaste">
        <Icon name="code" :size="13" />
        <span>{{ showPaste ? t('settingsV2.ext.pasteCancel') : t('settingsV2.ext.pasteInstall') }}</span>
      </button>
      <button type="button" class="us-btn" :disabled="busy" @click="showUrl = !showUrl">
        <Icon name="globe" :size="13" />
        <span>{{ t('settingsV2.ext.urlInstall') }}</span>
      </button>

      <span class="us-bar-spacer" />

      <div
        ref="dirEl"
        class="us-bar-group"
        data-setting-id="extensions.userscripts.directory"
        :class="{ 'us-pulse': dirPulse }"
      >
        <button type="button" class="us-btn" :disabled="busy" @click="openDir">
          <Icon name="folder" :size="13" />
          <span>{{ t('settingsV2.ext.openDir') }}</span>
        </button>
        <button type="button" class="us-btn" :disabled="busy" @click="rescan">
          <Icon name="refresh" :size="13" />
          <span>{{ t('settingsV2.ext.rescan') }}</span>
        </button>
      </div>
    </div>

    <!-- 粘贴安装 -->
    <div v-if="showPaste" class="us-form">
      <textarea
        v-model="pasteText"
        class="us-textarea"
        spellcheck="false"
        :placeholder="t('settingsV2.ext.pastePlaceholder')"
      />
      <div class="us-form-foot">
        <span class="us-hint">{{ t('settingsV2.ext.pasteHint') }}</span>
        <button
          type="button"
          class="us-btn us-btn-primary"
          :disabled="busy || !pasteText.trim()"
          @click="installFromText"
        >
          {{ t('settingsV2.ext.install') }}
        </button>
      </div>
    </div>

    <!-- URL 安装 -->
    <div v-if="showUrl" class="us-form">
      <div class="us-form-row">
        <input
          v-model="urlInput"
          type="url"
          class="us-input"
          spellcheck="false"
          :placeholder="t('settingsV2.ext.urlPlaceholder')"
          @keydown.enter="installFromUrl"
        />
        <button
          type="button"
          class="us-btn us-btn-primary"
          :disabled="busy || !urlInput.trim()"
          @click="installFromUrl"
        >
          {{ busy ? t('settingsV2.ext.urlFetching') : t('settingsV2.ext.urlInstallAction') }}
        </button>
      </div>
      <span class="us-hint">{{ t('settingsV2.ext.urlHint') }}</span>
    </div>

    <div v-if="message" class="us-msg" :class="{ 'is-error': messageIsError }">
      <Icon :name="messageIsError ? 'info' : 'check'" :size="13" />
      <span>{{ message }}</span>
    </div>

    <div class="us-layout">
      <!-- 左：脚本列表 -->
      <aside
        ref="listEl"
        class="us-pane us-list"
        data-setting-id="extensions.userscripts.list"
        :class="{ 'us-pulse': listPulse }"
      >
        <header class="us-pane-head">
          <span class="us-pane-title">{{ t('settingsV2.ext.listTitle') }}</span>
          <span class="us-pane-sub">{{ t('settingsV2.ext.enableHint') }}</span>
        </header>

        <div v-if="loading" class="us-pane-empty">{{ t('common.loading') }}</div>
        <div v-else-if="scripts.length === 0" class="us-pane-empty">
          <span>{{ t('settingsV2.ext.listEmpty') }}</span>
          <span class="us-hint">{{ t('settingsV2.ext.listEmptyHint') }}</span>
        </div>
        <div v-else class="us-rows" role="list" :aria-label="t('settingsV2.ext.listTitle')">
          <div
            v-for="script in scripts"
            :key="script.id"
            class="us-row"
            :class="{ 'is-active': script.id === selectedId, 'is-off': !script.enabled }"
            role="listitem"
          >
            <!--
              行选中用一个真实的 button（绝对定位铺满整行）承载：
              - 不再用 role="listbox"/"option" 包裹 role="switch"（listbox 的子项只能是 option）；
              - 行上不再挂 keydown，避免抢走内部开关的 Enter / Space。
            -->
            <button
              type="button"
              class="us-row-select"
              :aria-current="script.id === selectedId ? 'true' : undefined"
              @click="select(script.id)"
            >
              <span class="us-sr-only">{{ t('settingsV2.ext.selectScript', { name: script.meta.name }) }}</span>
            </button>
            <div class="us-row-main">
              <div class="us-row-title">
                <span class="us-row-name">{{ script.meta.name }}</span>
                <span v-if="script.meta.version" class="us-row-ver">v{{ script.meta.version }}</span>
              </div>
              <div class="us-row-meta">
                <span>{{ t('settingsV2.ext.ruleCountShort', { count: script.meta.matches.length + script.meta.includes.length }) }}</span>
                <span class="us-row-time">{{ formatTime(script.mtime) }}</span>
                <span>{{ formatSize(script.size) }}</span>
                <span v-if="backupCounts[script.id]" class="us-row-badge">
                  {{ t('settingsV2.ext.badgeHistory', { count: backupCounts[script.id] }) }}
                </span>
              </div>
              <div v-if="script.cacheError" class="us-row-warn">{{ script.cacheError }}</div>
            </div>
            <span class="us-row-switch">
              <SettingSwitch
                :model-value="script.enabled"
                :aria-label="t('settingsV2.ext.enableLabelNamed', { name: script.meta.name })"
                :disabled="busy"
                @update:model-value="(value) => toggleEnabled(script, value)"
              />
            </span>
          </div>
        </div>
      </aside>

      <!-- 右：详情 / 编辑器 / 历史版本 -->
      <section class="us-pane us-detail">
        <template v-if="current">
          <header class="us-detail-head">
            <div class="us-detail-title">
              <span class="us-detail-name">{{ current.meta.name }}</span>
              <span v-if="current.meta.version" class="us-row-ver">v{{ current.meta.version }}</span>
              <SettingStatusPill
                v-if="dirty"
                status="warning"
                :label="t('settingsV2.ext.dirty')"
                size="sm"
              />
            </div>
            <SettingSegmented
              v-model="detailTab"
              :options="tabOptions"
              :aria-label="t('settingsV2.ext.tabAria')"
            />
          </header>

          <div class="us-detail-meta">
            <span v-if="current.meta.namespace">{{ current.meta.namespace }}</span>
            <span v-if="current.meta.author">{{ current.meta.author }}</span>
            <span>{{ t('settingsV2.ext.ruleCount', { count: current.meta.matches.length + current.meta.includes.length }) }}</span>
            <span>{{ formatSize(current.size) }}</span>
            <span>{{ formatTime(current.mtime) }}</span>
            <span class="us-detail-actions">
              <button type="button" class="us-link-btn" :disabled="busy" @click="refreshCache(current)">
                <Icon name="refresh" :size="11" />
                <span>{{ t('settingsV2.ext.refreshCache') }}</span>
              </button>
              <button
                type="button"
                class="us-link-btn us-link-danger"
                :disabled="busy"
                @click="removeScript(current)"
              >
                <Icon name="trash" :size="11" />
                <span>{{ t('settingsV2.ext.remove') }}</span>
              </button>
            </span>
          </div>
          <p v-if="current.meta.description" class="us-detail-desc">{{ current.meta.description }}</p>

          <!-- 源码 -->
          <div v-show="detailTab === 'source'" class="us-source">
            <div
              ref="editorEl"
              class="us-editor"
              data-setting-id="extensions.userscripts.editor"
              :class="{ 'us-pulse': editorPulse }"
            >
              <div ref="monacoEl" class="us-monaco" />
            </div>
            <footer
              ref="saveEl"
              class="us-source-foot"
              data-setting-id="extensions.userscripts.save"
              :class="{ 'us-pulse': savePulse }"
            >
              <span class="us-hint">{{ t('settingsV2.ext.saveHint') }}</span>
              <button type="button" class="us-btn" :disabled="busy || !dirty" @click="discard">
                {{ t('settingsV2.ext.discard') }}
              </button>
              <button
                type="button"
                class="us-btn us-btn-primary"
                :disabled="busy || !dirty"
                @click="save"
              >
                {{ saving ? t('settingsV2.ext.saving') : t('common.save') }}
              </button>
            </footer>
          </div>

          <!-- 历史版本 -->
          <div
            v-show="detailTab === 'history'"
            ref="historyEl"
            class="us-history"
            data-setting-id="extensions.userscripts.history"
            :class="{ 'us-pulse': historyPulse }"
          >
            <header class="us-history-head">
              <div class="us-history-head-text">
                <span class="us-pane-title">{{ t('settingsV2.ext.historyTitle') }}</span>
                <span class="us-pane-sub">{{ t('settingsV2.ext.historyCount', { count: backups.length }) }}</span>
              </div>
              <button
                ref="snapshotEl"
                type="button"
                class="us-btn"
                data-setting-id="extensions.userscripts.snapshot"
                :class="{ 'us-pulse': snapshotPulse }"
                :disabled="busy"
                @click="createSnapshot"
              >
                <Icon name="plus" :size="12" />
                <span>{{ t('settingsV2.ext.snapshotNow') }}</span>
              </button>
            </header>
            <span class="us-hint">{{ t('settingsV2.ext.historyLimit', { count: MAX_USERSCRIPT_BACKUPS }) }}</span>

            <div v-if="backupsLoading" class="us-pane-empty">{{ t('common.loading') }}</div>
            <div v-else-if="backups.length === 0" class="us-pane-empty">
              {{ t('settingsV2.ext.historyEmpty') }}
            </div>
            <div
              v-else
              ref="restoreEl"
              class="us-history-list"
              data-setting-id="extensions.userscripts.restore"
              :class="{ 'us-pulse': restorePulse }"
            >
              <div v-for="backup in backups" :key="backup.backupId" class="us-history-row">
                <div class="us-history-meta">
                  <span class="us-history-ver">
                    {{ backup.version ? `v${backup.version}` : t('settingsV2.ext.historyNoVersion') }}
                  </span>
                  <span class="us-history-time">{{ formatTime(backup.createdAt) }}</span>
                  <span v-if="backup.reason" class="us-history-reason">{{ reasonLabel(backup.reason) }}</span>
                  <span class="us-history-size">{{ formatSize(backup.size) }}</span>
                </div>
                <div class="us-history-actions">
                  <button
                    type="button"
                    class="us-btn us-btn-sm"
                    :disabled="busy"
                    @click="togglePreview(backup)"
                  >
                    {{ previewId === backup.backupId ? t('settingsV2.ext.previewHide') : t('settingsV2.ext.preview') }}
                  </button>
                  <button
                    type="button"
                    class="us-btn us-btn-sm us-btn-primary"
                    :disabled="busy"
                    @click="restoreBackup(backup)"
                  >
                    {{ t('settingsV2.ext.restore') }}
                  </button>
                  <button
                    type="button"
                    class="us-btn us-btn-sm us-btn-danger"
                    :disabled="busy"
                    @click="deleteBackup(backup)"
                  >
                    {{ t('common.delete') }}
                  </button>
                </div>
                <pre v-if="previewId === backup.backupId" class="us-history-preview">{{ previewSource }}</pre>
              </div>
            </div>
          </div>
        </template>

        <div v-else class="us-pane-empty us-detail-empty">
          <span>{{ t('settingsV2.ext.detailEmptyTitle') }}</span>
          <span class="us-hint">{{ t('settingsV2.ext.detailEmptyHint') }}</span>
        </div>
      </section>
    </div>

    <SettingDirtyBar
      :visible="dirty"
      :saving="saving"
      @save="save"
      @discard="discard"
    />
  </SettingPage>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import * as monaco from 'monaco-editor'
import type {
  UserScriptBackupEntry,
  UserScriptDetail,
  UserScriptSummary
} from '@shared/userscripts'
import { MAX_USERSCRIPT_BACKUPS } from '@shared/userscripts'
import { useUIStore } from '../../../stores/ui'
import { useSettingsStore } from '../../../stores/settings'
import { acquireModel, releaseModel } from '../../../utils/monacoModels'
import { ensureMirMonacoThemes, getMonacoThemeName } from '../../../utils/monacoTheme'
import { useSettingHighlight } from '../../../composables/useSettingHighlight'
import SettingPage from '../ui/SettingPage.vue'
import SettingSwitch from '../ui/SettingSwitch.vue'
import SettingSegmented from '../ui/SettingSegmented.vue'
import SettingStatusPill from '../ui/SettingStatusPill.vue'
import SettingDirtyBar from '../ui/SettingDirtyBar.vue'
import Icon from '../../ui/Icon.vue'

const { t } = useI18n()
const uiStore = useUIStore()
const settingsStore = useSettingsStore()

const compact = computed(() => uiStore.settingsLivePreview)

/* ── 高亮锚点（与 settings/registry.ts 的 [Phase2-B] 条目 id 一一对应） ────── */

const { el: installEl, isHighlighted: installPulse } = useSettingHighlight(
  () => 'extensions.userscripts.install'
)
const { el: dirEl, isHighlighted: dirPulse } = useSettingHighlight(
  () => 'extensions.userscripts.directory'
)
const { el: listEl, isHighlighted: listPulse } = useSettingHighlight(
  () => 'extensions.userscripts.list'
)
const { el: editorEl, isHighlighted: editorPulse } = useSettingHighlight(
  () => 'extensions.userscripts.editor'
)
const { el: saveEl, isHighlighted: savePulse } = useSettingHighlight(
  () => 'extensions.userscripts.save'
)
const { el: historyEl, isHighlighted: historyPulse } = useSettingHighlight(
  () => 'extensions.userscripts.history'
)
const { el: snapshotEl, isHighlighted: snapshotPulse } = useSettingHighlight(
  () => 'extensions.userscripts.snapshot'
)
const { el: restoreEl, isHighlighted: restorePulse } = useSettingHighlight(
  () => 'extensions.userscripts.restore'
)

/* ── 状态 ─────────────────────────────────────────────────────────────── */

const scripts = ref<UserScriptSummary[]>([])
const selectedId = ref<string | null>(null)
const current = ref<UserScriptDetail | null>(null)
const loading = ref(true)
const busy = ref(false)
const saving = ref(false)
const errorMsg = ref('')
const noticeMsg = ref('')

const showPaste = ref(false)
const pasteText = ref('')
const showUrl = ref(false)
const urlInput = ref('')

const detailTab = ref<'source' | 'history'>('source')
const tabOptions = computed(() => [
  { value: 'source' as const, label: t('settingsV2.ext.tabSource'), icon: 'code' },
  { value: 'history' as const, label: t('settingsV2.ext.tabHistory'), icon: 'timer' }
])

const dirty = ref(false)
const cleanSource = ref('')

const backups = ref<UserScriptBackupEntry[]>([])
const backupsLoading = ref(false)
const backupCounts = ref<Record<string, number>>({})
const previewId = ref<string | null>(null)
const previewSource = ref('')

const message = computed(() => errorMsg.value || noticeMsg.value)
const messageIsError = computed(() => Boolean(errorMsg.value))

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleString()
}

const REASON_KEYS: Record<string, string> = {
  'before-save': 'settingsV2.ext.reasonSave',
  'before-reinstall': 'settingsV2.ext.reasonReinstall',
  'before-restore': 'settingsV2.ext.reasonRestore',
  'before-remove': 'settingsV2.ext.reasonRemove',
  manual: 'settingsV2.ext.reasonManual'
}

function reasonLabel(reason: string): string {
  const key = REASON_KEYS[reason]
  return key ? t(key) : reason
}

async function run<T>(fn: () => Promise<T>): Promise<T | null> {
  errorMsg.value = ''
  noticeMsg.value = ''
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

/* ── Monaco：model 生命周期 ───────────────────────────────────────────────
 *
 * Monaco 不会自己回收 model（见 utils/monacoModels.ts 顶部注释），设置面板会被
 * 反复开关，所以这里严格复用它的引用计数封装：
 *   - 每个脚本一个固定 model URI（`/__mir_settings__/userscripts/<id>.user.js`），
 *     切换脚本时先 `editor.setModel(next)` 再 `releaseModel(prevKey)`；
 *   - 引用计数归零 → 该 model 被 dispose，`monaco.editor.getModels().length` 不增长；
 *   - 组件卸载时 `detachModel()`（`setModel(null)` → `releaseModel()`）→ `editor.dispose()`，
 *     模型与编辑器实例都清干净。
 * 只读复用 monacoModels.ts，不修改它（它是 FileTab / EditorTab 的共享底座）。
 */

/** 合成路径：绝不会与项目里的真实文件同名（真实路径是 /Users/... 这类绝对路径）。 */
const MODEL_URI_PREFIX = '/__mir_settings__/userscripts/'

function modelPathFor(scriptId: string): string {
  return `${MODEL_URI_PREFIX}${scriptId}.user.js`
}

const monacoEl = ref<HTMLDivElement | null>(null)
let editor: monaco.editor.IStandaloneCodeEditor | null = null
/** 创建 editor 时用的容器元素：v-if 分支重新渲染会换新 DOM，旧实例必须重建。 */
let editorContainer: HTMLElement | null = null
let model: monaco.editor.ITextModel | null = null
/** 当前持有的 model key（acquire 过、待 release 的那一个）。 */
let acquiredPath: string | null = null
let resizeObs: ResizeObserver | null = null

function ensureEditor(): void {
  // 容器换了（v-if="current" 从空态 → 有选中脚本）：旧实例挂在已卸载的 DOM 上，
  // 直接复用会得到一个看不见的编辑器，所以先 dispose 再重建。
  if (editor && editorContainer !== monacoEl.value) {
    resizeObs?.disconnect()
    resizeObs = null
    editor.dispose()
    editor = null
    editorContainer = null
  }
  if (editor || !monacoEl.value) return
  ensureMirMonacoThemes(monaco)
  const wrap = (settingsStore.settings.editorWordWrap || 'on') as
    | 'off'
    | 'on'
    | 'wordWrapColumn'
    | 'bounded'
  editor = monaco.editor.create(monacoEl.value, {
    theme: getMonacoThemeName(settingsStore.settings.themePreset, settingsStore.settings.theme),
    fontSize: settingsStore.settings.fontSize,
    minimap: { enabled: false },
    automaticLayout: false,
    scrollBeyondLastLine: false,
    lineNumbers: 'on',
    glyphMargin: false,
    folding: true,
    renderWhitespace: 'none',
    tabSize: 2,
    wordWrap: wrap,
    wordWrapColumn: settingsStore.settings.editorWordWrapColumn || 80
  })
  editor.onDidChangeModelContent(() => {
    const value = model?.getValue() ?? ''
    dirty.value = value !== cleanSource.value
  })
  resizeObs = new ResizeObserver(() => editor?.layout())
  resizeObs.observe(monacoEl.value)
  editorContainer = monacoEl.value
}

/** 把某个脚本的源码挂到编辑器上；旧的 model 立即释放（引用计数 -1）。 */
function attachModel(scriptId: string, source: string): void {
  const path = modelPathFor(scriptId)
  const samePath = acquiredPath === path && model !== null
  ensureEditor()
  if (!editor) return
  if (samePath && model) {
    if (model.getValue() !== source) model.setValue(source)
    // 容器重建后（空态 → 选中）新实例可能还没挂上这个 model
    if (editor.getModel() !== model) editor.setModel(model)
    return
  }
  const next = acquireModel(path, source, 'javascript')
  if (next.getValue() !== source) next.setValue(source)
  const prevPath = acquiredPath
  editor.setModel(next) // 旧 model 在这里被 detach，releaseModel 才能 dispose 它
  model = next
  acquiredPath = path
  if (prevPath && prevPath !== path) releaseModel(prevPath)
  logModelCount('attach')
}

function detachModel(): void {
  editor?.setModel(null)
  model = null
  if (acquiredPath) {
    releaseModel(acquiredPath)
    acquiredPath = null
  }
  logModelCount('detach')
}

/**
 * 泄漏自检：DevTools 里执行 `__mirUserscriptEditorModels()` 可列出当前全部 model URI，
 * 反复开关设置面板 / 反复切换脚本后数量应保持恒定（本页最多 1 个）。
 */
const DEV_INSPECTOR_KEY = '__mirUserscriptEditorModels'

function logModelCount(stage: string): void {
  if (!import.meta.env.DEV) return
  // eslint-disable-next-line no-console
  console.debug(`[settings/userscripts] ${stage} → monaco models:`, monaco.editor.getModels().length)
}

/* ── 数据加载 ─────────────────────────────────────────────────────────── */

async function refreshBackupCounts(): Promise<void> {
  try {
    const all = await window.electronAPI.userscriptsListBackups()
    const counts: Record<string, number> = {}
    for (const backup of all) counts[backup.scriptId] = (counts[backup.scriptId] ?? 0) + 1
    backupCounts.value = counts
  } catch {
    /* 统计失败不影响主流程 */
  }
}

async function loadBackups(scriptId: string | null = selectedId.value): Promise<void> {
  if (!scriptId) {
    backups.value = []
    return
  }
  backupsLoading.value = true
  try {
    const list = await window.electronAPI.userscriptsListBackups(scriptId)
    backups.value = list
    backupCounts.value = { ...backupCounts.value, [scriptId]: list.length }
  } catch {
    backups.value = []
  } finally {
    backupsLoading.value = false
  }
  // 历史行（`extensions.userscripts.restore` 锚点）是条件渲染的，数据到位后才存在。
  repulseIfHighlighted()
}

async function loadDetail(scriptId: string): Promise<void> {
  try {
    const detail = await window.electronAPI.userscriptsDetail(scriptId)
    if (!detail) {
      current.value = null
      detachModel()
      return
    }
    current.value = detail
    cleanSource.value = detail.source
    // 先等 v-if="current" 的分支渲染完，monacoEl 才有真实 DOM（首次挂载时它是 null）。
    await nextTick()
    attachModel(scriptId, detail.source)
    dirty.value = false
    previewId.value = null
    previewSource.value = ''
    editor?.layout()
    // 编辑器 / 历史 tab 的锚点同样只在选中脚本后才渲染，这里补触发一次定位脉冲。
    repulseIfHighlighted()
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : String(e)
  }
}

/** 列表刷新 + 选中项收敛（安装 / 恢复 / 卸载 / 保存后统一走这里）。 */
async function reload(preferId?: string): Promise<void> {
  const list = await window.electronAPI.userscriptsList()
  scripts.value = list
  void refreshBackupCounts()
  const target =
    (preferId && list.some((s) => s.id === preferId) ? preferId : null) ?? list[0]?.id ?? null
  if (!target) {
    selectedId.value = null
    current.value = null
    backups.value = []
    detachModel()
    return
  }
  const changed = target !== selectedId.value
  selectedId.value = target
  await loadDetail(target)
  if (changed) await loadBackups(target)
}

async function bootstrap(): Promise<void> {
  loading.value = true
  try {
    const list = await window.electronAPI.userscriptsList()
    scripts.value = list
    void refreshBackupCounts()
    const first = list[0]?.id ?? null
    if (first) {
      selectedId.value = first
      await loadDetail(first)
      await loadBackups(first)
    }
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
}

/* ── 选中 / 编辑 ──────────────────────────────────────────────────────── */

function confirmDiscard(): boolean {
  if (!dirty.value) return true
  return window.confirm(
    t('settingsV2.ext.discardConfirm', { name: current.value?.meta.name ?? '' })
  )
}

async function select(scriptId: string): Promise<void> {
  if (scriptId === selectedId.value) return
  if (!confirmDiscard()) return
  selectedId.value = scriptId
  detailTab.value = 'source'
  await loadDetail(scriptId)
  await loadBackups(scriptId)
}

function discard(): void {
  if (!model) return
  model.setValue(cleanSource.value)
  dirty.value = false
}

async function save(): Promise<void> {
  const detail = current.value
  if (!detail || !model || saving.value) return
  const source = model.getValue()
  saving.value = true
  errorMsg.value = ''
  noticeMsg.value = ''
  try {
    const saved = await window.electronAPI.userscriptsSave(detail.id, source)
    cleanSource.value = source
    dirty.value = false
    noticeMsg.value = t('settingsV2.ext.saved', { name: saved.meta.name })
    // @name / @namespace 改动会换 id：换 id 时旧 model 必须换 key 重建
    await reload(saved.id)
    await loadBackups(saved.id)
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : String(e)
  } finally {
    saving.value = false
  }
}

/* ── 安装 / 维护动作 ──────────────────────────────────────────────────── */

/** 只刷新列表（与快照计数），不动当前选中的脚本与编辑器内容。 */
async function refreshList(): Promise<void> {
  try {
    scripts.value = await window.electronAPI.userscriptsList()
  } catch (e) {
    errorMsg.value = e instanceof Error ? e.message : String(e)
  }
  void refreshBackupCounts()
}

/**
 * 安装完成后的收敛策略（防静默丢数据）：
 *   - 编辑器里有未保存改动 → **只刷新列表**，绝不切走/重载当前脚本（更不覆盖编辑器内容）；
 *   - 没有改动 → 才自动切到刚安装的脚本（无风险）。
 * 与旧组件对齐（旧 install 也只 `load()` 列表、不动编辑区），且这里做得更明确。
 */
async function afterInstall(preferId?: string): Promise<void> {
  if (dirty.value) {
    await refreshList()
    noticeMsg.value = t('settingsV2.ext.installedKeepEditing', {
      name: current.value?.meta.name ?? ''
    })
    return
  }
  await reload(preferId)
}

async function installFromFile(): Promise<void> {
  const added = await run(() => window.electronAPI.userscriptsInstallFromFile())
  if (!added || added.length === 0) return
  noticeMsg.value = t('settingsV2.ext.installedCount', { count: added.length })
  await afterInstall(added[0]?.id)
}

async function installFromText(): Promise<void> {
  const text = pasteText.value
  if (!text.trim()) return
  const summary = await run(() => window.electronAPI.userscriptsInstall(text))
  if (!summary) return
  pasteText.value = ''
  showPaste.value = false
  noticeMsg.value = t('settingsV2.ext.installedOne', { name: summary.meta.name })
  await afterInstall(summary.id)
}

async function installFromUrl(): Promise<void> {
  const url = urlInput.value.trim()
  if (!url) return
  const source = await run(async () => {
    const res = await fetch(url, { credentials: 'omit' })
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`)
    return res.text()
  })
  if (!source) return
  const summary = await run(() => window.electronAPI.userscriptsInstall(source))
  if (!summary) return
  urlInput.value = ''
  showUrl.value = false
  noticeMsg.value = t('settingsV2.ext.installedOne', { name: summary.meta.name })
  await afterInstall(summary.id)
}

async function openDir(): Promise<void> {
  await run(() => window.electronAPI.userscriptsOpenDir())
}

async function rescan(): Promise<void> {
  const list = await run(() => window.electronAPI.userscriptsRescan())
  if (!list) return
  scripts.value = list
  noticeMsg.value = t('settingsV2.ext.rescanDone', { count: list.length })
  void refreshBackupCounts()
}

async function toggleEnabled(script: UserScriptSummary, enabled: boolean): Promise<void> {
  const updated = await run(() => window.electronAPI.userscriptsSetEnabled(script.id, enabled))
  if (!updated) return
  const idx = scripts.value.findIndex((s) => s.id === script.id)
  if (idx >= 0) scripts.value[idx] = updated
}

async function refreshCache(script: UserScriptSummary): Promise<void> {
  const updated = await run(() => window.electronAPI.userscriptsRefreshCache(script.id))
  if (!updated) return
  noticeMsg.value = updated.cacheError
    ? updated.cacheError
    : t('settingsV2.ext.cacheReady', { name: updated.meta.name })
  const idx = scripts.value.findIndex((s) => s.id === script.id)
  if (idx >= 0) scripts.value[idx] = updated
}

async function removeScript(script: UserScriptSummary): Promise<void> {
  if (!window.confirm(t('settingsV2.ext.removeConfirm', { name: script.meta.name }))) return
  const done = await run(async () => {
    await window.electronAPI.userscriptsRemove(script.id)
    return true
  })
  if (!done) return
  noticeMsg.value = t('settingsV2.ext.removed', { name: script.meta.name })
  if (selectedId.value === script.id) {
    selectedId.value = null
    current.value = null
    detachModel()
  }
  await reload()
}

/* ── 历史版本 ─────────────────────────────────────────────────────────── */

async function createSnapshot(): Promise<void> {
  const scriptId = selectedId.value
  const detail = current.value
  if (!scriptId || !detail) return
  const created = await run(() => window.electronAPI.userscriptsBackup(scriptId))
  if (!created) return
  noticeMsg.value = t('settingsV2.ext.snapshotCreated', { name: detail.meta.name })
  await loadBackups(scriptId)
}

async function togglePreview(backup: UserScriptBackupEntry): Promise<void> {
  if (previewId.value === backup.backupId) {
    previewId.value = null
    previewSource.value = ''
    return
  }
  const detail = await run(() => window.electronAPI.userscriptsBackupDetail(backup.backupId))
  if (!detail) return
  previewId.value = backup.backupId
  previewSource.value = detail.source
}

async function restoreBackup(backup: UserScriptBackupEntry): Promise<void> {
  if (!window.confirm(t('settingsV2.ext.restoreConfirm'))) return
  if (!confirmDiscard()) return
  const restored = await run(() => window.electronAPI.userscriptsRestoreBackup(backup.backupId))
  if (!restored) return
  noticeMsg.value = t('settingsV2.ext.restored', {
    name: restored.meta.name,
    version: backup.version ? `v${backup.version}` : backup.backupId
  })
  previewId.value = null
  previewSource.value = ''
  await reload(restored.id)
  await loadBackups(restored.id)
}

async function deleteBackup(backup: UserScriptBackupEntry): Promise<void> {
  if (!window.confirm(t('settingsV2.ext.deleteBackupConfirm'))) return
  const done = await run(async () => {
    await window.electronAPI.userscriptsDeleteBackup(backup.backupId)
    return true
  })
  if (!done) return
  if (previewId.value === backup.backupId) {
    previewId.value = null
    previewSource.value = ''
  }
  await loadBackups()
}

/* ── 搜索高亮联动 / 设置同步 ──────────────────────────────────────────── */

const HISTORY_ANCHORS = new Set([
  'extensions.userscripts.history',
  'extensions.userscripts.snapshot',
  'extensions.userscripts.restore'
])

/**
 * 条件渲染的锚点（编辑器 / 历史 / 快照 / 恢复）只有在「选中了脚本」「快照列表非空」时
 * 才真正存在于 DOM；从搜索面板直接跳进来时，`useSettingHighlight` 首次 scrollIntoView
 * 可能落在空节点上。数据到位后重新请求同一个 id（store 会 bump seq）就能补上滚动与脉冲。
 */
function repulseIfHighlighted(): void {
  const id = uiStore.settingsHighlightId
  if (!id || !id.startsWith('extensions.userscripts.')) return
  uiStore.setSettingsHighlight(id)
}

// sync：必须先于 useSettingHighlight 的 scrollIntoView 切到历史 tab，
// 否则锚点元素还在 display:none 里，滚动与脉冲都不会发生。
// immediate：从搜索面板直接跳进来时，highlightId 在组件挂载前就已写入，
// 需要首次求值就把 tab 切对。
watch(
  () => uiStore.settingsHighlightId,
  (id) => {
    if (!id) return
    if (HISTORY_ANCHORS.has(id)) detailTab.value = 'history'
    else if (id === 'extensions.userscripts.editor' || id === 'extensions.userscripts.save') {
      detailTab.value = 'source'
    }
  },
  { flush: 'sync', immediate: true }
)

watch(detailTab, async () => {
  await nextTick()
  editor?.layout()
})

watch(
  () => [settingsStore.settings.themePreset, settingsStore.settings.theme] as const,
  ([preset, base]) => {
    ensureMirMonacoThemes(monaco)
    monaco.editor.setTheme(getMonacoThemeName(preset, base))
  }
)

watch(
  () => settingsStore.settings.fontSize,
  (size) => editor?.updateOptions({ fontSize: size })
)

watch(
  () => settingsStore.settings.editorWordWrap,
  (wrap) => editor?.updateOptions({ wordWrap: wrap || 'on' })
)

watch(
  () => settingsStore.settings.editorWordWrapColumn,
  (column) => editor?.updateOptions({ wordWrapColumn: column || 80 })
)

/* ── 生命周期 ─────────────────────────────────────────────────────────── */

onMounted(() => {
  void bootstrap()
  if (import.meta.env.DEV) {
    ;(window as unknown as Record<string, unknown>)[DEV_INSPECTOR_KEY] = () =>
      monaco.editor.getModels().map((m) => m.uri.toString())
  }
})

onBeforeUnmount(() => {
  resizeObs?.disconnect()
  resizeObs = null
  detachModel()
  editor?.dispose()
  editor = null
  editorContainer = null
  if (import.meta.env.DEV) {
    delete (window as unknown as Record<string, unknown>)[DEV_INSPECTOR_KEY]
  }
})
</script>

<style scoped>
.us-count {
  font-size: var(--text-xs);
  color: var(--text-faint);
}

/* ── 工具条 ─────────────────────────────────────────────────────────── */

.us-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-lg);
  background: var(--bg-secondary);
  box-shadow: var(--shadow-1);
}

.us-bar-spacer {
  flex: 1;
  min-width: 8px;
}

.us-bar-group {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.us-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  color: var(--text-primary);
  font-size: var(--text-xs);
  font-weight: 500;
  white-space: nowrap;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease,
    color var(--transition-fast) ease;
}

.us-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--border-strong);
}

.us-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

.us-btn-primary {
  border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  background: var(--accent-soft);
  color: var(--text-accent);
}

.us-btn-primary:hover:not(:disabled) {
  background: var(--accent-soft);
  filter: brightness(1.08);
}

.us-btn-sm {
  padding: 3px 8px;
  font-size: var(--text-2xs);
}

.us-btn-danger:hover:not(:disabled) {
  border-color: var(--text-danger);
  color: var(--text-danger);
}

/* ── 表单 / 消息 ────────────────────────────────────────────────────── */

.us-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-lg);
  background: var(--bg-secondary);
}

.us-form-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.us-form-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.us-input,
.us-textarea {
  width: 100%;
  padding: 6px 9px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  color: var(--text-primary);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: 1.5;
  box-sizing: border-box;
}

.us-input:focus,
.us-textarea:focus {
  border-color: var(--accent);
  outline: none;
}

.us-textarea {
  min-height: 104px;
  resize: vertical;
}

.us-hint {
  font-size: var(--text-2xs);
  line-height: var(--leading-xs);
  color: var(--text-faint);
}

.us-msg {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 10px;
  border-radius: var(--radius-sm);
  background: var(--bg-hover);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  line-height: 1.5;
  word-break: break-word;
}

.us-msg.is-error {
  background: var(--danger-soft);
  color: var(--text-danger);
}

/* ── 左右分栏 ───────────────────────────────────────────────────────── */

.us-layout {
  display: flex;
  gap: 14px;
  align-items: stretch;
  min-height: 0;
  height: clamp(440px, calc(100vh - 470px), 640px);
}

.us-pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-lg);
  background: var(--bg-secondary);
  box-shadow: var(--shadow-1);
  overflow: hidden;
}

.us-list {
  width: 264px;
  flex-shrink: 0;
}

.us-detail {
  flex: 1;
  padding: 12px 14px;
  gap: 8px;
}

.us-pane-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 12px;
  border-bottom: 1px solid var(--border-hairline);
  flex-shrink: 0;
}

.us-pane-title {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-primary);
}

.us-pane-sub {
  font-size: var(--text-2xs);
  color: var(--text-faint);
  white-space: nowrap;
}

.us-pane-empty {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 16px 12px;
  font-size: var(--text-xs);
  color: var(--text-secondary);
}

.us-detail-empty {
  flex: 1;
  align-items: center;
  justify-content: center;
  text-align: center;
}

/* ── 脚本列表 ───────────────────────────────────────────────────────── */

.us-rows {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 4px;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.us-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  transition: background var(--transition-fast) ease;
}

.us-row:hover {
  background: var(--bg-hover);
}

.us-row.is-active {
  background: var(--accent-soft);
}

/* 铺满整行的真实 button：Tab 可聚焦、Enter/Space 选中；内部开关是它的兄弟节点而非子节点。 */
.us-row-select {
  position: absolute;
  inset: 0;
  z-index: 0;
  padding: 0;
  border: none;
  background: transparent;
  border-radius: inherit;
  cursor: pointer;
}

.us-row-select:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

.us-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}

.us-row-switch {
  position: relative;
  z-index: 1;
  display: inline-flex;
  flex-shrink: 0;
}

.us-row.is-off .us-row-name {
  color: var(--text-secondary);
}

.us-row-main {
  position: relative;
  z-index: 1;
  /* 点击穿透到铺满整行的 .us-row-select，保留整行可点 */
  pointer-events: none;
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.us-row-title {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}

.us-row-name {
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.us-row.is-active .us-row-name {
  color: var(--text-accent);
}

.us-row-ver {
  flex-shrink: 0;
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  color: var(--text-faint);
}

.us-row-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: var(--text-2xs);
  color: var(--text-faint);
}

.us-row-badge {
  padding: 0 5px;
  border-radius: var(--radius-pill);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-subtle);
  color: var(--text-secondary);
}

.us-row-warn {
  font-size: var(--text-2xs);
  line-height: var(--leading-xs);
  color: var(--text-warning);
  word-break: break-word;
}

/* ── 详情头 ─────────────────────────────────────────────────────────── */

.us-detail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-shrink: 0;
}

.us-detail-title {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.us-detail-name {
  font-size: var(--text-md);
  font-weight: 600;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.us-detail-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  font-size: var(--text-2xs);
  color: var(--text-faint);
  flex-shrink: 0;
}

.us-detail-actions {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  margin-left: auto;
}

.us-link-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 2px;
  border: none;
  background: transparent;
  color: var(--text-faint);
  font-size: var(--text-2xs);
}

.us-link-btn:hover:not(:disabled) {
  color: var(--text-accent);
  background: transparent;
}

.us-link-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

.us-link-danger:hover:not(:disabled) {
  color: var(--text-danger);
}

.us-detail-desc {
  font-size: var(--text-xs);
  line-height: var(--leading-xs);
  color: var(--text-secondary);
  flex-shrink: 0;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

/* ── 编辑器 ─────────────────────────────────────────────────────────── */

.us-source {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  gap: 8px;
}

.us-editor {
  flex: 1;
  min-height: 0;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  overflow: hidden;
}

.us-monaco {
  width: 100%;
  height: 100%;
  min-height: 0;
}

.us-source-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex-shrink: 0;
}

.us-source-foot .us-hint {
  margin-right: auto;
}

/* ── 历史版本 ───────────────────────────────────────────────────────── */

.us-history {
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}

.us-history-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-shrink: 0;
}

.us-history-head-text {
  display: flex;
  align-items: baseline;
  gap: 8px;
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
  padding: 7px 9px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
}

.us-history-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: var(--text-2xs);
  color: var(--text-secondary);
}

.us-history-ver {
  font-family: var(--font-mono);
  font-weight: 600;
  color: var(--text-accent);
}

.us-history-reason {
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  background: var(--bg-secondary);
  color: var(--text-faint);
}

.us-history-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.us-history-preview {
  width: 100%;
  max-height: 240px;
  overflow: auto;
  margin: 2px 0 0;
  padding: 8px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-primary);
  color: var(--text-primary);
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-all;
}

/* ── 搜索跳转脉冲 ───────────────────────────────────────────────────── */

.us-pulse {
  animation: us-pulse 2s var(--ease-out);
}

@keyframes us-pulse {
  0% {
    box-shadow: inset 3px 0 0 var(--accent);
    background: var(--accent-soft);
  }
  70% {
    box-shadow: inset 3px 0 0 var(--accent);
    background: var(--accent-soft);
  }
  100% {
    box-shadow: inset 0 0 0 transparent;
    background: transparent;
  }
}

@media (max-width: 900px) {
  .us-layout {
    flex-direction: column;
    height: auto;
  }

  .us-list {
    width: 100%;
    max-height: 240px;
  }

  .us-editor {
    min-height: 320px;
  }
}
</style>
