<template>
  <div class="editor-tab">
    <DocumentPreview v-if="isDocPreview && currentFilePath" :file-path="currentFilePath" />
    <template v-else>
      <!-- Markdown 三态视图切换（轻量纯文字）：标签头部一行，不压 Monaco 右侧滚动条 -->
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
          <DocumentPreview v-else-if="currentFilePath" :file-path="currentFilePath" :reload-key="previewReloadKey" />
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

<script lang="ts">
let untitledCounter = 0
</script>

<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, onActivated, watch, nextTick, computed } from 'vue'
import * as monaco from 'monaco-editor'
import { useI18n } from 'vue-i18n'
import { useProjectStore } from '../../stores/projects'
import { useTabStore } from '../../stores/tabs'
import { useSettingsStore } from '../../stores/settings'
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

const projectStore = useProjectStore()
const tabStore = useTabStore()
const settingsStore = useSettingsStore()
const _recentStore = useRecentStore()
const fileMetaStore = useFileMetaStore()

const monacoEl = ref<HTMLDivElement | null>(null)
const mdPreviewRef = ref<InstanceType<typeof MarkdownPreview> | null>(null)
const currentFilePath = ref<string | null>(null)
const modified = ref(false)
const previewContent = ref('')
/** HTML/SVG 源码 + 预览两态开关（三态只针对 Markdown）。 */
const showPreview = ref(true)
/** Markdown 三态：纯编辑 / 左右分栏 / 纯预览。 */
const viewMode = ref<MarkdownViewMode>('split')
const previewReloadKey = ref(0)
/** 保存失败提示（乐观锁拒绝 / 未连接 / 权限…）——带一个「重新加载」入口 */
const saveError = ref('')
const saveErrorStale = ref(false)

const isSourcePreview = computed(() => isSourceWithPreviewDocument(currentFilePath.value || ''))
const isDocPreview = computed(() => isPreviewableDocument(currentFilePath.value || '') && !isSourcePreview.value)
const isMarkdown = computed(() => isMarkdownFile(currentFilePath.value || ''))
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
const mdPreviewActive = computed(() => isMarkdown.value && viewMode.value !== 'edit')
const togglePreviewTitle = computed(() => {
  if (isSourcePreview.value) {
    return showPreview.value ? t('docPreview.source') : t('docPreview.preview')
  }
  return showPreview.value ? t('editor.hidePreview') : t('editor.showPreview')
})

let editor: monaco.editor.IStandaloneCodeEditor | null = null
let model: monaco.editor.ITextModel | null = null
// Path of the model currently held via acquireModel(); released on unmount /
// file switch. Shared models are refcounted — see utils/monacoModels.ts.
let acquiredPath: string | null = null
let resizeObs: ResizeObserver | null = null
let autoSaveTimer: number | null = null
/** 预览内容同步 debounce（避免每键整篇 getValue()）。 */
let previewSyncTimer: number | null = null
/** 编辑器 → 预览 单向同步滚动的节流器。 */
let scrollSyncTimer: number | null = null
let cleanContent = ''
let initialized = false

function log(msg: string) {
  // Debug logging disabled
  // console.log(`[EditorTab] ${msg}`)
}

function isScratchPath(fp: string): boolean {
  return fp.startsWith('untitled://')
}

