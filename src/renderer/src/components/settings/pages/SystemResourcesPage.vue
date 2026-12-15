<template>
  <SettingPage
    :title="t('settingsV2.resources.title')"
    :subtitle="t('settingsV2.resources.subtitle')"
    :breadcrumbs="[
      { label: t('settingsV2.groups.system') },
      { label: t('settingsV2.nav.resources') }
    ]"
    width="wide"
    :compact="compact"
    setting-id="system.resources"
  >
    <template #actions>
      <button type="button" class="sr-btn" :disabled="storageScanning" @click="refreshStorage">
        <Icon name="refresh" :size="13" />
        <span>{{ t('settingsV2.resources.refresh') }}</span>
      </button>
    </template>

    <!-- KPI -->
    <div class="sr-kpis">
      <div class="sr-kpi">
        <div class="sr-kpi-label">{{ t('settingsV2.resources.kpi.processes') }}</div>
        <div class="sr-kpi-value">{{ snapshot?.totals.count ?? '—' }}</div>
        <div class="sr-kpi-meta">{{ t('settingsV2.resources.autoRefreshHint') }}</div>
      </div>
      <div class="sr-kpi">
        <div class="sr-kpi-label">{{ t('settingsV2.resources.kpi.memory') }}</div>
        <div class="sr-kpi-value">
          {{ snapshot ? formatBytes(snapshot.totals.memoryKb * 1024) : '—' }}
        </div>
        <div class="sr-kpi-meta">{{ sampleInfo }}</div>
      </div>
      <div class="sr-kpi">
        <div class="sr-kpi-label">{{ t('settingsV2.resources.kpi.cpu') }}</div>
        <div class="sr-kpi-value">{{ formatPercent(snapshot?.totals.cpuPercent ?? 0) }}</div>
        <div class="sr-kpi-meta">{{ t('settingsV2.resources.readonlyHint') }}</div>
      </div>
      <div class="sr-kpi">
        <div class="sr-kpi-label">{{ t('settingsV2.resources.kpi.storage') }}</div>
        <div class="sr-kpi-value">
          {{ storageTotals ? formatBytes(storageTotals.totalBytes) : '—' }}
        </div>
        <div class="sr-kpi-meta" :title="storageTotals ? formatExactBytes(storageTotals.totalBytes) : ''">
          {{ storageInfo }}
        </div>
      </div>
    </div>

    <!-- ── 进程 ─────────────────────────────────────────────────────── -->
    <SettingSection
      :title="t('settingsV2.resources.processSection')"
      :subtitle="t('settingsV2.resources.processSubtitle')"
      setting-id="system.resources.processes"
    >
      <div v-if="snapshot && !snapshot.descendantsSupported" class="sr-note">
        <Icon name="info" :size="12" />
        <span>{{ t('settingsV2.resources.descendantsUnsupported') }}</span>
      </div>

      <div v-if="snapshot" class="sr-kind-totals">
        <span v-for="k in PROCESS_KINDS" :key="k" class="sr-kind-pill" :class="{ 'is-zero': kindCount(k) === 0 }">
          <span class="sr-kind-pill-name">{{ t(`settingsV2.resources.kind.${k}`) }}</span>
          <span class="sr-kind-pill-val">
            {{ kindCount(k) }} · {{ formatBytes(snapshot.totals.byKind[k].memoryKb * 1024) }}
          </span>
        </span>
      </div>

      <div class="sr-table-wrap">
        <table class="sr-table">
          <thead>
            <tr>
              <th class="sr-th-name" :class="sortClass('name')" @click="toggleSort('name')">
                {{ t('settingsV2.resources.column.name') }}
              </th>
              <th :class="sortClass('kind')" @click="toggleSort('kind')">
                {{ t('settingsV2.resources.column.kind') }}
              </th>
              <th class="num" :class="sortClass('pid')" @click="toggleSort('pid')">
                {{ t('settingsV2.resources.column.pid') }}
              </th>
              <th class="num" :class="sortClass('cpu')" @click="toggleSort('cpu')">
                {{ t('settingsV2.resources.column.cpu') }}
              </th>
              <th class="num" :class="sortClass('memory')" @click="toggleSort('memory')">
                {{ t('settingsV2.resources.column.memory') }}
              </th>
            </tr>
          </thead>
          <tbody>
            <template v-for="row in sortedRows" :key="row.pid">
              <tr class="sr-row" :class="{ 'is-open': isExpanded(row.pid) }">
                <td class="sr-td-name">
                  <button
                    v-if="row.associations.length > 0 || row.parentPid"
                    type="button"
                    class="sr-caret"
                    :title="isExpanded(row.pid) ? t('settingsV2.resources.collapse') : t('settingsV2.resources.expand')"
                    :aria-label="isExpanded(row.pid) ? t('settingsV2.resources.collapse') : t('settingsV2.resources.expand')"
                    @click="toggleExpand(row.pid)"
                  >
                    <Icon :name="isExpanded(row.pid) ? 'chevron-down' : 'chevron-right'" :size="12" />
                  </button>
                  <span v-else class="sr-caret sr-caret-empty" aria-hidden="true" />
                  <span class="sr-name" :title="rowLabel(row)">{{ rowLabel(row) }}</span>
                  <span class="sr-mem-src">{{ t(`settingsV2.resources.memorySource.${row.memorySource}`) }}</span>
                </td>
                <td>{{ t(`settingsV2.resources.kind.${row.kind}`) }}</td>
                <td class="num mono">{{ row.pid }}</td>
                <td class="num" :title="cpuTitle(row)">{{ formatPercent(row.cpuPercent) }}</td>
                <td class="num" :title="formatExactBytes(row.memoryKb * 1024)">
                  {{ formatBytes(row.memoryKb * 1024) }}
                </td>
              </tr>
              <tr v-if="isExpanded(row.pid)" class="sr-assoc-row">
                <td colspan="5">
                  <ul class="sr-assoc-list">
                    <li v-if="row.parentPid" class="sr-assoc">
                      <Icon name="arrow-right" :size="11" />
                      <span>{{ t('settingsV2.resources.assoc.belongsTo', { pid: row.ownerPid ?? row.parentPid }) }}</span>
                    </li>
                    <li v-for="(assoc, i) in row.associations" :key="i" class="sr-assoc">
                      <Icon :name="assocIcon(assoc)" :size="11" />
                      <span class="sr-assoc-kind">{{ assocKindLabel(assoc) }}</span>
                      <span v-if="assoc.tabNo != null" class="sr-assoc-tag">#{{ assoc.tabNo }}</span>
                      <span v-if="assoc.tabType" class="sr-assoc-tag">{{ assoc.tabType }}</span>
                      <span v-if="assoc.title" class="sr-assoc-title">{{ assoc.title }}</span>
                      <span v-if="assoc.sessionCount != null" class="sr-assoc-meta">
                        {{ t('settingsV2.resources.assoc.sessions', { count: assoc.sessionCount }) }}
                      </span>
                      <span v-if="assoc.cwd" class="sr-assoc-meta" :title="assoc.cwd">
                        {{ t('settingsV2.resources.assoc.cwd') }} {{ assoc.cwd }}
                      </span>
                      <span v-if="assoc.url" class="sr-assoc-meta sr-assoc-url" :title="assoc.url">{{ assoc.url }}</span>
                    </li>
                    <li v-if="row.associations.length === 0 && !row.parentPid" class="sr-assoc sr-assoc-empty">
                      — {{ row.pid }}
                    </li>
                  </ul>
                </td>
              </tr>
            </template>
            <tr v-if="sortedRows.length === 0">
              <td colspan="5" class="sr-empty">{{ t('common.loading') }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </SettingSection>

    <!-- ── 存储 ─────────────────────────────────────────────────────── -->
    <SettingSection
      :title="t('settingsV2.resources.storageSection')"
      :subtitle="t('settingsV2.resources.storageSubtitle')"
      setting-id="system.resources.storage"
    >
      <div v-if="storageScanning && storageProgress" class="sr-note sr-note-scan">
        <Icon name="refresh" :size="12" />
        <span>{{ t('settingsV2.resources.storage.scanning', { done: storageProgress.done, total: storageProgress.total }) }}</span>
      </div>
      <div v-if="storageResult && storageResult.partial" class="sr-note sr-note-warn">
        <Icon name="alert-triangle" :size="12" />
        <span>{{ t('settingsV2.resources.storage.partial') }}</span>
      </div>

      <!-- 按根 / 总计 -->
      <div class="sr-root-totals">
        <div class="sr-root-item">
          <span class="sr-root-name">{{ t('settingsV2.resources.storage.total') }}</span>
          <span class="sr-root-val">{{ formatBytes(displayTotals.totalBytes) }}</span>
        </div>
        <div v-for="tag in STORAGE_ROOT_TAGS" :key="tag" class="sr-root-item">
          <span class="sr-root-name">{{ t(`settingsV2.resources.storage.root.${tag}`) }}</span>
          <span class="sr-root-val">{{ formatBytes(displayTotals.byRoot[tag].bytes) }}</span>
        </div>
      </div>

      <!-- ── 清理缓存 ───────────────────────────────────────────────────
           放在「存储」小节里，但**不进表格行内操作列**：行内只做「在访达中显示」，
           语义单一；清理是整页级动作，要跟汇总数字 + 二段确认放一起。 -->
      <div class="sr-clean">
        <div class="sr-clean-head">
          <div class="sr-clean-title">{{ t('settingsV2.resources.storage.clean.title') }}</div>
          <div class="sr-clean-sub">{{ t('settingsV2.resources.storage.clean.subtitle') }}</div>
        </div>

        <!-- 安全项：一键清理 -->
        <div class="sr-clean-row">
          <span class="sr-clean-summary">
            {{ cleanSummary.empty
              ? t('settingsV2.resources.storage.clean.empty')
              : t('settingsV2.resources.storage.clean.summary', {
                count: safeCleanList.length,
                size: formatBytes(safeCleanBytes)
              }) }}
          </span>

          <div v-if="cleanConfirm === 'safe'" class="sr-confirm">
            <span class="sr-confirm-text">
              {{ t('settingsV2.resources.storage.clean.confirmText', {
                count: safeCleanList.length,
                size: formatBytes(safeCleanBytes)
              }) }}
            </span>
            <button
              type="button"
              class="sr-btn sr-btn-danger"
              :disabled="cleaning"
              @click="confirmSafeClean"
            >
              {{ t('settingsV2.resources.storage.clean.confirm') }}
            </button>
            <button type="button" class="sr-btn" :disabled="cleaning" @click="cleanConfirm = null">
              {{ t('settingsV2.resources.storage.clean.cancel') }}
            </button>
          </div>
          <button
            v-else
            type="button"
            class="sr-btn sr-btn-primary"
            :disabled="cleanBusy || safeCleanList.length === 0"
            @click="cleanConfirm = 'safe'"
          >
            <Icon name="trash" :size="13" />
            <span>{{ safeActionLabel }}</span>
          </button>
        </div>

        <!-- 清理结果 -->
        <div
          v-if="cleanMessage"
          class="sr-note"
          :class="cleanMessageError ? 'sr-note-warn' : 'sr-note-ok'"
        >
          <Icon :name="cleanMessageError ? 'alert-triangle' : 'check-circle'" :size="12" />
          <span>{{ cleanMessage }}</span>
        </div>

        <div v-if="cleanFailures.length > 0" class="sr-clean-list">
          <div class="sr-clean-list-title sr-clean-list-title-bad">
            {{ t('settingsV2.resources.storage.clean.failedTitle') }}
          </div>
          <ul>
            <li v-for="item in cleanFailures" :key="item.id">
              <span class="sr-clean-list-name">{{ cleanTargetLabel(item.id) }}</span>
              <span class="sr-clean-list-meta">{{ item.error }}</span>
            </li>
          </ul>
        </div>

        <div v-if="cleanSkippedGroups.length > 0" class="sr-clean-list">
          <div class="sr-clean-list-title">
            {{ t('settingsV2.resources.storage.clean.skippedTitle') }}
          </div>
          <ul>
            <li v-for="skip in cleanSkippedGroups" :key="`${skip.id}|${skip.reasonKey}`">
              <span class="sr-clean-list-name">{{ cleanTargetLabel(skip.id) }}</span>
              <span class="sr-clean-list-meta">
                {{ cleanSkipLabel(skip.reasonKey) }} · ×{{ skip.count }}
              </span>
            </li>
          </ul>
        </div>

        <!-- 高级清理（谨慎项：必须逐项勾选） -->
        <div class="sr-clean-advanced">
          <button type="button" class="sr-clean-toggle" @click="cleanAdvancedOpen = !cleanAdvancedOpen">
            <Icon :name="cleanAdvancedOpen ? 'chevron-down' : 'chevron-right'" :size="12" />
            <span>{{ t('settingsV2.resources.storage.clean.advanced') }}</span>
            <span v-if="advancedList.length > 0" class="sr-clean-toggle-meta">
              {{ formatBytes(cleanSummary.confirmBytes) }}
            </span>
          </button>

          <div v-if="cleanAdvancedOpen" class="sr-clean-advanced-body">
            <div class="sr-note sr-note-warn">
              <Icon name="alert-triangle" :size="12" />
              <span>{{ t('settingsV2.resources.storage.clean.advancedHint') }}</span>
            </div>

            <div v-if="advancedList.length === 0" class="sr-empty">
              {{ t('settingsV2.resources.storage.clean.advancedNone') }}
            </div>
            <template v-else>
              <label
                v-for="target in advancedList"
                :key="target.id"
                class="sr-clean-item"
                :class="{ 'is-empty': target.estBytes <= 0 }"
              >
                <input
                  type="checkbox"
                  :checked="advancedChecked.has(target.id)"
                  :disabled="cleanBusy || target.estBytes <= 0"
                  @change="toggleAdvanced(target.id)"
                />
                <span class="sr-clean-item-main">
                  <span class="sr-clean-item-name">
                    {{ cleanTargetLabel(target.id) }}
                    <span class="sr-irreversible">
                      {{ t('settingsV2.resources.storage.clean.irreversible') }}
                    </span>
                  </span>
                  <span class="sr-clean-item-note">{{ t(target.noteKey) }}</span>
                </span>
                <span class="sr-clean-item-size">{{ formatBytes(target.estBytes) }}</span>
              </label>

              <div class="sr-clean-row">
                <span class="sr-clean-summary">
                  {{ t('settingsV2.resources.storage.clean.advancedChecked', {
                    count: advancedCheckedList.length,
                    size: formatBytes(advancedCheckedBytes)
                  }) }}
                </span>
                <div v-if="cleanConfirm === 'advanced'" class="sr-confirm">
                  <span class="sr-confirm-text">
                    {{ t('settingsV2.resources.storage.clean.advancedConfirmText', {
                      count: advancedCheckedList.length,
                      size: formatBytes(advancedCheckedBytes)
                    }) }}
                  </span>
                  <button
                    type="button"
                    class="sr-btn sr-btn-danger"
                    :disabled="cleaning"
                    @click="confirmAdvancedClean"
                  >
                    {{ t('settingsV2.resources.storage.clean.confirm') }}
                  </button>
                  <button type="button" class="sr-btn" :disabled="cleaning" @click="cleanConfirm = null">
                    {{ t('settingsV2.resources.storage.clean.cancel') }}
                  </button>
                </div>
                <button
                  v-else
                  type="button"
                  class="sr-btn sr-btn-danger-outline"
                  :disabled="cleanBusy || !advancedCanClean"
                  :title="advancedCanClean ? '' : t('settingsV2.resources.storage.clean.advancedNeedCheck')"
                  @click="cleanConfirm = 'advanced'"
                >
                  <Icon name="trash" :size="13" />
                  <span>
                    {{ cleaning
                      ? t('settingsV2.resources.storage.clean.running')
                      : t('settingsV2.resources.storage.clean.advancedAction', {
                        count: advancedCheckedList.length,
                        size: formatBytes(advancedCheckedBytes)
                      }) }}
                  </span>
                </button>
              </div>
            </template>
          </div>
        </div>
      </div>

      <!-- Top N -->
      <div v-if="displayTotals.topEntries.length > 0" class="sr-top">
        <div class="sr-top-title">
          {{ t('settingsV2.resources.storage.topEntries', { count: displayTotals.topEntries.length }) }}
        </div>
        <div v-for="entry in displayTotals.topEntries" :key="entry.id" class="sr-top-row">
          <span class="sr-top-name" :title="entry.path">{{ entryName(entry) }}</span>
          <div class="sr-top-bar-wrap">
            <div class="sr-top-bar" :style="{ width: `${topBarPct(entry.bytes)}%` }" />
          </div>
          <span class="sr-top-val" :title="formatExactBytes(entry.bytes)">{{ formatBytes(entry.bytes) }}</span>
        </div>
      </div>

      <div class="sr-table-wrap">
        <table class="sr-table">
          <thead>
            <tr>
              <th>{{ t('settingsV2.resources.storage.column.name') }}</th>
              <th>{{ t('settingsV2.resources.storage.column.ownership') }}</th>
              <th class="num">{{ t('settingsV2.resources.storage.column.size') }}</th>
              <th class="num">{{ t('settingsV2.resources.storage.column.files') }}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            <template v-for="group in groupBlocks" :key="group.group">
              <tr class="sr-group-row" :class="`is-${group.group}`">
                <td colspan="5">
                  <span class="sr-group-name">{{ t(`settingsV2.resources.storage.group.${group.group}`) }}</span>
                  <span class="sr-group-val">
                    {{ formatBytes(group.bytes) }} · {{ formatExactNumber(group.files) }}
                  </span>
                </td>
              </tr>
              <tr v-for="entry in group.entries" :key="entry.id" :class="{ 'is-missing': !entry.exists }">
                <td class="sr-td-name">
                  <div class="sr-storage-name">
                    <span>{{ entryName(entry) }}</span>
                    <span v-if="entry.partial" class="sr-partial-badge">
                      {{ t('settingsV2.resources.storage.partialBadge') }}
                    </span>
                  </div>
                  <div class="sr-storage-purpose" :title="entry.path">{{ entryPurpose(entry) }}</div>
                </td>
                <td>
                  <span class="sr-ownership" :class="`is-${entry.ownership}`">
                    {{ t(`settingsV2.resources.storage.ownership.${entry.ownership}`) }}
                  </span>
                </td>
                <td class="num" :title="formatExactBytes(entry.bytes)">
                  {{ entry.exists ? formatBytes(entry.bytes) : '—' }}
                </td>
                <td class="num">{{ entry.exists ? formatExactNumber(entry.files) : '—' }}</td>
                <td class="num">
                  <button
                    type="button"
                    class="sr-btn sr-btn-xs"
                    :disabled="!entry.exists"
                    :title="entry.exists ? entry.path : t('settingsV2.resources.storage.revealUnavailable')"
                    @click="reveal(entry)"
                  >
                    <Icon name="folder-open" :size="12" />
                    <span>{{ t('settingsV2.resources.storage.reveal') }}</span>
                  </button>
                </td>
              </tr>
            </template>
            <tr v-if="groupBlocks.length === 0">
              <td colspan="5" class="sr-empty">{{ t('common.loading') }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </SettingSection>
  </SettingPage>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import SettingPage from '../ui/SettingPage.vue'
import SettingSection from '../ui/SettingSection.vue'
import Icon from '../../ui/Icon.vue'
import { useTabStore } from '../../../stores/tabs'
import {
  PROCESS_KINDS,
  STORAGE_GROUPS,
  STORAGE_ROOT_TAGS,
  buildStorageGroups,
  formatBytes,
  formatExactBytes,
  formatPercent,
  sortProcessRows,
  splitCacheCleanTargets,
  summarizeCacheCleanTargets,
  type CacheCleanItemResult,
  type CacheCleanSkip,
  type CacheCleanTarget,
  type ProcessAssociation,
  type ProcessKind,
  type ProcessRow,
  type ProcessSortKey,
  type ResourcesSnapshot,
  type StorageEntry,
  type StorageGroup,
  type StorageScanResult,
  type TabLabelEntry
} from '@shared/resources'
import { formatExactNumber } from '@shared/tokenFormat'

defineProps<{ compact?: boolean }>()

const { t } = useI18n()
const tabStore = useTabStore()

/* ── 进程 ─────────────────────────────────────────────────────────────── */

const snapshot = ref<ResourcesSnapshot | null>(null)
const sortKey = ref<ProcessSortKey>('cpu')
const sortDir = ref<'asc' | 'desc'>('desc')
const expanded = ref<Set<number>>(new Set())

const sortedRows = computed(() =>
  sortProcessRows(snapshot.value?.rows ?? [], sortKey.value, sortDir.value)
)

const sampleInfo = computed(() => {
  const snap = snapshot.value
  if (!snap) return ''
  return t('settingsV2.resources.sampleInfo', {
    time: clockTime(snap.sampledAt),
    ms: snap.sampleMs
  })
})

function kindCount(kind: ProcessKind): number {
  return snapshot.value?.totals.byKind[kind]?.count ?? 0
}

function sortClass(key: ProcessSortKey): string {
  if (sortKey.value !== key) return ''
  return sortDir.value === 'asc' ? 'is-sort-asc' : 'is-sort-desc'
}

function toggleSort(key: ProcessSortKey): void {
  if (sortKey.value === key) {
    sortDir.value = sortDir.value === 'asc' ? 'desc' : 'asc'
    return
  }
  sortKey.value = key
  // 名称/类型默认升序，数值列默认降序（从大到小更符合「谁在占用」的直觉）
  sortDir.value = key === 'name' || key === 'kind' || key === 'pid' ? 'asc' : 'desc'
}

function isExpanded(pid: number): boolean {
  return expanded.value.has(pid)
}

function toggleExpand(pid: number): void {
  const next = new Set(expanded.value)
  if (next.has(pid)) next.delete(pid)
  else next.add(pid)
  expanded.value = next
}

/** 可读名：`<类型> · <明细>`；完全拿不到可读名时回退「<类型> pid <pid>」（绝不显示空白）。 */
function rowLabel(row: ProcessRow): string {
  const kindLabel = t(`settingsV2.resources.kind.${row.kind}`)
  const detail = rowDetail(row)
  if (detail) return `${kindLabel} · ${detail}`
  if (row.kind === 'browser') return kindLabel
  return t('settingsV2.resources.unnamedProcess', { kind: kindLabel, pid: row.pid })
}

function rowDetail(row: ProcessRow): string {
  const first = row.associations[0]
  if (first) {
    if (first.kind === 'main-window') return first.title || t('settingsV2.resources.mainWindow')
    if (first.title) return first.title
    if (first.tabNo != null) return `#${first.tabNo}`
    if (first.tabId) return first.tabId
    if (first.cwd) return first.cwd
    if (first.sessionCount != null) {
      return t('settingsV2.resources.assoc.sessions', { count: first.sessionCount })
    }
  }
  return row.nameHint || ''
}

function cpuTitle(row: ProcessRow): string {
  const parts: string[] = []
  if (typeof row.cumulativeCpuSec === 'number') parts.push(`Σ ${row.cumulativeCpuSec.toFixed(1)}s`)
  if (typeof row.idleWakeupsPerSecond === 'number' && row.idleWakeupsPerSecond > 0) {
    parts.push(`${row.idleWakeupsPerSecond.toFixed(0)}/s`)
  }
  return parts.join(' · ')
}

function assocIcon(assoc: ProcessAssociation): string {
  switch (assoc.kind) {
    case 'main-window':
      return 'layout'
    case 'webview':
      return 'globe'
    case 'session':
      return 'robot'
    case 'terminal':
      return 'terminal'
    default:
      return 'columns'
  }
}

function assocKindLabel(assoc: ProcessAssociation): string {
  switch (assoc.kind) {
    case 'main-window':
      return t('settingsV2.resources.assoc.mainWindow')
    case 'webview':
      return t('settingsV2.resources.assoc.webview')
    case 'window':
      return t('settingsV2.resources.assoc.window')
    case 'session':
      return t('settingsV2.resources.assoc.session')
    default:
      return t('settingsV2.resources.assoc.terminal')
  }
}

/* ── 存储 ─────────────────────────────────────────────────────────────── */

const storageResult = ref<StorageScanResult | null>(null)
const storageScanning = ref(false)
const storageProgress = ref<{ done: number; total: number } | null>(null)
/** 扫描过程中的增量条目（按 id 累积），用于「边扫边出结果」 */
const liveEntries = ref<Record<string, StorageEntry>>({})

const displayEntries = computed<StorageEntry[]>(() => {
  if (storageResult.value) return storageResult.value.entries
  return Object.values(liveEntries.value)
})

const displayTotals = computed(() => buildStorageGroups(displayEntries.value).totals)

const storageTotals = computed(() => (displayEntries.value.length > 0 ? displayTotals.value : null))

const storageInfo = computed(() => {
  const res = storageResult.value
  if (!res) return ''
  const base = t('settingsV2.resources.storage.scanInfo', {
    time: clockTime(res.scannedAt),
    ms: res.scanMs
  })
  // 命中缓存时把这件事标出来，否则「耗时 0 ms」看起来像统计坏了
  return res.cached ? `${base}${t('settingsV2.resources.storage.cached')}` : base
})

interface GroupBlock {
  group: StorageGroup
  bytes: number
  files: number
  entries: StorageEntry[]
}

const groupBlocks = computed<GroupBlock[]>(() => {
  const blocks: GroupBlock[] = []
  for (const group of STORAGE_GROUPS) {
    const entries = displayEntries.value.filter((e) => e.group === group)
    if (entries.length === 0) continue
    let bytes = 0
    let files = 0
    for (const entry of entries) {
      bytes += entry.bytes
      files += entry.files
    }
    blocks.push({ group, bytes, files, entries })
  }
  return blocks
})

function entryName(entry: StorageEntry): string {
  // 未识别的 ~/.mir 顶层项直接把目录名当名字（没有 i18n key）
  if (entry.id.startsWith('mirUnknown:')) return entry.id.slice('mirUnknown:'.length)
  return t(`settingsV2.resources.storage.item.${entry.id}`)
}

function entryPurpose(entry: StorageEntry): string {
  if (entry.id.startsWith('mirUnknown:')) return entry.path
  return t(`settingsV2.resources.storage.purpose.${entry.id}`)
}

function topBarPct(bytes: number): number {
  const max = displayTotals.value.topEntries[0]?.bytes ?? 0
  if (max <= 0) return 0
  return Math.max(2, Math.round((bytes / max) * 100))
}

async function reveal(entry: StorageEntry): Promise<void> {
  if (!entry.exists) return
  try {
    await window.electronAPI.showItemInFolder(entry.path)
  } catch {
    /* 主进程侧已做存在性校验，这里静默即可 */
  }
}

/**
 * 统计存储体积。
 *
 * `force = false`（首次进入页面）：主进程侧会命中 60s 缓存，秒回，**不重扫**；
 * `force = true`（点「刷新」）：清缓存 + 重扫。
 *
 * 注意：曾经首次进入也传 true，等于把 60s 缓存对 UI 变成了死路径（每次进设置都全量扫一遍
 * 12 万文件）。只有用户明确点刷新才该付这个代价。
 */
async function loadStorage(force: boolean): Promise<void> {
  if (storageScanning.value) return
  const previous = storageResult.value
  storageScanning.value = true
  // 强制重扫时清掉旧结果 → 表格切到「边扫边填」的 liveEntries（配「正在统计 n/m」提示），
  // 而不是让用户对着上一份旧数字干等。命中缓存时不清，避免闪一下空表。
  if (force) {
    storageResult.value = null
    liveEntries.value = {}
  }
  storageProgress.value = null
  try {
    storageResult.value = await window.electronAPI.resourcesStorageScan(force)
  } catch {
    // 统计失败 → 回退到上一份结果，绝不让页面变空
    storageResult.value = previous
  } finally {
    storageScanning.value = false
    storageProgress.value = null
  }
}

/** 「刷新」按钮：强制重算 */
function refreshStorage(): void {
  void loadStorage(true)
  void loadCleanTargets()
}

/* ── 清理缓存 ──────────────────────────────────────────────────────────── */

const cleanTargets = ref<CacheCleanTarget[]>([])
const cleanScanning = ref(false)
const cleaning = ref(false)
/** 二段确认：null = 未确认；'safe' / 'advanced' = 正在确认哪一栏 */
const cleanConfirm = ref<'safe' | 'advanced' | null>(null)
const cleanAdvancedOpen = ref(false)
const advancedChecked = ref<Set<string>>(new Set())
const cleanMessage = ref('')
const cleanMessageError = ref(false)
const cleanFailures = ref<CacheCleanItemResult[]>([])
const cleanSkipped = ref<CacheCleanSkip[]>([])

const cleanSplit = computed(() => splitCacheCleanTargets(cleanTargets.value))
const cleanSummary = computed(() => summarizeCacheCleanTargets(cleanTargets.value))
/** 安全项里只把「真的有东西可清」的算进 N：0 字节的不应该抬数字 */
const safeCleanList = computed(() => cleanSplit.value.safe.filter((t) => t.estBytes > 0))
const safeCleanBytes = computed(() => safeCleanList.value.reduce((sum, t) => sum + t.estBytes, 0))
/** 谨慎项全部列出（包括 0 字节的，让用户看得见「这一项现在没东西」） */
const advancedList = computed(() => cleanSplit.value.confirm)
const advancedCheckedList = computed(() =>
  advancedList.value.filter((t) => advancedChecked.value.has(t.id) && t.estBytes > 0)
)
const advancedCheckedBytes = computed(() =>
  advancedCheckedList.value.reduce((sum, t) => sum + t.estBytes, 0)
)
const advancedCanClean = computed(() => advancedCheckedList.value.length > 0)
const cleanBusy = computed(() => cleaning.value || cleanScanning.value)

const safeActionLabel = computed(() => {
  if (cleaning.value) return t('settingsV2.resources.storage.clean.running')
  if (cleanScanning.value) return t('settingsV2.resources.storage.clean.scanning')
  if (safeCleanList.value.length === 0) return t('settingsV2.resources.storage.clean.actionEmpty')
  return t('settingsV2.resources.storage.clean.action', {
    count: safeCleanList.value.length,
    size: formatBytes(safeCleanBytes.value)
  })
})

/** 把同名 skipped 聚合（一个目录里 50 个最近写入文件不该刷 50 行） */
const cleanSkippedGroups = computed(() => {
  const map = new Map<string, { id: string; reasonKey: string; count: number }>()
  for (const skip of cleanSkipped.value) {
    const key = `${skip.id}|${skip.reasonKey}`
    const hit = map.get(key)
    if (hit) hit.count += skip.count ?? 1
    else map.set(key, { id: skip.id, reasonKey: skip.reasonKey, count: skip.count ?? 1 })
  }
  return [...map.values()]
})

function cleanTargetLabel(id: string): string {
  return t(`settingsV2.resources.storage.clean.item.${id}`)
}

function cleanSkipLabel(reasonKey: string): string {
  return t(`settingsV2.resources.storage.clean.skip.${reasonKey}`)
}

function toggleAdvanced(id: string): void {
  const next = new Set(advancedChecked.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  advancedChecked.value = next
}

/**
 * 拉可清理项。
 *
 * 主进程侧有 60s 缓存，进页面时与存储体积扫描并行（测量都过同一把全局并发闸，不会把 IO 打满）。
 */
async function loadCleanTargets(): Promise<void> {
  if (cleanScanning.value) return
  cleanScanning.value = true
  try {
    const res = await window.electronAPI.resourcesCacheTargets()
    if (res && Array.isArray(res.targets)) cleanTargets.value = res.targets
  } catch {
    /* 拿不到可清理项：保留上一份（最多是旧数字），不影响其它功能 */
  } finally {
    cleanScanning.value = false
  }
}

/**
 * 执行清理。
 *
 * 顺序：调主进程 → 展示结果 → 清空勾选 → **重新扫一遍体积**（`loadStorage(true)`，
 * 否则用户会对着旧数字以为没清掉）→ 重拉可清理项（把已清掉的项归零）。
 */
async function runClean(ids: string[]): Promise<void> {
  if (cleaning.value || ids.length === 0) return
  cleaning.value = true
  cleanConfirm.value = null
  cleanFailures.value = []
  cleanSkipped.value = []
  cleanMessage.value = ''
  cleanMessageError.value = false
  try {
    const res = await window.electronAPI.resourcesCacheClean(ids)
    if (res?.busy) {
      cleanMessageError.value = true
      cleanMessage.value = t('settingsV2.resources.storage.clean.busy')
    } else if (res?.ok) {
      cleanFailures.value = res.items.filter((item) => !item.ok)
      cleanSkipped.value = res.skipped ?? []
      cleanMessageError.value = false
      cleanMessage.value =
        res.freedBytes > 0
          ? t('settingsV2.resources.storage.clean.message', { size: formatBytes(res.freedBytes) })
          : t('settingsV2.resources.storage.clean.messageNothing')
    } else {
      cleanFailures.value = res?.items?.filter((item) => !item.ok) ?? []
      cleanSkipped.value = res?.skipped ?? []
      cleanMessageError.value = true
      cleanMessage.value = `${t('settingsV2.resources.storage.clean.errorPrefix')}${
        res?.error ?? ''
      }`
    }
    advancedChecked.value = new Set()
    await loadStorage(true)
    await loadCleanTargets()
  } catch (err) {
    cleanMessageError.value = true
    cleanMessage.value = `${t('settingsV2.resources.storage.clean.errorPrefix')}${
      err instanceof Error ? err.message : String(err)
    }`
  } finally {
    cleaning.value = false
  }
}

function confirmSafeClean(): void {
  void runClean(safeCleanList.value.map((target) => target.id))
}

function confirmAdvancedClean(): void {
  void runClean(advancedCheckedList.value.map((target) => target.id))
}

/* ── 标签可读名上报（主进程用它给 renderer 进程命名） ───────────────────── */

function collectTabLabels(): Record<string, TabLabelEntry> {
  const out: Record<string, TabLabelEntry> = {}
  for (const projectId of Object.keys(tabStore.paneTrees ?? {})) {
    for (const tab of tabStore.getAllTabs(projectId)) {
      if (!tab?.id) continue
      const entry: TabLabelEntry = { tabId: tab.id }
      if (tab.type) entry.type = tab.type
      if (tab.title) entry.title = tab.title
      if (tab.acpSessionId) entry.acpSessionId = tab.acpSessionId
      if (tab.terminalCwd) entry.terminalCwd = tab.terminalCwd
      out[tab.id] = entry
    }
  }
  return out
}

const tabLabels = computed(() => collectTabLabels())

let labelTimer: ReturnType<typeof setTimeout> | null = null

function pushTabLabels(): void {
  // 上报失败（例如 preload 没这个方法）不能影响页面渲染
  try {
    void window.electronAPI.resourcesPushTabLabels(tabLabels.value)?.catch?.(() => {})
  } catch {
    /* ignore */
  }
}

function schedulePushLabels(): void {
  if (labelTimer) clearTimeout(labelTimer)
  labelTimer = setTimeout(() => {
    labelTimer = null
    pushTabLabels()
  }, 400)
}

/* ── 生命周期：只在页面挂载期间订阅 / 采样 ─────────────────────────────── */

let offResourcesEvent: (() => void) | null = null
let offStorageProgress: (() => void) | null = null

// 顶层 watch：随组件卸载自动停止；标签标题 / 新增 / 关闭都会重算并 debounce 上报
watch(tabLabels, schedulePushLabels)

onMounted(async () => {
  offResourcesEvent = window.electronAPI.onResourcesEvent((snap) => {
    snapshot.value = snap
  })
  offStorageProgress = window.electronAPI.onResourcesStorageProgress((progress) => {
    storageProgress.value = { done: progress.done, total: progress.total }
    if (progress.entry) {
      liveEntries.value = { ...liveEntries.value, [progress.entry.id]: progress.entry }
    }
  })

  // 先上报标签可读名，主进程的首帧采样才能拿到名字
  pushTabLabels()

  try {
    // 订阅 → 主进程开始每 2s 采样并推送 resources:event（无订阅者时它不保留任何定时器）
    await window.electronAPI.resourcesSubscribe()
    const initial = await window.electronAPI.resourcesSnapshot()
    if (initial) snapshot.value = initial
  } catch {
    /* 订阅失败：页面仍渲染空态，不阻塞设置面板其它功能 */
  }

  // 存储体积只在进入本页时统计一次（之后由缓存 60s + 手动刷新驱动）
  void loadStorage(false)
  // 可清理项与体积扫描并行（两者过同一把全局并发闸）
  void loadCleanTargets()
})

onBeforeUnmount(() => {
  if (labelTimer) {
    clearTimeout(labelTimer)
    labelTimer = null
  }
  offResourcesEvent?.()
  offResourcesEvent = null
  offStorageProgress?.()
  offStorageProgress = null
  // 离开页面必须退订：主进程侧订阅归零后会自动 clearInterval
  void window.electronAPI?.resourcesUnsubscribe?.()?.catch?.(() => {})
})

/* ── 工具 ─────────────────────────────────────────────────────────────── */

function clockTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '—'
  const d = new Date(ts)
  const pad = (v: number) => String(v).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
</script>

<style scoped>
.sr-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-secondary);
  color: var(--text-primary);
  font-size: var(--text-xs);
  cursor: pointer;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease;
}
.sr-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--border-strong);
}
.sr-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
.sr-btn-xs {
  padding: 3px 8px;
  font-size: var(--text-2xs);
}
.sr-btn-primary {
  border-color: var(--accent);
  color: var(--text-accent);
}
.sr-btn-danger {
  background: var(--text-danger);
  border-color: var(--text-danger);
  color: #fff;
}
.sr-btn-danger:hover:not(:disabled) {
  background: var(--text-danger);
  border-color: var(--text-danger);
  opacity: 0.9;
}
.sr-btn-danger-outline {
  border-color: var(--text-danger);
  color: var(--text-danger);
}

