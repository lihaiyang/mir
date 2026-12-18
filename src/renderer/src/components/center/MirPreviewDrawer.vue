<template>
  <Transition name="mir-preview-curtain">
    <section
      v-if="previewStore.open"
      ref="sheetEl"
      class="mir-preview-sheet"
      :style="sheetStyle"
      role="region"
      :aria-label="t('mirPreview.ariaLabel', 'Mirai 就地预览')"
    >
      <!-- 顶部轻量工具栏：历史前后切换 + 当前预览项下拉 + 视图模式 + 一键升舱 + 关闭 -->
      <header class="mir-preview-bar">
        <template v-if="item">
          <div class="mir-preview-bar-left">
            <div class="mir-preview-nav">
              <button
                type="button"
                class="mir-preview-icon-btn"
                :disabled="!previewStore.canGoPrev"
                :title="t('mirPreview.prev', '上一个预览')"
                :aria-label="t('mirPreview.prev', '上一个预览')"
                @click="previewStore.goPrev()"
              >
                <Icon name="chevron-left" :size="13" />
              </button>
              <button
                type="button"
                class="mir-preview-icon-btn"
                :disabled="!previewStore.canGoNext"
                :title="t('mirPreview.next', '下一个预览')"
                :aria-label="t('mirPreview.next', '下一个预览')"
                @click="previewStore.goNext()"
              >
                <Icon name="chevron-right" :size="13" />
              </button>
            </div>

            <!-- 当前项下拉选择器（替代传统厚重标签栏） -->
            <div class="mir-preview-picker-wrap">
              <button
                type="button"
                class="mir-preview-picker"
                :class="{ 'is-open': pickerOpen }"
                :title="itemTooltip"
                @click="pickerOpen = !pickerOpen"
              >
                <Icon :name="itemIcon" :size="13" class="mir-preview-picker-icon" />
                <span class="mir-preview-picker-title">{{ item.title }}</span>
                <span v-if="itemBadge" class="mir-preview-badge">{{ itemBadge }}</span>
                <span v-if="previewStore.items.length > 1" class="mir-preview-count">
                  {{ previewStore.activeIndex + 1 }}/{{ previewStore.items.length }}
                </span>
                <Icon name="chevron-down" :size="11" class="mir-preview-picker-caret" />
              </button>

              <div v-if="pickerOpen" class="mir-preview-dropdown" role="menu">
                <div class="mir-preview-dropdown-head">
                  <span>{{ t('mirPreview.recentItems', '本轮预览列表') }} ({{ previewStore.items.length }})</span>
                  <button
                    type="button"
                    class="mir-preview-clear-btn"
                    @click="onClearAll"
                  >
                    {{ t('mirPreview.clearAll', '清空') }}
                  </button>
                </div>
                <div class="mir-preview-dropdown-list">
                  <div
                    v-for="(entry, idx) in previewStore.items"
                    :key="entry.id"
                    role="menuitem"
                    tabindex="0"
                    class="mir-preview-dropdown-item"
                    :class="{ active: idx === previewStore.activeIndex }"
                    @click="pickItem(idx)"
                    @keydown.enter="pickItem(idx)"
                  >
                    <Icon :name="entry.kind === 'web' ? 'globe' : 'file-text'" :size="12" />
                    <span class="mir-preview-dropdown-title" :title="entry.filePath || entry.url">
                      {{ entry.title }}
                    </span>
                    <button
                      type="button"
                      class="mir-preview-dropdown-remove"
                      :title="t('mirPreview.removeItem', '从列表移除')"
                      @click.stop="previewStore.removeItem(entry.id)"
                    >
                      <Icon name="x" :size="11" />
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <!-- 源码/预览模式切换（HTML / SVG / Markdown 支持一键切换） -->
            <div v-if="supportsModeToggle" class="mir-preview-seg" role="group">
              <button
                type="button"
                class="mir-preview-seg-btn"
                :class="{ active: viewMode === 'preview' }"
                @click="viewMode = 'preview'"
              >
                {{ t('docPreview.preview', '预览') }}
              </button>
              <button
                type="button"
                class="mir-preview-seg-btn"
                :class="{ active: viewMode === 'source' }"
                @click="viewMode = 'source'"
              >
                {{ t('docPreview.source', '源码') }}
              </button>
            </div>
          </div>

          <div class="mir-preview-bar-right">
            <button
              type="button"
              class="mir-preview-icon-btn"
              :title="t('mirPreview.reload', '刷新')"
              :aria-label="t('mirPreview.reload', '刷新')"
              @click="reloadCurrent"
            >
              <Icon name="refresh" :size="13" />
            </button>

            <button
              v-if="item.kind === 'file' && item.filePath"
              type="button"
              class="mir-preview-icon-btn"
              :title="t('docPreview.revealInFinder', '在访达中显示')"
              :aria-label="t('docPreview.revealInFinder', '在访达中显示')"
              @click="onRevealInFinder"
            >
              <Icon name="folder-open" :size="13" />
            </button>

            <!-- 升舱按钮：文件回所属项目编辑器 / 网页去完整内置浏览器 -->
            <button
              v-if="item.kind === 'file' && item.filePath && matchedProject"
              type="button"
              class="mir-preview-upgrade-btn"
              :title="t('mirPreview.openInProjectTitle', { name: matchedProject.name })"
              @click="openInProject"
            >
              <Icon name="external-link" :size="12" />
              <span>{{ t('mirPreview.openInProject', { name: matchedProject.name }) }}</span>
            </button>

            <button
              v-else-if="item.kind === 'file' && item.filePath"
              type="button"
              class="mir-preview-upgrade-btn"
              :title="t('docPreview.openExternal', '用系统默认应用打开')"
              @click="openExternalFile"
            >
              <Icon name="external-link" :size="12" />
              <span>{{ t('mirPreview.openExternalShort', '系统打开') }}</span>
            </button>

            <button
              v-else-if="item.kind === 'web' && item.url"
              type="button"
              class="mir-preview-upgrade-btn"
              :title="t('mirPreview.openInBrowserTitle', '在内置浏览器中打开以获得完整多标签/书签体验')"
              @click="openInBuiltInBrowser"
            >
              <Icon name="external-link" :size="12" />
              <span>{{ t('mirPreview.openInBrowser', '在浏览器中打开') }}</span>
            </button>

            <button
              type="button"
              class="mir-preview-icon-btn mir-preview-close-btn"
              :title="t('mirPreview.close', '收起预览 (Esc)')"
              :aria-label="t('mirPreview.close', '收起预览 (Esc)')"
              @click="previewStore.close()"
            >
              <Icon name="x" :size="14" />
            </button>
          </div>
        </template>

        <template v-else>
          <div class="mir-preview-bar-left">
            <span class="mir-preview-empty-header">
              <Icon name="layout" :size="13" class="mir-preview-picker-icon" />
              <span>{{ t('mirPreview.toolbarBtn', '预览') }}</span>
            </span>
          </div>
          <div class="mir-preview-bar-right">
            <button
              type="button"
              class="mir-preview-icon-btn mir-preview-close-btn"
              :title="t('mirPreview.close', '收起预览 (Esc)')"
              :aria-label="t('mirPreview.close', '收起预览 (Esc)')"
              @click="previewStore.close()"
            >
              <Icon name="x" :size="14" />
            </button>
          </div>
        </template>
      </header>

      <!-- 多候选同名文件切换条（如 index.ts 匹配多个路径时） -->
      <div
        v-if="item && item.kind === 'file' && item.candidates && item.candidates.length > 1"
        class="mir-preview-candidates"
      >
        <span class="mir-preview-candidates-label">
          {{ t('mirPreview.candidatesLabel', '同名文件') }}
        </span>
        <div class="mir-preview-candidates-list">
          <button
            v-for="cand in item.candidates"
            :key="cand"
            type="button"
            class="mir-preview-candidate-chip"
            :class="{ active: isSameCandidate(cand, item.filePath) }"
            :title="cand"
            @click="switchCandidate(cand)"
          >
            {{ formatCandidateLabel(cand) }}
          </button>
        </div>
      </div>

      <!-- 预览正文舞台 -->
      <div class="mir-preview-body" @click="pickerOpen = false">
        <!-- 0. 空态引导 -->
        <div v-if="!item" class="mir-preview-empty">
          <div class="mir-preview-empty-icon">
            <Icon name="eye" :size="24" />
          </div>
          <div class="mir-preview-empty-title">
            {{ t('mirPreview.emptyTitle', '暂无预览内容') }}
          </div>
          <p class="mir-preview-empty-desc">
            {{ t('mirPreview.emptyDesc', '在对话中点击文件芯片或网页链接即可在此就地预览，也可在下方直接输入网页地址。') }}
          </p>
          <form class="mir-preview-empty-form" @submit.prevent="openEmptyUrl">
            <input
              v-model="emptyUrlInput"
              type="text"
              class="mir-preview-empty-input"
              :placeholder="t('mirPreview.emptyUrlPlaceholder', '输入本地服务（如 http://localhost:5173）或网页链接...')"
            />
            <button
              type="submit"
              class="mir-preview-empty-submit"
              :disabled="!emptyUrlInput.trim()"
            >
              {{ t('mirPreview.emptyOpenBtn', '打开') }}
            </button>
          </form>
        </div>

        <!-- 1. 网页预览（带轻地址条 + webview，复用 persist:browser 登录态） -->
        <div v-else-if="item.kind === 'web' && item.url" class="mir-preview-web">
          <div class="mir-preview-web-bar">
            <button
              type="button"
              class="mir-preview-icon-btn"
              :disabled="!webCanGoBack"
              :title="t('browser.back', '后退')"
              @click="webGoBack"
            >
              <Icon name="chevron-left" :size="12" />
            </button>
            <button
              type="button"
              class="mir-preview-icon-btn"
              :disabled="!webCanGoForward"
              :title="t('browser.forward', '前进')"
              @click="webGoForward"
            >
              <Icon name="chevron-right" :size="12" />
            </button>
            <input
              v-model="webUrlDraft"
              type="text"
              class="mir-preview-url-input"
              @keydown.enter="webNavigateDraft"
              @focus="($event.target as HTMLInputElement).select()"
            />
            <button
              type="button"
              class="mir-preview-icon-btn"
              :title="t('mirPreview.openSystemBrowser', '在系统浏览器中打开')"
              @click="openExternalWeb"
            >
              <Icon name="globe" :size="12" />
            </button>
          </div>
          <div class="mir-preview-webview-host">
            <webview
              ref="webviewEl"
              :key="webViewKey"
              class="mir-preview-webview"
              :src="activeWebSrc"
              allowpopups
              webpreferences="contextIsolation=yes"
              partition="persist:browser"
              @did-navigate="onWebNavigated"
              @did-navigate-in-page="onWebNavigated"
              @page-title-updated="onWebTitleUpdated"
              @did-fail-load="onWebFailLoad"
            />
            <div v-if="webError" class="mir-preview-state">
              <Icon name="alert-triangle" :size="24" />
              <div class="mir-preview-state-title">{{ t('browser.loadFailedTitle', '页面加载失败') }}</div>
              <div class="mir-preview-state-desc">{{ webError }}</div>
              <button type="button" class="btn-primary" @click="reloadCurrent">
                {{ t('browser.retryLoad', '重试 / 重新加载') }}
              </button>
            </div>
          </div>
        </div>

        <!-- 2. 文档/HTML/SVG 渲染预览（复用 DocumentPreview） -->
        <DocumentPreview
          v-else-if="item.kind === 'file' && item.filePath && isDocPreviewKind && viewMode === 'preview'"
          :file-path="item.filePath"
          :reload-key="localReloadKey"
          hide-toolbar
        />

        <!-- 3. 位图图片预览 -->
        <div
          v-else-if="item.kind === 'file' && item.filePath && isRasterImage"
          class="mir-preview-image-stage"
        >
          <div v-if="imageError" class="mir-preview-state">
            <Icon name="alert-triangle" :size="24" />
            <div class="mir-preview-state-desc">{{ imageError }}</div>
          </div>
          <img
            v-else-if="rasterImageSrc"
            class="mir-preview-raster-img"
            :src="rasterImageSrc"
            :alt="item.title"
            @error="imageError = t('mirPreview.imageLoadFailed', '图片加载失败')"
          />
        </div>

        <!-- 4. Markdown 渲染预览 -->
        <div
          v-else-if="item.kind === 'file' && isMarkdownFile && viewMode === 'preview'"
          class="mir-preview-md-host"
        >
          <div v-if="textLoading" class="mir-preview-state">{{ t('common.loading', '加载中...') }}</div>
          <div v-else-if="textError" class="mir-preview-state">
            <Icon name="alert-triangle" :size="24" />
            <div v-if="textErrorIsNotFound" class="mir-preview-state-title">
              {{ t('mirPreview.fileNotFoundTitle', '文件不存在') }}
            </div>
            <div class="mir-preview-state-desc">{{ textError }}</div>
            <button
              v-if="textErrorIsNotFound"
              type="button"
              class="btn-secondary mir-preview-quick-search-btn"
              @click="triggerQuickSearch"
            >
              <Icon name="search" :size="12" />
              <span>{{ t('mirPreview.quickSearchFile', '快速搜索文件') }}</span>
            </button>
          </div>
          <MarkdownPreview v-else :content="textContent" />
        </div>

        <!-- 5. 代码 / 纯文本只读预览（带行号与行高亮） -->
        <div v-else-if="item.kind === 'file'" class="mir-preview-code-host">
          <div v-if="textLoading" class="mir-preview-state">{{ t('common.loading', '加载中...') }}</div>
          <div v-else-if="textError" class="mir-preview-state">
            <Icon name="alert-triangle" :size="24" />
            <div v-if="textErrorIsNotFound" class="mir-preview-state-title">
              {{ t('mirPreview.fileNotFoundTitle', '文件不存在') }}
            </div>
            <div class="mir-preview-state-desc">{{ textError }}</div>
            <button
              v-if="textErrorIsNotFound"
              type="button"
              class="btn-secondary mir-preview-quick-search-btn"
              @click="triggerQuickSearch"
            >
              <Icon name="search" :size="12" />
              <span>{{ t('mirPreview.quickSearchFile', '快速搜索文件') }}</span>
            </button>
          </div>
          <div ref="codeScrollEl" v-else class="mir-preview-code-scroll">
            <table class="mir-preview-code-table">
              <tbody>
                <tr
                  v-for="(lineText, idx) in codeLines"
                  :key="idx"
                  :data-line="idx + 1"
                  :class="{ 'is-highlighted': item.line === idx + 1 }"
                >
                  <td class="mir-preview-line-no">{{ idx + 1 }}</td>
                  <td class="mir-preview-line-text">{{ lineText || ' ' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- 底部可拖拽拉帘把手：上拉露出下方最新对话，下拉扩展预览，双击复原默认高度 -->
      <div
        class="mir-preview-handle"
        :class="{ 'is-dragging': dragging }"
        :title="t('mirPreview.dragHandleTitle', '拖动调整预览高度（上拉可对照下方聊天记录，双击复原）')"
        @mousedown="startDrag"
        @dblclick="previewStore.resetHeightRatio()"
      >
        <span class="mir-preview-handle-pill" aria-hidden="true" />
      </div>
    </section>
  </Transition>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch, watchEffect } from 'vue'
import { useI18n } from 'vue-i18n'
import type { WebviewTag } from 'electron'
import Icon from '../ui/Icon.vue'
import DocumentPreview from './DocumentPreview.vue'
import MarkdownPreview from './MarkdownPreview.vue'
import { useMirPreviewStore } from '../../stores/mirPreview'
import { useBrowserStore, PINNED_BROWSER_PROJECT_ID } from '../../stores/browser'
import { getDocumentPreviewKind, isSourceWithPreviewDocument } from '../../utils/docPreview'
import {
  comparablePath,
  findOwnedProjectForPath,
  openFileInProjectTab,
  revealInFinder
} from '../../utils/openTarget'
import { activateView } from '../../utils/viewNavigation'
import { getRegistry } from '../../composables/useCommandPalette'
import { startDragShield, endDragShield } from '../../utils/dragShield'
import {
  createWebviewThrottleScope,
  isWebviewElementVisible,
  useWebviewVisibilityEpoch,
  webviewGuestWebContentsId
} from '../../utils/webviewThrottle'
import { hostOfUrl } from '@shared/webviewThrottle'

const RASTER_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif', '.ico'])

const { t } = useI18n()
const previewStore = useMirPreviewStore()
const browserStore = useBrowserStore()

const sheetEl = ref<HTMLElement | null>(null)
const codeScrollEl = ref<HTMLElement | null>(null)
const webviewEl = ref<WebviewTag | null>(null)
const pickerOpen = ref(false)
const dragging = ref(false)
const viewMode = ref<'preview' | 'source'>('preview')
const localReloadKey = ref(0)

// Text / Markdown / Code state
const textLoading = ref(false)
const textError = ref('')
const textErrorIsNotFound = ref(false)
const textContent = ref('')
const imageError = ref('')

// Web preview state
const emptyUrlInput = ref('')
const webUrlDraft = ref('')
const activeWebSrc = ref('')
const webViewKey = ref(0)
const webCanGoBack = ref(false)
const webCanGoForward = ref(false)
const webError = ref('')

const item = computed(() => previewStore.currentItem)

// ── webview 休眠上报（预览抽屉里这一只 guest，无「不休眠」开关）──────────────
// 抽屉关闭即卸载 <webview>（v-if），所以这里只靠可见性 + unmount 上报（预览页没有「不休眠」开关）。
const throttleScope = createWebviewThrottleScope()
const visibilityEpoch = useWebviewVisibilityEpoch()
watchEffect(() => {
  void webviewEl.value
  void webViewKey.value
  void activeWebSrc.value
  void previewStore.open
  // 宿主 tab 被隐藏（v-show / visibility）时也要重新量
  void visibilityEpoch.value
  throttleScope.sync([
    {
      webContentsId: webviewGuestWebContentsId(webviewEl.value),
      source: 'preview',
      tabId: item.value?.filePath || activeWebSrc.value || 'preview',
      host: hostOfUrl(activeWebSrc.value),
      visible: isWebviewElementVisible(webviewEl.value),
      keepAwake: false
    }
  ])
}, { flush: 'post' })

const fileExt = computed(() => {
  const fp = item.value?.filePath || ''
  const dot = fp.lastIndexOf('.')
  const slash = Math.max(fp.lastIndexOf('/'), fp.lastIndexOf('\\'))
  if (dot <= slash + 1) return ''
  return fp.slice(dot).toLowerCase()
})

const docKind = computed(() => {
  if (item.value?.kind !== 'file' || !item.value.filePath) return null
  return getDocumentPreviewKind(item.value.filePath)
})

const isDocPreviewKind = computed(() => docKind.value !== null)
const isRasterImage = computed(() => item.value?.kind === 'file' && RASTER_IMAGE_EXTS.has(fileExt.value))
const isMarkdownFile = computed(
  () => item.value?.kind === 'file' && (fileExt.value === '.md' || fileExt.value === '.markdown' || fileExt.value === '.mdx')
)
const supportsModeToggle = computed(() => {
  if (item.value?.kind !== 'file' || !item.value.filePath) return false
  return isSourceWithPreviewDocument(item.value.filePath) || isMarkdownFile.value
})

const matchedProject = computed(() => {
  if (item.value?.kind !== 'file' || !item.value.filePath) return null
  return findOwnedProjectForPath(item.value.filePath)
})

const itemIcon = computed(() => {
  if (!item.value) return 'file-text'
  return item.value.kind === 'web' ? 'globe' : 'file-text'
})

const itemTooltip = computed(() => {
  if (!item.value) return ''
  if (item.value.kind === 'web') return item.value.url || item.value.title
  const fp = item.value.filePath || item.value.title
  return item.value.line ? `${fp}:${item.value.line}` : fp
})

const itemBadge = computed(() => {
  if (!item.value) return ''
  if (item.value.kind === 'web') return 'WEB'
  if (docKind.value) return docKind.value.toUpperCase()
  if (isMarkdownFile.value) return 'MD'
  if (isRasterImage.value) return fileExt.value.slice(1).toUpperCase()
  return fileExt.value ? fileExt.value.slice(1).toUpperCase() : ''
})

const rasterImageSrc = computed(() => {
  const fp = item.value?.filePath
  if (!fp || !isRasterImage.value) return ''
  const normalized = fp.replace(/\\/g, '/')
  const encoded = normalized
    .split('/')
    .map((seg, i) => (i === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/')
  const prefix = encoded.startsWith('/') ? 'file://' : 'file:///'
  return `${prefix}${encoded}?v=${localReloadKey.value}`
})

const codeLines = computed(() => textContent.value.split(/\r?\n/))

const sheetStyle = computed(() => ({
  height: `${Math.round(previewStore.heightRatio * 1000) / 10}%`
}))

let textLoadSeq = 0

async function loadTextFile(fp: string, targetLine?: number) {
  const seq = ++textLoadSeq
  textLoading.value = true
  textError.value = ''
  textErrorIsNotFound.value = false
  try {
    const { content } = await window.electronAPI.readFile(fp)
    if (seq !== textLoadSeq) return
    textContent.value = content ?? ''
    if (targetLine && targetLine > 0) {
      await nextTick()
      scrollToLine(targetLine)
    }
  } catch (err) {
    if (seq !== textLoadSeq) return
    const rawMsg = err instanceof Error ? err.message : String(err)
    const isNotFound = /\bENOENT\b|no such file or directory/i.test(rawMsg)
    textErrorIsNotFound.value = isNotFound
    textError.value = isNotFound
      ? t('mirPreview.fileNotFoundDesc', { path: fp })
      : rawMsg
    textContent.value = ''
  } finally {
    if (seq === textLoadSeq) {
      textLoading.value = false
    }
  }
}

function scrollToLine(line: number) {
  const container = codeScrollEl.value
  if (!container) return
  const row = container.querySelector<HTMLElement>(`tr[data-line="${line}"]`)
  row?.scrollIntoView({ block: 'center' })
}

function syncItemContent() {
  pickerOpen.value = false
  imageError.value = ''
  webError.value = ''
  const current = item.value
  if (!current) return

  if (current.kind === 'web' && current.url) {
    webUrlDraft.value = current.url
    if (activeWebSrc.value !== current.url) {
      activeWebSrc.value = current.url
      webViewKey.value += 1
    }
    return
  }

  if (current.kind === 'file' && current.filePath) {
    // 默认：HTML / SVG / Markdown / 文档打开即看渲染预览；普通源码文件直接看带行号源码
    viewMode.value = isDocPreviewKind.value || isMarkdownFile.value ? 'preview' : 'source'
    if (!isDocPreviewKind.value && !isRasterImage.value) {
      void loadTextFile(current.filePath, current.line)
    } else if (isMarkdownFile.value) {
      void loadTextFile(current.filePath, current.line)
    }
  }
}

watch(
  () => [item.value?.id, item.value?.line, previewStore.reloadToken] as const,
  ([id, _line, reloadToken], prev) => {
    if (!id) return
    if (prev && reloadToken !== prev[2] && id === prev[0]) {
      reloadCurrent()
      return
    }
    syncItemContent()
  },
  { immediate: true }
)

watch(viewMode, (mode) => {
  const current = item.value
  if (!current || current.kind !== 'file' || !current.filePath) return
  if (mode === 'source') {
    void loadTextFile(current.filePath, current.line)
  } else if (isDocPreviewKind.value) {
    localReloadKey.value += 1
  }
})

function reloadCurrent() {
  const current = item.value
  if (!current) return
  localReloadKey.value += 1
  if (current.kind === 'web') {
    webError.value = ''
    try {
      webviewEl.value?.reload()
    } catch {
      webViewKey.value += 1
    }
    return
  }
  if (current.filePath) {
    imageError.value = ''
    if (viewMode.value === 'source' || (!isDocPreviewKind.value && !isRasterImage.value) || isMarkdownFile.value) {
      void loadTextFile(current.filePath, current.line)
    }
  }
}

function pickItem(index: number) {
  pickerOpen.value = false
  previewStore.selectIndex(index)
}

function onClearAll() {
  pickerOpen.value = false
  previewStore.clear()
}

function onRevealInFinder() {
  if (item.value?.filePath) {
    revealInFinder(item.value.filePath)
  }
}

function isSameCandidate(a: string, b?: string): boolean {
  if (!b) return false
  return comparablePath(a) === comparablePath(b)
}

function formatCandidateLabel(absPath: string): string {
  const owned = findOwnedProjectForPath(absPath)
  if (owned?.path) {
    const root = owned.path.replace(/\\/g, '/').replace(/\/+$/, '')
    const norm = absPath.replace(/\\/g, '/')
    if (norm.startsWith(`${root}/`)) {
      return norm.slice(root.length + 1)
    }
  }
  const parts = absPath.replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts.length <= 3) return absPath
  return parts.slice(-3).join('/')
}

function switchCandidate(nextPath: string) {
  const current = item.value
  if (!current || isSameCandidate(nextPath, current.filePath)) return
  previewStore.openFile(nextPath, current.line, {
    rawPath: current.rawPath,
    candidates: current.candidates
  })
}

function triggerQuickSearch() {
  const cmd = getRegistry().find((c) => c.id === 'mir.quickOpen')
  if (cmd) {
    cmd.run()
    return
  }
  window.dispatchEvent(new CustomEvent('mir:quick-open'))
}

function openInProject() {
  if (!item.value?.filePath) return
  const fp = item.value.filePath
  const line = item.value.line
  previewStore.close()
  void openFileInProjectTab(fp, line)
}

function openExternalFile() {
  if (!item.value?.filePath) return
  void window.electronAPI.openPath(item.value.filePath)
}

function openInBuiltInBrowser() {
  const url = webUrlDraft.value.trim() || item.value?.url
  if (!url) return
  const targetPid = browserStore.activeProjectId ?? PINNED_BROWSER_PROJECT_ID
  browserStore.openTab(url, targetPid)
  previewStore.close()
  activateView({ kind: 'browser', id: targetPid }, { userInitiated: true })
}

function openExternalWeb() {
  const url = webUrlDraft.value.trim() || item.value?.url
  if (!url) return
  void window.electronAPI.openExternal(url)
}

function openEmptyUrl() {
  let raw = emptyUrlInput.value.trim()
  if (!raw) return
  if (!/^https?:\/\//i.test(raw)) {
    const isLocal = /^(localhost|127\.0\.0\.1|0\.0\.0\.0)(:|\/|$)/i.test(raw)
    raw = `${isLocal ? 'http' : 'https'}://${raw}`
  }
  emptyUrlInput.value = ''
  previewStore.openWeb(raw)
}

function webGoBack() {
  try { webviewEl.value?.goBack() } catch { /* ignore */ }
}

function webGoForward() {
  try { webviewEl.value?.goForward() } catch { /* ignore */ }
}

function webNavigateDraft() {
  let raw = webUrlDraft.value.trim()
  if (!raw) return
  if (!/^https?:\/\//i.test(raw)) {
    raw = `https://${raw}`
  }
  webUrlDraft.value = raw
  webError.value = ''
  try {
    webviewEl.value?.loadURL(raw)
  } catch {
    activeWebSrc.value = raw
    webViewKey.value += 1
  }
}

function onWebNavigated(e: Event) {
  const url = (e as unknown as { url?: string }).url
  if (url) webUrlDraft.value = url
  webError.value = ''
  try {
    webCanGoBack.value = Boolean(webviewEl.value?.canGoBack())
    webCanGoForward.value = Boolean(webviewEl.value?.canGoForward())
  } catch { /* ignore */ }
}

function onWebTitleUpdated(e: Event) {
  const title = (e as unknown as { title?: string }).title
  if (title && item.value?.id) {
    previewStore.updateItemTitle(item.value.id, title)
  }
}

function onWebFailLoad(e: Event) {
  const ev = e as unknown as { errorCode?: number; errorDescription?: string; isMainFrame?: boolean }
  if (ev.isMainFrame === false) return
  if (ev.errorCode === -3) return // ERR_ABORTED
  webError.value = ev.errorDescription || `Error ${ev.errorCode ?? ''}`
}

// 底部拉帘把手拖拽逻辑
let dragStartY = 0
let dragStartHeight = 0
let parentHeight = 0

function startDrag(e: MouseEvent) {
  e.preventDefault()
  const sheet = sheetEl.value
  const host = sheet?.parentElement
  if (!sheet || !host) return
  dragging.value = true
  dragStartY = e.clientY
  dragStartHeight = sheet.getBoundingClientRect().height
  parentHeight = host.getBoundingClientRect().height
  window.addEventListener('mousemove', onDragMove)
  startDragShield({
    cursor: 'ns-resize',
    onEnd: () => {
      dragging.value = false
      window.removeEventListener('mousemove', onDragMove)
    }
  })
}

function onDragMove(e: MouseEvent) {
  if (!dragging.value || parentHeight <= 0) return
  const nextHeight = dragStartHeight + (e.clientY - dragStartY)
  if (nextHeight < 72) {
    // 一直往上推到顶附近时顺滑收起幕布
    endDragShield()
    previewStore.close()
    return
  }
  previewStore.setHeightRatio(nextHeight / parentHeight)
}

function onDragEnd() {
  if (!dragging.value) return
  endDragShield()
}

function onKeyDown(e: KeyboardEvent) {
  if (e.key !== 'Escape' || !previewStore.open) return
  if (pickerOpen.value) {
    pickerOpen.value = false
    return
  }
  e.preventDefault()
  previewStore.close()
}

function onExternalFileWritten(e: Event) {
  const detail = (e as CustomEvent).detail as { path?: string } | undefined
  if (!detail?.path || !previewStore.open) return
  if (item.value?.kind === 'file' && item.value.filePath === detail.path) {
    reloadCurrent()
  }
}

onMounted(() => {
  window.addEventListener('keydown', onKeyDown)
  window.addEventListener('mir-file-written', onExternalFileWritten)
})

onUnmounted(() => {
  onDragEnd()
  window.removeEventListener('keydown', onKeyDown)
  window.removeEventListener('mir-file-written', onExternalFileWritten)
  throttleScope.dispose()
})
</script>

<style scoped>
.mir-preview-sheet {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  z-index: 25;
  display: flex;
  flex-direction: column;
  min-height: 160px;
  background: var(--bg-primary);
  border-bottom: 1px solid var(--border-strong);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.16);
  overflow: hidden;
}

.mir-preview-curtain-enter-active,
.mir-preview-curtain-leave-active {
  transition: transform 0.2s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.18s ease;
}

.mir-preview-curtain-enter-from,
.mir-preview-curtain-leave-to {
  transform: translateY(-100%);
  opacity: 0;
}

.mir-preview-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  height: 36px;
  padding: 0 10px;
  background: var(--bg-secondary);
  border-bottom: 1px solid var(--border-hairline);
  flex-shrink: 0;
}

