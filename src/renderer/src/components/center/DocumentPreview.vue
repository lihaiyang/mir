<template>
  <div class="doc-preview">
    <div v-if="!hideToolbar" class="doc-toolbar">
      <div class="doc-meta">
        <span class="doc-icon"><Icon name="file-text" :size="15" /></span>
        <span class="doc-filename" :title="filePath">{{ fileName }}</span>
        <span class="doc-badge" :class="`badge-${kind ?? 'unknown'}`">{{ badgeLabel }}</span>
      </div>
      <div class="doc-actions">
        <button
          class="doc-action-btn"
          :title="t('docPreview.revealInFinder')"
          :aria-label="t('docPreview.revealInFinder')"
          @click="revealInFinder"
        >
          <Icon name="folder-open" :size="14" />
        </button>
        <button
          class="doc-action-btn"
          :title="t('docPreview.reload')"
          :aria-label="t('docPreview.reload')"
          @click="loadPreview"
        >
          <Icon name="refresh" :size="14" />
        </button>
        <button
          class="doc-open-btn"
          :title="t('docPreview.openExternal')"
          @click="openWithDefaultApp"
        >
          <Icon name="external-link" :size="14" />
          <span>{{ t('docPreview.openExternal') }}</span>
        </button>
      </div>
    </div>

    <div v-if="loading" class="doc-state">
      <div class="doc-state-text">{{ t('common.loading') }}</div>
    </div>

    <div v-else-if="errorMessage" class="doc-state doc-error">
      <div class="doc-state-icon"><Icon name="alert-triangle" :size="28" /></div>
      <div class="doc-state-title">{{ t('docPreview.failedTitle') }}</div>
      <div class="doc-state-desc">{{ errorMessage }}</div>
      <button class="btn-primary doc-fallback-btn" @click="openWithDefaultApp">
        <Icon name="external-link" :size="14" />
        <span>{{ t('docPreview.openExternal') }}</span>
      </button>
    </div>

    <div v-else-if="!kind" class="doc-state doc-error">
      <div class="doc-state-icon"><Icon name="alert-triangle" :size="28" /></div>
      <div class="doc-state-title">{{ t('docPreview.unsupported') }}</div>
      <div class="doc-state-desc">{{ fileName }}</div>
    </div>

    <div v-else-if="kind === 'pdf' && pdfUrl" class="doc-pdf-container">
      <iframe
        class="doc-pdf-frame"
        :src="pdfUrl"
        :title="fileName"
      />
    </div>

    <!--
      Live HTML is served over mir-doc:// in a sandboxed iframe — never via
      v-html (sanitizeTextutilHtml only strips <script>/<iframe>, so inline
      onclick handlers would survive). `allow-scripts` is the ONLY capability
      granted: pairing it with `allow-same-origin` would let the document keep
      its real origin and reach into the app window, which defeats the sandbox
      entirely.
    -->
    <div v-else-if="kind === 'html' && previewUrl" class="doc-frame-container">
      <iframe
        :key="frameNonce"
        class="doc-html-frame"
        :src="previewUrl"
        :title="fileName"
        sandbox="allow-scripts"
        referrerpolicy="no-referrer"
      />
    </div>

    <!--
      SVG is rendered via <img> served over mir-doc://: browsers disable all
      scripts and external fetches inside <img src="*.svg">, giving crisp
      vector rendering with built-in zoom/fit controls and zero XSS surface.
    -->
    <div v-else-if="kind === 'svg' && previewUrl" class="doc-svg-stage">
      <div class="doc-svg-controls">
        <button
          type="button"
          class="doc-svg-ctrl-btn"
          :class="{ active: svgFit }"
          :title="t('docPreview.svgFit')"
          @click="setSvgFit"
        >
          {{ t('docPreview.svgFit') }}
        </button>
        <button
          type="button"
          class="doc-svg-ctrl-btn"
          :title="t('docPreview.svgZoomOut')"
          @click="zoomSvg(-0.25)"
        >
          −
        </button>
        <span class="doc-svg-zoom-label">{{ svgFit ? t('docPreview.svgFit') : `${Math.round(svgZoom * 100)}%` }}</span>
        <button
          type="button"
          class="doc-svg-ctrl-btn"
          :title="t('docPreview.svgZoomIn')"
          @click="zoomSvg(0.25)"
        >
          +
        </button>
        <button
          type="button"
          class="doc-svg-ctrl-btn"
          :class="{ active: svgCheckerboard }"
          :title="t('docPreview.svgCheckerboard')"
          @click="svgCheckerboard = !svgCheckerboard"
        >
          {{ t('docPreview.svgCheckerboard') }}
        </button>
      </div>
      <div class="doc-svg-scroll" :class="{ 'is-checkerboard': svgCheckerboard }">
        <img
          :key="frameNonce"
          class="doc-svg-img"
          :class="{ 'is-fit': svgFit }"
          :style="svgFit ? undefined : { transform: `scale(${svgZoom})`, transformOrigin: 'top center' }"
          :src="previewUrl"
          :alt="fileName"
        />
      </div>
    </div>

    <div v-else class="doc-html-scroll">
      <article class="doc-paper" :class="{ 'is-legacy-doc': kind === 'doc' }">
        <div v-if="!htmlContent" class="doc-empty">{{ t('docPreview.emptyContent') }}</div>
        <div v-else class="doc-html-body" v-html="htmlContent" />
      </article>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import { useI18n } from 'vue-i18n'
