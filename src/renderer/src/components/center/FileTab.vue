<template>
  <div class="file-tab">
    <DocumentPreview v-if="isDocPreview" :file-path="filePath" />
    <div v-else-if="loadError" class="file-tab-error">
      <div class="file-tab-error-title">
        {{ loadErrorIsNotFound ? t('mirPreview.fileNotFoundTitle', '文件不存在') : t('docPreview.failedTitle', '文档预览失败') }}
      </div>
      <div class="file-tab-error-desc">{{ loadError }}</div>
      <button type="button" class="file-tab-error-retry" @click="reloadFile">
        {{ t('mirPreview.reload', '刷新') }}
      </button>
    </div>
    <template v-else>
      <!-- Markdown 三态视图切换（轻量纯文字）：放在标签头部一行，不再 absolute 浮在内容右上角
           （避免压住 Monaco 右侧滚动条）。自定义标题栏内按钮必须 no-drag。 -->
      <div
        v-if="isMarkdown"
        class="md-view-bar"
        role="group"
        :aria-label="t('editor.viewModeLabel')"
      >
        <button
          v-for="mode in MARKDOWN_VIEW_MODES"
          :key="mode"
          type="button"
          class="md-view-btn"
          :class="{ active: viewMode === mode }"
          :aria-pressed="viewMode === mode"
          @click="setViewMode(mode)"
        >{{ t(viewModeLabelKey(mode)) }}</button>
      </div>
      <div
        class="editor-split"
        :class="{ 'show-preview': hasSplitPreview, 'md-preview-only': isPreviewOnly }"
      >
        <div ref="monacoEl" v-show="!isPreviewOnly" class="monaco-container" />
        <div v-if="showPreviewPane" class="split-preview-pane">
          <MarkdownPreview
            v-if="isMarkdown"
            ref="mdPreviewRef"
            :content="previewContent"
            fill-width
          />
          <DocumentPreview v-else :file-path="filePath" :reload-key="previewReloadKey" />
        </div>
      </div>
      <!-- 保存失败提示（乐观锁拒绝 / 未连接 / 权限…）：一行纯文字 + 「重新加载」纯文字操作 -->
      <div v-if="saveError" class="file-tab-save-error" role="alert">
        <span class="file-tab-save-error-text">{{ saveError }}</span>
        <button
          v-if="saveErrorStale"
          type="button"
          class="file-tab-save-error-action"
          @click="reloadFromDisk"
        >{{ t('fileTree.remoteReload', '重新加载') }}</button>
        <button
          type="button"
          class="file-tab-save-error-action"
          @click="saveError = ''"
        >{{ t('common.close', '关闭') }}</button>
      </div>
      <button
        v-if="isSourcePreview"
        class="preview-toggle-btn"
        :title="togglePreviewTitle"
        @click="togglePreview"
       :aria-label="togglePreviewTitle">{{ showPreview ? '📊' : '📖' }}</button>
    </template>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, onActivated, watch, computed, nextTick } from 'vue'
import * as monaco from 'monaco-editor'
import { useI18n } from 'vue-i18n'
import { useSettingsStore } from '../../stores/settings'
import { useTabStore } from '../../stores/tabs'
import { useProjectStore } from '../../stores/projects'
import { useRecentStore } from '../../stores/recent'
import { useFileMetaStore } from '../../stores/fileMeta'
import { readFileAware, writeFileAware, notifySaveError, isStaleRevisionError, remoteSaveErrorMessage } from '../../utils/remoteProjectIo'
import type { Tab } from '../../stores/tabs'
import { acquireModel, releaseModel } from '../../utils/monacoModels'
import { ensureMirMonacoThemes, getMonacoThemeName } from '../../utils/monacoTheme'
import { isSourceWithPreviewDocument, isPreviewableDocument } from '../../utils/docPreview'
import {
  MARKDOWN_VIEW_MODES,
  computeScrollRatio,
  isMarkdownFile,
  resolveInitialViewMode,
  viewModeLabelKey,
  type MarkdownViewMode
} from '../../composables/useMarkdownViewMode'
import MarkdownPreview from './MarkdownPreview.vue'
import DocumentPreview from './DocumentPreview.vue'

const { t } = useI18n()
const props = defineProps<{ tab: Tab }>()

