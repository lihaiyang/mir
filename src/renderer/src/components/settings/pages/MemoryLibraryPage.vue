<template>
  <SettingPage
    :title="t('settingsV2.memory.title')"
    :subtitle="t('settingsV2.memory.subtitle')"
    :breadcrumbs="[
      { label: t('settingsV2.groups.aiEngine') },
      { label: t('settingsV2.nav.memory') }
    ]"
    width="wide"
    :compact="compact"
    setting-id="ai.memory"
  >
    <template #actions>
      <button type="button" class="ml-btn" :disabled="busy" @click="reloadIndex">
        <Icon name="refresh" :size="13" />
        <span>{{ t('settingsV2.memory.action.refresh') }}</span>
      </button>
    </template>

    <div v-if="errorMsg" class="ml-msg ml-msg-error">
      <Icon name="info" :size="13" />
      <span>{{ errorMsg }}</span>
    </div>
    <div v-else-if="noticeMsg" class="ml-msg">
      <Icon name="check" :size="13" />
      <span>{{ noticeMsg }}</span>
    </div>

    <!-- 额度设置：轻量纯文字一栏（0 = 不限；保存仍走 ~/.mir-harness/config.json 既有通道） -->
    <div class="ml-quota" data-setting-id="ai.memory.quota">
      <span class="ml-quota-title">{{ t('settingsV2.memory.quota.title') }}</span>

      <span class="ml-quota-group">
        <span class="ml-quota-name">{{ t('settingsV2.memory.quota.global') }}</span>
        <input
          v-model="quotaDraft.globalChars"
          type="number"
          min="0"
          class="ml-input ml-input-quota"
          spellcheck="false"
          :aria-label="t('settingsV2.memory.quota.globalChars')"
        />
        <span class="ml-quota-unit">{{ t('settingsV2.memory.quota.charsUnit') }}</span>
        <input
          v-model="quotaDraft.globalEntries"
          type="number"
          min="0"
          class="ml-input ml-input-quota"
          spellcheck="false"
          :aria-label="t('settingsV2.memory.quota.globalEntries')"
        />
        <span class="ml-quota-unit">{{ t('settingsV2.memory.quota.entriesUnit') }}</span>
        <span class="ml-quota-unit">{{ t('settingsV2.memory.quota.single') }}</span>
        <input
          v-model="quotaDraft.globalEntryChars"
          type="number"
          min="0"
          class="ml-input ml-input-quota"
          spellcheck="false"
          :aria-label="t('settingsV2.memory.quota.globalEntryChars')"
        />
        <span class="ml-quota-unit">{{ t('settingsV2.memory.quota.charsUnit') }}</span>
      </span>

      <span class="ml-quota-group">
        <span class="ml-quota-name">{{ t('settingsV2.memory.quota.project') }}</span>
        <input
          v-model="quotaDraft.projectChars"
          type="number"
          min="0"
          class="ml-input ml-input-quota"
          spellcheck="false"
          :aria-label="t('settingsV2.memory.quota.projectChars')"
        />
        <span class="ml-quota-unit">{{ t('settingsV2.memory.quota.charsUnit') }}</span>
        <input
          v-model="quotaDraft.projectEntries"
          type="number"
          min="0"
          class="ml-input ml-input-quota"
          spellcheck="false"
          :aria-label="t('settingsV2.memory.quota.projectEntries')"
        />
        <span class="ml-quota-unit">{{ t('settingsV2.memory.quota.entriesUnit') }}</span>
        <span class="ml-quota-unit">{{ t('settingsV2.memory.quota.single') }}</span>
        <input
          v-model="quotaDraft.projectEntryChars"
          type="number"
          min="0"
          class="ml-input ml-input-quota"
          spellcheck="false"
          :aria-label="t('settingsV2.memory.quota.projectEntryChars')"
        />
        <span class="ml-quota-unit">{{ t('settingsV2.memory.quota.charsUnit') }}</span>
      </span>

      <span class="ml-quota-group">
        <span class="ml-quota-name">{{ t('settingsV2.memory.quota.archiveIndex') }}</span>
        <input
          v-model="quotaDraft.archiveChars"
          type="number"
          min="0"
          class="ml-input ml-input-quota"
          spellcheck="false"
          :aria-label="t('settingsV2.memory.quota.archiveChars')"
        />
        <span class="ml-quota-unit">{{ t('settingsV2.memory.quota.charsUnit') }}</span>
        <input
          v-model="quotaDraft.archiveEntries"
          type="number"
          min="0"
          class="ml-input ml-input-quota"
          spellcheck="false"
          :aria-label="t('settingsV2.memory.quota.archiveEntries')"
        />
        <span class="ml-quota-unit">{{ t('settingsV2.memory.quota.entriesUnit') }}</span>
      </span>

      <button type="button" class="ml-link-btn" :disabled="busy || !quotaDirty" @click="resetQuota">
        {{ t('settingsV2.memory.quota.reset') }}
      </button>
      <button type="button" class="ml-link-btn" :disabled="busy || !quotaDirty" @click="saveQuota">
        {{ t('settingsV2.memory.quota.save') }}
      </button>
      <span class="ml-hint">{{ t('settingsV2.memory.quota.hint') }}</span>
    </div>

    <!-- 侧栏 Tab：全局记忆 / 归档主题 / 项目记忆（用户偏好：侧栏 Tab + 中间详情） -->
    <SettingSegmented
      v-model="scope"
      :options="scopeOptions"
      :aria-label="t('settingsV2.memory.title')"
    />

    <div class="ml-layout">
      <!-- 左：紧凑列表 -->
      <aside class="ml-pane ml-list" data-setting-id="ai.memory.list">
        <header class="ml-pane-head">
          <span class="ml-pane-title">{{ listTitle }}</span>
          <span class="ml-pane-sub">{{ listCountText }}</span>
        </header>

        <div class="ml-search">
          <input
            v-model="query"
            type="search"
            class="ml-input"
            spellcheck="false"
            :placeholder="t('settingsV2.memory.search.placeholder')"
            :aria-label="t('settingsV2.memory.search.placeholder')"
          />
          <span v-if="query.trim()" class="ml-hint ml-search-hits">{{ hitsText }}</span>
        </div>

        <div v-if="loading" class="ml-pane-empty">{{ t('common.loading') }}</div>

        <!-- 全局记忆：单文件，列表区展示预算 + 条目数 -->
        <div v-else-if="scope === 'global'" class="ml-rows">
          <div class="ml-row is-static" :class="{ 'is-active': true }">
            <div class="ml-row-main">
              <div class="ml-row-title">
                <span class="ml-row-name">{{ t('settingsV2.memory.list.global') }}</span>
              </div>
              <div class="ml-row-meta">
                <span>{{ budgetText(globalStats) }}</span>
              </div>
              <div class="ml-row-meta">
                <span>{{ t('settingsV2.memory.entry.count', { count: globalStats.entries }) }}</span>
              </div>
            </div>
          </div>
        </div>

        <!-- 归档主题列表 -->
        <div v-else-if="scope === 'archives'" class="ml-rows" role="list">
          <div v-if="archiveList.length === 0" class="ml-pane-empty">
            <span>{{ t('settingsV2.memory.list.archivesEmpty') }}</span>
            <span class="ml-hint">{{ t('settingsV2.memory.list.archivesEmptyHint') }}</span>
          </div>
          <div
            v-for="item in archiveList"
            :key="item.slug"
            class="ml-row"
            :class="{ 'is-active': item.slug === selectedSlug }"
            role="listitem"
          >
            <button
              type="button"
              class="ml-row-select"
              :aria-current="item.slug === selectedSlug ? 'true' : undefined"
              @click="selectArchive(item.slug)"
            >
              <span class="ml-sr-only">{{ item.slug }}</span>
            </button>
            <div class="ml-row-main">
              <div class="ml-row-title">
                <span class="ml-row-name">{{ item.title || item.slug }}</span>
              </div>
              <div class="ml-row-meta">
                <span>{{ item.slug }}</span>
                <span>{{ t('settingsV2.memory.archive.meta', { chars: item.chars, bytes: item.bytes }) }}</span>
              </div>
            </div>
          </div>
        </div>

        <!-- 项目记忆列表 -->
        <div v-else class="ml-rows" role="list">
          <div v-if="projectList.length === 0" class="ml-pane-empty">
            <span>{{ t('settingsV2.memory.list.projectsEmpty') }}</span>
            <span class="ml-hint">{{ t('settingsV2.memory.list.projectsEmptyHint') }}</span>
          </div>
          <div
            v-for="item in projectList"
            :key="item.key"
            class="ml-row"
            :class="{ 'is-active': item.key === selectedProjectKey }"
            role="listitem"
          >
            <button
              type="button"
              class="ml-row-select"
              :aria-current="item.key === selectedProjectKey ? 'true' : undefined"
              @click="selectProject(item.key)"
            >
              <span class="ml-sr-only">{{ item.projectName || item.key }}</span>
            </button>
            <div class="ml-row-main">
              <div class="ml-row-title">
                <span class="ml-row-name">{{ item.projectName || item.key }}</span>
              </div>
              <div class="ml-row-meta">
                <span v-if="item.projectPath">{{ shortPath(item.projectPath) }}</span>
                <span v-else>{{ t('settingsV2.memory.project.orphan') }}</span>
                <span>{{ budgetText(item.stats) }}</span>
              </div>
              <div class="ml-row-meta">
                <span>{{ t('settingsV2.memory.project.meta', { key: item.key, time: formatTime(item.updatedAt) }) }}</span>
              </div>
            </div>
          </div>
        </div>
      </aside>

      <!-- 右：详情（全局/项目 = 条目级编辑；归档 = Markdown 编辑） -->
      <section class="ml-pane ml-detail" data-setting-id="ai.memory.detail">
        <!-- 全局记忆 / 项目记忆：条目列表 -->
        <template v-if="scope !== 'archives'">
          <header class="ml-detail-head">
            <div class="ml-detail-title">
              <span class="ml-detail-name">{{ entryDocTitle }}</span>
              <span class="ml-hint">{{ budgetText(activeStats) }}</span>
              <span v-if="activeStats.overBudget" class="ml-warn">{{ t('settingsV2.memory.budget.over') }}</span>
              <span v-else-if="activeStats.warnings.length > 0" class="ml-warn">
                {{ t('settingsV2.memory.budget.warn') }}
              </span>
            </div>
            <div class="ml-detail-actions">
              <button type="button" class="ml-link-btn" :disabled="busy" @click="reloadActive">
                <Icon name="refresh" :size="11" />
                <span>{{ t('settingsV2.memory.action.reload') }}</span>
              </button>
              <button type="button" class="ml-link-btn" :disabled="busy" @click="revealActive">
                <Icon name="folder-open" :size="11" />
                <span>{{ t('settingsV2.memory.action.reveal') }}</span>
              </button>
            </div>
          </header>

          <div class="ml-entry-add">
            <input
              v-model="addSection"
              type="text"
              class="ml-input ml-input-sm"
              spellcheck="false"
              :placeholder="t('settingsV2.memory.entry.addSection')"
              :aria-label="t('settingsV2.memory.entry.addSection')"
            />
            <input
              v-model="addText"
              type="text"
              class="ml-input"
              spellcheck="false"
              :placeholder="t('settingsV2.memory.entry.addPlaceholder')"
              :aria-label="t('settingsV2.memory.entry.addPlaceholder')"
              @keydown.enter.prevent="submitAdd"
            />
            <button type="button" class="ml-btn" :disabled="busy || !addText.trim()" @click="submitAdd">
              <Icon name="plus" :size="12" />
              <span>{{ t('settingsV2.memory.entry.add') }}</span>
            </button>
          </div>

          <div v-if="entries.length === 0" class="ml-pane-empty ml-detail-empty">
            <span>{{ t('settingsV2.memory.empty.global') }}</span>
          </div>

          <div v-else class="ml-entries">
            <!-- key 用 lineIndex：同名重复章节（两个 `## A`）的 heading 会重复，不能做 key -->
            <template v-for="section in visibleSections" :key="section.lineIndex">
              <div class="ml-section-head">
                <span class="ml-section-name">{{ section.heading }}</span>
                <span class="ml-hint">{{ t('settingsV2.memory.entry.count', { count: section.entries.length }) }}</span>
              </div>
              <div v-for="entry in section.entries" :key="entry.lineIndex" class="ml-entry">
                <template v-if="editingLine === entry.lineIndex">
                  <input
                    v-model="editText"
                    type="text"
                    class="ml-input"
                    spellcheck="false"
                    @keydown.enter.prevent="submitEdit(entry)"
                    @keydown.esc.prevent="cancelEdit"
                  />
                  <button type="button" class="ml-btn ml-btn-primary" :disabled="busy" @click="submitEdit(entry)">
                    {{ t('settingsV2.memory.entry.save') }}
                  </button>
                  <button type="button" class="ml-btn" @click="cancelEdit">
                    {{ t('settingsV2.memory.entry.cancel') }}
                  </button>
                </template>
                <template v-else>
                  <span class="ml-entry-text">
                    <template v-for="(seg, i) in highlight(entry.text)" :key="i">
                      <mark v-if="seg.hit">{{ seg.text }}</mark>
                      <template v-else>{{ seg.text }}</template>
                    </template>
                  </span>
                  <span class="ml-entry-actions">
                    <button type="button" class="ml-link-btn" :disabled="busy" @click="startEdit(entry)">
                      {{ t('settingsV2.memory.entry.edit') }}
                    </button>
                    <button type="button" class="ml-link-btn ml-link-danger" :disabled="busy" @click="deleteEntry(entry)">
                      {{ t('settingsV2.memory.entry.delete') }}
                    </button>
                  </span>
                </template>
              </div>
            </template>
          </div>
        </template>

        <!-- 归档主题：Markdown 编辑器 -->
        <template v-else>
          <template v-if="archiveDoc">
            <header class="ml-detail-head">
              <div class="ml-detail-title">
                <span class="ml-detail-name">{{ archiveDoc.slug }}</span>
                <span class="ml-hint">
                  {{ t('settingsV2.memory.archive.meta', { chars: archiveDoc.chars, bytes: archiveDoc.bytes }) }}
                </span>
              </div>
              <div class="ml-detail-actions">
                <button
                  v-if="archiveDirty"
                  type="button"
                  class="ml-btn ml-btn-primary"
                  :disabled="busy || savingArchive"
                  @click="saveArchive"
                >
                  <span>{{ savingArchive ? t('settingsV2.memory.archive.saving') : t('settingsV2.memory.archive.save') }}</span>
                </button>
                <button type="button" class="ml-link-btn" :disabled="busy" @click="revealActive">
                  <Icon name="folder-open" :size="11" />
                  <span>{{ t('settingsV2.memory.action.reveal') }}</span>
                </button>
                <button
                  type="button"
                  class="ml-link-btn ml-link-danger"
                  :disabled="busy"
                  @click="removeArchive"
                >
                  <Icon name="trash" :size="11" />
                  <span>{{ t('settingsV2.memory.archive.delete') }}</span>
                </button>
              </div>
            </header>

            <div v-if="archiveHasLiteralNewline" class="ml-msg">
              <Icon name="info" :size="12" />
              <span>{{ t('settingsV2.memory.archive.literalNewline') }}</span>
            </div>

            <div ref="monacoEl" class="ml-monaco" />
          </template>
          <div v-else class="ml-pane-empty ml-detail-empty">
            <span>{{ t('settingsV2.memory.detail.emptyTitle') }}</span>
            <span class="ml-hint">{{ t('settingsV2.memory.detail.emptyHint') }}</span>
          </div>
        </template>
      </section>
    </div>

    <SettingDirtyBar
      :visible="archiveDirty"
      :saving="savingArchive"
      @save="saveArchive"
      @discard="discardArchive"
    />
  </SettingPage>