onMounted(async () => {
  log('onMounted tabId=' + props.tab.id.slice(0, 8) + ' type=' + props.tab.type)
  log('settingsStore.settings keys=' + Object.keys(settingsStore.settings).join(','))
  log('settingsStore.settings.editorWordWrap=' + (settingsStore.settings as any).editorWordWrap)
  log('settingsStore.settings.wordWrap=' + (settingsStore.settings as any).wordWrap)

  await nextTick()
  const saved = props.tab.editorOpenFiles || []
  const active = props.tab.editorActiveFile || null
  if (saved.length > 0) {
    const fp = active || saved[0]
    if (isPreviewableDocument(fp) && !isSourceWithPreviewDocument(fp)) {
      currentFilePath.value = fp
      initialized = true
    } else {
      try {
        const encoding = props.tab.encoding || fileMetaStore.get(fp)?.encoding
        const { content, encoding: detectedEncoding } = await readFileAware(
          fp,
          projectStore.projects,
          encoding
        )
        if (!props.tab.encoding && detectedEncoding) {
          tabStore.updateTab(props.tab.projectId, props.tab.id, { encoding: detectedEncoding })
        }
        initMonaco(fp, content)
        currentFilePath.value = fp
        if (mdPreviewActive.value && model) {
          previewContent.value = model.getValue()
        }
        initialized = true
      } catch { createScratch() }
    }
  } else {
    createScratch()
  }
  window.addEventListener('editor-toggle-wordwrap', onToggleWordWrapEvent)
  window.addEventListener('editor-save', onEditorSave)
  window.addEventListener('editor-find', onEditorFind)
})

function onEditorSave(e: Event) {
  const detail = (e as CustomEvent).detail
  if (detail?.tabId !== props.tab.id) return
  saveCurrentFile()
}

function onEditorFind(e: Event) {
  const detail = (e as CustomEvent).detail
  if (detail?.tabId !== props.tab.id) return
  editor?.getAction('actions.find')?.run()
}

function createScratch() {
  if (!monacoEl.value || initialized) return
  initialized = true
  untitledCounter++
  const scratchPath = `untitled://${untitledCounter}`
  initMonaco(scratchPath, '')
  currentFilePath.value = scratchPath
  editor?.focus()
}