const settingsStore = useSettingsStore()
const tabStore = useTabStore()
const projectStore = useProjectStore()
const fileMetaStore = useFileMetaStore()

const monacoEl = ref<HTMLDivElement | null>(null)
const mdPreviewRef = ref<InstanceType<typeof MarkdownPreview> | null>(null)
const modified = ref(false)
/** HTML/SVG 源码 + 预览的两态开关（三态改造只针对 Markdown，这条路径保持不变）。 */
const showPreview = ref(true)
/** Markdown 三态：纯编辑 / 左右分栏 / 纯预览。 */
const viewMode = ref<MarkdownViewMode>('split')
const previewContent = ref('')
const previewReloadKey = ref(0)
const loadError = ref('')
const loadErrorIsNotFound = ref(false)
/** 保存失败提示（乐观锁拒绝 / 未连接 / 权限…）——带一个「重新加载」入口 */
const saveError = ref('')
const saveErrorStale = ref(false)

const filePath = props.tab.filePath || ''
const fileName = filePath.split('/').pop() || filePath
const isSourcePreview = computed(() => isSourceWithPreviewDocument(filePath))
const isDocPreview = computed(() => isPreviewableDocument(filePath) && !isSourcePreview.value)
const isMarkdown = computed(() => isMarkdownFile(filePath))
/** 分栏（左右同时可见）：Markdown 看三态，HTML/SVG 看旧两态开关。 */
const hasSplitPreview = computed(() =>
  isMarkdown.value ? viewMode.value === 'split' : isSourcePreview.value && showPreview.value
)
/** 纯预览：Monaco 用 v-show 隐藏（不卸载，保住 undo 栈与 model refcount）。 */
const isPreviewOnly = computed(() => isMarkdown.value && viewMode.value === 'preview')
/** 预览 pane 是否渲染（分栏或纯预览）。 */
const showPreviewPane = computed(() =>
  isMarkdown.value ? viewMode.value !== 'edit' : isSourcePreview.value && showPreview.value
)
/** Markdown 预览是否活着（决定要不要同步内容）。 */
const mdPreviewActive = computed(() => isMarkdown.value && viewMode.value !== 'edit')
const togglePreviewTitle = computed(() => {
  if (isSourcePreview.value) {
    return showPreview.value ? t('docPreview.source') : t('docPreview.preview')
  }
  return showPreview.value ? t('editor.hidePreview') : t('editor.showPreview')
})

let editor: monaco.editor.IStandaloneCodeEditor | null = null
let model: monaco.editor.ITextModel | null = null
let resizeObs: ResizeObserver | null = null
let autoSaveTimer: number | null = null
/** 预览内容同步的 debounce（避免每键 model.getValue() 整篇拷贝）。 */
let previewSyncTimer: number | null = null
/** 编辑器 → 预览 单向同步滚动的节流器。 */
let scrollSyncTimer: number | null = null
let cleanContent = ''
// Track the live word-wrap state per editor instance so toggle is reliable.
// (Monaco's getOption returns the string value, but comparing against the
// internal enum is fragile — we track it ourselves instead.)
let currentWordWrap: 'off' | 'on' | 'wordWrapColumn' | 'bounded' = 'on'

async function loadAndInitFile() {
  if (!filePath || isDocPreview.value) return
  loadError.value = ''
  loadErrorIsNotFound.value = false
  try {
    const encoding = props.tab.encoding || fileMetaStore.get(filePath)?.encoding
    // 远程项目分流：走 remote:fs-readfile（读到的 revision 会缓存，保存时做乐观锁）
    const { content, encoding: detectedEncoding } = await readFileAware(
      filePath,
      projectStore.projects,
      encoding
    )
    if (!props.tab.encoding && detectedEncoding) {
      tabStore.updateTab(props.tab.projectId, props.tab.id, { encoding: detectedEncoding })
    }
    await nextTick()
    initEditor(content)
    try { useRecentStore().touchFile(filePath, props.tab.projectId) } catch { /* ignore */ }
  } catch (e) {
    const rawMsg = e instanceof Error ? e.message : String(e)
    const isNotFound = /\bENOENT\b|no such file or directory/i.test(rawMsg)
    loadErrorIsNotFound.value = isNotFound
    loadError.value = isNotFound
      ? t('mirPreview.fileNotFoundDesc', { path: filePath })
      : rawMsg
    console.error('Failed to open file', filePath, e)
  }
}

