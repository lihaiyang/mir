<template>
  <div class="git-graph-tab">
    <!-- Top Filter Toolbar -->
    <div class="graph-toolbar">
      <div class="graph-filter-group">
        <Icon name="git-branch" :size="14" class="toolbar-icon" />
        <select v-model="selectedBranch" class="graph-branch-select" @change="reloadGraph">
          <option value="">{{ $t('git.allBranches') }}</option>
          <option v-for="b in gitStore.localBranches" :key="b" :value="b">{{ b }}</option>
          <option v-for="b in gitStore.remoteBranches" :key="'r:' + b" :value="b">{{ b }}</option>
        </select>
      </div>

      <div class="graph-search-box">
        <Icon name="search" :size="13" class="search-icon" />
        <input
          v-model="searchQuery"
          class="graph-search-input"
          :placeholder="$t('git.searchCommits')"
          @keydown.enter="reloadGraph"
        />
        <button v-if="searchQuery" class="clear-btn" @click="searchQuery = ''; reloadGraph()" :aria-label="$t('common.cancel')">
          <Icon name="x" :size="12" />
        </button>
      </div>

      <button class="graph-refresh-btn" :disabled="gitStore.graphLoading" @click="reloadGraph" :title="$t('git.refresh')">
        <Icon name="refresh" :size="14" />
      </button>
    </div>

    <!-- Main Split: Top Commit List with SVG Graph / Bottom Commit Detail -->
    <div class="graph-body">
      <div class="graph-list-wrap" ref="listRef">
        <div v-if="gitStore.graphLoading && rows.length === 0" class="graph-empty">
          {{ $t('common.loading') }}
        </div>
        <div v-else-if="rows.length === 0" class="graph-empty">
          {{ $t('git.noCommits') }}
        </div>
        <div v-else class="graph-rows">
          <div
            v-for="row in rows"
            :key="row.commit.hash"
            class="graph-row"
            :class="{ selected: selectedHash === row.commit.hash }"
            @click="selectCommit(row.commit)"
            @contextmenu.prevent="openCommitMenu($event, row.commit)"
          >
            <!-- SVG Lane Cell -->
            <svg
              class="lane-svg"
              :width="svgWidth"
              :height="ROW_H"
              :viewBox="`0 0 ${svgWidth} ${ROW_H}`"
            >
              <!-- Incoming / Continuing vertical lines from top to center -->
              <line
                v-for="l in row.topLines"
                :key="'t-' + l.lane + '-' + l.colorIdx"
                :x1="laneX(l.lane)"
                :y1="0"
                :x2="laneX(l.lane)"
                :y2="ROW_H / 2"
                :stroke="laneColor(l.colorIdx)"
                stroke-width="2"
                stroke-linecap="round"
              />
              <!-- Outgoing curved/straight lines from center to bottom -->
              <path
                v-for="(edge, ei) in row.bottomEdges"
                :key="'b-' + ei"
                :d="edgePath(edge.fromLane, edge.toLane)"
                fill="none"
                :stroke="laneColor(edge.colorIdx)"
                stroke-width="2"
                stroke-linecap="round"
              />
              <!-- Commit node dot -->
              <circle
                :cx="laneX(row.lane)"
                :cy="ROW_H / 2"
                :r="row.commit.parents.length > 1 ? 5 : 4"
                :fill="row.commit.parents.length > 1 ? 'var(--bg-primary)' : laneColor(row.colorIdx)"
                :stroke="laneColor(row.colorIdx)"
                stroke-width="2"
              />
            </svg>

            <!-- Commit Info -->
            <div class="graph-commit-main">
              <div class="commit-badges" v-if="row.commit.refs.length > 0">
                <span
                  v-for="rf in row.commit.refs"
                  :key="rf"
                  class="ref-badge"
                  :class="refClass(rf)"
                >{{ formatRef(rf) }}</span>
              </div>
              <span class="commit-subject">{{ row.commit.message }}</span>
            </div>

            <div class="graph-commit-author">{{ row.commit.author }}</div>
            <div class="graph-commit-time">{{ formatRelativeTime(row.commit.date) }}</div>
            <div class="graph-commit-hash">{{ row.commit.hash.slice(0, 7) }}</div>
          </div>

          <div v-if="gitStore.graphHasMore" class="graph-load-more">
            <button class="load-more-btn" :disabled="gitStore.graphLoading" @click="loadMore">
              {{ gitStore.graphLoading ? $t('common.loading') : $t('git.loadMore') }}
            </button>
          </div>
        </div>
      </div>

      <!-- Bottom Detail Panel -->
      <div v-if="selectedCommit" class="graph-detail">
        <div class="detail-header">
          <div class="detail-title-row">
            <span class="detail-hash" @click="copyHash(selectedCommit.hash)" :title="$t('git.copyHash')">
              {{ selectedCommit.hash.slice(0, 7) }}
            </span>
            <span class="detail-message">{{ selectedCommit.message }}</span>
          </div>
          <div class="detail-meta-row">
            <span>{{ selectedCommit.author }} &lt;{{ selectedCommit.email }}&gt;</span>
            <span>·</span>
            <span>{{ formatFullDate(selectedCommit.date) }}</span>
            <template v-if="selectedCommit.parents.length > 0">
              <span>·</span>
              <span class="detail-parents">
                {{ $t('git.parents') }}:
                <button
                  v-for="p in selectedCommit.parents"
                  :key="p"
                  class="parent-link"
                  @click="jumpToCommit(p)"
                >{{ p.slice(0, 7) }}</button>
              </span>
            </template>
          </div>
          <pre v-if="selectedCommit.body" class="detail-body">{{ selectedCommit.body }}</pre>
        </div>

        <div class="detail-files">
          <div class="detail-files-header">
            <span>{{ $t('git.changedFiles') }} ({{ commitFiles.length }})</span>
          </div>
          <div v-if="filesLoading" class="detail-files-loading">{{ $t('common.loading') }}</div>
          <div v-else class="detail-files-list">
            <div
              v-for="f in commitFiles"
              :key="f.path"
              class="detail-file-row"
              @click="openCommitFileDiff(f)"
            >
              <span class="file-status-tag" :class="'st-' + f.status.toLowerCase()">{{ f.status }}</span>
              <span class="file-path">
                <template v-if="f.oldPath">{{ f.oldPath }} → </template>{{ f.path }}
              </span>
              <span class="file-stat">
                <span v-if="f.binary" class="stat-bin">BIN</span>
                <template v-else>
                  <span v-if="f.additions > 0" class="stat-add">+{{ f.additions }}</span>
                  <span v-if="f.deletions > 0" class="stat-del">-{{ f.deletions }}</span>
                </template>
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>

    <PromptDialog
      :open="branchPromptVisible"
      :title="$t('git.createBranchAtCommit')"
      :placeholder="$t('git.newBranchName')"
      @confirm="onCreateBranchConfirm"
      @cancel="branchPromptVisible = false"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useProjectStore } from '../../stores/projects'