import { getDocumentPreviewKind } from '@shared/docPreview'
import Icon from '../ui/Icon.vue'

const props = defineProps<{
  filePath: string
  hideToolbar?: boolean
  reloadKey?: number
}>()

const { t } = useI18n()

const loading = ref(true)
const errorMessage = ref('')
const pdfUrl = ref('')
const previewUrl = ref('')
const htmlContent = ref('')
const frameNonce = ref(0)
const svgFit = ref(true)
const svgZoom = ref(1)
const svgCheckerboard = ref(false)

function setSvgFit() {
  svgFit.value = true
  svgZoom.value = 1
}

function zoomSvg(delta: number) {
  svgFit.value = false
  svgZoom.value = Math.min(4, Math.max(0.25, Math.round((svgZoom.value + delta) * 100) / 100))
}

const kind = computed(() => getDocumentPreviewKind(props.filePath))
const fileName = computed(() => props.filePath.split(/[/\\]/).pop() || props.filePath)
const badgeLabel = computed(() => (kind.value ? kind.value.toUpperCase() : '—'))

let loadSeq = 0

async function loadPreview() {
  const seq = ++loadSeq
  const fp = props.filePath
  if (!fp) {
    loading.value = false
    errorMessage.value = t('docPreview.missingPath')
    return
  }

  // Unsupported format: nothing to fetch — the template renders the explicit
  // "preview not available" placeholder (no more silent `?? 'pdf'` fallback).
  if (!kind.value) {
    loading.value = false
    errorMessage.value = ''
    return
  }

  loading.value = true
  errorMessage.value = ''
  pdfUrl.value = ''
  previewUrl.value = ''
  htmlContent.value = ''

  try {
    const res = await window.electronAPI.previewDocument(fp)
    if (seq !== loadSeq) return

    if (res.error) {
      if (res.error === 'LEGACY_DOC_UNSUPPORTED_PLATFORM') {
        errorMessage.value = t('docPreview.legacyDocUnsupported')
      } else {
        errorMessage.value = res.error
      }
      loading.value = false
      return
    }

    if (res.kind === 'pdf') {
      pdfUrl.value = res.pdfUrl ?? res.previewUrl ?? ''
    } else if (res.kind === 'html' || res.kind === 'svg') {
      // Served over mir-doc://; append cache-buster on reload so edits show up immediately.
      const base = res.previewUrl ?? ''
      frameNonce.value += 1
      previewUrl.value = base ? `${base}${base.includes('?') ? '&' : '?'}v=${frameNonce.value}` : ''
    } else {
      htmlContent.value = res.html ?? ''
    }
  } catch (err) {
    if (seq !== loadSeq) return
    errorMessage.value = err instanceof Error ? err.message : String(err)
  } finally {
    if (seq === loadSeq) {
      loading.value = false
    }
  }
}

async function openWithDefaultApp() {
  if (!props.filePath) return
  try {
    await window.electronAPI.openPath(props.filePath)
  } catch (err) {
    window.dispatchEvent(new CustomEvent('mir-notification', {
      detail: {
        type: 'error',
        text: err instanceof Error ? err.message : String(err)
      }
    }))
  }
}

async function revealInFinder() {
  if (!props.filePath) return
  try {
    await window.electronAPI.showItemInFolder(props.filePath)
  } catch (err) {
    window.dispatchEvent(new CustomEvent('mir-notification', {
      detail: {
        type: 'error',
        text: err instanceof Error ? err.message : String(err)
      }
    }))
  }
}

function onExternalFileWritten(e: Event) {
  const detail = (e as CustomEvent).detail as { path?: string } | undefined
  if (detail?.path && detail.path === props.filePath) {
    void loadPreview()
  }
}