function reloadFile() {
  void loadAndInitFile()
}

onMounted(async () => {
  if (!filePath) return
  if (isDocPreview.value) {
    try { useRecentStore().touchFile(filePath, props.tab.projectId) } catch { /* ignore */ }
    return
  }
  await loadAndInitFile()
  window.addEventListener('editor-save', onEditorSave)
  window.addEventListener('editor-find', onEditorFind)
  window.addEventListener('mir-file-written', onExternalFileWritten)
})

async function onExternalFileWritten(e: Event) {
  const detail = (e as CustomEvent).detail as { path?: string } | undefined
  if (!detail?.path || detail.path !== filePath) return
  if (modified.value || !model) return
  try {
    const encoding = props.tab.encoding || fileMetaStore.get(filePath)?.encoding
    const { content } = await readFileAware(
      filePath,
      projectStore.projects,
      encoding
    )
    if (content !== model.getValue()) {
      cleanContent = content
      model.setValue(content)
      if (mdPreviewActive.value) {
        previewContent.value = content
      }
    }
  } catch {
    // ignore
  }
}

function onEditorSave(e: Event) {
  const detail = (e as CustomEvent).detail
  if (detail?.tabId !== props.tab.id) return
  save()
}

function onEditorFind(e: Event) {
  const detail = (e as CustomEvent).detail
  if (detail?.tabId !== props.tab.id) return
  editor?.getAction('actions.find')?.run()
}

function initEditor(content: string) {
  if (!monacoEl.value) return

  const lang = props.tab.languageOverride || fileMetaStore.get(filePath)?.languageOverride || detectLanguage(filePath)
  // Refcounted: split panes viewing the same file share one model; the last
  // one to close disposes it (Monaco never evicts models on its own).
  model = acquireModel(filePath, content, lang)
  if (model.getValue() !== content) model.setValue(content)
  if (props.tab.languageOverride || fileMetaStore.get(filePath)?.languageOverride) {
    monaco.editor.setModelLanguage(model, props.tab.languageOverride || fileMetaStore.get(filePath)?.languageOverride!)
  }

  const le = props.tab.lineEnding || fileMetaStore.get(filePath)?.lineEnding
  if (le && model) {
    model.setEOL(le === 'crlf' ? monaco.editor.EndOfLineSequence.CRLF : monaco.editor.EndOfLineSequence.LF)
  }

  cleanContent = model.getValue()

  showPreview.value = isSourcePreview.value ? true : settingsStore.settings.markdownPreview !== false
  // 三态初始值：per-file 记忆 > 全局设置 markdownViewMode > 旧布尔回退
  viewMode.value = resolveInitialViewMode(
    fileMetaStore.getMarkdownViewMode(filePath),
    settingsStore.settings.markdownViewMode,
    settingsStore.settings.markdownPreview
  )
  if (mdPreviewActive.value) {
    previewContent.value = cleanContent
  }

  ensureMirMonacoThemes(monaco)
  editor = monaco.editor.create(monacoEl.value, {
    model,
    theme: getMonacoThemeName(settingsStore.settings.themePreset, settingsStore.settings.theme),
    fontSize: settingsStore.settings.fontSize,
    automaticLayout: false,
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    renderWhitespace: 'none',
    lineNumbers: 'on',
    glyphMargin: false,
    folding: true,
    bracketPairColorization: { enabled: true },
    wordWrap: resolveWordWrap(),
    wordWrapColumn: resolveWordWrapColumn()
  })

  // TypeScript drops control-flow narrowing of the mutable `model` binding
  // inside callbacks, so hold a non-null alias for the closure below.
  const mdl = model

  editor.onDidChangeModelContent(() => {
    const dirty = mdl.getValue() !== cleanContent
    if (dirty !== modified.value) {
      modified.value = dirty
      tabStore.updateTab(props.tab.projectId, props.tab.id, { modified: dirty })
    }
    if (dirty) scheduleAutoSave()
    // Markdown 预览：每键整篇 getValue() 很贵，debounce 120ms 后再同步（只对预览路径生效）
    if (mdPreviewActive.value) schedulePreviewSync()
  })

  // 单向同步滚动：编辑器 → 预览（按 scrollTop/maxScroll 比例，节流 50ms）
  editor.onDidScrollChange(() => {
    // 只在分栏下同步：纯编辑无预览可滚，纯预览下编辑器本身是隐藏的
    if (!isMarkdown.value || viewMode.value !== 'split') return
    if (scrollSyncTimer !== null) return
    scrollSyncTimer = window.setTimeout(() => {
      scrollSyncTimer = null
      syncPreviewScrollFromEditor()
    }, 50)
  })

  // Ctrl+Shift+P → open the global command palette instead of Monaco's built-in one
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyP, () => {
    window.dispatchEvent(new CustomEvent('open-command-palette'))
  })

  // Register Toggle Word Wrap as a single Monaco action — this covers three entry
  // points at once: the F1 command palette, the editor right-click (context) menu,
  // and the Alt+Z keyboard shortcut (same as VS Code). On macOS Alt maps to Option (⌥).
  editor.addAction({
    id: 'editor.action.toggleWordWrap',
    label: 'Toggle Word Wrap',
    keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.KeyZ],
    contextMenuGroupId: '2_view',
    contextMenuOrder: 1,
    run: () => toggleWordWrap()
  })

  // Jump to line/col if specified (e.g. from search results or QuickOpen)
  if (props.tab.fileLine) {
    jumpToPosition(props.tab.fileLine, props.tab.fileCol, props.tab.fileMatchLength)
  }

  // 纯预览下 monaco 容器是 display:none（v-show）：0 尺寸时调 layout() 只会把编辑器排成 0，
  // 切回编辑/分栏时尺寸变化会再次触发本回调，所以这里跳过 0 尺寸。
  resizeObs = new ResizeObserver(() => {
    const el = monacoEl.value
    if (!el || el.clientWidth === 0 || el.clientHeight === 0) return
    editor?.layout()
  })
  if (monacoEl.value) resizeObs.observe(monacoEl.value)

  currentWordWrap = resolveWordWrap()
}