.mir-preview-bar-left,
.mir-preview-bar-right {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.mir-preview-bar-left {
  flex: 1;
}

.mir-preview-nav {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.mir-preview-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: var(--radius-xs);
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  flex-shrink: 0;
}

.mir-preview-icon-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.mir-preview-icon-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.mir-preview-close-btn:hover {
  color: var(--text-danger, var(--text-primary));
}

.mir-preview-picker-wrap {
  position: relative;
  min-width: 0;
  max-width: 460px;
}

.mir-preview-picker {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  height: 26px;
  padding: 0 8px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-subtle);
  background: var(--bg-primary);
  color: var(--text-primary);
  font-size: var(--text-xs);
  cursor: pointer;
}

.mir-preview-picker:hover,
.mir-preview-picker.is-open {
  border-color: var(--border-strong);
  background: var(--bg-hover);
}

.mir-preview-picker-icon {
  color: var(--text-accent);
  flex-shrink: 0;
}

.mir-preview-picker-title {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mir-preview-badge {
  padding: 0 5px;
  border-radius: var(--radius-xs);
  background: var(--accent-soft);
  color: var(--accent-strong);
  font-size: 10px;
  font-weight: 700;
  flex-shrink: 0;
}

.mir-preview-count {
  font-size: 11px;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.mir-preview-picker-caret {
  color: var(--text-faint);
  flex-shrink: 0;
}

.mir-preview-dropdown {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  z-index: 40;
  width: 320px;
  max-width: 70vw;
  background: var(--bg-elevated, var(--bg-primary));
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  box-shadow: var(--shadow-2, 0 8px 24px rgba(0, 0, 0, 0.2));
  overflow: hidden;
}

.mir-preview-dropdown-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 10px;
  border-bottom: 1px solid var(--border-hairline);
  font-size: 11px;
  color: var(--text-faint);
}

.mir-preview-clear-btn {
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: 11px;
  cursor: pointer;
  padding: 2px 4px;
  border-radius: var(--radius-xs);
}

.mir-preview-clear-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.mir-preview-dropdown-list {
  max-height: 240px;
  overflow-y: auto;
  padding: 4px;
}

.mir-preview-dropdown-item {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 8px;
  border-radius: var(--radius-xs);
  font-size: var(--text-xs);
  color: var(--text-secondary);
  cursor: pointer;
}

.mir-preview-dropdown-item:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.mir-preview-dropdown-item.active {
  background: var(--accent-soft);
  color: var(--accent-strong);
  font-weight: 600;
}

.mir-preview-dropdown-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mir-preview-dropdown-remove {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-faint);
  cursor: pointer;
  flex-shrink: 0;
}

