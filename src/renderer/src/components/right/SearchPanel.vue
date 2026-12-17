<template>
  <div class="search-panel" @keydown="onPanelKeydown">
    <!-- 顶部栏 -->
    <div class="search-header">
      <span class="search-header-title">{{ $t('rightPane.search', 'Search') }}</span>
      <div class="search-header-actions">
        <button
          v-if="searching"
          class="hdr-btn hdr-btn-danger"
          :title="$t('search.cancelSearch')"
          :aria-label="$t('search.cancelSearch')"
          @click="cancelCurrentSearch"
        >
          <Icon name="x-circle" :size="14" />
        </button>
        <button
          class="hdr-btn"
          :disabled="fileKeys.length === 0"
          :title="allCollapsed ? $t('search.expandAll') : $t('search.collapseAll')"
          :aria-label="allCollapsed ? $t('search.expandAll') : $t('search.collapseAll')"
          @click="toggleCollapseAll"
        >
          <Icon :name="allCollapsed ? 'chevron-right' : 'chevron-down'" :size="14" />
        </button>
        <button
          class="hdr-btn"
          :disabled="!hasSearched && results.length === 0"
          :title="$t('search.clearResults')"
          :aria-label="$t('search.clearResults')"
          @click="clearResults"
        >
          <Icon name="trash" :size="14" />
        </button>
        <button
          class="hdr-btn"
          :class="{ active: showReplace }"
          :title="$t('search.toggleReplace')"
          :aria-label="$t('search.toggleReplace')"
          @click="showReplace = !showReplace"
        >
          <Icon name="rotate" :size="14" />
        </button>
        <button
          class="hdr-btn"
          :class="{ active: showFilters }"
          :title="$t('search.toggleFilters')"
          :aria-label="$t('search.toggleFilters')"
          @click="showFilters = !showFilters"
        >
          <Icon name="sliders" :size="14" />
        </button>
      </div>
    </div>

    <!-- 输入区 -->
    <div class="search-controls">
      <div class="search-input-wrap" :class="{ invalid: !!regexValidationError }">
        <input
          v-model="query"
          ref="queryInput"
          class="search-input-inner"
          :placeholder="$t('search.placeholder')"
          @focus="onFocus"
          @blur="onBlur"
          @keydown.enter.prevent="runSearchImmediate"
          @keydown.up.prevent="stepHistory(1)"
          @keydown.down.prevent="stepHistory(-1)"
          @keydown.escape="showHistory = false"
        />
        <div class="inline-opts">
          <button
            type="button"
            class="opt-btn"
            :class="{ active: caseSensitive }"
            :title="$t('search.caseSensitive')"
            @click="caseSensitive = !caseSensitive"
          >Aa</button>
          <button
            type="button"
            class="opt-btn"
            :class="{ active: wholeWord }"
            :title="$t('search.wholeWord')"
            @click="wholeWord = !wholeWord"
          >ab</button>
          <button
            type="button"
            class="opt-btn"
            :class="{ active: isRegex }"
            :title="$t('search.regex')"
            @click="isRegex = !isRegex"
          >.*</button>
        </div>
      </div>

      <!-- 正则错误实时提示 -->
      <div v-if="regexValidationError" class="search-inline-error">
        {{ $t('search.invalidRegex', { message: regexValidationError }) }}
      </div>

      <!-- 历史记录下拉 -->
      <div v-if="showHistory && history.length > 0" class="search-history">
        <div
          v-for="h in history"
          :key="h"
          class="history-item"
          @mousedown.prevent="selectHistory(h)"
        >{{ h }}</div>
      </div>

      <!-- 可折叠替换栏 -->
      <div v-if="showReplace" class="search-row">
        <input
          v-model="replaceQuery"
          class="search-input"
          :placeholder="$t('search.replaceWith')"
          @keydown.enter.prevent="confirmReplaceAll"
        />
        <button
          class="icon-btn"
          :title="$t('search.replaceAll')"
          :aria-label="$t('search.replaceAll')"
          :disabled="searching || results.length === 0 || !!regexValidationError"
          @click="confirmReplaceAll"
        >
          <Icon name="check" :size="15" />
        </button>
      </div>

      <!-- 可折叠高级过滤栏 -->
      <div v-if="showFilters" class="search-filters">
        <input
          v-model="includeGlobsInput"
          class="search-input"
          :placeholder="$t('search.includePlaceholder')"
          @keydown.enter.prevent="runSearchImmediate"
        />
        <input
          v-model="excludeGlobsInput"
          class="search-input"
          :placeholder="$t('search.excludePlaceholder')"
          @keydown.enter.prevent="runSearchImmediate"
        />
        <label class="ignore-toggle">
          <input type="checkbox" v-model="useIgnoreFiles" />
          <span>{{ $t('search.useIgnoreFiles') }}</span>
        </label>
      </div>
    </div>

    <!-- 状态提示 -->
    <div v-if="!activeProject" class="search-empty">{{ $t('search.noProject') }}</div>
    <!-- 远程项目的 path 是本地锚点空目录：本地搜索只会得到「无结果」。
         直接一行纯文字告知，Phase 2 再做远程搜索分流。 -->
    <div v-else-if="activeProject.remote" class="search-empty">{{ $t('search.remoteUnsupported') }}</div>
    <div v-else-if="searching" class="search-progress">
      {{ $t('search.searching') }} — {{ matchCount }}
    </div>
    <div v-else-if="searchError" class="search-error">{{ searchError }}</div>
    <div v-else-if="results.length === 0 && hasSearched" class="search-empty">{{ $t('search.noResults') }}</div>

    <!-- 结果列表 -->
    <div ref="resultsEl" class="results-scroll">
      <template v-for="(group, file) in groupedResults" :key="file">
        <div
          class="result-file-header"
          :class="{ focused: isFocusedFile(file as string) }"
          @click="toggleFile(file as string)"
        >
          <span class="result-chevron">{{ fileCollapsed.has(file as string) ? '▸' : '▾' }}</span>
          <span class="result-file-name" :title="file as string">{{ file }}</span>
          <div class="result-file-actions" @click.stop>
            <button
              v-if="showReplace"
              class="row-action-btn"
              :title="$t('search.replaceFile')"
              :aria-label="$t('search.replaceFile')"
              @click="replaceFile(file as string)"
            >
              <Icon name="rotate" :size="12" />
            </button>
            <button
              class="row-action-btn"
              :title="$t('search.dismiss')"
              :aria-label="$t('search.dismiss')"
              @click="dismissFile(file as string)"
            >
              <Icon name="x" :size="12" />
            </button>
          </div>
          <span class="result-count">{{ group.length }}</span>
        </div>

        <template v-if="!fileCollapsed.has(file as string)">
          <div
            v-for="match in group"
            :key="matchKey(match)"
            class="result-item"
            :class="{ focused: isFocusedMatch(match) }"
            :data-match-key="matchKey(match)"
            @click="onMatchClick(match)"
          >
            <span class="result-line">{{ match.line }}</span>
            <span class="result-text" v-html="highlightMatch(match)" />
            <div class="result-item-actions" @click.stop>
              <button
                v-if="showReplace"
                class="row-action-btn"
                :title="$t('search.replaceOne')"
                :aria-label="$t('search.replaceOne')"
                @click="replaceOne(match)"
              >
                <Icon name="rotate" :size="12" />
              </button>
              <button
                class="row-action-btn"
                :title="$t('search.dismiss')"
                :aria-label="$t('search.dismiss')"
                @click="dismissMatch(match)"
              >
                <Icon name="x" :size="12" />
              </button>
            </div>
          </div>
        </template>
      </template>
    </div>

    <!-- 底部汇总与截断提示 -->
    <div v-if="results.length > 0 || truncated" class="search-footer">
      <span>
        {{ $t('search.resultsSummary', { count: results.length, files: fileKeys.length, scanned: filesProcessed }) }}
      </span>
      <span v-if="truncated" class="search-truncated">
        {{ $t('search.truncated', { count: results.length }) }}
      </span>
    </div>

    <!-- 全部替换确认弹窗 -->
    <div v-if="replacePreview" class="modal-overlay" @click.self="replacePreview = null">
      <div class="modal">
        <div class="modal-title">{{ $t('search.replaceAll') }}</div>
        <p style="font-size: var(--text-sm); margin-bottom: 12px">
          {{ $t('search.replaceConfirm', { count: results.length, from: query, to: replaceQuery }) }}
        </p>
        <div class="modal-actions">
          <button class="btn-secondary" @click="replacePreview = null">{{ $t('common.cancel') }}</button>
          <button class="btn-primary" @click="doReplaceAll">{{ $t('search.replaceAll') }}</button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted, nextTick } from 'vue'