function jumpToPosition(line: number, col?: number, matchLength?: number) {
  if (!editor) return
  const column = col && col > 0 ? col : 1
  editor.revealLineInCenter(line)
  editor.setPosition({ lineNumber: line, column })
  if (matchLength && matchLength > 0) {
    editor.setSelection({
      startLineNumber: line,
      startColumn: column,
      endLineNumber: line,
      endColumn: column + matchLength
    })
  }
  editor.focus()
}

function resolveWordWrap(): 'off' | 'on' | 'wordWrapColumn' | 'bounded' {
  const v = settingsStore.settings.editorWordWrap
  if (v === 'off' || v === 'on' || v === 'wordWrapColumn' || v === 'bounded') return v
  return 'on'
}

function resolveWordWrapColumn(): number {
  return settingsStore.settings.editorWordWrapColumn || 80
}

function togglePreview() {
  showPreview.value = !showPreview.value
  if (showPreview.value && model) {
    previewContent.value = model.getValue()
  }
  nextTick(() => editor?.layout())
}

/** 切换 Markdown 三态：写 ref + per-file 记忆 + 刷新内容 + 重排 Monaco。 */
function setViewMode(mode: MarkdownViewMode) {
  if (viewMode.value === mode) return
  viewMode.value = mode
  fileMetaStore.setMarkdownViewMode(filePath, mode)
  if (mdPreviewActive.value && model) {
    previewContent.value = model.getValue()
  }
  nextTick(() => {
    // 纯预览下 monaco 容器是 display:none，此时 layout() 会把编辑器排成 0
    const el = monacoEl.value
    if (el && el.clientWidth > 0 && el.clientHeight > 0) editor?.layout()
    // 刚切到分栏时把预览对齐到编辑器当前位置
    syncPreviewScrollFromEditor()
  })
}

/** 预览内容同步（debounce 120ms）：只在 Markdown 预览活着时跑。 */
function schedulePreviewSync() {
  if (previewSyncTimer !== null) clearTimeout(previewSyncTimer)
  previewSyncTimer = window.setTimeout(() => {
    previewSyncTimer = null
    if (!mdPreviewActive.value) return
    previewContent.value = model?.getValue() || ''
  }, 120)
}

