<template>
  <div class="git-panel">
    <div v-if="!activeProject" class="git-empty">{{ $t('git.noProject') }}</div>
    <template v-else>
      <!-- Branch / status header -->
      <div class="git-header">
        <div class="git-branch" @click="showBranchMenu">
          <span class="git-branch-icon"><Icon name="git-branch" :size="18" /></span>
          <span class="branch-name">{{ status?.branch || '...' }}</span>
          <span v-if="(status?.ahead ?? 0) > 0" class="badge-up">↑{{ status!.ahead }}</span>
          <span v-if="(status?.behind ?? 0) > 0" class="badge-down">↓{{ status!.behind }}</span>
        </div>
        <div class="git-actions">
          <button class="icon-btn" :title="$t('git.fetch')" @click="runFetch" :disabled="running" :aria-label="$t('git.fetch')"><Icon name="download" :size="18" /></button>
          <button class="icon-btn" :title="$t('git.pull')" @click="runPull" :disabled="running" :aria-label="$t('git.pull')"><Icon name="chevron-down" :size="18" /></button>
          <button class="icon-btn" :title="$t('git.push')" @click="runPush" :disabled="running" :aria-label="$t('git.push')"><Icon name="upload" :size="18" /></button>
          <button class="icon-btn" :title="$t('git.refresh')" @click="loadStatus" :aria-label="$t('git.refresh')"><Icon name="refresh" :size="18" /></button>
        </div>
      </div>

      <div v-if="!status && errorMsg" class="git-not-repo">
        <Icon name="git-branch" :size="24" />
        <div class="git-not-repo-text">{{ errorMsg }}</div>
      </div>

      <template v-else>
        <div v-if="running" class="git-progress">{{ runningMsg }}</div>
        <div v-if="errorMsg" class="git-error">{{ errorMsg }}</div>

      <!-- Staged changes -->
      <div class="git-section" v-if="stagedFiles.length > 0">
        <div class="git-section-header" @click="stagedCollapsed = !stagedCollapsed">
          <span>{{ stagedCollapsed ? '▸' : '▾' }}</span>
          <span>{{ $t('git.staged') }} ({{ stagedFiles.length }})</span>
          <button class="mini-btn" :title="$t('git.unstage') + ' all'" @click.stop="unstageAll" :aria-label="$t('git.unstage') + ' all'"><Icon name="minus" :size="14" /></button>
        </div>
        <template v-if="!stagedCollapsed">
          <div
            v-for="f in stagedFiles"
            :key="f.path"
            class="git-file"
            @click="viewDiff(f.path, true)"
            @contextmenu.prevent="showFileMenu($event, f, true)"
          >
            <span class="git-file-status" :class="statusClass(f.indexStatus)">{{ f.indexStatus }}</span>
            <span class="git-file-name">{{ f.path }}</span>
            <button class="mini-btn" :title="$t('git.unstage')" @click.stop="unstageFile(f.path)" :aria-label="$t('git.unstage')"><Icon name="minus" :size="14" /></button>
          </div>
        </template>
      </div>

      <!-- Changes (unstaged) -->
      <div class="git-section">
        <div class="git-section-header" @click="changesCollapsed = !changesCollapsed">
          <span>{{ changesCollapsed ? '▸' : '▾' }}</span>
          <span>{{ $t('git.changes') }} ({{ unstagedFiles.length }})</span>
          <button class="mini-btn" :title="$t('git.stage') + ' all'" @click.stop="stageAll" :aria-label="$t('git.stage') + ' all'"><Icon name="plus" :size="14" /></button>
        </div>
        <template v-if="!changesCollapsed">
          <div v-if="unstagedFiles.length === 0" class="git-file-empty">{{ $t('git.noUnstagedChanges') }}</div>
          <div
            v-for="f in unstagedFiles"
            :key="f.path"
            class="git-file"
            @click="viewDiff(f.path, false)"
            @contextmenu.prevent="showFileMenu($event, f, false)"
          >
            <span class="git-file-status" :class="statusClass(f.workingStatus)">{{ f.workingStatus }}</span>
            <span class="git-file-name">{{ f.path }}</span>
            <button class="mini-btn" :title="$t('git.stage')" @click.stop="stageFile(f.path)" :aria-label="$t('git.stage')"><Icon name="plus" :size="14" /></button>
          </div>
        </template>
      </div>

      <!-- Commit box -->
      <div class="commit-box">
        <textarea
          v-model="commitMsg"
          :placeholder="$t('git.commitMessage')"
          class="commit-input"
          rows="2"
        />
        <button class="btn-primary commit-btn" :disabled="!commitMsg.trim() || running" @click="runCommit">
          {{ $t('git.commit') }}
        </button>
      </div>

      <!-- History -->
      <div class="git-section">
        <div class="git-section-header" @click="historyCollapsed = !historyCollapsed">
          <span>{{ historyCollapsed ? '▸' : '▾' }}</span>
          <span>{{ $t('git.history') }}</span>
        </div>
        <template v-if="!historyCollapsed">
          <div
            v-for="commit in commits"
            :key="commit.hash"
            class="commit-item"
            @click="selectedCommit = selectedCommit?.hash === commit.hash ? null : commit"
          >
            <div class="commit-hash">{{ commit.hash.slice(0, 7) }}</div>
            <div class="commit-msg">{{ commit.message }}</div>
            <div class="commit-meta">{{ commit.author_name }} · {{ formatDate(commit.date) }}</div>
          </div>
          <div v-if="selectedCommit" class="commit-detail">
            <div class="commit-detail-hash">{{ selectedCommit.hash }}</div>
            <pre class="commit-detail-body">{{ selectedCommit.body }}</pre>
          </div>
        </template>
      </div>
      </template>
    </template>

    <!-- Branch picker -->
    <div v-if="showBranches" class="modal-overlay" @click.self="showBranches = false">
      <div class="modal">
        <div class="modal-title">{{ $t('git.switchBranch') }}</div>
        <div class="branch-list">
          <div
            v-for="b in branchList"
            :key="b"
            class="branch-item"
            :class="{ active: b === status?.branch }"
            @click="checkoutBranch(b)"
          >{{ b }}</div>
        </div>
        <div style="margin-top:12px">
          <input v-model="newBranchName" :placeholder="$t('git.newBranchName')" style="width:100%"/>
          <button class="btn-primary" style="margin-top:8px;width:100%" @click="createBranch">{{ $t('git.createAndSwitch') }}</button>
        </div>
        <div class="modal-actions">
          <button class="btn-secondary" @click="showBranches = false">{{ $t('common.cancel') }}</button>
        </div>
      </div>
    </div>

    <BranchSwitchConfirm
      v-if="showBranchConfirm"
      :branch="pendingBranch"
      @choice="onBranchConfirmChoice"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useProjectStore } from '../../stores/projects'