import { useI18n } from 'vue-i18n'
import { useProjectStore } from '../../stores/projects'
import { useTabStore } from '../../stores/tabs'
import { useFileTree } from '../../composables/useFileTree'
import { toPlainObject } from '../../utils'
import type { SearchMatch } from '@shared/search'
import Icon from '../ui/Icon.vue'

const { t } = useI18n()
const projectStore = useProjectStore()
const tabStore = useTabStore()
const { joinPath } = useFileTree()
const activeProject = computed(() => projectStore.activeProject)

const queryInput = ref<HTMLInputElement | null>(null)
const resultsEl = ref<HTMLDivElement | null>(null)

const query = ref('')
const replaceQuery = ref('')
const caseSensitive = ref(false)
const wholeWord = ref(false)
const isRegex = ref(false)
const includeGlobsInput = ref('')
const excludeGlobsInput = ref('')
const useIgnoreFiles = ref(true)

const showReplace = ref(false)
const showFilters = ref(false)

const searching = ref(false)
const searchError = ref('')
const hasSearched = ref(false)
const results = ref<SearchMatch[]>([])
const matchCount = ref(0)
const filesProcessed = ref(0)
const truncated = ref(false)

const history = ref<string[]>([])
const historyIdx = ref(-1)
const showHistory = ref(false)
let blurTimer: ReturnType<typeof setTimeout> | null = null
let debounceTimer: ReturnType<typeof setTimeout> | null = null