</template>

<script setup lang="ts">
/**
 * 跨会话长期知识库（Knowledge Base）设置页。
 *
 * 骨架照搬 `UserscriptsPage.vue`（SettingPage 外壳 + 264px 紧凑列表 + 中间详情 +
 * 行选中用铺满整行的真实 `<button class="ml-row-select">`，无障碍写法同源）。
 *
 * 三条硬约定（来自需求与既有实现）：
 * 1. **条目 = 单行**（`memory.ts:116-125` 的 `countEntries` 口径），新增/编辑拒绝换行；
 * 2. **删除的空行折叠与 `forget()` 逐字节一致**（由共享层 `applyEntryOp` 承担，
 *    主进程 `applyMemoryEntryOp` 落盘）；
 * 3. **revision 冲突不静默覆盖**：带旧 revision 的写回会被主进程拒绝并返回最新内容，
 *    这里提示重新加载；
 * 4. 归档正文里的**字面量 `\n`** 原样呈现与回写（不自动"修好"，避免静默改写用户数据）。
 *
 * 搜索高亮用 `splitHighlightSegments` + `v-for` + `<mark>`，**禁止 v-html**。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import * as monaco from 'monaco-editor'
import {
  flattenMemoryEntries,
  hasLiteralNewlineEscape,
  memoryLimitText,
  parseMemoryDoc,
  searchMemory,
  splitHighlightSegments,
  type MemoryDocEntry,
  type MemoryDocStats,
  type MemoryLibraryIndex,
  type MemoryLibraryScope,
  type MemoryDocSection
} from '@shared/memoryDoc'
import {
  DEFAULT_HARNESS_MEMORY_CONFIG,
  normalizeHarnessMemoryConfig,
  type HarnessConfigSnapshot,
  type HarnessMemoryConfig
} from '@shared/harness'
import { useUIStore } from '../../../stores/ui'
import { useSettingsStore } from '../../../stores/settings'
import { acquireModel, releaseModel } from '../../../utils/monacoModels'
import { ensureMirMonacoThemes, getMonacoThemeName } from '../../../utils/monacoTheme'
import SettingPage from '../ui/SettingPage.vue'
import SettingSegmented from '../ui/SettingSegmented.vue'
import SettingDirtyBar from '../ui/SettingDirtyBar.vue'
import Icon from '../../ui/Icon.vue'

const props = defineProps<{
  /**
   * 可选：初始索引（自测 / SSR 注入用）。
   * 运行时为空，由 onMounted 通过 `assistant:memory-library-index` 拉取。
   */
  initialIndex?: MemoryLibraryIndex | null
}>()

