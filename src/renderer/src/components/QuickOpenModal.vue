<template>
  <div class="qo-overlay" @mousedown.self="$emit('close')">
    <div class="qo-modal">
      <input
        ref="inputEl"
        v-model="query"
        class="qo-input"
        :placeholder="$t('quickOpen.placeholder')"
        @keydown.escape="$emit('close')"
        @keydown.arrow-down.prevent="move(1)"
        @keydown.arrow-up.prevent="move(-1)"
        @keydown.enter.prevent="openSelected"
      />
      <div v-if="parsedQuery.line" class="qo-line-hint">
        {{ $t('quickOpen.lineHint', { line: parsedQuery.line }) }}
      </div>
      <div v-if="remoteUnsupported" class="qo-empty">{{ $t('quickOpen.remoteUnsupported') }}</div>
      <div v-else class="qo-list">
        <div
          v-for="(item, idx) in renderedItems"
          :key="item.path"
          class="qo-item"
          :class="{ active: idx === selectedIdx, recent: item.isRecent }"
          @mouseenter="selectedIdx = idx"
          @mousedown.prevent="openItem(item)"
        >
          <span class="qo-icon">{{ item.icon }}</span>
          <span class="qo-name" v-html="highlightFuzzy(item.name, parsedQuery.text)" />
          <span class="qo-path" v-html="highlightFuzzy(item.dirPath, dirQuery)" />
          <span v-if="item.isRecent" class="qo-recent-badge">{{ $t('quickOpen.recent') }}</span>
        </div>
        <div v-if="renderedItems.length === 0" class="qo-empty">
          {{ $t('quickOpen.noResults') }}
        </div>
      </div>
      <div v-if="!remoteUnsupported && totalMatched > MAX_RENDER" class="qo-footer">
        {{ $t('quickOpen.truncated', { shown: MAX_RENDER, total: totalMatched }) }}
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted } from 'vue'
import { useProjectStore } from '../stores/projects'
import { useRecentStore } from '../stores/recent'
import { fuzzyMatchIndices, fuzzySort } from '../utils/fuzzy'
import { fileIcon } from '../constants'

const MAX_RENDER = 100

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'open', path: string, line?: number): void
}>()

const projectStore = useProjectStore()
const recentStore = useRecentStore()

/** 远程项目的 path 是本地锚点空目录，本地枚举文件没有意义 → 直接一行纯文字提示 */
const remoteUnsupported = computed(() => Boolean(projectStore.activeProject?.remote))

const inputEl = ref<HTMLInputElement | null>(null)
const query = ref('')
const selectedIdx = ref(0)
const allFiles = ref<{ path: string; relPath: string; name: string; dirPath: string; icon: string }[]>([])

interface QuickOpenItem {
  path: string
  relPath: string
  name: string
  dirPath: string
  icon: string
  isRecent: boolean
}

const parsedQuery = computed(() => {
  const raw = query.value.trim()
  const m = raw.match(/^(.*?):(\d+)$/)
  if (m) {
    const lineNum = Number.parseInt(m[2], 10)
    return {
      text: m[1].trim(),
      line: Number.isFinite(lineNum) && lineNum > 0 ? lineNum : undefined
    }
  }
  return { text: raw, line: undefined }
})

const dirQuery = computed(() => {
  const t = parsedQuery.value.text
  return t.includes('/') ? t : ''
})

const recentPaths = computed(() => {
  const set = new Set<string>()
  const pid = projectStore.activeProject?.id
  if (!pid) return set
  for (const f of recentStore.recentFiles) {
    if (f.projectId === pid) set.add(f.path)
  }
  return set
})

const filtered = computed<QuickOpenItem[]>(() => {
  const q = parsedQuery.value.text
  const recent = recentPaths.value
  const items = allFiles.value.map((f) => ({
    ...f,
    isRecent: recent.has(f.path)
  }))
  if (!q) {
    return items.sort((a, b) => {
      if (a.isRecent && !b.isRecent) return -1
      if (!a.isRecent && b.isRecent) return 1
      return a.name.localeCompare(b.name)
    })
  }
  return fuzzySort(q, items, (i) => i.name + ' ' + i.relPath)
})

const totalMatched = computed(() => filtered.value.length)
const renderedItems = computed(() => filtered.value.slice(0, MAX_RENDER))

watch(query, () => {
  selectedIdx.value = 0
})
watch(renderedItems, () => {
  if (selectedIdx.value >= renderedItems.value.length) selectedIdx.value = 0
})

onMounted(async () => {
  nextTick(() => inputEl.value?.focus())
  await loadFiles()
})