const fileCollapsed = ref(new Set<string>())
const replacePreview = ref<null | true>(null)
const focusedMatchKey = ref<string | null>(null)
let currentSearchId: string | null = null

const regexValidationError = computed(() => {
  if (!isRegex.value || !query.value) return ''
  try {
    let q = query.value
    if (wholeWord.value) q = `\\b${q}\\b`
    new RegExp(q, caseSensitive.value ? 'g' : 'gi')
    return ''
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
})

const groupedResults = computed(() => {
  const map: Record<string, SearchMatch[]> = {}
  for (const r of results.value) {
    if (!map[r.file]) map[r.file] = []
    map[r.file].push(r)
  }
  return map
})

const fileKeys = computed(() => Object.keys(groupedResults.value))

const allCollapsed = computed(() => {
  if (fileKeys.value.length === 0) return false
  return fileKeys.value.every((f) => fileCollapsed.value.has(f))
})

const visibleMatches = computed(() => {
  const list: SearchMatch[] = []
  for (const file of fileKeys.value) {
    if (fileCollapsed.value.has(file)) continue
    list.push(...groupedResults.value[file])
  }
  return list
})

function matchKey(m: SearchMatch): string {
  return `${m.file}:${m.line}:${m.col}`
}

function isFocusedFile(_file: string): boolean {
  return false
}

function isFocusedMatch(m: SearchMatch): boolean {
  return focusedMatchKey.value === matchKey(m)
}

function parseGlobList(raw: string): string[] | undefined {
  const list = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return list.length > 0 ? list : undefined
}

onMounted(async () => {
  const stored = (await window.electronAPI.storeGet('searchHistory')) as string[] | null
  if (Array.isArray(stored)) history.value = stored
})

onUnmounted(() => {
  if (debounceTimer) clearTimeout(debounceTimer)
  if (blurTimer) clearTimeout(blurTimer)
  if (currentSearchId) {
    window.electronAPI.searchCancel(currentSearchId)
    currentSearchId = null
  }
  offResults?.()
  offComplete?.()
  offError?.()
  offResults = null
  offComplete = null
  offError = null
})

let offResults: (() => void) | null = null
let offComplete: (() => void) | null = null
let offError: (() => void) | null = null

function setupListeners() {
  offResults = window.electronAPI.onSearchResults((id, matches) => {
    if (id !== currentSearchId) return
    results.value = [...results.value, ...matches]
    matchCount.value = results.value.length
  })
  offComplete = window.electronAPI.onSearchComplete((id, files, total, meta) => {
    if (id !== currentSearchId) return
    filesProcessed.value = files
    matchCount.value = total
    truncated.value = Boolean(meta?.truncated)
    searching.value = false
    currentSearchId = null
    saveHistory()
  })
  offError = window.electronAPI.onSearchError((id, message) => {
    if (id !== currentSearchId) return
    searchError.value = message
    searching.value = false
    currentSearchId = null
  })
}

function saveHistory() {
  const trimmed = query.value.trim()
  if (!trimmed) return
  history.value = [trimmed, ...history.value.filter((h) => h !== trimmed)].slice(0, 20)
  historyIdx.value = -1
  window.electronAPI.storeSet('searchHistory', toPlainObject(history.value))
}

function onFocus() {
  if (blurTimer) {
    clearTimeout(blurTimer)
    blurTimer = null
  }
  showHistory.value = true
}

function onBlur() {
  blurTimer = setTimeout(() => {
    showHistory.value = false
  }, 180)
}

function selectHistory(item: string) {
  query.value = item
  showHistory.value = false
  runSearchImmediate()
}

function stepHistory(delta: number) {
  if (history.value.length === 0) return
  const next = historyIdx.value + delta
  if (next < -1 || next >= history.value.length) return
  historyIdx.value = next
  if (next === -1) {
    query.value = ''
  } else {
    query.value = history.value[next]
    showHistory.value = false
  }
}

function scheduleDebouncedSearch() {
  if (debounceTimer) clearTimeout(debounceTimer)
  if (!query.value.trim()) {
    if (currentSearchId) {
      window.electronAPI.searchCancel(currentSearchId)
      currentSearchId = null
    }
    searching.value = false
    results.value = []
    matchCount.value = 0
    filesProcessed.value = 0
    truncated.value = false
    hasSearched.value = false
    searchError.value = ''
    return
  }
  debounceTimer = setTimeout(() => {
    runSearch()
  }, 300)
}

watch(
  [query, caseSensitive, wholeWord, isRegex, includeGlobsInput, excludeGlobsInput, useIgnoreFiles],
  () => {
    scheduleDebouncedSearch()
  }
)

function runSearchImmediate() {
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  showHistory.value = false
  runSearch()
}

function cancelCurrentSearch() {
  if (currentSearchId) {
    window.electronAPI.searchCancel(currentSearchId)
    currentSearchId = null
  }
  searching.value = false
}

function clearResults() {
  cancelCurrentSearch()
  results.value = []
  matchCount.value = 0
  filesProcessed.value = 0
  truncated.value = false
  hasSearched.value = false
  searchError.value = ''
  focusedMatchKey.value = null
  fileCollapsed.value = new Set()
}

function toggleCollapseAll() {
  if (allCollapsed.value) {
    fileCollapsed.value = new Set()
  } else {
    fileCollapsed.value = new Set(fileKeys.value)
  }
}

function runSearch() {
  if (!query.value.trim() || !activeProject.value) return
  if (activeProject.value.remote) return
  if (regexValidationError.value) {
    searchError.value = regexValidationError.value
    return
  }
  if (currentSearchId) {
    window.electronAPI.searchCancel(currentSearchId)
  }
  if (!offResults) setupListeners()

  currentSearchId = crypto.randomUUID()
  searching.value = true
  searchError.value = ''
  hasSearched.value = true
  results.value = []
  matchCount.value = 0
  filesProcessed.value = 0
  truncated.value = false
  focusedMatchKey.value = null
  fileCollapsed.value = new Set()

  window.electronAPI.searchStart(currentSearchId, {
    rootPath: activeProject.value.path,
    query: query.value,
    isRegex: isRegex.value,
    caseSensitive: caseSensitive.value,
    wholeWord: wholeWord.value,
    includeGlobs: parseGlobList(includeGlobsInput.value),
    excludeGlobs: parseGlobList(excludeGlobsInput.value),
    useIgnoreFiles: useIgnoreFiles.value,
    maxResults: 2000
  })
}

function toggleFile(file: string) {
  const next = new Set(fileCollapsed.value)
  if (next.has(file)) next.delete(file)
  else next.add(file)
  fileCollapsed.value = next
}

function dismissFile(file: string) {
  results.value = results.value.filter((r) => r.file !== file)
  matchCount.value = results.value.length
}

function dismissMatch(match: SearchMatch) {
  const key = matchKey(match)
  results.value = results.value.filter((r) => matchKey(r) !== key)
  matchCount.value = results.value.length
}

function onMatchClick(match: SearchMatch) {
  focusedMatchKey.value = matchKey(match)
  void openResult(match)
}

async function openResult(match: SearchMatch) {
  if (!activeProject.value) return
  const fp = joinPath(activeProject.value.path, match.file)
  const pid = activeProject.value.id
  const fileName = fp.split('/').pop() || fp
  const existing = tabStore.getProjectTabs(pid).find((tab) => tab.type === 'file' && tab.filePath === fp)
  if (existing) {
    tabStore.updateTab(pid, existing.id, {
      fileLine: match.line,
      fileCol: match.col,
      fileMatchLength: match.length
    })
    tabStore.setActiveTab(pid, existing.id)
  } else {
    await tabStore.addTab(pid, 'file', {
      title: fileName,
      filePath: fp,
      fileLine: match.line,
      fileCol: match.col,
      fileMatchLength: match.length
    })
  }
}

function onPanelKeydown(e: KeyboardEvent) {
  if (document.activeElement === queryInput.value) return
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    const list = visibleMatches.value
    if (list.length === 0) return
    e.preventDefault()
    const delta = e.key === 'ArrowDown' ? 1 : -1
    const idx = list.findIndex((m) => matchKey(m) === focusedMatchKey.value)
    const nextIdx = idx === -1 ? (delta > 0 ? 0 : list.length - 1) : (idx + delta + list.length) % list.length
    const target = list[nextIdx]
    focusedMatchKey.value = matchKey(target)
    nextTick(() => {
      const el = resultsEl.value?.querySelector(`[data-match-key="${CSS.escape(focusedMatchKey.value!)}"]`)
      el?.scrollIntoView({ block: 'nearest' })
    })
  } else if (e.key === 'Enter' && focusedMatchKey.value) {
    const target = visibleMatches.value.find((m) => matchKey(m) === focusedMatchKey.value)
    if (target) {
      e.preventDefault()
      void openResult(target)
    }
  }
}

