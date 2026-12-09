<template>
  <div class="file-tab">
    <DocumentPreview v-if="isDocPreview" :file-path="filePath" />
    <template v-else>
      <div class="editor-split" :class="{ 'show-preview': isMarkdown && showPreview }">
        <div ref="monacoEl" class="monaco-container" />
        <div v-if="isMarkdown && showPreview" class="md-preview-pane">
          <MarkdownPreview :content="previewContent" />
        </div>
      </div>
      <button
        v-if="isMarkdown"
        class="preview-toggle-btn"
        :title="showPreview ? t('editor.hidePreview') : t('editor.showPreview')"
        @click="togglePreview"
       :aria-label="showPreview ? t('editor.hidePreview') : t('editor.showPreview')">{{ showPreview ? '📊' : '📖' }}</button>
    </template>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, onActivated, onDeactivated, watch, computed, nextTick } from 'vue'
import * as monaco from 'monaco-editor'
import { useI18n } from 'vue-i18n'
import { useSettingsStore } from '../../stores/settings'
import { useTabStore } from '../../stores/tabs'
import { useProjectStore } from '../../stores/projects'
import { useRecentStore } from '../../stores/recent'
import { useFileMetaStore } from '../../stores/fileMeta'
import type { Tab } from '../../stores/tabs'
import { acquireModel, releaseModel } from '../../utils/monacoModels'
import { isPreviewableDocument } from '../../utils/docPreview'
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

const filePath = props.tab.filePath || ''
const fileName = filePath.split('/').pop() || filePath
const isDocPreview = computed(() => isPreviewableDocument(filePath))
const isMarkdown = computed(() => filePath.endsWith('.md') || filePath.endsWith('.markdown') || filePath.endsWith('.mdx'))

let editor: monaco.editor.IStandaloneCodeEditor | null = null
let model: monaco.editor.ITextModel | null = null
let resizeObs: ResizeObserver | null = null
let autoSaveTimer: number | null = null
let cleanContent = ''
// Track the live word-wrap state per editor instance so toggle is reliable.
// (Monaco's getOption returns the string value, but comparing against the
// internal enum is fragile — we track it ourselves instead.)
let currentWordWrap: 'off' | 'on' | 'wordWrapColumn' | 'bounded' = 'on'