import { useTabStore } from '../../stores/tabs'
import { useGitStore } from '../../stores/git'
import { useContextMenu } from '../../composables/useContextMenu'
import type { Tab } from '../../stores/tabs'
import type { GitCommitFile, GitGraphCommit } from '@shared/git'
import Icon from '../ui/Icon.vue'
import PromptDialog from '../ui/PromptDialog.vue'

const props = defineProps<{ tab: Tab }>()
const { t } = useI18n()
const projectStore = useProjectStore()
const tabStore = useTabStore()
const gitStore = useGitStore()
const { show: showMenu } = useContextMenu()

const ROW_H = 30
const LANE_W = 14
const PAD_X = 10

const LANE_COLORS = [
  'var(--accent)',
  'var(--text-success)',
  'var(--text-warning)',
  'var(--text-violet)',
  'var(--text-danger)',
  'var(--accent-strong)'
]

const selectedBranch = ref('')
const searchQuery = ref('')
const selectedHash = ref('')
const commitFiles = ref<GitCommitFile[]>([])
const filesLoading = ref(false)
const listRef = ref<HTMLElement | null>(null)
const branchPromptVisible = ref(false)
const branchTargetHash = ref('')

const projectPath = computed(() => {
  const proj = projectStore.projects.find((p) => p.id === props.tab.projectId) || projectStore.activeProject
  return proj?.path || ''
})