.mir-preview-dropdown-remove:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.mir-preview-seg {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-subtle);
  background: var(--bg-primary);
  flex-shrink: 0;
}

.mir-preview-seg-btn {
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 3px;
  cursor: pointer;
}

.mir-preview-seg-btn.active {
  background: var(--accent-soft);
  color: var(--accent-strong);
  font-weight: 600;
}

.mir-preview-upgrade-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 9px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-color);
  background: var(--bg-primary);
  color: var(--text-primary);
  font-size: var(--text-xs);
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}

.mir-preview-upgrade-btn:hover {
  background: var(--bg-hover);
  border-color: var(--border-strong);
}

.mir-preview-candidates {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 10px;
  background: var(--bg-secondary);
  border-bottom: 1px solid var(--border-hairline);
  flex-shrink: 0;
  overflow: hidden;
}

.mir-preview-candidates-label {
  font-size: 11px;
  color: var(--text-faint);
  white-space: nowrap;
  flex-shrink: 0;
}

.mir-preview-candidates-list {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}

.mir-preview-candidates-list::-webkit-scrollbar {
  display: none;
}

.mir-preview-candidate-chip {
  height: 20px;
  padding: 0 7px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-subtle);
  background: var(--bg-primary);
  color: var(--text-secondary);
  font-size: 11px;
  font-family: 'SF Mono', 'Monaco', 'Menlo', monospace;
  white-space: nowrap;
  cursor: pointer;
  flex-shrink: 0;
}