function initMonaco(fp: string, content: string) {
  if (!monacoEl.value) return

  const lang = props.tab.languageOverride || fileMetaStore.get(fp)?.languageOverride || detectLanguage(fp)
  model = acquireModel(fp, content, lang)
  if (model.getValue() !== content) model.setValue(content)
  acquiredPath = fp

  const le = props.tab.lineEnding || fileMetaStore.get(fp)?.lineEnding
  if (le && model) {
    model.setEOL(le === 'crlf' ? monaco.editor.EndOfLineSequence.CRLF : monaco.editor.EndOfLineSequence.LF)
  }
  cleanContent = model.getValue()

  // Initialize preview content for markdown files
  // NOTE: decide from `fp` (the argument) — `currentFilePath` is assigned only
  // after this call in onMounted()/openFile(), so reading the ref here made HTML
  // fall back to settings.markdownPreview and lose its default-on preview.
  showPreview.value = isSourceWithPreviewDocument(fp) ? true : settingsStore.settings.markdownPreview !== false
  // 三态初始值：per-file 记忆 > 全局设置 markdownViewMode > 旧布尔回退
  // （同样必须用参数 `fp`，不能用还未赋值的 currentFilePath）
  viewMode.value = resolveInitialViewMode(
    fileMetaStore.getMarkdownViewMode(fp),
    settingsStore.settings.markdownViewMode,
    settingsStore.settings.markdownPreview
  )
  // 这里也用 fp 判定（mdPreviewActive 读的是 currentFilePath，此刻尚未赋值）
  if (isMarkdownFile(fp) && viewMode.value !== 'edit') {
    previewContent.value = cleanContent
  }


  // Read wordWrap directly from settings
  const rawWW = (settingsStore.settings as any).editorWordWrap
  const rawWW2 = (settingsStore.settings as any).wordWrap
  const ww: 'off' | 'on' | 'wordWrapColumn' | 'bounded' =
    (rawWW === 'off' || rawWW === 'on' || rawWW === 'wordWrapColumn' || rawWW === 'bounded') ? rawWW : 'on'
  const wwc: number = (settingsStore.settings as any).editorWordWrapColumn || 80
  log('initMonaco: rawWW=' + rawWW + ' rawWW2=' + rawWW2 + ' resolvedWW=' + ww + ' wwc=' + wwc)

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
    wordWrap: ww,
    wordWrapColumn: wwc
  })

  // Verify what Monaco actually got
  const actualWW = editor.getOption(monaco.editor.EditorOption.wordWrap)
  log('initMonaco: Monaco actual wordWrap option=' + actualWW + " ('off'|'on'|'wordWrapColumn'|'bounded')")

  // TypeScript drops control-flow narrowing of the mutable `editor` / `model`
  // bindings inside callbacks, so hold non-null aliases for the closures below.
  // Neither binding is reassigned after this point within one initMonaco() run,
  // so the aliases stay valid for the lifetime of these callbacks.
  const ed = editor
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

  // 单向同步滚动：编辑器 → 预览（比例同步，节流 50ms）
  editor.onDidScrollChange(() => {
    // 只在分栏下同步：纯编辑无预览可滚，纯预览下编辑器本身是隐藏的
    if (!isMarkdown.value || viewMode.value !== 'split') return
    if (scrollSyncTimer !== null) return
    scrollSyncTimer = window.setTimeout(() => {
      scrollSyncTimer = null
      syncPreviewScrollFromEditor()
    }, 50)
  })

  // Ctrl+Shift+P → open global command palette
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyP, () => {
    log('Ctrl+Shift+P pressed, dispatching open-command-palette')
    window.dispatchEvent(new CustomEvent('open-command-palette'))
  })

  // Alt+Z → toggle word wrap
  editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.KeyZ, () => {
    log('Alt+Z pressed, toggling word wrap')
    toggleWordWrap()
  })

  // Register as a Monaco action so F1 command palette can find it
  try {
    editor.addAction({
      id: 'editor.action.toggleWordWrap',
      label: 'Toggle Word Wrap',
      run: () => {
        log('F1 action Toggle Word Wrap triggered')
        toggleWordWrap()
      }
    })
    log('addAction editor.action.toggleWordWrap registered OK')
  } catch (e) {
    log('addAction FAILED: ' + String(e))
  }

  // Editor keyboard shortcuts
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyD, () => {
    const sel = ed.getSelection()
    if (sel && !sel.isEmpty()) {
      ed.trigger('keyboard', 'editor.action.addSelectionToNextFindMatch', null)
    }
  })

  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyL, () => {
    const sel = ed.getSelection()
    if (sel && !sel.isEmpty()) {
      ed.trigger('keyboard', 'editor.action.selectHighlights', null)
    }
  })

  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyK, () => {
    ed.trigger('keyboard', 'editor.action.deleteLines', null)
  })

  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Slash, () => {
    ed.trigger('keyboard', 'editor.action.commentLine', null)
  })

  editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.UpArrow, () => {
    ed.trigger('keyboard', 'editor.action.moveLinesUpAction', null)
  })

  editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.DownArrow, () => {
    ed.trigger('keyboard', 'editor.action.moveLinesDownAction', null)
  })

  editor.addCommand(monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.UpArrow, () => {
    ed.trigger('keyboard', 'editor.action.copyLinesUpAction', null)
  })

  editor.addCommand(monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.DownArrow, () => {
    ed.trigger('keyboard', 'editor.action.copyLinesDownAction', null)
  })

  // 纯预览下 monaco 容器是 display:none（v-show）：0 尺寸时调 layout() 只会把编辑器排成 0，
  // 切回编辑/分栏时尺寸变化会再次触发本回调，所以这里跳过 0 尺寸。
  resizeObs = new ResizeObserver(() => {
    const el = monacoEl.value
    if (!el || el.clientWidth === 0 || el.clientHeight === 0) return
    editor?.layout()
  })
  if (monacoEl.value) resizeObs.observe(monacoEl.value)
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