const selectedCommit = computed(() =>
  gitStore.graphCommits.find((c) => c.hash === selectedHash.value) || null
)

interface LaneSegment {
  lane: number
  colorIdx: number
}
interface EdgeSegment {
  fromLane: number
  toLane: number
  colorIdx: number
}
interface GraphRow {
  commit: GitGraphCommit
  lane: number
  colorIdx: number
  topLines: LaneSegment[]
  bottomEdges: EdgeSegment[]
}

const layoutResult = computed(() => {
  const commits = gitStore.graphCommits
  // activeLanes[lane] = expected commit hash (or null if free)
  let activeLanes: (string | null)[] = []
  let laneColors: number[] = []
  let nextColor = 0
  let maxLanes = 1

  const rows: GraphRow[] = []

  for (const commit of commits) {
    // Top lines = lanes active entering this row
    const topLines: LaneSegment[] = []
    for (let i = 0; i < activeLanes.length; i++) {
      if (activeLanes[i] !== null) {
        topLines.push({ lane: i, colorIdx: laneColors[i] ?? i })
      }
    }

    // Find lane for this commit
    let myLane = activeLanes.indexOf(commit.hash)
    if (myLane === -1) {
      myLane = activeLanes.indexOf(null)
      if (myLane === -1) {
        myLane = activeLanes.length
        activeLanes.push(commit.hash)
        laneColors.push(nextColor++ % LANE_COLORS.length)
      } else {
        activeLanes[myLane] = commit.hash
        laneColors[myLane] = nextColor++ % LANE_COLORS.length
      }
    }
    const myColor = laneColors[myLane] ?? myLane

    // Next row active lanes
    const nextLanes = [...activeLanes]
    const nextColors = [...laneColors]

    // Clear duplicate expectations pointing to this commit (merge convergence)
    for (let i = 0; i < nextLanes.length; i++) {
      if (i !== myLane && nextLanes[i] === commit.hash) {
        nextLanes[i] = null
      }
    }

    const bottomEdges: EdgeSegment[] = []

    // Place first parent on myLane (or free if root)
    if (commit.parents.length === 0) {
      nextLanes[myLane] = null
    } else {
      const p0 = commit.parents[0]
      const existingP0 = nextLanes.indexOf(p0)
      if (existingP0 !== -1 && existingP0 !== myLane) {
        // Parent already has a lane, route myLane -> existingP0 and free myLane
        bottomEdges.push({ fromLane: myLane, toLane: existingP0, colorIdx: myColor })
        nextLanes[myLane] = null
      } else {
        nextLanes[myLane] = p0
        bottomEdges.push({ fromLane: myLane, toLane: myLane, colorIdx: myColor })
      }

      // Additional parents (merge commit)
      for (let pi = 1; pi < commit.parents.length; pi++) {
        const p = commit.parents[pi]
        let pLane = nextLanes.indexOf(p)
        if (pLane === -1) {
          pLane = nextLanes.indexOf(null)
          if (pLane === -1) {
            pLane = nextLanes.length
            nextLanes.push(p)
            nextColors.push(nextColor++ % LANE_COLORS.length)
          } else {
            nextLanes[pLane] = p
            nextColors[pLane] = nextColor++ % LANE_COLORS.length
          }
        }
        bottomEdges.push({ fromLane: myLane, toLane: pLane, colorIdx: nextColors[pLane] ?? pLane })
      }
    }

    // Straight pass-through edges for other active lanes
    for (let i = 0; i < nextLanes.length; i++) {
      if (i !== myLane && nextLanes[i] !== null) {
        bottomEdges.push({ fromLane: i, toLane: i, colorIdx: nextColors[i] ?? i })
      }
    }

    // Trim trailing nulls
    while (nextLanes.length > 0 && nextLanes[nextLanes.length - 1] === null) {
      nextLanes.pop()
      nextColors.pop()
    }

    maxLanes = Math.max(maxLanes, activeLanes.length, nextLanes.length, myLane + 1)
    rows.push({ commit, lane: myLane, colorIdx: myColor, topLines, bottomEdges })
    activeLanes = nextLanes
    laneColors = nextColors
  }

  return { rows, maxLanes: Math.min(maxLanes, 10) }
})