.mir-preview-candidate-chip:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.mir-preview-candidate-chip.active {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--accent-strong);
  font-weight: 600;
}

.mir-preview-quick-search-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-top: 4px;
  height: 26px;
  padding: 0 10px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-color);
  background: var(--bg-secondary);
  color: var(--text-primary);
  font-size: var(--text-xs);
  cursor: pointer;
}

.mir-preview-quick-search-btn:hover {
  background: var(--bg-hover);
  border-color: var(--border-strong);
}

.mir-preview-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--bg-primary);
}

.mir-preview-empty-header {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 4px;
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-primary);
}

.mir-preview-empty {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 28px 24px;
  text-align: center;
  background: var(--bg-primary);
}

.mir-preview-empty-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 48px;
  height: 48px;
  border-radius: 12px;
  background: var(--bg-secondary);
  border: 1px solid var(--border-subtle);
  color: var(--text-secondary);
  margin-bottom: 2px;
}

.mir-preview-empty-title {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-primary);
}

.mir-preview-empty-desc {
  margin: 0;
  max-width: 420px;
  font-size: var(--text-xs);
  line-height: 1.6;
  color: var(--text-secondary);
}

.mir-preview-empty-form {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  max-width: 460px;
  margin-top: 6px;
}

.mir-preview-empty-input {
  flex: 1;
  min-width: 0;
  height: 32px;
  padding: 0 10px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-color);
  background: var(--bg-secondary);
  color: var(--text-primary);
  font-size: var(--text-xs);
  outline: none;
  transition: border-color var(--transition-fast) ease, background var(--transition-fast) ease;
}