const { t } = useI18n()
const uiStore = useUIStore()
const settingsStore = useSettingsStore()

const compact = computed(() => uiStore.settingsLivePreview)

/* ── 状态 ─────────────────────────────────────────────────────────────── */

type Scope = 'global' | 'archives' | 'projects'

const scope = ref<Scope>('global')
const query = ref('')
const loading = ref(!props.initialIndex)
const busy = ref(false)
const errorMsg = ref('')
const noticeMsg = ref('')

const index = ref<MemoryLibraryIndex | null>(props.initialIndex ?? null)
const selectedSlug = ref<string | null>(props.initialIndex?.archives[0]?.slug ?? null)
const selectedProjectKey = ref<string | null>(props.initialIndex?.projects[0]?.key ?? null)

const addText = ref('')
const addSection = ref('')
const editingLine = ref<number | null>(null)
const editText = ref('')

const archiveDoc = ref<{
  slug: string
  content: string
  revision: string
  chars: number
  bytes: number
} | null>(null)
const archiveDraft = ref('')
const archiveClean = ref('')
const savingArchive = ref(false)

const scopeOptions = computed(() => [
  { value: 'global' as Scope, label: t('settingsV2.memory.scope.global') },
  { value: 'archives' as Scope, label: t('settingsV2.memory.scope.archives') },
  { value: 'projects' as Scope, label: t('settingsV2.memory.scope.projects') }
])