function highlightMatch(match: SearchMatch): string {
  const text = match.text
  const start = Math.max(0, match.col - 1)
  const len = match.length
  if (len > 0 && start + len <= text.length) {
    return (
      escapeHtml(text.slice(0, start)) +
      `<mark>${escapeHtml(text.slice(start, start + len))}</mark>` +
      escapeHtml(text.slice(start + len))
    )
  }
  return escapeHtml(text)
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function confirmReplaceAll() {
  if (results.value.length === 0 || regexValidationError.value) return
  replacePreview.value = true
}

function notifyReplaceResult(res: { replacedCount: number; filesChanged: number; errors: Array<{ file: string; message: string }> }) {
  if (res.errors.length > 0) {
    window.dispatchEvent(
      new CustomEvent('mir-notification', {
        detail: { type: 'error', text: t('search.replaceFailed', { message: res.errors[0].message }) }
      })
    )
  } else if (res.replacedCount > 0) {
    window.dispatchEvent(
      new CustomEvent('mir-notification', {
        detail: { type: 'success', text: t('search.replaceDone', { count: res.replacedCount, files: res.filesChanged }) }
      })
    )
  }
}

async function replaceOne(match: SearchMatch) {
  if (!activeProject.value || regexValidationError.value) return
  const res = await window.electronAPI.searchReplace({
    rootPath: activeProject.value.path,
    query: query.value,
    replaceWith: replaceQuery.value,
    isRegex: isRegex.value,
    caseSensitive: caseSensitive.value,
    wholeWord: wholeWord.value,
    scope: 'match',
    targets: [{ file: match.file, line: match.line, col: match.col, length: match.length }]
  })
  notifyReplaceResult(res)
  if (res.replacedCount > 0) {
    const fp = joinPath(activeProject.value.path, match.file)
    window.dispatchEvent(new CustomEvent('mir-file-written', { detail: { path: fp } }))
    runSearchImmediate()
  }
}

async function replaceFile(file: string) {
  if (!activeProject.value || regexValidationError.value) return
  const res = await window.electronAPI.searchReplace({
    rootPath: activeProject.value.path,
    query: query.value,
    replaceWith: replaceQuery.value,
    isRegex: isRegex.value,
    caseSensitive: caseSensitive.value,
    wholeWord: wholeWord.value,
    scope: 'file',
    targets: [{ file }]
  })
  notifyReplaceResult(res)
  if (res.replacedCount > 0) {
    const fp = joinPath(activeProject.value.path, file)
    window.dispatchEvent(new CustomEvent('mir-file-written', { detail: { path: fp } }))
    runSearchImmediate()
  }
}

async function doReplaceAll() {
  replacePreview.value = null
  if (!activeProject.value || regexValidationError.value) return
  const targets = fileKeys.value.map((file) => ({ file }))
  const res = await window.electronAPI.searchReplace({
    rootPath: activeProject.value.path,
    query: query.value,
    replaceWith: replaceQuery.value,
    isRegex: isRegex.value,
    caseSensitive: caseSensitive.value,
    wholeWord: wholeWord.value,
    includeGlobs: parseGlobList(includeGlobsInput.value),
    excludeGlobs: parseGlobList(excludeGlobsInput.value),
    useIgnoreFiles: useIgnoreFiles.value,
    scope: 'all',
    targets
  })
  notifyReplaceResult(res)
  if (res.replacedCount > 0) {
    for (const file of fileKeys.value) {
      const fp = joinPath(activeProject.value.path, file)
      window.dispatchEvent(new CustomEvent('mir-file-written', { detail: { path: fp } }))
    }
  }
  runSearchImmediate()
}
</script>

<style scoped>
.search-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
  font-size: var(--text-sm);
  outline: none;
}
.search-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 36px;
  padding: 6px 10px 4px 14px;
  gap: 8px;
  flex-shrink: 0;
}
.search-header-title {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-secondary);
  text-transform: uppercase;
  letter-spacing: 0.06em;
}
.search-header-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}
.hdr-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease;
}
.hdr-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.hdr-btn:disabled {
  opacity: 0.35;
  cursor: default;
}
.hdr-btn.active {
  background: var(--accent-soft);
  color: var(--accent-strong);
}
.hdr-btn-danger {
  color: var(--text-danger);
}
.hdr-btn-danger:hover:not(:disabled) {
  background: var(--danger-soft);
  color: var(--text-danger);
}