.mir-preview-empty-input::placeholder {
  color: var(--text-faint);
}

.mir-preview-empty-input:focus {
  border-color: var(--accent);
  background: var(--bg-primary);
}

.mir-preview-empty-submit {
  height: 32px;
  padding: 0 14px;
  border-radius: var(--radius-xs);
  border: 1px solid transparent;
  background: var(--accent);
  color: var(--text-on-accent, #ffffff);
  font-size: var(--text-xs);
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
  transition: opacity var(--transition-fast) ease;
}

.mir-preview-empty-submit:hover:not(:disabled) {
  opacity: 0.9;
}

.mir-preview-empty-submit:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.mir-preview-web {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.mir-preview-web-bar {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 10px;
  border-bottom: 1px solid var(--border-hairline);
  background: var(--bg-secondary);
  flex-shrink: 0;
}

.mir-preview-url-input {
  flex: 1;
  min-width: 0;
  height: 24px;
  padding: 0 8px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-subtle);
  background: var(--bg-primary);
  color: var(--text-primary);
  font-size: var(--text-xs);
  outline: none;
}

.mir-preview-url-input:focus {
  border-color: var(--accent);
}

.mir-preview-webview-host {
  position: relative;
  flex: 1;
  min-height: 0;
  background: #ffffff;
}

.mir-preview-webview {
  width: 100%;
  height: 100%;
  display: inline-flex;
}

.mir-preview-image-stage {
  flex: 1;
  min-height: 0;
  overflow: auto;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: var(--bg-sunken);
}

.mir-preview-raster-img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  border-radius: var(--radius-xs);
  box-shadow: var(--shadow-1);
}

