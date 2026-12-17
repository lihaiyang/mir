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
      <div class="editor-split" :class="{ 'show-preview': hasSplitPreview }">
        <div ref="monacoEl" class="monaco-container" />
        <div v-if="hasSplitPreview" class="split-preview-pane">
          <MarkdownPreview v-if="isMarkdown" :content="previewContent" />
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
        v-if="isMarkdown || isSourcePreview"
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
import MarkdownPreview from './MarkdownPreview.vue'
import DocumentPreview from './DocumentPreview.vue'

const { t } = useI18n()
const props = defineProps<{ tab: Tab }>()

const settingsStore = useSettingsStore()
const tabStore = useTabStore()
const projectStore = useProjectStore()
const fileMetaStore = useFileMetaStore()

const monacoEl = ref<HTMLDivElement | null>(null)
const modified = ref(false)
const showPreview = ref(true)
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
const isMarkdown = computed(() => filePath.endsWith('.md') || filePath.endsWith('.markdown') || filePath.endsWith('.mdx'))
const hasSplitPreview = computed(() => (isMarkdown.value || isSourcePreview.value) && showPreview.value)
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
      if (isMarkdown.value && showPreview.value) {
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
  if (isMarkdown.value && showPreview.value) {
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
    if (isMarkdown.value && showPreview.value) {
      previewContent.value = model?.getValue() || ''
    }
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

  resizeObs = new ResizeObserver(() => editor?.layout())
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
  }
  window.dispatchEvent(new CustomEvent('mir-notification', {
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
    if (isMarkdown.value && showPreview.value) previewContent.value = content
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
  editor?.focus()
})

onBeforeUnmount(() => {
  resizeObs?.disconnect()
  editor?.dispose()
  // Editor is disposed above (detaching the model) — safe to drop our
  // refcount now; the model is disposed only if no other viewer holds it.
  if (filePath) releaseModel(filePath)
  if (autoSaveTimer !== null) clearTimeout(autoSaveTimer)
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