.search-controls {
  padding: 4px 10px 8px 14px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  position: relative;
}
.search-input-wrap {
  display: flex;
  align-items: center;
  height: 30px;
  padding: 0 4px 0 8px;
  border: 1px solid var(--border-hairline);
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease;
}
.search-input-wrap:focus-within {
  background: var(--bg-elevated);
  border-color: var(--accent);
}
.search-input-wrap.invalid {
  border-color: var(--text-danger);
}
.search-input-inner {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  color: var(--text-primary);
  font-size: var(--text-xs);
  outline: none;
}
.inline-opts {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}
.opt-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 20px;
  min-width: 22px;
  padding: 0 4px;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  font-weight: 500;
  cursor: pointer;
}
.opt-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.opt-btn.active {
  background: var(--accent-soft);
  color: var(--accent-strong);
  font-weight: 600;
}

.search-row {
  display: flex;
  gap: 6px;
  align-items: center;
}
.search-input {
  flex: 1;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  font-size: var(--text-xs);
  border: 1px solid var(--border-hairline);
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  color: var(--text-primary);
  outline: none;
}
.search-input:focus {
  background: var(--bg-elevated);
  border-color: var(--accent);
}
.search-filters {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.ignore-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--text-xs);
  color: var(--text-secondary);
  cursor: pointer;
  user-select: none;
  padding: 2px 2px;
}