const rows = computed(() => layoutResult.value.rows)
const svgWidth = computed(() => PAD_X * 2 + Math.max(1, layoutResult.value.maxLanes) * LANE_W)

function laneX(lane: number): number {
  return PAD_X + lane * LANE_W + LANE_W / 2
}

function laneColor(colorIdx: number): string {
  return LANE_COLORS[Math.abs(colorIdx) % LANE_COLORS.length]
}

function edgePath(fromLane: number, toLane: number): string {
  const x1 = laneX(fromLane)
  const y1 = ROW_H / 2
  const x2 = laneX(toLane)
  const y2 = ROW_H
  if (fromLane === toLane) {
    return `M ${x1} ${y1} L ${x2} ${y2}`
  }
  const cy = (y1 + y2) / 2
  return `M ${x1} ${y1} C ${x1} ${cy}, ${x2} ${cy}, ${x2} ${y2}`
}

function formatRef(rf: string): string {
  return rf.replace(/^HEAD -> /, '').replace(/^tag: /, '🏷 ')
}

function refClass(rf: string): string {
  if (rf.startsWith('HEAD')) return 'ref-head'
  if (rf.startsWith('tag:')) return 'ref-tag'
  if (rf.includes('/')) return 'ref-remote'
  return 'ref-local'
}

function formatRelativeTime(iso: string): string {
  try {
    const ms = Date.now() - new Date(iso).getTime()
    const mins = Math.floor(ms / 60000)
    if (mins < 1) return t('git.justNow')
    if (mins < 60) return `${mins}m`
    const hrs = Math.floor(mins / 60)
    if (hrs < 24) return `${hrs}h`
    const days = Math.floor(hrs / 24)
    if (days < 30) return `${days}d`
    return new Date(iso).toLocaleDateString()
  } catch {
    return iso
  }
}

function formatFullDate(iso: string): string {
  try {
    return new Date(iso).toLocaleString()
  } catch {
    return iso
  }
}

async function reloadGraph() {
  if (!projectPath.value) return
  gitStore.cwd = projectPath.value
  await gitStore.loadGraph({
    branch: selectedBranch.value || undefined,
    search: searchQuery.value.trim() || undefined,
    limit: 80
  })
  if (gitStore.graphCommits.length > 0 && !selectedHash.value) {
    await selectCommit(gitStore.graphCommits[0])
  }
}

async function loadMore() {
  await gitStore.loadGraph(
    {
      branch: selectedBranch.value || undefined,
      search: searchQuery.value.trim() || undefined,
      limit: 80
    },
    true
  )
}

async function selectCommit(commit: GitGraphCommit) {
  selectedHash.value = commit.hash
  if (!projectPath.value) return
  filesLoading.value = true
  try {
    commitFiles.value = await window.electronAPI.gitCommitFiles(projectPath.value, commit.hash)
  } catch {
    commitFiles.value = []
  } finally {
    filesLoading.value = false
  }
}

function jumpToCommit(hash: string) {
  const found = gitStore.graphCommits.find((c) => c.hash.startsWith(hash))
  if (found) void selectCommit(found)
}