const EMPTY_STATS: MemoryDocStats = {
  chars: 0,
  bytes: 0,
  entries: 0,
  maxChars: 0,
  maxEntries: 0,
  maxEntryChars: 0,
  longestEntryChars: 0,
  overBudget: false,
  warnings: []
}

/* ── 派生数据 ─────────────────────────────────────────────────────────── */

const globalContent = computed(() => index.value?.global.content ?? '')
const globalStats = computed(() => index.value?.global.stats ?? EMPTY_STATS)

const currentProject = computed(() =>
  (index.value?.projects ?? []).find((p) => p.key === selectedProjectKey.value) ?? null
)

const activeContent = computed(() =>
  scope.value === 'projects' ? (currentProject.value?.content ?? '') : globalContent.value
)
const activeStats = computed(() =>
  scope.value === 'projects' ? (currentProject.value?.stats ?? EMPTY_STATS) : globalStats.value
)
const activeDocTitle = computed(() =>
  scope.value === 'projects'
    ? (currentProject.value?.projectName || currentProject.value?.key || '')
    : (index.value?.global.title || t('settingsV2.memory.list.global'))
)

const entryDocTitle = computed(() => activeDocTitle.value || t('settingsV2.memory.list.global'))

function budgetText(stats: MemoryDocStats): string {
  // 额度填 0 表示不限 → 文案显示「不限」而不是 0（否则会读成「上限 0 字」）
  return t('settingsV2.memory.budget.text', {
    chars: stats.chars,
    maxChars: memoryLimitText(stats.maxChars),
    entries: stats.entries,
    maxEntries: memoryLimitText(stats.maxEntries),
    longest: stats.longestEntryChars,
    maxEntryChars: memoryLimitText(stats.maxEntryChars)
  })
}

/** 条目按章节分组（loose 归到「未分章节」） */
const entryGroups = computed<MemoryDocSection[]>(() => {
  const doc = parseMemoryDoc(activeContent.value)
  const groups: MemoryDocSection[] = []
  if (doc.loose.length > 0) {
    groups.push({ heading: t('settingsV2.memory.section.untitled'), lineIndex: -1, entries: doc.loose })
  }
  groups.push(...doc.sections)
  return groups
})

const entries = computed<MemoryDocEntry[]>(() => flattenMemoryEntries(parseMemoryDoc(activeContent.value)))

/** 搜索过滤：有 query 时只保留命中行所在章节与命中条目 */
const visibleSections = computed<MemoryDocSection[]>(() => {
  const q = query.value.trim()
  if (!q) return entryGroups.value
  const hitLines = new Set(searchMemory(activeContent.value, q).map((h) => h.lineIndex))
  return entryGroups.value
    .map((section) => ({
      ...section,
      entries: section.entries.filter((e) => hitLines.has(e.lineIndex))
    }))
    .filter((section) => section.entries.length > 0)
})

const hitsText = computed(() => {
  const n = searchMemory(activeContent.value, query.value).length
  return n > 0
    ? t('settingsV2.memory.search.hits', { count: n })
    : t('settingsV2.memory.search.empty')
})

const archiveList = computed(() => {
  const q = query.value.trim().toLowerCase()
  const list = index.value?.archives ?? []
  if (!q) return list
  return list.filter(
    (a) => a.slug.toLowerCase().includes(q) || (a.title || '').toLowerCase().includes(q)
  )
})

const projectList = computed(() => {
  const q = query.value.trim().toLowerCase()
  const list = index.value?.projects ?? []
  if (!q) return list
  return list.filter((p) => {
    const hay = `${p.key} ${p.projectName ?? ''} ${p.projectPath ?? ''} ${p.content}`.toLowerCase()
    return hay.includes(q)
  })
})

const listTitle = computed(() => {
  if (scope.value === 'archives') return t('settingsV2.memory.scope.archives')
  if (scope.value === 'projects') return t('settingsV2.memory.scope.projects')
  return t('settingsV2.memory.scope.global')
})