/** 编辑器 → 预览 的单向比例同步（反向不做，避免回环抖动）。 */
function syncPreviewScrollFromEditor() {
  if (!editor || !isMarkdown.value || viewMode.value !== 'split') return
  const target = mdPreviewRef.value
  if (!target) return
  const layoutInfo = editor.getLayoutInfo()
  const ratio = computeScrollRatio(editor.getScrollTop(), editor.getScrollHeight(), layoutInfo.height)
  target.scrollToRatio(ratio)
}

function toggleWordWrap() {
  if (!editor) return
  const next: 'off' | 'on' = currentWordWrap === 'off' ? 'on' : 'off'
  currentWordWrap = next
  editor.updateOptions({ wordWrap: next })
}

function detectLanguage(fp: string): string {
  const ext = fp.split('.').pop()?.toLowerCase() || ''
  const map: Record<string, string> = {
    ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript',
    vue: 'html', py: 'python', go: 'go', rs: 'rust', java: 'java',
    cpp: 'cpp', c: 'c', h: 'c', cs: 'csharp', rb: 'ruby',
    php: 'php', css: 'css', scss: 'scss', less: 'less',
    html: 'html', htm: 'html', svg: 'xml', json: 'json', md: 'markdown', yaml: 'yaml', yml: 'yaml',
    sh: 'shell', bash: 'shell', toml: 'ini', xml: 'xml', sql: 'sql',
    kt: 'kotlin', swift: 'swift', dart: 'dart'
  }
  return map[ext] || 'plaintext'
}

async function save() {
  if (!model) return
  const content = model.getValue()
  const encoding = props.tab.encoding || fileMetaStore.get(filePath)?.encoding
  // 远程项目保存走 remote:fs-writefile（带 sha256 revision 乐观锁）
  try {
    await writeFileAware(
      filePath,
      content,
      projectStore.projects,
      encoding
    )
  } catch (e) {
    // 乐观锁拒绝（远程文件已被别人改过）/ 未连接 / 权限不足：绝不静默失败。
    // 数据层不会静默覆盖（主进程已拦住），但用户必须看得到发生了什么。
    saveErrorStale.value = isStaleRevisionError(e)
    saveError.value = remoteSaveErrorMessage(e)
    notifySaveError(e)
    console.error('Failed to save file', filePath, e)
    return
  }
  saveError.value = ''
  saveErrorStale.value = false
  cleanContent = content
  modified.value = false
  tabStore.updateTab(props.tab.projectId, props.tab.id, { modified: false })
  if (isSourcePreview.value && showPreview.value) {
    previewReloadKey.value += 1
  }  window.dispatchEvent(new CustomEvent('mir-notification', {
    detail: { type: 'success', text: `Saved ${filePath.split('/').pop()}` }
  }))
}

/** 乐观锁拒绝后的「重新加载」：重读远程内容并写回编辑器（丢弃本地未保存改动）。 */
async function reloadFromDisk() {
  if (!model) return
  try {
    const encoding = props.tab.encoding || fileMetaStore.get(filePath)?.encoding
    const { content } = await readFileAware(filePath, projectStore.projects, encoding)
    cleanContent = content
    model.setValue(content)
    if (mdPreviewActive.value) previewContent.value = content
    modified.value = false
    tabStore.updateTab(props.tab.projectId, props.tab.id, { modified: false })
    saveError.value = ''
    saveErrorStale.value = false
  } catch (e) {
    saveError.value = remoteSaveErrorMessage(e)
    notifySaveError(e)
  }
}

function scheduleAutoSave() {
  if (!settingsStore.settings.autoSaveInterval) return
  if (autoSaveTimer !== null) clearTimeout(autoSaveTimer)
  autoSaveTimer = window.setTimeout(async () => {
    try {
      await save()
    } catch (e) {
      // save() 已自行 catch 并提示；这里仅防未捕获 rejection。
      console.error('Auto save failed', filePath, e)
    }
  }, settingsStore.settings.autoSaveInterval * 1000)
}