/* 清理缓存 */
.sr-clean {
  margin-bottom: 14px;
  padding: 12px 14px;
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
}
.sr-clean-head {
  margin-bottom: 10px;
}
.sr-clean-title {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-primary);
}
.sr-clean-sub {
  margin-top: 2px;
  font-size: var(--text-2xs);
  color: var(--text-faint);
}
.sr-clean-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.sr-clean-summary {
  font-size: var(--text-2xs);
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}
.sr-confirm {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.sr-confirm-text {
  font-size: var(--text-xs);
  color: var(--text-warning, var(--text-primary));
}
.sr-note-ok {
  color: var(--text-accent);
}
.sr-clean-list {
  margin-top: 8px;
  font-size: var(--text-2xs);
  color: var(--text-secondary);
}
.sr-clean-list-title {
  color: var(--text-faint);
  margin-bottom: 3px;
}
.sr-clean-list-title-bad {
  color: var(--text-danger);
}
.sr-clean-list ul {
  margin: 0;
  padding-left: 16px;
}
.sr-clean-list li {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.sr-clean-list-name {
  color: var(--text-primary);
}
.sr-clean-list-meta {
  color: var(--text-faint);
}
.sr-clean-advanced {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px dashed var(--border-color);
}
.sr-clean-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 0;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-2xs);
  cursor: pointer;
}
.sr-clean-toggle-meta {
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}
.sr-clean-advanced-body {
  margin-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.sr-clean-item {
  display: grid;
  grid-template-columns: auto 1fr auto;
  align-items: start;
  gap: 8px;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  cursor: pointer;
}
.sr-clean-item.is-empty {
  opacity: 0.55;
  cursor: default;
}
.sr-clean-item-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.sr-clean-item-name {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: var(--text-xs);
  color: var(--text-primary);
}
.sr-clean-item-note {
  font-size: var(--text-2xs);
  color: var(--text-faint);
}
.sr-clean-item-size {
  font-size: var(--text-2xs);
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.sr-irreversible {
  padding: 1px 6px;
  border-radius: var(--radius-sm);
  background: var(--text-danger);
  color: #fff;
  font-size: var(--text-2xs);
  white-space: nowrap;
}

/* KPI */
.sr-kpis {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 12px;
}
.sr-kpi {
  padding: 14px 16px;
  border-radius: var(--radius-lg);
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
}
.sr-kpi-label {
  font-size: var(--text-2xs);
  color: var(--text-faint);
  margin-bottom: 4px;
}
.sr-kpi-value {
  font-size: var(--text-lg);
  font-weight: 600;
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}
.sr-kpi-meta {
  margin-top: 4px;
  font-size: var(--text-2xs);
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 提示条 */
.sr-note {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 10px;
  padding: 7px 10px;
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: var(--text-2xs);
}
.sr-note-warn {
  color: var(--warning, var(--text-primary));
}
.sr-note-scan {
  color: var(--text-accent);
}

/* 类型小计 */
.sr-kind-totals {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 12px;
}
.sr-kind-pill {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  padding: 4px 9px;
  border-radius: 999px;
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  font-size: var(--text-2xs);
}
.sr-kind-pill.is-zero {
  opacity: 0.45;
}
.sr-kind-pill-name {
  color: var(--text-secondary);
}
.sr-kind-pill-val {
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}

/* 表格 */
.sr-table-wrap {
  overflow-x: auto;
}
.sr-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-xs);
}
.sr-table th {
  text-align: left;
  padding: 8px 10px;
  color: var(--text-faint);
  font-weight: 500;
  border-bottom: 1px solid var(--border-color);
  white-space: nowrap;
  user-select: none;
  cursor: pointer;
}
.sr-table th.num,
.sr-table td.num {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.sr-table th.is-sort-asc::after {
  content: ' ↑';
}
.sr-table th.is-sort-desc::after {
  content: ' ↓';
}
.sr-table td {
  padding: 7px 10px;
  border-bottom: 1px solid var(--border-color);
  color: var(--text-primary);
  vertical-align: top;
}
.sr-row.is-open {
  background: var(--bg-tertiary);
}
.sr-td-name {
  max-width: 420px;
}
.sr-caret {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  margin-right: 4px;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  vertical-align: middle;
}
.sr-caret-empty {
  cursor: default;
}
.sr-name {
  color: var(--text-primary);
  word-break: break-word;
}
.sr-mem-src {
  margin-left: 6px;
  font-size: var(--text-2xs);
  color: var(--text-faint);
}
.sr-empty {
  text-align: center;
  color: var(--text-faint);
  padding: 18px 0;
}
.mono {
  font-family: var(--font-mono, monospace);
}

/* 关联对象 */
.sr-assoc-row > td {
  padding: 8px 12px 10px 34px;
  background: var(--bg-tertiary);
}
.sr-assoc-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.sr-assoc {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: var(--text-2xs);
  color: var(--text-secondary);
  flex-wrap: wrap;
}
.sr-assoc-kind {
  color: var(--text-primary);
}
.sr-assoc-tag {
  padding: 1px 6px;
  border-radius: var(--radius-sm);
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  color: var(--text-accent);
}
.sr-assoc-title {
  color: var(--text-primary);
  max-width: 420px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sr-assoc-meta {
  color: var(--text-faint);
  max-width: 420px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 存储：按根总计 */
.sr-root-totals {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 12px;
}
.sr-root-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  min-width: 108px;
}
.sr-root-name {
  font-size: var(--text-2xs);
  color: var(--text-faint);
}
.sr-root-val {
  font-size: var(--text-sm);
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}

/* 存储：Top N */
.sr-top {
  margin-bottom: 14px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
}
.sr-top-title {
  font-size: var(--text-2xs);
  color: var(--text-faint);
  margin-bottom: 8px;
}
.sr-top-row {
  display: grid;
  grid-template-columns: minmax(120px, 220px) 1fr auto;
  align-items: center;
  gap: 10px;
  padding: 3px 0;
  font-size: var(--text-2xs);
}
.sr-top-name {
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sr-top-bar-wrap {
  height: 6px;
  border-radius: 999px;
  background: var(--bg-secondary);
  overflow: hidden;
}
.sr-top-bar {
  height: 100%;
  border-radius: 999px;
  background: var(--accent);
}
.sr-top-val {
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}

/* 存储：分组行 */
.sr-group-row > td {
  padding: 9px 10px 5px;
  background: var(--bg-tertiary);
  border-bottom: 1px solid var(--border-color);
}
.sr-group-name {
  font-size: var(--text-2xs);
  font-weight: 600;
  color: var(--text-primary);
}
.sr-group-val {
  margin-left: 8px;
  font-size: var(--text-2xs);
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}
.sr-storage-name {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text-primary);
}
.sr-storage-purpose {
  margin-top: 2px;
  font-size: var(--text-2xs);
  color: var(--text-faint);
  max-width: 460px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sr-partial-badge {
  padding: 1px 6px;
  border-radius: var(--radius-sm);
  background: var(--accent-soft);
  color: var(--text-accent);
  font-size: var(--text-2xs);
}
.sr-ownership {
  display: inline-block;
  padding: 2px 7px;
  border-radius: var(--radius-sm);
  font-size: var(--text-2xs);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  white-space: nowrap;
}
.sr-ownership.is-userData {
  color: var(--text-primary);
}
.sr-ownership.is-cache {
  color: var(--text-accent);
}
.sr-ownership.is-pluginUnknown {
  color: var(--text-faint);
}
tr.is-missing > td {
  opacity: 0.55;
}
</style>