const listCountText = computed(() => {
  if (scope.value === 'archives') return t('settingsV2.memory.entry.count', { count: archiveList.value.length })
  if (scope.value === 'projects') return t('settingsV2.memory.entry.count', { count: projectList.value.length })
  return t('settingsV2.memory.entry.count', { count: globalStats.value.entries })
})

const archiveDirty = computed(
  () => Boolean(archiveDoc.value) && archiveDraft.value !== archiveClean.value
)
const archiveHasLiteralNewline = computed(
  () => Boolean(archiveDoc.value) && hasLiteralNewlineEscape(archiveDoc.value!.content)
)

function highlight(text: string) {
  return splitHighlightSegments(text, query.value)
}

function shortPath(p: string): string {
  const parts = p.split(/[/\\]/).filter(Boolean)
  return parts.length > 1 ? `…/${parts[parts.length - 1]}` : p
}

function formatTime(ts: number): string {
  if (!ts) return '—'
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/* ── 数据加载 ─────────────────────────────────────────────────────────── */

/* ── 额度设置（热读自 ~/.mir-harness/config.json，保存走既有 acp 通道） ── */

/** 输入框一律用 string 存：空值不能被当成 0（0 在这里是「不限」，是一个合法值） */
interface QuotaDraft {
  globalChars: string
  globalEntries: string
  globalEntryChars: string
  projectChars: string
  projectEntries: string
  projectEntryChars: string
  archiveChars: string
  archiveEntries: string
}

function quotaDraftFrom(memory: HarnessMemoryConfig): QuotaDraft {
  return {
    globalChars: String(memory.global.maxChars),
    globalEntries: String(memory.global.maxEntries),
    globalEntryChars: String(memory.global.maxEntryChars),
    projectChars: String(memory.project.maxChars),
    projectEntries: String(memory.project.maxEntries),
    projectEntryChars: String(memory.project.maxEntryChars),
    archiveChars: String(memory.archiveIndex.maxChars),
    archiveEntries: String(memory.archiveIndex.maxEntries)
  }
}

const quotaSnapshot = ref<HarnessConfigSnapshot | null>(null)
const quotaDraft = ref<QuotaDraft>(quotaDraftFrom(DEFAULT_HARNESS_MEMORY_CONFIG))
const quotaClean = ref<QuotaDraft>(quotaDraftFrom(DEFAULT_HARNESS_MEMORY_CONFIG))
const quotaDirty = computed(
  () => JSON.stringify(quotaDraft.value) !== JSON.stringify(quotaClean.value)
)

/**
 * 空 / 非法输入 → undefined（交给主进程归一化回默认值）；0 保留为「不限」。
 * 正小数不得四舍五入成 0（0 是「不限」）：`0.4 → 1`，与 `normalizeMemoryLimit()` 同口径。
 */
function quotaNumber(raw: string): number | undefined {
  const text = raw.trim()
  if (!text) return undefined
  const value = Number(text)
  if (!Number.isFinite(value) || value < 0) return undefined
  if (value === 0) return 0
  return Math.max(1, Math.round(value))
}

function memoryConfigFromDraft(draft: QuotaDraft, fallback: HarnessMemoryConfig): HarnessMemoryConfig {
  const pick = (raw: string, current: number): number => quotaNumber(raw) ?? current
  return {
    global: {
      maxChars: pick(draft.globalChars, fallback.global.maxChars),
      maxEntries: pick(draft.globalEntries, fallback.global.maxEntries),
      maxEntryChars: pick(draft.globalEntryChars, fallback.global.maxEntryChars)
    },
    project: {
      maxChars: pick(draft.projectChars, fallback.project.maxChars),
      maxEntries: pick(draft.projectEntries, fallback.project.maxEntries),
      maxEntryChars: pick(draft.projectEntryChars, fallback.project.maxEntryChars)
    },
    archiveIndex: {
      maxChars: pick(draft.archiveChars, fallback.archiveIndex.maxChars),
      maxEntries: pick(draft.archiveEntries, fallback.archiveIndex.maxEntries)
    }
  }
}

async function loadQuota(): Promise<void> {
  const api = window.electronAPI
  if (!api?.acpGetHarnessConfig) return
  try {
    const snapshot = await api.acpGetHarnessConfig()
    quotaSnapshot.value = snapshot
    const memory = normalizeHarnessMemoryConfig(snapshot?.config?.memory, DEFAULT_HARNESS_MEMORY_CONFIG)
    quotaDraft.value = quotaDraftFrom(memory)
    quotaClean.value = quotaDraftFrom(memory)
  } catch {
    // 读不到额度配置不影响知识库主体：保持默认值展示
  }
}

async function persistQuota(memory: HarnessMemoryConfig): Promise<void> {
  const api = window.electronAPI
  const snapshot = quotaSnapshot.value
  if (!api?.acpSetHarnessConfig || !snapshot) {
    errorMsg.value = t('settingsV2.memory.quota.unavailable')
    return
  }
  busy.value = true
  errorMsg.value = ''
  try {
    // 沿用既有 ~/.mir-harness/config.json 保存通道（只改 memory 字段，其余原样带回）
    const saved = await api.acpSetHarnessConfig({ ...snapshot.config, memory })
    quotaSnapshot.value = saved
    const next = normalizeHarnessMemoryConfig(saved?.config?.memory, DEFAULT_HARNESS_MEMORY_CONFIG)
    quotaDraft.value = quotaDraftFrom(next)
    quotaClean.value = quotaDraftFrom(next)
    noticeMsg.value = t('settingsV2.memory.quota.saved')
    await reloadIndex()
  } catch (e) {
    errorMsg.value = t('settingsV2.memory.error.action', {
      message: e instanceof Error ? e.message : String(e)
    })
  } finally {
    busy.value = false
  }
}

async function saveQuota(): Promise<void> {
  const base = quotaSnapshot.value?.config?.memory ?? DEFAULT_HARNESS_MEMORY_CONFIG
  await persistQuota(memoryConfigFromDraft(quotaDraft.value, base))
}

async function resetQuota(): Promise<void> {
  await persistQuota(normalizeHarnessMemoryConfig(DEFAULT_HARNESS_MEMORY_CONFIG))
}

async function reloadIndex(): Promise<void> {
  loading.value = true
  errorMsg.value = ''
  try {
    index.value = await window.electronAPI.assistantMemoryLibraryIndex()
    if (scope.value === 'projects' && !selectedProjectKey.value) {
      selectedProjectKey.value = index.value.projects[0]?.key ?? null
    }
    if (scope.value === 'archives' && !selectedSlug.value) {
      selectedSlug.value = index.value.archives[0]?.slug ?? null
    }
  } catch (e) {
    errorMsg.value = t('settingsV2.memory.error.load', {
      message: e instanceof Error ? e.message : String(e)
    })
  } finally {
    loading.value = false
  }
}

async function loadArchive(slug: string): Promise<void> {
  errorMsg.value = ''
  try {
    const doc = await window.electronAPI.assistantMemoryArchiveRead(slug)
    archiveDoc.value = {
      slug: doc.slug,
      content: doc.content,
      revision: doc.revision,
      chars: doc.chars,
      bytes: doc.bytes
    }
    archiveClean.value = doc.content
    archiveDraft.value = doc.content
    await nextTick()
    attachModel(doc.slug, doc.content)
  } catch (e) {
    errorMsg.value = t('settingsV2.memory.error.load', {
      message: e instanceof Error ? e.message : String(e)
    })
  }
}

/* ── 选中 / 切 Tab ────────────────────────────────────────────────────── */

async function selectArchive(slug: string): Promise<void> {
  if (slug === selectedSlug.value) return
  if (archiveDirty.value && !window.confirm(t('settingsV2.memory.conflict'))) return
  selectedSlug.value = slug
  await loadArchive(slug)
}

function selectProject(key: string): void {
  selectedProjectKey.value = key
  editingLine.value = null
}

watch(scope, async (next) => {
  editingLine.value = null
  errorMsg.value = ''
  if (next === 'archives') {
    if (selectedSlug.value) await loadArchive(selectedSlug.value)
    else detachModel()
  } else {
    detachModel()
  }
  if (next === 'projects' && !selectedProjectKey.value) {
    selectedProjectKey.value = index.value?.projects[0]?.key ?? null
  }
})

/* ── 条目级操作 ───────────────────────────────────────────────────────── */

function currentRevision(): string {
  return scope.value === 'projects'
    ? (currentProject.value?.revision ?? '')
    : (index.value?.global.revision ?? '')
}

async function applyOp(
  op: import('@shared/memoryDoc').MemoryEntryOp,
  opts?: { force?: boolean }
): Promise<boolean> {
  if (busy.value) return false
  busy.value = true
  errorMsg.value = ''
  noticeMsg.value = ''
  try {
    const request = (force: boolean) =>
      window.electronAPI.assistantMemoryEntryApply({
        scope: scope.value === 'projects' ? 'project' : 'global',
        ...(scope.value === 'projects' ? { projectKey: selectedProjectKey.value ?? undefined } : {}),
        revision: currentRevision(),
        op,
        ...(force ? { force: true } : {})
      })
    let res = await request(Boolean(opts?.force))
    if (!res.ok && !opts?.force && res.reason === 'over-budget') {
      // 预算守卫拒绝 → 显式二次确认后才能强行写入（注释与实现一致，不留死参数）
      const confirmed = window.confirm(
        `${res.message}\n\n${t('settingsV2.memory.budget.forceConfirm')}`
      )
      if (confirmed) res = await request(true)
    }
    if (!res.ok) {
      errorMsg.value = res.conflict ? t('settingsV2.memory.conflict') : res.message
      return false
    }
    await reloadIndex()
    noticeMsg.value = t('settingsV2.memory.saved', { entries: res.stats.entries })
    return true
  } catch (e) {
    errorMsg.value = t('settingsV2.memory.error.action', {
      message: e instanceof Error ? e.message : String(e)
    })
    return false
  } finally {
    busy.value = false
  }
}

async function submitAdd(): Promise<void> {
  const text = addText.value.trim()
  if (!text) return
  if (/[\r\n]/.test(text)) {
    errorMsg.value = t('settingsV2.memory.entry.multiline')
    return
  }
  const ok = await applyOp({ kind: 'add', text, section: addSection.value.trim() || undefined })
  if (ok) {
    addText.value = ''
    addSection.value = ''
  }
}

function startEdit(entry: MemoryDocEntry): void {
  editingLine.value = entry.lineIndex
  editText.value = entry.text
}

function cancelEdit(): void {
  editingLine.value = null
  editText.value = ''
}

async function submitEdit(entry: MemoryDocEntry): Promise<void> {
  const text = editText.value.trim()
  if (!text) return
  if (/[\r\n]/.test(text)) {
    errorMsg.value = t('settingsV2.memory.entry.multiline')
    return
  }
  const ok = await applyOp({
    kind: 'update',
    lineIndex: entry.lineIndex,
    expectedText: entry.text,
    text
  })
  if (ok) cancelEdit()
}

async function deleteEntry(entry: MemoryDocEntry): Promise<void> {
  if (!window.confirm(t('settingsV2.memory.entry.deleteConfirm'))) return
  const ok = await applyOp({
    kind: 'delete',
    lineIndex: entry.lineIndex,
    expectedText: entry.text
  })
  if (ok) noticeMsg.value = t('settingsV2.memory.deletedEntry')
}

/* ── 归档保存 / 删除 / 定位 ────────────────────────────────────────────── */

async function saveArchive(): Promise<void> {
  const doc = archiveDoc.value
  if (!doc || savingArchive.value) return
  savingArchive.value = true
  errorMsg.value = ''
  noticeMsg.value = ''
  try {
    const content = model ? model.getValue() : archiveDraft.value
    const res = await window.electronAPI.assistantMemoryArchiveWrite(
      doc.slug,
      content,
      doc.revision
    )
    if (!res.ok) {
      errorMsg.value = res.conflict ? t('settingsV2.memory.conflict') : res.message
      return
    }
    archiveClean.value = res.content
    archiveDraft.value = res.content
    archiveDoc.value = {
      slug: doc.slug,
      content: res.content,
      revision: res.revision,
      chars: [...res.content].length,
      bytes: new TextEncoder().encode(res.content).length
    }
    noticeMsg.value = t('settingsV2.memory.savedArchive', { slug: doc.slug })
    await reloadIndex()
  } catch (e) {
    errorMsg.value = t('settingsV2.memory.error.action', {
      message: e instanceof Error ? e.message : String(e)
    })
  } finally {
    savingArchive.value = false
  }
}

function discardArchive(): void {
  if (!archiveDoc.value) return
  archiveDraft.value = archiveClean.value
  model?.setValue(archiveClean.value)
}

async function removeArchive(): Promise<void> {
  const doc = archiveDoc.value
  if (!doc) return
  if (!window.confirm(t('settingsV2.memory.archive.deleteConfirm', { slug: doc.slug }))) return
  busy.value = true
  errorMsg.value = ''
  noticeMsg.value = ''
  try {
    await window.electronAPI.assistantMemoryArchiveDelete(doc.slug)
    noticeMsg.value = t('settingsV2.memory.deletedArchive', { slug: doc.slug })
    detachModel()
    archiveDoc.value = null
    selectedSlug.value = null
    await reloadIndex()
    const next = index.value?.archives[0]?.slug ?? null
    if (next) {
      selectedSlug.value = next
      await loadArchive(next)
    }
  } catch (e) {
    errorMsg.value = t('settingsV2.memory.error.action', {
      message: e instanceof Error ? e.message : String(e)
    })
  } finally {
    busy.value = false
  }
}

/** 重新读取当前范围（冲突提示后用户的恢复动作）。 */
async function reloadActive(): Promise<void> {
  editingLine.value = null
  await reloadIndex()
  if (scope.value === 'archives' && selectedSlug.value) await loadArchive(selectedSlug.value)
}

async function revealActive(): Promise<void> {
  const req =
    scope.value === 'archives'
      ? { scope: 'archive' as MemoryLibraryScope, slug: selectedSlug.value ?? undefined }
      : scope.value === 'projects'
        ? { scope: 'project' as MemoryLibraryScope, projectKey: selectedProjectKey.value ?? undefined }
        : { scope: 'global' as MemoryLibraryScope }
  try {
    await window.electronAPI.assistantMemoryReveal(req)
  } catch {
    // 定位失败不影响其它操作
  }
}

/* ── Monaco（归档 Markdown 编辑；引用计数复用 monacoModels.ts） ──────────── */

const MODEL_URI_PREFIX = '/__mir_settings__/memory/'
const monacoEl = ref<HTMLDivElement | null>(null)
let editor: monaco.editor.IStandaloneCodeEditor | null = null
let editorContainer: HTMLElement | null = null
let model: monaco.editor.ITextModel | null = null
let acquiredPath: string | null = null
let resizeObs: ResizeObserver | null = null

function modelPathFor(slug: string): string {
  return `${MODEL_URI_PREFIX}${slug}.md`
}

function ensureEditor(): void {
  if (editor && editorContainer !== monacoEl.value) {
    resizeObs?.disconnect()
    resizeObs = null
    editor.dispose()
    editor = null
    editorContainer = null
  }
  if (editor || !monacoEl.value) return
  ensureMirMonacoThemes(monaco)
  const wrap = (settingsStore.settings.editorWordWrap || 'on') as
    | 'off'
    | 'on'
    | 'wordWrapColumn'
    | 'bounded'
  editor = monaco.editor.create(monacoEl.value, {
    theme: getMonacoThemeName(settingsStore.settings.themePreset, settingsStore.settings.theme),
    fontSize: settingsStore.settings.fontSize,
    minimap: { enabled: false },
    automaticLayout: false,
    scrollBeyondLastLine: false,
    lineNumbers: 'on',
    glyphMargin: false,
    folding: true,
    renderWhitespace: 'none',
    tabSize: 2,
    wordWrap: wrap,
    wordWrapColumn: settingsStore.settings.editorWordWrapColumn || 80
  })
  editor.onDidChangeModelContent(() => {
    const value = model?.getValue() ?? ''
    archiveDraft.value = value
  })
  resizeObs = new ResizeObserver(() => editor?.layout())
  resizeObs.observe(monacoEl.value)
  editorContainer = monacoEl.value
}

function attachModel(slug: string, content: string): void {
  const path = modelPathFor(slug)
  const samePath = acquiredPath === path && model !== null
  ensureEditor()
  if (!editor) return
  if (samePath && model) {
    if (model.getValue() !== content) model.setValue(content)
    if (editor.getModel() !== model) editor.setModel(model)
    return
  }
  const next = acquireModel(path, content, 'markdown')
  if (next.getValue() !== content) next.setValue(content)
  const prevPath = acquiredPath
  editor.setModel(next)
  model = next
  acquiredPath = path
  if (prevPath && prevPath !== path) releaseModel(prevPath)
}

function detachModel(): void {
  editor?.setModel(null)
  model = null
  if (acquiredPath) {
    releaseModel(acquiredPath)
    acquiredPath = null
  }
}

watch(
  () => [settingsStore.settings.themePreset, settingsStore.settings.theme] as const,
  ([preset, base]) => {
    ensureMirMonacoThemes(monaco)
    monaco.editor.setTheme(getMonacoThemeName(preset, base))
  }
)
watch(
  () => settingsStore.settings.fontSize,
  (size) => editor?.updateOptions({ fontSize: size })
)
watch(
  () => settingsStore.settings.editorWordWrap,
  (wrap) => editor?.updateOptions({ wordWrap: wrap || 'on' })
)

/* ── 生命周期 ─────────────────────────────────────────────────────────── */

onMounted(() => {
  void loadQuota()
  if (props.initialIndex) return
  void reloadIndex()
})

onBeforeUnmount(() => {
  resizeObs?.disconnect()
  resizeObs = null
  detachModel()
  editor?.dispose()
  editor = null
  editorContainer = null
})
</script>

<style scoped>
.ml-layout {
  display: flex;
  gap: 14px;
  align-items: stretch;
  min-height: 0;
  height: clamp(440px, calc(100vh - 470px), 640px);
}

.ml-pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-lg);
  background: var(--bg-secondary);
  box-shadow: var(--shadow-1);
  overflow: hidden;
}