async function openCommitFileDiff(file: GitCommitFile) {
  if (!selectedCommit.value) return
  const baseRef = selectedCommit.value.parents[0] || `${selectedCommit.value.hash}~1`
  await tabStore.addTab(props.tab.projectId, 'diff', {
    title: `${file.path} (${selectedCommit.value.hash.slice(0, 7)})`,
    diffFilePath: file.path,
    diffMode: 'commit',
    diffBaseRef: baseRef,
    diffTargetRef: selectedCommit.value.hash
  })
}

function copyHash(hash: string) {
  navigator.clipboard.writeText(hash)
  window.dispatchEvent(new CustomEvent('mir-notification', {
    detail: { type: 'info', text: t('git.hashCopied') }
  }))
}

function openCommitMenu(e: MouseEvent, commit: GitGraphCommit) {
  showMenu(e, [
    { label: t('git.copyHash'), icon: 'copy', action: () => copyHash(commit.hash) },
    {
      label: t('git.checkoutCommit'),
      icon: 'git-branch',
      action: () =>
        gitStore.runAction(
          () => window.electronAPI.gitCheckout(projectPath.value, commit.hash),
          t('git.switchingTo', { branch: commit.hash.slice(0, 7) })
        )
    },
    {
      label: t('git.cherryPick'),
      icon: 'plus',
      action: () =>
        gitStore.runAction(
          () => window.electronAPI.gitCherryPick(projectPath.value, commit.hash),
          t('git.cherryPicking')
        )
    },
    {
      label: t('git.revertCommit'),
      icon: 'rotate',
      action: () =>
        gitStore.runAction(
          () => window.electronAPI.gitRevertCommit(projectPath.value, commit.hash),
          t('git.revertingCommit')
        )
    },
    {
      label: t('git.createBranchAtCommit'),
      icon: 'git-branch',
      action: () => {
        branchTargetHash.value = commit.hash
        branchPromptVisible.value = true
      }
    }
  ])
}

async function onCreateBranchConfirm(name: string) {
  branchPromptVisible.value = false
  const trimmed = name.trim()
  if (!trimmed || !branchTargetHash.value) return
  await gitStore.runAction(
    () => window.electronAPI.gitCreateBranchAt(projectPath.value, trimmed, branchTargetHash.value),
    t('git.creatingBranch', { branch: trimmed })
  )
  await reloadGraph()
}

onMounted(async () => {
  if (projectPath.value) {
    await gitStore.refreshAll(projectPath.value)
    await reloadGraph()
  }
})

watch(projectPath, async (next) => {
  if (next) {
    selectedHash.value = ''
    commitFiles.value = []
    await reloadGraph()
  }
})
</script>

<style scoped>
.git-graph-tab {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  background: var(--bg-primary);
  color: var(--text-primary);
}

.graph-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  background: var(--bg-secondary);
  border-bottom: 1px solid var(--border-color);
  flex-shrink: 0;
}

.graph-filter-group {
  display: flex;
  align-items: center;
  gap: 6px;
  background: var(--bg-sunken);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  padding: 2px 8px;
}

.toolbar-icon {
  color: var(--text-secondary);
  flex-shrink: 0;
}

.graph-branch-select {
  background: transparent;
  border: none;
  color: var(--text-primary);
  font-size: var(--text-xs);
  padding: 2px 0;
  outline: none;
  max-width: 180px;
}

.graph-search-box {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  max-width: 320px;
  background: var(--bg-sunken);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  padding: 3px 8px;
}

.search-icon {
  color: var(--text-faint);
  flex-shrink: 0;
}

.graph-search-input {
  flex: 1;
  min-width: 0;
  background: transparent;
  border: none;
  color: var(--text-primary);
  font-size: var(--text-xs);
  outline: none;
}

.clear-btn,
.graph-refresh-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 4px;
  border-radius: var(--radius-xs);
  color: var(--text-secondary);
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease;
}

.clear-btn:hover,
.graph-refresh-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.graph-body {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}

.graph-list-wrap {
  flex: 1;
  min-height: 160px;
  overflow-y: auto;
}

.graph-empty {
  padding: 32px;
  text-align: center;
  color: var(--text-faint);
  font-size: var(--text-sm);
}

