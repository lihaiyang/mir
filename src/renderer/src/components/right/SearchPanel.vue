<template>
  <div class="search-panel">
    <div class="search-header">
      <span class="search-header-title">{{ $t('rightPane.search', 'Search') }}</span>
      <div class="search-options">
        <label class="opt-label" :title="$t('search.caseSensitive')">
          <input type="checkbox" v-model="caseSensitive" />Aa
        </label>
        <label class="opt-label" :title="$t('search.wholeWord')">
          <input type="checkbox" v-model="wholeWord" />\b
        </label>
        <label class="opt-label" :title="$t('search.regex')">
          <input type="checkbox" v-model="isRegex" />.*
        </label>
      </div>
    </div>
    <div class="search-controls">
      <div class="search-row">
        <input
          v-model="query"
          ref="queryInput"
          class="search-input"
          :placeholder="$t('search.placeholder')"
          @focus="onFocus"
          @blur="onBlur"
          @keydown.enter="runSearch"
          @keydown.escape="showHistory = false"
        />
        <button class="icon-btn" title="Search" @click="runSearch" :disabled="searching" aria-label="Search"><Icon name="search" :size="16" /></button>
      </div>

      <!-- History dropdown -->
      <div v-if="showHistory && history.length > 0" class="search-history">
        <div
          v-for="h in history"
          :key="h"
          class="history-item"
          @mousedown.prevent="query = h; showHistory = false"
        >{{ h }}</div>
      </div>

      <div class="search-row">
        <input
          v-model="extensionsInput"
          class="search-input"
          :placeholder="$t('search.filterExt')"
        />
        <span class="search-row-spacer" />
      </div>

      <!-- Replace row -->
      <div class="search-row">
        <input
          v-model="replaceQuery"
          class="search-input"
          :placeholder="$t('search.replaceWith')"
        />
        <button class="icon-btn" :title="$t('search.replaceAll')" @click="confirmReplace" :disabled="searching || !replaceQuery" :aria-label="$t('search.replaceAll')"><Icon name="rotate" :size="16" /></button>
      </div>
    </div>

    <div v-if="searching" class="search-progress">{{ $t('search.searching') }} — {{ matchCount }} matches in {{ filesProcessed }} files</div>
    <div v-else-if="searchError" class="search-error">{{ searchError }}</div>
    <div v-else-if="results.length === 0 && hasSearched" class="search-empty">{{ $t('search.noResults') }}</div>
    <div v-else-if="results.length > 0" class="search-summary">{{ matchCount }} matches ({{ filesProcessed }} files scanned)</div>

    <!-- Results -->
    <div class="results-scroll">
      <template v-for="(group, file) in groupedResults" :key="file">
        <div class="result-file-header" @click="toggleFile(file as string)">
          <span>{{ fileCollapsed.has(file as string) ? '▸' : '▾' }}</span>
          <span class="result-file-name">{{ file }}</span>
          <span class="result-count">{{ group.length }}</span>
        </div>
        <template v-if="!fileCollapsed.has(file as string)">
          <div
            v-for="match in group"
            :key="match.line + ':' + match.col"
            class="result-item"
            @click="openResult(match)"
          >
            <span class="result-line">{{ match.line }}</span>
            <span class="result-text" v-html="highlight(match.text)" />
          </div>
        </template>
      </template>
    </div>

    <!-- Replace confirm -->
    <div v-if="replacePreview" class="modal-overlay" @click.self="replacePreview = null">
      <div class="modal">
        <div class="modal-title">{{ $t('search.replaceAll') }}</div>
        <p style="font-size: var(--text-sm);margin-bottom:12px">
          {{ $t('search.replaceConfirm', { count: results.length, from: query, to: replaceQuery }) }}
        </p>
        <div class="modal-actions">
          <button class="btn-secondary" @click="replacePreview = null">{{ $t('common.cancel') }}</button>
          <button class="btn-primary" @click="doReplace">{{ $t('search.replaceAll') }}</button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { useProjectStore } from '../../stores/projects'
import { useTabStore } from '../../stores/tabs'
import { useFileTree } from '../../composables/useFileTree'
import { toPlainObject } from '../../utils'
import Icon from '../ui/Icon.vue'