watch(() => props.filePath, () => {
  svgFit.value = true
  svgZoom.value = 1
  void loadPreview()
})

watch(() => props.reloadKey, (v, prev) => {
  if (v !== undefined && v !== prev) {
    void loadPreview()
  }
})

defineExpose({ reload: loadPreview })

onMounted(() => {
  void loadPreview()
  window.addEventListener('mir-file-written', onExternalFileWritten)
})

onBeforeUnmount(() => {
  window.removeEventListener('mir-file-written', onExternalFileWritten)
})
</script>

<style scoped>
.doc-preview {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  background: var(--bg-primary);
}

.doc-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 14px;
  background: var(--bg-secondary);
  border-bottom: 1px solid var(--border-hairline);
  flex-shrink: 0;
}

.doc-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}

.doc-icon {
  display: inline-flex;
  align-items: center;
  color: var(--text-accent);
  flex-shrink: 0;
}

.doc-filename {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: var(--radius-xs);
  font-size: var(--text-2xs);
  font-weight: 700;
  letter-spacing: 0.04em;
  flex-shrink: 0;
}

.badge-pdf {
  background: var(--danger-soft);
  color: var(--text-danger);
}

.badge-docx {
  background: var(--accent-soft);
  color: var(--accent-strong);
}

.badge-doc {
  background: var(--warning-soft);
  color: var(--text-warning);
}

.badge-html {
  background: var(--success-soft, var(--accent-soft));
  color: var(--text-success, var(--accent-strong));
}

.badge-svg {
  background: var(--accent-soft);
  color: var(--accent-strong);
}

.badge-unknown {
  background: var(--bg-tertiary);
  color: var(--text-faint);
}

.doc-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.doc-action-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: var(--radius-xs);
  color: var(--text-secondary);
  border: 1px solid transparent;
}

.doc-action-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.doc-open-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-color);
  background: var(--bg-tertiary);
  color: var(--text-primary);
  font-size: var(--text-xs);
  font-weight: 500;
}

.doc-open-btn:hover {
  background: var(--bg-hover);
  border-color: var(--border-strong);
}

.doc-pdf-container {
  flex: 1;
  min-height: 0;
  width: 100%;
  background: var(--bg-sunken);
}

.doc-pdf-frame {
  display: block;
  width: 100%;
  height: 100%;
  border: none;
}

.doc-frame-container {
  flex: 1;
  min-height: 0;
  width: 100%;
  background: var(--bg-sunken);
}

.doc-html-frame {
  display: block;
  width: 100%;
  height: 100%;
  border: none;
  /* Live HTML documents assume a page background of their own; keep it white
     instead of inheriting the app's dark surface so unstyled pages stay legible. */
  background: #fff;
}

.doc-svg-stage {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--bg-sunken);
}

.doc-svg-controls {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--border-hairline);
  background: var(--bg-secondary);
  flex-shrink: 0;
}

.doc-svg-ctrl-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 26px;
  height: 24px;
  padding: 0 8px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-subtle);
  background: var(--bg-primary);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  cursor: pointer;
}

.doc-svg-ctrl-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.doc-svg-ctrl-btn.active {
  border-color: var(--accent);
  color: var(--accent-strong);
  background: var(--accent-soft);
}

.doc-svg-zoom-label {
  min-width: 44px;
  text-align: center;
  font-size: var(--text-xs);
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}

.doc-svg-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 20px;
  background: #ffffff;
}