import { useTabStore } from '../../stores/tabs'

import { useContextMenu } from '../../composables/useContextMenu'
import BranchSwitchConfirm from '../BranchSwitchConfirm.vue'
import Icon from '../ui/Icon.vue'
// GitStatus / GitCommit are ambient globals declared in src/renderer/env.d.ts —
// the renderer must not import main-process source (separate TS project).

const { t } = useI18n()
const projectStore = useProjectStore()
const tabStore = useTabStore()

const { show: showMenu } = useContextMenu()
const activeProject = computed(() => projectStore.activeProject)

interface GitFile { path: string; indexStatus: string; workingStatus: string }
const status = ref<GitStatus | null>(null)
const commits = ref<GitCommit[]>([])
const running = ref(false)
const runningMsg = ref('')
const errorMsg = ref('')
const commitMsg = ref('')
const stagedCollapsed = ref(false)
const changesCollapsed = ref(false)
const historyCollapsed = ref(false)
const showBranches = ref(false)
const branchList = ref<string[]>([])
const newBranchName = ref('')
const selectedCommit = ref<GitCommit | null>(null)
const showBranchConfirm = ref(false)
const pendingBranch = ref('')

const stagedFiles = computed<GitFile[]>(() => {
  if (!status.value) return []
  const s = status.value
  const result: GitFile[] = []
  s.files.forEach((f) => {
    if (f.index && f.index !== ' ' && f.index !== '?') {
      result.push({ path: f.path, indexStatus: f.index, workingStatus: f.working_dir })
    }
  })
  return result
})