async function openFile(fp: string) {
  if (!initialized) return
  if (isPreviewableDocument(fp) && !isSourceWithPreviewDocument(fp)) {
    if (editor) {
      resizeObs?.disconnect()
      resizeObs = null
      editor.dispose()
      editor = null
    }
    if (acquiredPath) {
      releaseModel(acquiredPath)
      acquiredPath = null
    }
    model = null
    currentFilePath.value = fp
    modified.value = false
    tabStore.updateTab(props.tab.projectId, props.tab.id, { modified: false })
    persistTabState()
    try { useRecentStore().touchFile(fp, props.tab.projectId) } catch { /* ignore */ }
    return
  }
  await nextTick()
  if (!monacoEl.value) return
  try {
    const encoding = props.tab.encoding || fileMetaStore.get(fp)?.encoding
    const { content, encoding: detectedEncoding } = await readFileAware(
      fp,
      projectStore.projects,
      encoding
    )
    if (!props.tab.encoding && detectedEncoding) {
      tabStore.updateTab(props.tab.projectId, props.tab.id, { encoding: detectedEncoding })
    }
    if (!editor) {
      initMonaco(fp, content)
    } else {
      const newModel = acquireModel(fp, content, detectLanguage(fp))
      if (newModel.getValue() !== content) newModel.setValue(content)
      editor.setModel(newModel)
      if (model !== newModel && acquiredPath && acquiredPath !== fp) releaseModel(acquiredPath)
      model = newModel
      acquiredPath = fp
    }
    currentFilePath.value = fp
    cleanContent = model?.getValue() ?? content
    modified.value = false
    tabStore.updateTab(props.tab.projectId, props.tab.id, { modified: false })
    persistTabState()
    if (isMarkdown.value) {
      viewMode.value = resolveInitialViewMode(
        fileMetaStore.getMarkdownViewMode(fp),
        settingsStore.settings.markdownViewMode,
        settingsStore.settings.markdownPreview
      )
    }
    if (mdPreviewActive.value) {
      previewContent.value = cleanContent
    }
    try { useRecentStore().touchFile(fp, props.tab.projectId) } catch { /* ignore */ }
  } catch (e) {
    console.error('Failed to open file', fp, e)
  }
}

async function saveCurrentFile() {
  const fp = currentFilePath.value
  if (!fp || !editor || !model) return
  const content = model.getValue()

  if (isScratchPath(fp)) {
    const savePath = await window.electronAPI.showSaveDialog()
    if (!savePath) return
    await window.electronAPI.writeFile(savePath, content)
    const newModel = acquireModel(savePath, content, detectLanguage(savePath))
    if (newModel.getValue() !== content) newModel.setValue(content)
    editor.setModel(newModel)
    // Release the old scratch model (detached by setModel above) — refcounted,
    // so a shared model is only disposed when the last viewer releases it.
    if (model !== newModel && acquiredPath && acquiredPath !== savePath) releaseModel(acquiredPath)
    model = newModel
    acquiredPath = savePath
    currentFilePath.value = savePath
    cleanContent = model.getValue()
    modified.value = false
    tabStore.updateTab(props.tab.projectId, props.tab.id, { modified: false })
    persistTabState()
    return
  }

  const encoding = props.tab.encoding || fileMetaStore.get(fp)?.encoding
  try {
    await writeFileAware(
      fp,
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
    console.error('Failed to save file', fp, e)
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
    detail: { type: 'success', text: `Saved ${fp.split('/').pop()}` }
  }))
}