watch(
  () => [settingsStore.settings.themePreset, settingsStore.settings.theme] as const,
  ([preset, base]) => {
    ensureMirMonacoThemes(monaco)
    monaco.editor.setTheme(getMonacoThemeName(preset, base))
  }
)
watch(() => settingsStore.settings.fontSize, (s) => {
  editor?.updateOptions({ fontSize: s })
})
watch(() => settingsStore.settings.editorWordWrap, () => {
  const ww = resolveWordWrap()
  currentWordWrap = ww
  editor?.updateOptions({ wordWrap: ww, wordWrapColumn: resolveWordWrapColumn() })
})
watch(() => settingsStore.settings.editorWordWrapColumn, () => {
  editor?.updateOptions({ wordWrapColumn: resolveWordWrapColumn() })
})
watch(
  () => [props.tab.fileLine, props.tab.fileCol, props.tab.fileMatchLength] as const,
  ([line, col, matchLength]) => {
    if (line && editor) {
      jumpToPosition(line, col, matchLength)
    }
  }
)

onActivated(() => {
  if (isDocPreview.value) return
  // 纯预览下 Monaco 是隐藏的（v-show），不要把焦点抢回不可见的编辑器
  if (isPreviewOnly.value) return
  editor?.focus()
})

onBeforeUnmount(() => {
  resizeObs?.disconnect()
  editor?.dispose()
  // Editor is disposed above (detaching the model) — safe to drop our
  // refcount now; the model is disposed only if no other viewer holds it.
  if (filePath) releaseModel(filePath)
  if (autoSaveTimer !== null) clearTimeout(autoSaveTimer)
  if (previewSyncTimer !== null) clearTimeout(previewSyncTimer)
  if (scrollSyncTimer !== null) clearTimeout(scrollSyncTimer)
  window.removeEventListener('editor-save', onEditorSave)
  window.removeEventListener('editor-find', onEditorFind)
  window.removeEventListener('mir-file-written', onExternalFileWritten)
})
</script>

<style scoped>
.file-tab {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
  position: relative;
}
.editor-split {
  display: flex;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}
/* 三态视图切换：轻量纯文字（无边框/无胶囊），置于标签头部一行 */
.md-view-bar {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
  padding: 2px 8px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-primary);
  -webkit-app-region: no-drag;
}
.md-view-btn {
  -webkit-app-region: no-drag;
  background: none;
  border: none;
  padding: 1px 6px;
  border-radius: 3px;
  font-size: var(--text-xs);
  line-height: 1.6;
  color: var(--text-secondary);
  cursor: pointer;
}
.md-view-btn:hover {
  color: var(--text-primary);
}
.md-view-btn.active {
  color: var(--text-accent);
  font-weight: 600;
}
.monaco-container {
  flex: 1;
  min-height: 0;
  overflow: hidden;
}
.split-preview-pane {
  flex: 1;
  min-width: 0;
  border-left: 1px solid var(--border-color);
  overflow: hidden;
}
/* 纯预览：Monaco 已隐藏，预览 pane 不再需要左侧分隔线 */
.editor-split.md-preview-only .split-preview-pane {
  border-left: none;
}
.preview-toggle-btn {
  position: absolute;
  top: 6px;
  right: 6px;
  z-index: 10;
  width: 26px;
  height: 26px;
  border: 1px solid var(--border-color);
  border-radius: 4px;
  background: var(--bg-secondary);
  color: var(--text-secondary);
  cursor: pointer;
  font-size: var(--text-sm);
  display: flex;
  align-items: center;
  justify-content: center;
}
.preview-toggle-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.file-tab-error {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px;
  text-align: center;
  color: var(--text-secondary);
}
.file-tab-error-title {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-primary);
}
.file-tab-error-desc {
  max-width: 480px;
  font-size: var(--text-xs);
  color: var(--text-secondary);
  word-break: break-word;
}
.file-tab-error-retry {
  margin-top: 4px;
  height: 26px;
  padding: 0 12px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-color);
  background: var(--bg-secondary);
  color: var(--text-primary);
  font-size: var(--text-xs);
  cursor: pointer;
}
.file-tab-error-retry:hover {
  background: var(--bg-hover);
  border-color: var(--border-strong);
}
/* 保存失败提示：一行纯文字，不要胶囊/大按钮 */
.file-tab-save-error {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
  padding: 4px 10px;
  font-size: var(--text-xs);
  color: var(--text-danger);
  background: var(--bg-secondary);
  border-top: 1px solid var(--border-color);
}
.file-tab-save-error-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.file-tab-save-error-action {
  flex-shrink: 0;
  background: none;
  border: none;
  padding: 0;
  font-size: var(--text-xs);
  color: var(--text-accent);
  cursor: pointer;
}
.file-tab-save-error-action:hover { text-decoration: underline; }
</style>