.graph-rows {
  display: flex;
  flex-direction: column;
}

.graph-row {
  display: flex;
  align-items: center;
  height: 30px;
  padding-right: 12px;
  gap: 10px;
  cursor: pointer;
  border-bottom: 1px solid var(--border-subtle);
  transition: background var(--transition-fast) ease;
}

.graph-row:hover {
  background: var(--bg-hover);
}

.graph-row.selected {
  background: var(--bg-active);
}

.lane-svg {
  flex-shrink: 0;
  display: block;
}

.graph-commit-main {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
}

.commit-badges {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.ref-badge {
  font-size: var(--text-3xs);
  font-weight: 600;
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  white-space: nowrap;
}

.ref-head {
  background: var(--accent-soft);
  color: var(--text-accent);
  border: 1px solid var(--accent-ring);
}

.ref-local {
  background: var(--success-soft);
  color: var(--text-success);
}

.ref-remote {
  background: var(--bg-tertiary);
  color: var(--text-secondary);
}

.ref-tag {
  background: var(--warning-soft);
  color: var(--text-warning);
}

.commit-subject {
  font-size: var(--text-xs);
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.graph-commit-author {
  width: 110px;
  font-size: var(--text-2xs);
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex-shrink: 0;
}

.graph-commit-time {
  width: 64px;
  text-align: right;
  font-size: var(--text-2xs);
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.graph-commit-hash {
  width: 60px;
  text-align: right;
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.graph-load-more {
  padding: 10px;
  display: flex;
  justify-content: center;
}

.load-more-btn {
  padding: 5px 14px;
  border-radius: var(--radius-sm);
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  color: var(--text-secondary);
  font-size: var(--text-xs);
}

.load-more-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.graph-detail {
  height: 240px;
  flex-shrink: 0;
  border-top: 1px solid var(--border-color);
  background: var(--bg-secondary);
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.detail-header {
  padding: 10px 14px 8px;
  border-bottom: 1px solid var(--border-subtle);
  flex-shrink: 0;
}

.detail-title-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
}

.detail-hash {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--text-accent);
  cursor: pointer;
  flex-shrink: 0;
}

.detail-hash:hover {
  text-decoration: underline;
}

.detail-message {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.detail-meta-row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 4px;
  font-size: var(--text-2xs);
  color: var(--text-faint);
  flex-wrap: wrap;
}

.detail-parents {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.parent-link {
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  color: var(--text-accent);
  padding: 0 3px;
  border-radius: var(--radius-xs);
}

.parent-link:hover {
  background: var(--accent-soft);
}

.detail-body {
  margin: 6px 0 0;
  font-family: var(--font-sans);
  font-size: var(--text-xs);
  color: var(--text-secondary);
  white-space: pre-wrap;
  max-height: 54px;
  overflow-y: auto;
}

.detail-files {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.detail-files-header {
  padding: 5px 14px;
  font-size: var(--text-2xs);
  font-weight: 600;
  color: var(--text-secondary);
  border-bottom: 1px solid var(--border-subtle);
  font-variant-numeric: tabular-nums;
}

.detail-files-loading {
  padding: 12px 14px;
  font-size: var(--text-xs);
  color: var(--text-faint);
}

.detail-files-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 2px 0;
}

.detail-file-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 14px;
  font-size: var(--text-xs);
  cursor: pointer;
}

.detail-file-row:hover {
  background: var(--bg-hover);
}

.file-status-tag {
  font-family: var(--font-mono);
  font-size: var(--text-3xs);
  font-weight: 700;
  width: 14px;
  text-align: center;
  flex-shrink: 0;
}

.st-a { color: var(--text-success); }
.st-m { color: var(--text-warning); }
.st-d { color: var(--text-danger); }
.st-r { color: var(--text-accent); }

.file-path {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-stat {
  display: flex;
  align-items: center;
  gap: 6px;
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.stat-add { color: var(--text-success); }
.stat-del { color: var(--text-danger); }
.stat-bin { color: var(--text-faint); }
</style>