/** 乐观锁拒绝后的「重新加载」：重读远程内容并写回编辑器（丢弃本地未保存改动）。 */
async function reloadFromDisk() {
  const fp = currentFilePath.value
  if (!fp || !model || isScratchPath(fp)) return
  try {
    const encoding = props.tab.encoding || fileMetaStore.get(fp)?.encoding
    const { content } = await readFileAware(fp, projectStore.projects, encoding)
    cleanContent = content
    if (model.getValue() !== content) model.setValue(content)
    if (isMarkdown.value && mdPreviewActive.value) previewContent.value = content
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
  const fp = currentFilePath.value
  if (!fp || isScratchPath(fp)) return
  if (!settingsStore.settings.autoSaveInterval) return
  if (autoSaveTimer !== null) clearTimeout(autoSaveTimer)
  autoSaveTimer = window.setTimeout(async () => {
    if (currentFilePath.value === fp) {
      try {
        await saveCurrentFile()
      } catch (e) {
        // saveCurrentFile() 已自行 catch 并提示；这里仅防未捕获 rejection。
        console.error('Auto save failed', fp, e)
      }
    }
  }, settingsStore.settings.autoSaveInterval * 1000)
}

function persistTabState() {
  const fp = currentFilePath.value
  tabStore.updateTab(props.tab.projectId, props.tab.id, {
    editorOpenFiles: fp && !isScratchPath(fp) ? [fp] : [],
    editorActiveFile: fp && !isScratchPath(fp) ? fp : undefined
  })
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
  const fp = currentFilePath.value
  if (fp) fileMetaStore.setMarkdownViewMode(fp, mode)
  if (mdPreviewActive.value && model) {
    previewContent.value = model.getValue()
  }
  nextTick(() => {
    // 纯预览下 monaco 容器是 display:none，此时 layout() 会把编辑器排成 0
    const el = monacoEl.value
    if (el && el.clientWidth > 0 && el.clientHeight > 0) editor?.layout()
    syncPreviewScrollFromEditor()
  })
}

/** 预览内容同步（debounce 120ms）。 */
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
  if (!editor) {
    log('toggleWordWrap: editor is null, skipping')
    return
  }
  const current = editor.getOption(monaco.editor.EditorOption.wordWrap)
  log('toggleWordWrap: current Monaco wordWrap=' + current)
  // wordWrap is a string enum ('off'|'on'|'wordWrapColumn'|'bounded'), NOT a
  // number — comparing against 0 was always false, so this never wrapped back on.
  const next = current === 'off' ? 'on' : 'off'
  log('toggleWordWrap: setting to ' + next)
  editor.updateOptions({ wordWrap: next })
  const after = editor.getOption(monaco.editor.EditorOption.wordWrap)
  log('toggleWordWrap: after updateOptions, Monaco wordWrap=' + after)
}

function onToggleWordWrapEvent() {
  log('received editor-toggle-wordwrap event')
  toggleWordWrap()
}

onActivated(() => {
  if (isDocPreview.value) return
  // 纯预览下 Monaco 是隐藏的（v-show），不要把焦点抢回不可见的编辑器
  if (isPreviewOnly.value) return
  editor?.focus()
})

  // Watch settings — same pattern that already works for theme/fontSize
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

watch(() => settingsStore.settings.editorWordWrap, (newVal, oldVal) => {
  log('watch editorWordWrap fired: oldVal=' + oldVal + ' newVal=' + newVal)
  if (!editor) { log('watch: editor is null, skipping'); return }
  const wwc = (settingsStore.settings as any).editorWordWrapColumn || 80
  editor.updateOptions({ wordWrap: newVal || 'on', wordWrapColumn: wwc })
  const after = editor.getOption(monaco.editor.EditorOption.wordWrap)
  log('watch: after updateOptions, Monaco wordWrap=' + after)
})

watch(() => settingsStore.settings.editorWordWrapColumn, (newVal) => {
  log('watch editorWordWrapColumn fired: newVal=' + newVal)
  if (!editor) return
  editor.updateOptions({ wordWrapColumn: newVal || 80 })
})

onBeforeUnmount(() => {
  resizeObs?.disconnect()
  editor?.dispose()
  // Editor disposed above (model detached) — release our refcount; the model
  // is disposed only when the last viewer of the file goes away.
  if (acquiredPath) releaseModel(acquiredPath)
  acquiredPath = null
  if (autoSaveTimer !== null) clearTimeout(autoSaveTimer)
  if (previewSyncTimer !== null) clearTimeout(previewSyncTimer)
  if (scrollSyncTimer !== null) clearTimeout(scrollSyncTimer)
  window.removeEventListener('editor-toggle-wordwrap', onToggleWordWrapEvent)
  window.removeEventListener('editor-save', onEditorSave)
  window.removeEventListener('editor-find', onEditorFind)
})

// Expose openFile so FileTreeRight can call it via template ref
defineExpose({ openFile })
</script>

<style scoped>
.editor-tab {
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
.editor-split.show-preview .monaco-container {
  flex: 1;
  min-width: 0;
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
