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
      <div class="qo-list">
        <div
          v-for="(item, idx) in filtered"
          :key="item.path"
          class="qo-item"
          :class="{ active: idx === selectedIdx, recent: item.isRecent }"
          @mouseenter="selectedIdx = idx"
          @mousedown.prevent="openItem(item)"
        >
          <span class="qo-icon">{{ item.icon }}</span>
          <span class="qo-name">{{ item.name }}</span>
          <span class="qo-path">{{ item.dirPath }}</span>
          <span v-if="item.isRecent" class="qo-recent-badge">{{ $t('quickOpen.recent') }}</span>
        </div>
        <div v-if="filtered.length === 0" class="qo-empty">
          {{ $t('quickOpen.noResults') }}
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { useProjectStore } from '../stores/projects'
import { useRecentStore } from '../stores/recent'
import { fuzzySort } from '../utils/fuzzy'
import { fileIcon } from '../constants'

const emit = defineEmits<{ (e: 'close'): void; (e: 'open', path: string): void }>()

const { t } = useI18n()
const projectStore = useProjectStore()
const recentStore = useRecentStore()

const inputEl = ref<HTMLInputElement | null>(null)
const query = ref('')
const selectedIdx = ref(0)
const allFiles = ref<{ path: string; name: string; dirPath: string; icon: string }[]>([])

interface QuickOpenItem {
  path: string
  name: string
  dirPath: string
  icon: string
  isRecent: boolean
}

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
  const q = query.value.trim()
  const recent = recentPaths.value
  const items = allFiles.value.map(f => ({
    ...f,
    isRecent: recent.has(f.path),
  }))
  if (!q) {
    return items.sort((a, b) => {
      if (a.isRecent && !b.isRecent) return -1
      if (!a.isRecent && b.isRecent) return 1
      return a.name.localeCompare(b.name)
    })
  }
  return fuzzySort(q, items, i => i.name + ' ' + i.path)
})

watch(query, () => { selectedIdx.value = 0 })
watch(filtered, () => {
  if (selectedIdx.value >= filtered.value.length) selectedIdx.value = 0
})

onMounted(async () => {
  nextTick(() => inputEl.value?.focus())
  await loadFiles()
})

async function loadFiles() {
  const project = projectStore.activeProject
  if (!project) return
  const files: typeof allFiles.value = []
  await walkDir(project.path, project.path, files)
  allFiles.value = files
}

async function walkDir(root: string, dir: string, out: { path: string; name: string; dirPath: string; icon: string }[]) {
  const entries = await window.electronAPI.readdir(dir)
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    if (['node_modules', 'dist', 'out', '.cache', '__pycache__', '.next', '.git'].includes(e.name)) continue
    const fullPath = dir === e.name ? e.name : `${dir}/${e.name}`
    if (e.isDirectory) {
      await walkDir(root, fullPath, out)
    } else {
      const relPath = fullPath.startsWith(root + '/') ? fullPath.slice(root.length + 1) : fullPath
      out.push({
        path: fullPath,
        name: e.name,
        dirPath: relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '',
        icon: fileIcon(e.name),
      })
    }
  }
}

function move(delta: number) {
  const len = filtered.value.length
  if (!len) return
  selectedIdx.value = (selectedIdx.value + delta + len) % len
}

function openSelected() {
  const item = filtered.value[selectedIdx.value]
  if (item) openItem(item)
}

function openItem(item: QuickOpenItem) {
  emit('open', item.path)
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
</style>