const projectStore = useProjectStore()
const tabStore = useTabStore()
const { joinPath } = useFileTree()
const activeProject = computed(() => projectStore.activeProject)

const query = ref('')
const replaceQuery = ref('')
const caseSensitive = ref(false)
const wholeWord = ref(false)
const isRegex = ref(false)
const extensionsInput = ref('')
const searching = ref(false)
const searchError = ref('')
const hasSearched = ref(false)
const results = ref<SearchMatch[]>([])
const matchCount = ref(0)
const filesProcessed = ref(0)
const history = ref<string[]>([])
const showHistory = ref(false)
let blurTimer: ReturnType<typeof setTimeout> | null = null
const fileCollapsed = ref(new Set<string>())
const replacePreview = ref<null | true>(null)
let currentSearchId: string | null = null

const groupedResults = computed(() => {
  const map: Record<string, SearchMatch[]> = {}
  results.value.forEach(r => {
    if (!map[r.file]) map[r.file] = []
    map[r.file].push(r)
  })
  return map
})

onMounted(async () => {
  const stored = await window.electronAPI.storeGet('searchHistory') as string[] | null
  if (Array.isArray(stored)) history.value = stored
})

onUnmounted(() => {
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
  offComplete = window.electronAPI.onSearchComplete((id, files, total) => {
    if (id !== currentSearchId) return
    filesProcessed.value = files
    matchCount.value = total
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
  history.value = [query.value, ...history.value.filter(h => h !== query.value)].slice(0, 10)
  window.electronAPI.storeSet('searchHistory', toPlainObject(history.value))
}

function onFocus() {
  if (blurTimer) { clearTimeout(blurTimer); blurTimer = null }
  showHistory.value = true
}

function onBlur() {
  blurTimer = setTimeout(() => { showHistory.value = false }, 200)
}

function runSearch() {
  if (!query.value.trim() || !activeProject.value) return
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
  fileCollapsed.value.clear()

  const extensions = extensionsInput.value
    .split(',')
    .map(e => e.trim().startsWith('.') ? e.trim() : '.' + e.trim())
    .filter(e => e.length > 1)

  window.electronAPI.searchStart(currentSearchId, {
    rootPath: activeProject.value.path,
    query: query.value,
    isRegex: isRegex.value,
    caseSensitive: caseSensitive.value,
    wholeWord: wholeWord.value,
    extensions: extensions.length > 0 ? extensions : undefined
  })
}

function toggleFile(file: string) {
  if (fileCollapsed.value.has(file)) fileCollapsed.value.delete(file)
  else fileCollapsed.value.add(file)
}

async function openResult(match: SearchMatch) {
  if (!activeProject.value) return
  const fp = joinPath(activeProject.value.path, match.file)
  const pid = activeProject.value.id
  const fileName = fp.split('/').pop() || fp
  // Reuse existing file tab for same path, or create new one
  const existing = tabStore.getProjectTabs(pid).find(t => t.type === 'file' && t.filePath === fp)
  if (existing) {
    tabStore.updateTab(pid, existing.id, { fileLine: match.line })
    tabStore.setActiveTab(pid, existing.id)
  } else {
    await tabStore.addTab(pid, 'file', { title: fileName, filePath: fp, fileLine: match.line })
  }
}

function highlight(text: string): string {
  if (!query.value) return escapeHtml(text)
  try {
    let q = isRegex.value ? query.value : escapeRegex(query.value)
    if (wholeWord.value) q = `\\b${q}\\b`
    const re = new RegExp(q, caseSensitive.value ? 'g' : 'gi')
    let out = ''
    let lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      if (m.index > lastIndex) {
        out += escapeHtml(text.slice(lastIndex, m.index))
      }
      if (m[0].length === 0) {
        if (re.lastIndex >= text.length) break
        out += escapeHtml(text[re.lastIndex])
        re.lastIndex++
        lastIndex = re.lastIndex
        continue
      }
      out += `<mark>${escapeHtml(m[0])}</mark>`
      lastIndex = m.index + m[0].length
    }
    if (lastIndex < text.length) {
      out += escapeHtml(text.slice(lastIndex))
    }
    return out
  } catch {
    return escapeHtml(text)
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function confirmReplace() {
  if (results.value.length === 0) return
  replacePreview.value = true
}

async function doReplace() {
  replacePreview.value = null
  if (!activeProject.value) return
  // Group by file
  const fileGroups = groupedResults.value
  for (const [relPath] of Object.entries(fileGroups)) {
    const fp = joinPath(activeProject.value.path, relPath)
    const { content, encoding } = await window.electronAPI.readFile(fp)
    try {
      let q = isRegex.value ? query.value : escapeRegex(query.value)
      if (wholeWord.value) q = `\\b${q}\\b`
      const re = new RegExp(q, caseSensitive.value ? 'g' : 'gi')
      const updated = isRegex.value
        ? content.replace(re, replaceQuery.value)
        : content.replace(re, () => replaceQuery.value)
      await window.electronAPI.writeFile(fp, updated, encoding)
    } catch {}
  }
  runSearch()
}
</script>

<style scoped>
.search-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
  font-size: var(--text-sm);
}
.search-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 40px;
  padding: 8px 10px 4px 14px;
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
.search-controls {
  padding: 4px 10px 8px 14px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.search-row {
  display: flex;
  gap: 6px;
  align-items: center;
}
.search-row-spacer {
  width: 28px;
  flex-shrink: 0;
}
.search-input {
  flex: 1;
  min-width: 0;
  height: 30px;
  padding: 0 10px;
  font-size: var(--text-xs);
  border: 1px solid var(--border-hairline);
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  color: var(--text-primary);
  outline: none;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease;
}
.search-input:focus {
  background: var(--bg-elevated);
  border-color: var(--accent);
}
.search-options { display: flex; gap: 4px; align-items: center; }
.opt-label {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 24px;
  min-width: 26px;
  padding: 0 6px;
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  font-weight: 500;
  cursor: pointer;
  border-radius: var(--radius-xs);
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-faint);
  user-select: none;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease, color var(--transition-fast) ease;
}
.opt-label input { display: none; }
.opt-label:hover { background: var(--bg-hover); color: var(--text-primary); }
.opt-label:has(input:checked) {
  background: var(--accent-soft);
  border-color: transparent;
  color: var(--accent-strong);
  font-weight: 600;
}
.search-history {
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  box-shadow: var(--shadow-1);
  padding: 4px;
  max-height: 132px;
  overflow-y: auto;
}
.history-item { padding: 5px 8px; border-radius: var(--radius-xs); cursor: pointer; font-size: var(--text-xs); }
.history-item:hover { background: var(--bg-hover); }
.search-progress, .search-empty { padding: 12px 10px; color: var(--text-faint); font-size: var(--text-xs); }
.search-error { padding: 8px 10px; color: var(--text-danger); background: var(--danger-soft); font-size: var(--text-xs); }
.search-summary {
  padding: 6px 14px;
  font-size: var(--text-xs);
  font-weight: 500;
  color: var(--text-secondary);
  background: transparent;
}
.results-scroll { flex: 1; overflow-y: auto; padding: 0 6px; }
.result-file-header {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  font-size: var(--text-xs);
  background: var(--bg-secondary);
  border-radius: var(--radius-sm);
  cursor: pointer;
  position: sticky;
  top: 0;
}
.result-file-header:hover { background: var(--bg-hover); }
.result-file-name { flex: 1; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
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
  gap: 8px;
  margin: 1px 6px;
  padding: 4px 8px 4px 12px;
  border-radius: var(--radius-xs);
  cursor: pointer;
  font-family: var(--font-mono);
  transition: background var(--transition-fast) ease;
}
.result-item:hover { background: var(--bg-hover); }
.result-line { color: var(--text-faint); width: 38px; text-align: right; flex-shrink: 0; font-size: var(--text-xs); }
.result-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--text-xs); }
:deep(mark) { background: var(--warning-soft); color: var(--text-primary); border-radius: 3px; padding: 0 2px; font-weight: 600; }
</style>