.search-inline-error {
  font-size: var(--text-2xs);
  color: var(--text-danger);
  padding: 0 2px;
}

.search-history {
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  box-shadow: var(--shadow-1);
  padding: 4px;
  max-height: 140px;
  overflow-y: auto;
}
.history-item {
  padding: 5px 8px;
  border-radius: var(--radius-xs);
  cursor: pointer;
  font-size: var(--text-xs);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.history-item:hover {
  background: var(--bg-hover);
}

.search-progress,
.search-empty {
  padding: 12px 14px;
  color: var(--text-faint);
  font-size: var(--text-xs);
}
.search-error {
  padding: 8px 14px;
  color: var(--text-danger);
  background: var(--danger-soft);
  font-size: var(--text-xs);
}

.results-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 0 6px;
}
.result-file-header {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  font-size: var(--text-xs);
  background: var(--bg-secondary);
  border-radius: var(--radius-sm);
  cursor: pointer;
  position: sticky;
  top: 0;
  z-index: 1;
}
.result-file-header:hover {
  background: var(--bg-hover);
}
.result-chevron {
  color: var(--text-faint);
  font-size: var(--text-2xs);
}
.result-file-name {
  flex: 1;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.result-file-actions,
.result-item-actions {
  display: none;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}
.result-file-header:hover .result-file-actions,
.result-item:hover .result-item-actions {
  display: flex;
}
.row-action-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
}
.row-action-btn:hover {
  background: var(--bg-tertiary);
  color: var(--text-primary);
}
.result-count {
  font-size: var(--text-2xs);
  font-weight: 600;
  color: var(--text-accent);
  background: var(--accent-soft);
  padding: 1px 7px;
  border-radius: var(--radius-pill);
}
.result-item {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 1px 6px;
  padding: 3px 6px 3px 10px;
  border-radius: var(--radius-xs);
  cursor: pointer;
  font-family: var(--font-mono);
  transition: background var(--transition-fast) ease;
}
.result-item:hover {
  background: var(--bg-hover);
}
.result-item.focused {
  background: var(--accent-soft);
}
.result-line {
  color: var(--text-faint);
  width: 34px;
  text-align: right;
  flex-shrink: 0;
  font-size: var(--text-2xs);
}
.result-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-xs);
}
:deep(mark) {
  background: var(--warning-soft);
  color: var(--text-primary);
  border-radius: 3px;
  padding: 0 2px;
  font-weight: 600;
}

.search-footer {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px 14px;
  border-top: 1px solid var(--border-hairline);
  font-size: var(--text-2xs);
  color: var(--text-secondary);
  flex-shrink: 0;
}
.search-truncated {
  color: var(--text-warning, #d97706);
}
</style>