.ml-list {
  width: 264px;
  flex-shrink: 0;
}

.ml-detail {
  flex: 1;
  padding: 12px 14px;
  gap: 8px;
}

.ml-pane-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 12px;
  border-bottom: 1px solid var(--border-hairline);
  flex-shrink: 0;
}

.ml-pane-title {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-primary);
}

.ml-pane-sub {
  font-size: var(--text-2xs);
  color: var(--text-faint);
  white-space: nowrap;
}

.ml-pane-empty {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 16px 12px;
  font-size: var(--text-xs);
  color: var(--text-secondary);
}

.ml-detail-empty {
  flex: 1;
  align-items: center;
  justify-content: center;
  text-align: center;
}

.ml-search {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px 6px;
  flex-shrink: 0;
}

.ml-input {
  width: 100%;
  min-width: 0;
  padding: 5px 9px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  color: var(--text-primary);
  font-size: var(--text-xs);
  line-height: 1.5;
  box-sizing: border-box;
}

.ml-input:focus {
  border-color: var(--accent);
  outline: none;
}

.ml-input-sm {
  width: 150px;
  flex-shrink: 0;
}

.ml-hint {
  font-size: var(--text-2xs);
  line-height: var(--leading-xs);
  color: var(--text-faint);
}

.ml-search-hits {
  white-space: nowrap;
}