.doc-svg-scroll.is-checkerboard {
  background-color: #f3f4f6;
  background-image:
    linear-gradient(45deg, #e5e7eb 25%, transparent 25%),
    linear-gradient(-45deg, #e5e7eb 25%, transparent 25%),
    linear-gradient(45deg, transparent 75%, #e5e7eb 75%),
    linear-gradient(-45deg, transparent 75%, #e5e7eb 75%);
  background-size: 16px 16px;
  background-position: 0 0, 0 8px, 8px -8px, -8px 0;
}

.doc-svg-img {
  display: block;
  max-width: none;
  height: auto;
}

.doc-svg-img.is-fit {
  max-width: 100%;
  max-height: 100%;
  width: auto;
  height: auto;
  object-fit: contain;
  margin: auto;
}

.doc-state {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 32px;
  text-align: center;
  color: var(--text-secondary);
}

.doc-state-icon {
  color: var(--text-warning);
}

.doc-state-title {
  font-size: var(--text-base);
  font-weight: 600;
  color: var(--text-primary);
}

.doc-state-desc {
  max-width: 480px;
  font-size: var(--text-sm);
  color: var(--text-secondary);
  line-height: 1.6;
  word-break: break-word;
}

.doc-fallback-btn {
  margin-top: 6px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.doc-html-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 24px 28px 40px;
  background: var(--bg-sunken);
}

.doc-paper {
  max-width: 860px;
  margin: 0 auto;
  padding: 36px 44px;
  background: var(--bg-primary);
  border: 1px solid var(--border-hairline);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-1);
}

.doc-empty {
  color: var(--text-faint);
  font-size: var(--text-sm);
  text-align: center;
  padding: 32px 0;
}

.doc-html-body {
  font-size: var(--text-md);
  line-height: 1.75;
  color: var(--text-primary);
  word-break: break-word;
}

.doc-html-body :deep(h1) {
  font-size: 1.75em;
  font-weight: 700;
  line-height: 1.3;
  margin: 0.9em 0 0.45em;
  padding-bottom: 0.25em;
  border-bottom: 1px solid var(--border-color);
}
.doc-html-body :deep(h2) {
  font-size: 1.45em;
  font-weight: 700;
  line-height: 1.35;
  margin: 0.9em 0 0.4em;
  padding-bottom: 0.2em;
  border-bottom: 1px solid var(--border-subtle);
}
.doc-html-body :deep(h3) {
  font-size: 1.22em;
  font-weight: 600;
  margin: 0.8em 0 0.35em;
}
.doc-html-body :deep(h4),
.doc-html-body :deep(h5),
.doc-html-body :deep(h6) {
  font-size: 1.05em;
  font-weight: 600;
  margin: 0.7em 0 0.3em;
}
.doc-html-body :deep(> :first-child) {
  margin-top: 0;
}
.doc-html-body :deep(p) {
  margin: 0.65em 0;
}
.doc-html-body :deep(a) {
  color: var(--text-accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.doc-html-body :deep(strong),
.doc-html-body :deep(b) {
  font-weight: 700;
}
.doc-html-body :deep(em),
.doc-html-body :deep(i) {
  font-style: italic;
}
.doc-html-body :deep(ul) {
  list-style: disc;
  padding-left: 1.8em;
  margin: 0.65em 0;
}
.doc-html-body :deep(ol) {
  list-style: decimal;
  padding-left: 1.8em;
  margin: 0.65em 0;
}
.doc-html-body :deep(li) {
  margin: 0.25em 0;
}
.doc-html-body :deep(blockquote) {
  border-left: 3px solid var(--accent);
  padding: 4px 0 4px 14px;
  margin: 0.85em 0;
  color: var(--text-secondary);
  background: var(--bg-secondary);
  border-radius: 0 var(--radius-xs) var(--radius-xs) 0;
}
.doc-html-body :deep(table) {
  border-collapse: collapse;
  width: 100%;
  margin: 1em 0;
  font-size: var(--text-sm);
  overflow-x: auto;
  display: block;
}
.doc-html-body :deep(th),
.doc-html-body :deep(td) {
  border: 1px solid var(--border-color);
  padding: 7px 12px;
  text-align: left;
  vertical-align: top;
}
.doc-html-body :deep(th) {
  background: var(--bg-secondary);
  font-weight: 600;
}
.doc-html-body :deep(tr:nth-child(even) td) {
  background: var(--bg-secondary);
}
.doc-html-body :deep(img) {
  max-width: 100%;
  height: auto;
  border-radius: var(--radius-sm);
  margin: 0.6em 0;
}
.doc-html-body :deep(pre),
.doc-html-body :deep(code) {
  font-family: var(--font-mono);
  font-size: 0.88em;
  background: var(--bg-secondary);
  border-radius: var(--radius-xs);
}
.doc-html-body :deep(code) {
  padding: 0.15em 0.35em;
}
.doc-html-body :deep(pre) {
  padding: 12px 14px;
  overflow-x: auto;
  border: 1px solid var(--border-color);
  margin: 0.8em 0;
}
.doc-html-body :deep(pre code) {
  background: none;
  padding: 0;
}
.doc-html-body :deep(hr) {
  border: none;
  border-top: 1px solid var(--border-color);
  margin: 1.2em 0;
}

/* textutil HTML wraps paragraphs in <p class="p1"> with light-theme inline colors;
   override hard-coded dark font color in dark mode so text stays readable. */
.doc-paper.is-legacy-doc .doc-html-body :deep(span),
.doc-paper.is-legacy-doc .doc-html-body :deep(p),
.doc-paper.is-legacy-doc .doc-html-body :deep(li),
.doc-paper.is-legacy-doc .doc-html-body :deep(td),
.doc-paper.is-legacy-doc .doc-html-body :deep(th) {
  color: var(--text-primary) !important;
}
</style>