onMounted(async () => {
  if (!filePath) return
  if (isDocPreview.value) {
    try { useRecentStore().touchFile(filePath, props.tab.projectId) } catch { /* ignore */ }
    window.dispatchEvent(new CustomEvent('statusbar-editor', { detail: { active: false } }))
    return
  }
  try {
    const encoding = props.tab.encoding || fileMetaStore.get(filePath)?.encoding
    const { content, encoding: detectedEncoding } = await window.electronAPI.readFile(filePath, encoding)
    if (!props.tab.encoding && detectedEncoding) {
      tabStore.updateTab(props.tab.projectId, props.tab.id, { encoding: detectedEncoding })
    }
    initEditor(content)
    try { useRecentStore().touchFile(filePath, props.tab.projectId) } catch { /* ignore */ }
    window.dispatchEvent(new CustomEvent('statusbar-editor', { detail: { active: true, language: detectLanguage(filePath), encoding: detectedEncoding } }))
  } catch (e) {
    console.error('Failed to open file', filePath, e)
  }
  window.addEventListener('statusbar-goto-line', onStatusBarGotoLine)
  window.addEventListener('editor-set-language', onSetLanguage)
  window.addEventListener('editor-set-encoding', onSetEncoding)
  window.addEventListener('editor-set-line-ending', onSetLineEnding)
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
    const { content } = await window.electronAPI.readFile(filePath, encoding)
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

function onStatusBarGotoLine(e: Event) {
  const detail = (e as CustomEvent).detail
  if (detail?.tabId !== props.tab.id) return
  editor?.getAction('editor.action.gotoLine')?.run()
}

function onSetLanguage(e: Event) {
  const detail = (e as CustomEvent).detail
  if (detail?.tabId !== props.tab.id) return
  const lang = detail?.language
  if (!lang || !model) return
  monaco.editor.setModelLanguage(model, lang)
  tabStore.updateTab(props.tab.projectId, props.tab.id, { languageOverride: lang })
  fileMetaStore.set(filePath, { languageOverride: lang })
  window.dispatchEvent(new CustomEvent('statusbar-editor', {
    detail: { active: true, language: lang, encoding: props.tab.encoding || 'utf-8' }
  }))
}

async function onSetEncoding(e: Event) {
  const detail = (e as CustomEvent).detail
  if (detail?.tabId !== props.tab.id) return
  const encoding = detail?.encoding
  if (!encoding) return
  try {
    const { content } = await window.electronAPI.readFile(filePath, encoding)
    model?.setValue(content)
    tabStore.updateTab(props.tab.projectId, props.tab.id, { encoding })
    fileMetaStore.set(filePath, { encoding })
    window.dispatchEvent(new CustomEvent('statusbar-editor', {
      detail: { active: true, language: props.tab.languageOverride || detectLanguage(filePath), encoding }
    }))
  } catch (err) {
    window.dispatchEvent(new CustomEvent('mir-notification', {
      detail: { type: 'error', text: `Failed to reload file with ${encoding}` }
    }))
  }
}

function onSetLineEnding(e: Event) {
  const detail = (e as CustomEvent).detail
  if (detail?.tabId !== props.tab.id) return
  const le = detail?.lineEnding
  if (!le || !model) return
  const eol = le === 'crlf'
    ? monaco.editor.EndOfLineSequence.CRLF
    : monaco.editor.EndOfLineSequence.LF
  model.setEOL(eol)
  tabStore.updateTab(props.tab.projectId, props.tab.id, { lineEnding: le })
  fileMetaStore.set(filePath, { lineEnding: le })
  window.dispatchEvent(new CustomEvent('statusbar-editor', {
    detail: { active: true, language: props.tab.languageOverride || detectLanguage(filePath), lineEnding: le, encoding: props.tab.encoding || 'utf-8' }
  }))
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

  showPreview.value = settingsStore.settings.markdownPreview !== false
  if (isMarkdown.value && showPreview.value) {
    previewContent.value = cleanContent
  }

  editor = monaco.editor.create(monacoEl.value, {
    model,
    theme: settingsStore.settings.theme === 'dark' ? 'vs-dark' : 'vs',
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

  editor.onDidChangeCursorPosition((e) => {
    window.dispatchEvent(new CustomEvent('statusbar-cursor', { detail: { line: e.position.lineNumber, column: e.position.column } }))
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

  // Jump to line if specified (e.g. from search results)
  if (props.tab.fileLine) {
    editor.revealLineInCenter(props.tab.fileLine)
    editor.setPosition({ lineNumber: props.tab.fileLine, column: 1 })
  }

  resizeObs = new ResizeObserver(() => editor?.layout())
  if (monacoEl.value) resizeObs.observe(monacoEl.value)

  currentWordWrap = resolveWordWrap()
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
    html: 'html', json: 'json', md: 'markdown', yaml: 'yaml', yml: 'yaml',
    sh: 'shell', bash: 'shell', toml: 'ini', xml: 'xml', sql: 'sql',
    kt: 'kotlin', swift: 'swift', dart: 'dart'
  }
  return map[ext] || 'plaintext'
}

async function save() {
  if (!model) return
  const content = model.getValue()
  const encoding = props.tab.encoding || fileMetaStore.get(filePath)?.encoding
  await window.electronAPI.writeFile(filePath, content, encoding)
  cleanContent = content
  modified.value = false
  tabStore.updateTab(props.tab.projectId, props.tab.id, { modified: false })
  window.dispatchEvent(new CustomEvent('mir-notification', {
    detail: { type: 'success', text: `Saved ${filePath.split('/').pop()}` }
  }))
}

function scheduleAutoSave() {
  if (!settingsStore.settings.autoSaveInterval) return
  if (autoSaveTimer !== null) clearTimeout(autoSaveTimer)
  autoSaveTimer = window.setTimeout(async () => {
    await save()
  }, settingsStore.settings.autoSaveInterval * 1000)
}

watch(() => settingsStore.settings.theme, (t) => {
  monaco.editor.setTheme(t === 'dark' ? 'vs-dark' : 'vs')
})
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
watch(() => props.tab.fileLine, (line) => {
  if (line && editor) {
    editor.revealLineInCenter(line)
    editor.setPosition({ lineNumber: line, column: 1 })
  }
})

onActivated(() => {
  if (isDocPreview.value) {
    window.dispatchEvent(new CustomEvent('statusbar-editor', { detail: { active: false } }))
    return
  }
  editor?.focus()
  window.dispatchEvent(new CustomEvent('statusbar-editor', { detail: { active: true, language: detectLanguage(filePath) } }))
})

onDeactivated(() => {
  window.dispatchEvent(new CustomEvent('statusbar-editor', { detail: { active: false } }))
})

onBeforeUnmount(() => {
  resizeObs?.disconnect()
  editor?.dispose()
  // Editor is disposed above (detaching the model) — safe to drop our
  // refcount now; the model is disposed only if no other viewer holds it.
  if (filePath) releaseModel(filePath)
  if (autoSaveTimer !== null) clearTimeout(autoSaveTimer)
  window.removeEventListener('statusbar-goto-line', onStatusBarGotoLine)
  window.removeEventListener('editor-set-language', onSetLanguage)
  window.removeEventListener('editor-set-encoding', onSetEncoding)
  window.removeEventListener('editor-set-line-ending', onSetLineEnding)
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
.md-preview-pane {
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
</style>