.ml-warn {
  font-size: var(--text-2xs);
  color: var(--text-warning);
}

.ml-rows {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 4px;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.ml-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  transition: background var(--transition-fast) ease;
}

.ml-row:hover {
  background: var(--bg-hover);
}

.ml-row.is-active {
  background: var(--accent-soft);
}

.ml-row.is-static {
  cursor: default;
}

.ml-row-select {
  position: absolute;
  inset: 0;
  z-index: 0;
  padding: 0;
  border: none;
  background: transparent;
  border-radius: inherit;
  cursor: pointer;
}

.ml-row-select:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

.ml-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}

.ml-row-main {
  position: relative;
  z-index: 1;
  pointer-events: none;
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.ml-row-title {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}

.ml-row-name {
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ml-row.is-active .ml-row-name {
  color: var(--text-accent);
}

.ml-row-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: var(--text-2xs);
  color: var(--text-faint);
}

.ml-detail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-shrink: 0;
}

.ml-detail-title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.ml-detail-name {
  font-size: var(--text-md);
  font-weight: 600;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ml-detail-actions {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
}

.ml-link-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 2px;
  border: none;
  background: transparent;
  color: var(--text-faint);
  font-size: var(--text-2xs);
}

.ml-link-btn:hover:not(:disabled) {
  color: var(--text-accent);
  background: transparent;
}