const unstagedFiles = computed<GitFile[]>(() => {
  if (!status.value) return []
  return status.value.files
    .filter((f) => f.working_dir && f.working_dir !== ' ')
    .map((f) => ({ path: f.path, indexStatus: f.index, workingStatus: f.working_dir }))
})

let loadingStatus = false
async function loadStatus() {
  if (!activeProject.value || loadingStatus) return
  loadingStatus = true
  try {
    const s = await window.electronAPI.gitStatus(activeProject.value.path)
    if (!s) {
      status.value = null
      commits.value = []
      errorMsg.value = t('git.notARepo')
      window.dispatchEvent(new CustomEvent('statusbar-git', { detail: { branch: null, ahead: 0, behind: 0 } }))
      return
    }
    status.value = s
    commits.value = (await window.electronAPI.gitLog(activeProject.value.path)) as GitCommit[]
    errorMsg.value = ''
    window.dispatchEvent(new CustomEvent('statusbar-git', { detail: { branch: s.branch, ahead: s.ahead ?? 0, behind: s.behind ?? 0 } }))
  } catch (e: any) {
    status.value = null
    commits.value = []
    window.dispatchEvent(new CustomEvent('statusbar-git', { detail: { branch: null } }))
    const msg = e.message || String(e)
    if (/not a git repository/i.test(msg)) {
      errorMsg.value = t('git.notARepo')
    } else {
      errorMsg.value = msg
    }
  } finally {
    loadingStatus = false
  }
}

watch(() => activeProject.value?.id, () => loadStatus(), { immediate: true })

let pollTimer: ReturnType<typeof setInterval> | null = null
onMounted(() => {
  pollTimer = setInterval(() => {
    if (!document.hidden) loadStatus()
  }, 3000)
  window.addEventListener('git-refreshed', loadStatus)
  window.addEventListener('focus', loadStatus)
})
onUnmounted(() => {
  if (pollTimer) clearInterval(pollTimer)
  window.removeEventListener('git-refreshed', loadStatus)
  window.removeEventListener('focus', loadStatus)
})

async function run(fn: () => Promise<void>, msg: string) {
  running.value = true
  runningMsg.value = msg
  errorMsg.value = ''
  try {
    await fn()
    await loadStatus()
  } catch (e: any) {
    errorMsg.value = e.message || String(e)
  } finally {
    running.value = false
    runningMsg.value = ''
  }
}

const runFetch = () => run(async () => {
  await window.electronAPI.gitFetch(activeProject.value!.path)
  window.dispatchEvent(new CustomEvent('mir-notification', { detail: { type: 'info', text: 'Git fetch complete' } }))
}, t('git.fetching'))
const runPull = () => run(async () => {
  await window.electronAPI.gitPull(activeProject.value!.path)
  window.dispatchEvent(new CustomEvent('mir-notification', { detail: { type: 'success', text: 'Git pull complete' } }))
}, t('git.pulling'))
const runPush = () => run(async () => {
  await window.electronAPI.gitPush(activeProject.value!.path)
  window.dispatchEvent(new CustomEvent('mir-notification', { detail: { type: 'success', text: 'Git push complete' } }))
}, t('git.pushing'))

async function runCommit() {
  if (!commitMsg.value.trim()) return
  await run(async () => {
    await window.electronAPI.gitCommit(activeProject.value!.path, commitMsg.value.trim())
    window.dispatchEvent(new CustomEvent('mir-notification', { detail: { type: 'success', text: 'Commit successful' } }))
  }, t('git.committing'))
  commitMsg.value = ''
}

async function stageFile(fp: string) {
  await run(() => window.electronAPI.gitStage(activeProject.value!.path, fp), t('git.staging', { file: fp }))
}

async function unstageFile(fp: string) {
  await run(() => window.electronAPI.gitUnstage(activeProject.value!.path, fp), t('git.unstaging', { file: fp }))
}

async function stageAll() {
  await run(() => window.electronAPI.gitStageAll(activeProject.value!.path), t('git.staging', { file: 'all' }))
}

async function unstageAll() {
  for (const f of stagedFiles.value) {
    await window.electronAPI.gitUnstage(activeProject.value!.path, f.path)
  }
  await loadStatus()
}