.mir-preview-md-host {
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

.mir-preview-code-host {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--bg-primary);
}

.mir-preview-code-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 10px 0;
  font-family: 'SF Mono', 'Monaco', 'Menlo', monospace;
  font-size: 12.5px;
  line-height: 1.55;
}

.mir-preview-code-table {
  width: 100%;
  border-collapse: collapse;
}

.mir-preview-code-table tr.is-highlighted {
  background: var(--accent-soft);
}

.mir-preview-line-no {
  width: 1%;
  min-width: 44px;
  padding: 0 12px 0 14px;
  text-align: right;
  user-select: none;
  color: var(--text-faint);
  vertical-align: top;
}

.mir-preview-line-text {
  padding: 0 16px 0 6px;
  white-space: pre;
  color: var(--text-primary);
}

.mir-preview-state {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px;
  text-align: center;
  color: var(--text-secondary);
  background: var(--bg-primary);
}

.mir-preview-code-host .mir-preview-state,
.mir-preview-md-host .mir-preview-state,
.mir-preview-image-stage .mir-preview-state {
  position: static;
  flex: 1;
}

.mir-preview-state-title {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-primary);
}

.mir-preview-state-desc {
  max-width: 460px;
  font-size: var(--text-xs);
  color: var(--text-secondary);
  word-break: break-word;
}

.mir-preview-handle {
  height: 11px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: ns-resize;
  background: var(--bg-secondary);
  border-top: 1px solid var(--border-hairline);
  user-select: none;
}

.mir-preview-handle-pill {
  width: 40px;
  height: 3.5px;
  border-radius: 999px;
  background: var(--border-strong);
  transition: background var(--transition-fast) ease, width var(--transition-fast) ease;
}

.mir-preview-handle:hover .mir-preview-handle-pill,
.mir-preview-handle.is-dragging .mir-preview-handle-pill {
  width: 56px;
  background: var(--accent);
}
</style>