.ml-link-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

.ml-link-danger:hover:not(:disabled) {
  color: var(--text-danger);
}

.ml-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  color: var(--text-primary);
  font-size: var(--text-xs);
  font-weight: 500;
  white-space: nowrap;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease,
    color var(--transition-fast) ease;
}

.ml-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--border-strong);
}

.ml-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

.ml-btn-primary {
  border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  background: var(--accent-soft);
  color: var(--text-accent);
}

.ml-msg {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 10px;
  border-radius: var(--radius-sm);
  background: var(--bg-hover);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  line-height: 1.5;
  word-break: break-word;
}

.ml-msg-error {
  background: var(--danger-soft);
  color: var(--text-danger);
}

.ml-entry-add {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.ml-entries {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.ml-section-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 8px 2px 2px;
  flex-shrink: 0;
}

.ml-section-name {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-secondary);
}

.ml-entry {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 3px 2px;
  border-radius: var(--radius-sm);
}

.ml-entry:hover {
  background: var(--bg-hover);
}

.ml-entry-text {
  flex: 1;
  min-width: 0;
  font-size: var(--text-xs);
  line-height: 1.5;
  color: var(--text-primary);
  word-break: break-word;
}

.ml-entry-text mark {
  background: var(--accent-soft);
  color: var(--text-accent);
  border-radius: 2px;
  padding: 0 1px;
}

.ml-entry-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  opacity: 0;
  transition: opacity var(--transition-fast) ease;
}

.ml-entry:hover .ml-entry-actions,
.ml-entry:focus-within .ml-entry-actions {
  opacity: 1;
}

.ml-monaco {
  flex: 1;
  min-height: 0;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  overflow: hidden;
}

/* 额度设置：纯文字一栏（无容器边框 / 无胶囊 / 无重按钮，输入框只用下划线） */
.ml-quota {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 14px;
  padding: 2px 0 4px;
  font-size: var(--text-2xs);
  line-height: var(--leading-xs);
  color: var(--text-secondary);
}

.ml-quota-title {
  font-weight: 600;
  color: var(--text-primary);
}

.ml-quota-group {
  display: inline-flex;
  align-items: baseline;
  gap: 3px;
}

.ml-quota-name {
  color: var(--text-secondary);
}

.ml-quota-unit {
  color: var(--text-faint);
}

.ml-input-quota {
  width: 54px;
  min-width: 0;
  padding: 0 2px;
  border: none;
  border-bottom: 1px solid var(--border-hairline);
  border-radius: 0;
  background: transparent;
  color: var(--text-primary);
  font-size: var(--text-2xs);
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.ml-input-quota:focus {
  outline: none;
  border-bottom-color: var(--accent);
}

@media (max-width: 900px) {
  .ml-layout {
    flex-direction: column;
    height: auto;
  }

  .ml-list {
    width: 100%;
    max-height: 240px;
  }

  .ml-monaco {
    min-height: 320px;
  }
}
</style>