async function loadFiles() {
  const project = projectStore.activeProject
  if (!project) return
  // 远程项目的 path 是本地锚点空目录：本地 searchFiles 只会得到空列表。
  if (project.remote) {
    allFiles.value = []
    return
  }
  try {
    const res = await window.electronAPI.searchFiles({
      rootPath: project.path,
      useIgnoreFiles: true
    })
    const root = project.path.replace(/\/+$/, '')
    allFiles.value = res.files.map((rel) => {
      const relPosix = rel.replace(/\\/g, '/')
      const slashIdx = relPosix.lastIndexOf('/')
      const name = slashIdx === -1 ? relPosix : relPosix.slice(slashIdx + 1)
      const dirPath = slashIdx === -1 ? '' : relPosix.slice(0, slashIdx)
      return {
        path: `${root}/${relPosix}`,
        relPath: relPosix,
        name,
        dirPath,
        icon: fileIcon(name)
      }
    })
  } catch {
    allFiles.value = []
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function highlightFuzzy(target: string, q: string): string {
  if (!target) return ''
  if (!q) return escapeHtml(target)
  const indices = fuzzyMatchIndices(q, target)
  if (indices.length === 0) return escapeHtml(target)
  const set = new Set(indices)
  let out = ''
  for (let i = 0; i < target.length; i++) {
    const ch = escapeHtml(target[i])
    out += set.has(i) ? `<mark class="qo-mark">${ch}</mark>` : ch
  }
  return out
}

function move(delta: number) {
  const len = renderedItems.value.length
  if (!len) return
  selectedIdx.value = (selectedIdx.value + delta + len) % len
}

function openSelected() {
  const item = renderedItems.value[selectedIdx.value]
  if (item) openItem(item)
}

function openItem(item: QuickOpenItem) {
  emit('open', item.path, parsedQuery.value.line)
  emit('close')
}
</script>

<style scoped>
.qo-overlay {
  position: fixed;
  inset: 0;
  z-index: 500;
  background: var(--overlay);
  backdrop-filter: blur(6px);
  display: flex;
  justify-content: center;
  padding-top: 64px;
  animation: overlay-in var(--transition-base) ease;
}

.qo-modal {
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-xl);
  box-shadow: var(--shadow-3);
  width: 560px;
  max-height: 440px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  animation: modal-in var(--transition-base) var(--ease-out);
}

.qo-input {
  width: 100%;
  padding: 16px 20px;
  font-size: var(--text-base);
  line-height: var(--leading-base);
  background: transparent;
  border: none;
  border-bottom: 1px solid var(--border-subtle);
  color: var(--text-primary);
  border-radius: 0;
  outline: none;
  box-shadow: none;
}
.qo-input:focus {
  box-shadow: none;
  background: transparent;
}
.qo-input::placeholder { color: var(--text-faint); }

.qo-line-hint {
  padding: 4px 20px;
  font-size: var(--text-xs);
  color: var(--text-accent);
  background: var(--accent-soft);
  border-bottom: 1px solid var(--border-subtle);
}

.qo-list {
  flex: 1;
  overflow-y: auto;
  padding: 8px;
}

.qo-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 12px;
  border-radius: var(--radius-sm);
  cursor: pointer;
  font-size: var(--text-md);
  line-height: var(--leading-md);
  color: var(--text-primary);
  transition: background var(--transition-fast) ease;
}
.qo-item:hover {
  background: var(--bg-hover);
}
.qo-item.active {
  background: var(--accent-soft);
  color: var(--text-primary);
}

.qo-icon {
  font-size: var(--text-sm);
  color: var(--text-secondary);
  flex-shrink: 0;
}
.qo-item.active .qo-icon { color: var(--accent-strong); }

.qo-name {
  font-weight: 500;
  flex-shrink: 0;
}

.qo-path {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-faint);
  font-size: var(--text-xs);
}
.qo-item.active .qo-path { color: var(--text-secondary); }

:deep(.qo-mark) {
  background: transparent;
  color: var(--accent-strong);
  font-weight: 700;
  text-decoration: underline;
}

.qo-recent-badge {
  font-size: var(--text-xs);
  color: var(--text-accent);
  background: var(--accent-soft);
  border: 1px solid transparent;
  border-radius: var(--radius-xs);
  padding: 1px 7px;
  flex-shrink: 0;
}
.qo-item.active .qo-recent-badge {
  color: var(--accent-strong);
  background: var(--bg-elevated);
  border-color: var(--border-subtle);
}

.qo-empty {
  padding: 28px 16px;
  text-align: center;
  color: var(--text-faint);
  font-size: var(--text-md);
}

.qo-footer {
  padding: 6px 14px;
  border-top: 1px solid var(--border-subtle);
  font-size: var(--text-2xs);
  color: var(--text-faint);
  text-align: right;
}
</style>