async function viewDiff(fp: string, staged: boolean) {
  if (!activeProject.value) return
  await tabStore.addTab(activeProject.value.id, 'diff', {
    title: fp,
    diffFilePath: fp,
    diffStaged: staged
  })
}

function showFileMenu(e: MouseEvent, f: GitFile, staged: boolean) {
  showMenu(e, [
    { label: staged ? t('git.unstage') : t('git.stage'), icon: staged ? 'minus' : 'plus', action: () => staged ? unstageFile(f.path) : stageFile(f.path) },
    { label: t('git.viewDiff'), icon: 'diff', action: () => viewDiff(f.path, staged) },
    { label: t('fileTree.copyPath'), icon: 'copy', action: () => navigator.clipboard.writeText(f.path) }
  ])
}

async function showBranchMenu() {
  const r = await window.electronAPI.gitBranches(activeProject.value!.path)
  branchList.value = r.all
  showBranches.value = true
}

async function checkoutBranch(branch: string) {
  showBranches.value = false
  if (branch === status.value?.branch) return
  const project = activeProject.value
  if (!project) return

  try {
    const s = await window.electronAPI.gitStatus(project.path)
    if (!s) return
    const dirty = s.staged.length + s.modified.length + s.notAdded.length + s.deleted.length + s.renamed.length + s.conflicted.length > 0
    if (dirty) {
      pendingBranch.value = branch
      showBranchConfirm.value = true
      return
    }
    await doCheckout(branch)
  } catch (e: any) {
    window.dispatchEvent(new CustomEvent('mir-notification', {
      detail: { type: 'error', text: e.message || 'Failed to switch branch' }
    }))
  }
}

async function doCheckout(branch: string, mode?: 'stash' | 'discard') {
  const project = activeProject.value
  if (!project) return

  await run(async () => {
    if (mode === 'stash') {
      await window.electronAPI.gitStashPush(project.path, `WIP before switching to ${branch}`)
      await window.electronAPI.gitCheckout(project.path, branch)
      await window.electronAPI.gitStashPop(project.path).catch((err: any) => {
        window.dispatchEvent(new CustomEvent('mir-notification', {
          detail: { type: 'warning', text: err?.message || 'Stash pop failed. Resolve conflicts manually.' }
        }))
      })
    } else if (mode === 'discard') {
      await window.electronAPI.gitCheckoutDiscard(project.path)
      await window.electronAPI.gitCheckout(project.path, branch)
    } else {
      await window.electronAPI.gitCheckout(project.path, branch)
    }
  }, t('git.switchingTo', { branch }))
}

function onBranchConfirmChoice(choice: 'stash' | 'discard' | 'cancel') {
  showBranchConfirm.value = false
  if (choice === 'cancel') return
  doCheckout(pendingBranch.value, choice)
}

async function createBranch() {
  if (!newBranchName.value.trim()) return
  showBranches.value = false
  await run(() => window.electronAPI.gitCreateBranch(activeProject.value!.path, newBranchName.value.trim()), t('git.creatingBranch', { branch: newBranchName.value }))
  newBranchName.value = ''
}

function statusClass(s: string): string {
  switch (s) {
    case 'M': return 'status-m'
    case 'A': return 'status-a'
    case 'D': return 'status-d'
    case 'R': return 'status-r'
    case '?': return 'status-u'
    case 'C': return 'status-c'
    default: return ''
  }
}

function formatDate(d: string): string {
  try { return new Date(d).toLocaleDateString() } catch { return d }
}
</script>

<style scoped>
.git-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow-y: auto;
  font-size: var(--text-sm);
}
.git-empty { padding: 16px; color: var(--text-secondary); text-align: center; }
.git-header {
  display: flex;
  align-items: center;
  min-height: 40px;
  padding: 8px 8px 4px 10px;
  gap: 6px;
}
.git-branch {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  cursor: pointer;
  padding: 4px 8px;
  border-radius: var(--radius-sm);
  transition: background var(--transition-fast) ease;
}
.git-branch:hover { background: var(--bg-hover); }
.git-branch-icon { display: inline-flex; align-items: center; color: var(--text-secondary); }
.branch-name { font-weight: 600; color: var(--text-accent); }
.badge-up {
  color: var(--text-success);
  background: var(--success-soft);
  font-size: var(--text-xs);
  font-weight: 600;
  padding: 1px 6px;
  border-radius: var(--radius-pill);
}
.badge-down {
  color: var(--text-warning);
  background: var(--warning-soft);
  font-size: var(--text-xs);
  font-weight: 600;
  padding: 1px 6px;
  border-radius: var(--radius-pill);
}
.git-actions { display: flex; gap: 4px; }
.git-progress { padding: 6px 14px; font-size: var(--text-xs); color: var(--text-secondary); font-style: italic; }
.git-error {
  margin: 6px 10px;
  padding: 8px 10px;
  font-size: var(--text-xs);
  color: var(--text-danger);
  background: var(--danger-soft);
  border-radius: var(--radius-sm);
}
.git-not-repo {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px 16px;
  color: var(--text-faint);
  text-align: center;
}
.git-not-repo-text {
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
.git-section { padding-bottom: 6px; }
.git-section-header {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px 6px 14px;
  font-weight: 600;
  cursor: pointer;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  border-radius: var(--radius-sm);
  margin: 0 4px;
  transition: background var(--transition-fast) ease;
}
.git-section-header:hover { background: var(--bg-hover); }
.mini-btn {
  margin-left: auto;
  font-size: var(--text-sm);
  width: 24px;
  height: 24px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-xs);
  color: var(--text-secondary);
}
.mini-btn:hover { background: var(--bg-hover); color: var(--text-primary); }
.git-file {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 1px 6px;
  padding: 5px 8px 5px 12px;
  border-radius: var(--radius-xs);
  cursor: pointer;
  transition: background var(--transition-fast) ease;
}
.git-file:hover { background: var(--bg-hover); }
.git-file-status {
  width: 20px;
  height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-xs);
  font-family: var(--font-mono);
  font-weight: 700;
  font-size: var(--text-2xs);
  flex-shrink: 0;
}
.status-m { color: var(--text-warning); background: var(--warning-soft); }
.status-a { color: var(--text-success); background: var(--success-soft); }
.status-d { color: var(--text-danger); background: var(--danger-soft); }
.status-r { color: var(--text-violet); background: var(--violet-soft); }
.status-u { color: var(--text-secondary); background: var(--bg-tertiary); }
.status-c { color: var(--text-danger); background: var(--danger-soft); }
.git-file-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.git-file-empty { padding: 8px 16px; color: var(--text-faint); font-size: var(--text-xs); }
.commit-box {
  padding: 8px 10px 10px;
}
.commit-input {
  width: 100%;
  resize: none;
  font-size: var(--text-xs);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-hairline);
  color: var(--text-primary);
  border-radius: var(--radius-sm);
  padding: 8px 10px;
  outline: none;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease;
}
.commit-input:focus {
  background: var(--bg-elevated);
  border-color: var(--accent);
}
.commit-btn {
  width: 100%;
  margin-top: 8px;
  height: 32px;
  padding: 0 12px;
  font-size: var(--text-xs);
  border-radius: var(--radius-sm);
}
.commit-item {
  margin: 2px 6px;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  cursor: pointer;
  border-bottom: none;
  transition: background var(--transition-fast) ease;
}
.commit-item:hover { background: var(--bg-hover); }
.commit-hash {
  display: inline-block;
  color: var(--text-accent);
  background: var(--accent-soft);
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  margin-bottom: 3px;
}
.commit-msg { font-weight: 500; font-size: var(--text-sm); line-height: var(--leading-sm); }
.commit-meta { font-size: var(--text-xs); color: var(--text-faint); margin-top: 2px; }
.commit-detail {
  margin: 4px 8px 8px;
  padding: 10px;
  background: var(--bg-tertiary);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  font-size: var(--text-xs);
}
.commit-detail-hash { font-family: monospace; color: var(--text-accent); margin-bottom: 4px; }
.commit-detail-body { white-space: pre-wrap; color: var(--text-secondary); }
.branch-list { max-height: 200px; overflow-y: auto; }
.branch-item {
  padding: 5px 8px;
  cursor: pointer;
  border-radius: 3px;
  font-size: var(--text-xs);
}
.branch-item:hover { background: var(--bg-hover); }
.branch-item.active { color: var(--text-accent); font-weight: 600; }
</style>
