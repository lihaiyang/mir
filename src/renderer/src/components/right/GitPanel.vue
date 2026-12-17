<template>
  <div class="git-panel">
    <div v-if="!activeProject" class="git-empty">{{ $t('git.noProject') }}</div>
    <!-- 远程项目的 path 是本地锚点空目录：git 在本地跑只会得到「不是 git 仓库」。
         不做假失败，直接一行纯文字告知（Phase 2 再做 git 远程分流）。 -->
    <div v-else-if="activeProject.remote" class="git-empty">{{ $t('git.remoteUnsupported') }}</div>
    <template v-else>
      <!-- Header: Branch Capsule + Sync & Graph Actions -->
      <div class="git-header">
        <button class="git-branch" @click="toggleBranchPopover" :title="$t('git.switchBranch')">
          <span class="git-branch-icon"><Icon name="git-branch" :size="15" /></span>
          <span class="branch-name">{{ status?.branch || '...' }}</span>
          <span v-if="(status?.ahead ?? 0) > 0" class="badge-up">↑{{ status!.ahead }}</span>
          <span v-if="(status?.behind ?? 0) > 0" class="badge-down">↓{{ status!.behind }}</span>
          <Icon name="chevron-down" :size="12" class="branch-caret" />
        </button>

        <div class="git-actions">
          <button
            class="icon-btn"
            :title="$t('git.fetch')"
            :aria-label="$t('git.fetch')"
            :disabled="gitStore.running"
            @click="runFetch"
          >
            <Icon name="download" :size="15" />
          </button>

          <div class="split-sync-wrap">
            <button
              class="icon-btn"
              :title="status?.tracking ? $t('git.pull') : $t('git.pullRebase')"
              :aria-label="$t('git.pull')"
              :disabled="gitStore.running"
              @click="runPull"
              @contextmenu.prevent="syncMenuOpen = !syncMenuOpen"
            >
              <Icon name="arrow-down" :size="15" />
            </button>
          </div>

          <button
            class="icon-btn"
            :class="{ 'needs-publish': status && !status.tracking && !!status.branch }"
            :title="status?.tracking ? $t('git.push') : $t('git.publishBranch')"
            :aria-label="status?.tracking ? $t('git.push') : $t('git.publishBranch')"
            :disabled="gitStore.running"
            @click="runPushOrPublish"
          >
            <Icon name="upload" :size="15" />
          </button>

          <button
            class="icon-btn"
            :title="$t('git.pullRebase')"
            :aria-label="$t('git.pullRebase')"
            :disabled="gitStore.running"
            @click="runPullRebase"
          >
            <Icon name="sliders" :size="14" />
          </button>

          <button
            class="icon-btn"
            :title="$t('git.openGraph')"
            :aria-label="$t('git.openGraph')"
            @click="openGraphTab"
          >
            <Icon name="activity" :size="15" />
          </button>

          <button
            class="icon-btn"
            :title="$t('git.refresh')"
            :aria-label="$t('git.refresh')"
            @click="refreshNow"
          >
            <Icon name="refresh" :size="15" />
          </button>
        </div>
      </div>

      <!-- Branch Popover -->
      <div v-if="showBranches" class="branch-popover-backdrop" @click.self="showBranches = false">
        <div class="branch-popover">
          <div class="bp-search-row">
            <Icon name="search" :size="13" class="bp-search-icon" />
            <input
              ref="branchSearchRef"
              v-model="branchFilter"
              class="bp-search-input"
              :placeholder="$t('git.filterBranches')"
            />
          </div>

          <div class="bp-list">
            <div v-if="filteredLocalBranches.length > 0" class="bp-group-title">{{ $t('git.localBranches') }}</div>
            <div
              v-for="b in filteredLocalBranches"
              :key="'l:' + b"
              class="bp-item"
              :class="{ active: b === status?.branch }"
              @click="checkoutBranch(b)"
              @contextmenu.prevent="openBranchContextMenu($event, b, false)"
            >
              <Icon :name="b === status?.branch ? 'check' : 'git-branch'" :size="13" class="bp-item-icon" />
              <span class="bp-item-name">{{ b }}</span>
              <span class="bp-item-ops" @click.stop>
                <button
                  v-if="b !== status?.branch"
                  class="bp-mini-btn"
                  :title="$t('git.mergeIntoCurrent')"
                  @click="mergeBranch(b)"
                >M</button>
                <button
                  class="bp-mini-btn"
                  :title="$t('git.renameBranch')"
                  @click="startRenameBranch(b)"
                >
                  <Icon name="edit" :size="11" />
                </button>
                <button
                  v-if="b !== status?.branch"
                  class="bp-mini-btn danger"
                  :title="$t('git.deleteBranch')"
                  @click="deleteBranch(b)"
                >
                  <Icon name="trash" :size="11" />
                </button>
              </span>
            </div>

            <div v-if="filteredRemoteBranches.length > 0" class="bp-group-title">{{ $t('git.remoteBranches') }}</div>
            <div
              v-for="b in filteredRemoteBranches"
              :key="'r:' + b"
              class="bp-item"
              @click="checkoutBranch('remotes/' + b)"
            >
              <Icon name="globe" :size="13" class="bp-item-icon" />
              <span class="bp-item-name">{{ b }}</span>
            </div>

            <div v-if="filteredLocalBranches.length === 0 && filteredRemoteBranches.length === 0" class="bp-empty">
              {{ $t('git.noMatchingBranches') }}
            </div>
          </div>

          <div class="bp-create-row">
            <input
              v-model="newBranchName"
              class="bp-create-input"
              :placeholder="$t('git.newBranchName')"
              @keydown.enter="createBranch"
            />
            <button class="bp-create-btn" :disabled="!newBranchName.trim()" @click="createBranch">
              {{ $t('git.create') }}
            </button>
          </div>
        </div>
      </div>

      <!-- Not a Git repo -->
      <div v-if="gitStore.notARepo" class="git-not-repo">
        <Icon name="git-branch" :size="24" />
        <div class="git-not-repo-text">{{ $t('git.notARepo') }}</div>
      </div>

      <template v-else>
        <!-- Progress / Error -->
        <div v-if="gitStore.running" class="git-progress">{{ gitStore.runningMsg }}</div>
        <div v-if="gitStore.errorMsg" class="git-error">
          <span>{{ gitStore.errorMsg }}</span>
          <button class="err-close" @click="gitStore.errorMsg = ''" :aria-label="$t('common.cancel')">
            <Icon name="x" :size="12" />
          </button>
        </div>

        <!-- Repo State Banner (MERGING / REBASING / CHERRY-PICKING) -->
        <div v-if="repoStateBannerVisible" class="repo-state-banner">
          <div class="rsb-left">
            <Icon name="alert-triangle" :size="14" />
            <span class="rsb-badge">{{ repoStateLabel }}</span>
          </div>
          <div class="rsb-actions">
            <button
              v-if="status?.repoState === 'rebasing'"
              class="rsb-btn primary"
              :disabled="gitStore.running"
              @click="runRebaseContinue"
            >{{ $t('git.continue') }}</button>
            <button
              class="rsb-btn danger"
              :disabled="gitStore.running"
              @click="runStateAbort"
            >{{ $t('git.abort') }}</button>
          </div>
        </div>

        <!-- Scrollable Work Area -->
        <div class="git-scroll-body">
          <!-- Merge / Conflicted Changes -->
          <div v-if="conflictedFiles.length > 0" class="git-section conflict-section">
            <div class="git-section-header conflict-header">
              <span class="sec-title">{{ $t('git.mergeChanges') }}</span>
              <span class="sec-count">{{ conflictedFiles.length }}</span>
            </div>
            <div
              v-for="f in conflictedFiles"
              :key="'c:' + f.path"
              class="git-file conflict-row"
              @click="viewDiff(f.path, false)"
              @contextmenu.prevent="showFileMenu($event, f, false, true)"
            >
              <span class="git-file-status status-c">!</span>
              <span class="git-file-name" :title="f.path">{{ f.path }}</span>
              <span class="conflict-quick-btns" @click.stop>
                <button class="mini-text-btn" :title="$t('git.acceptOurs')" @click="resolveFile(f.path, 'ours')">O</button>
                <button class="mini-text-btn" :title="$t('git.acceptTheirs')" @click="resolveFile(f.path, 'theirs')">T</button>
                <button class="mini-btn" :title="$t('git.stage')" @click="stageFile(f.path)">
                  <Icon name="plus" :size="13" />
                </button>
              </span>
            </div>
          </div>

          <!-- View Toggle Toolbar (List vs Tree) -->
          <div class="changes-toolbar">
            <span class="changes-toolbar-label">{{ $t('git.sourceControl') }}</span>
            <button
              class="view-mode-btn"
              :title="viewTree ? $t('git.listView') : $t('git.treeView')"
              @click="viewTree = !viewTree"
            >
              <Icon :name="viewTree ? 'layers' : 'folder'" :size="13" />
              <span>{{ viewTree ? $t('git.treeView') : $t('git.listView') }}</span>
            </button>
          </div>

          <!-- Staged Changes -->
          <div v-if="stagedFiles.length > 0" class="git-section">
            <div class="git-section-header" @click="stagedCollapsed = !stagedCollapsed">
              <Icon :name="stagedCollapsed ? 'chevron-right' : 'chevron-down'" :size="13" class="sec-chev" />
              <span class="sec-title">{{ $t('git.staged') }}</span>
              <span class="sec-count">{{ stagedFiles.length }}</span>
              <button
                class="mini-btn"
                :title="$t('git.unstageAll')"
                :aria-label="$t('git.unstageAll')"
                @click.stop="unstageAll"
              >
                <Icon name="minus" :size="13" />
              </button>
            </div>
            <template v-if="!stagedCollapsed">
              <template v-if="!viewTree">
                <div
                  v-for="f in stagedFiles"
                  :key="'s:' + f.path"
                  class="git-file"
                  @click="viewDiff(f.path, true)"
                  @contextmenu.prevent="showFileMenu($event, f, true, false)"
                >
                  <span class="git-file-status" :class="statusClass(f.indexStatus)">{{ f.indexStatus }}</span>
                  <span class="git-file-name" :title="f.path">{{ f.path }}</span>
                  <span class="file-row-ops">
                    <button
                      class="mini-btn"
                      :title="$t('git.unstage')"
                      :aria-label="$t('git.unstage')"
                      @click.stop="unstageFile(f.path)"
                    >
                      <Icon name="minus" :size="13" />
                    </button>
                  </span>
                </div>
              </template>
              <template v-else>
                <div
                  v-for="node in stagedTreeRows"
                  :key="'st:' + node.key"
                  class="git-file"
                  :class="{ 'is-dir': node.isDir }"
                  :style="{ paddingLeft: `${8 + node.depth * 12}px` }"
                  @click="node.isDir ? toggleDir('staged:' + node.key) : viewDiff(node.path!, true)"
                  @contextmenu.prevent="!node.isDir && node.file && showFileMenu($event, node.file, true, false)"
                >
                  <template v-if="node.isDir">
                    <Icon :name="collapsedDirs.has('staged:' + node.key) ? 'chevron-right' : 'chevron-down'" :size="12" class="dir-chev" />
                    <Icon name="folder" :size="13" class="dir-icon" />
                    <span class="git-file-name dir-name">{{ node.name }}</span>
                  </template>
                  <template v-else>
                    <span class="git-file-status" :class="statusClass(node.file!.indexStatus)">{{ node.file!.indexStatus }}</span>
                    <span class="git-file-name" :title="node.path">{{ node.name }}</span>
                    <span class="file-row-ops">
                      <button class="mini-btn" :title="$t('git.unstage')" @click.stop="unstageFile(node.path!)">
                        <Icon name="minus" :size="13" />
                      </button>
                    </span>
                  </template>
                </div>
              </template>
            </template>
          </div>

          <!-- Unstaged Changes -->
          <div class="git-section">
            <div class="git-section-header" @click="changesCollapsed = !changesCollapsed">
              <Icon :name="changesCollapsed ? 'chevron-right' : 'chevron-down'" :size="13" class="sec-chev" />
              <span class="sec-title">{{ $t('git.changes') }}</span>
              <span class="sec-count">{{ unstagedFiles.length }}</span>
              <button
                class="mini-btn"
                :title="$t('git.stageAll')"
                :aria-label="$t('git.stageAll')"
                @click.stop="stageAll"
              >
                <Icon name="plus" :size="13" />
              </button>
            </div>
            <template v-if="!changesCollapsed">
              <div v-if="unstagedFiles.length === 0" class="git-file-empty">{{ $t('git.noUnstagedChanges') }}</div>
              <template v-else-if="!viewTree">
                <div
                  v-for="f in unstagedFiles"
                  :key="'u:' + f.path"
                  class="git-file"
                  @click="viewDiff(f.path, false)"
                  @contextmenu.prevent="showFileMenu($event, f, false, false)"
                >
                  <span class="git-file-status" :class="statusClass(f.workingStatus)">{{ f.workingStatus }}</span>
                  <span class="git-file-name" :title="f.path">{{ f.path }}</span>
                  <span class="file-row-ops">
                    <button
                      class="mini-btn danger"
                      :class="{ armed: armedDiscardPath === f.path }"
                      :title="armedDiscardPath === f.path ? $t('git.confirmDiscard') : $t('git.discard')"
                      @click.stop="discardFileWithConfirm(f.path)"
                    >
                      <Icon name="rotate" :size="12" />
                    </button>
                    <button
                      class="mini-btn"
                      :title="$t('git.stage')"
                      :aria-label="$t('git.stage')"
                      @click.stop="stageFile(f.path)"
                    >
                      <Icon name="plus" :size="13" />
                    </button>
                  </span>
                </div>
              </template>
              <template v-else>
                <div
                  v-for="node in unstagedTreeRows"
                  :key="'ut:' + node.key"
                  class="git-file"
                  :class="{ 'is-dir': node.isDir }"
                  :style="{ paddingLeft: `${8 + node.depth * 12}px` }"
                  @click="node.isDir ? toggleDir('unstaged:' + node.key) : viewDiff(node.path!, false)"
                  @contextmenu.prevent="!node.isDir && node.file && showFileMenu($event, node.file, false, false)"
                >
                  <template v-if="node.isDir">
                    <Icon :name="collapsedDirs.has('unstaged:' + node.key) ? 'chevron-right' : 'chevron-down'" :size="12" class="dir-chev" />
                    <Icon name="folder" :size="13" class="dir-icon" />
                    <span class="git-file-name dir-name">{{ node.name }}</span>
                  </template>
                  <template v-else>
                    <span class="git-file-status" :class="statusClass(node.file!.workingStatus)">{{ node.file!.workingStatus }}</span>
                    <span class="git-file-name" :title="node.path">{{ node.name }}</span>
                    <span class="file-row-ops">
                      <button
                        class="mini-btn danger"
                        :class="{ armed: armedDiscardPath === node.path }"
                        :title="armedDiscardPath === node.path ? $t('git.confirmDiscard') : $t('git.discard')"
                        @click.stop="discardFileWithConfirm(node.path!)"
                      >
                        <Icon name="rotate" :size="12" />
                      </button>
                      <button class="mini-btn" :title="$t('git.stage')" @click.stop="stageFile(node.path!)">
                        <Icon name="plus" :size="13" />
                      </button>
                    </span>
                  </template>
                </div>
              </template>
            </template>
          </div>

          <!-- Commit Box -->
          <div class="commit-box">
            <textarea
              v-model="commitMsg"
              :placeholder="$t('git.commitMessageHint')"
              class="commit-input"
              rows="2"
              @keydown.meta.enter.prevent="runCommit"
              @keydown.ctrl.enter.prevent="runCommit"
            />
            <div class="commit-btn-group">
              <button
                class="btn-primary commit-btn"
                :disabled="!commitMsg.trim() || gitStore.running"
                @click="runCommit"
              >
                {{ $t('git.commit') }}
              </button>
              <button
                class="btn-primary commit-more-btn"
                :disabled="gitStore.running"
                :aria-label="$t('git.commitActions')"
                @click.stop="commitMenuOpen = !commitMenuOpen"
              >
                <Icon name="chevron-down" :size="13" />
              </button>
              <div v-if="commitMenuOpen" class="commit-dropdown" @click.stop>
                <button class="cd-item" :disabled="!commitMsg.trim()" @click="runCommitAndPush">
                  {{ $t('git.commitAndPush') }}
                </button>
                <button class="cd-item" :disabled="!commitMsg.trim()" @click="runCommitAmend">
                  {{ $t('git.commitAmend') }}
                </button>
                <button class="cd-item danger" @click="runUndoLastCommit">
                  {{ $t('git.undoLastCommit') }}
                </button>
              </div>
            </div>
          </div>

          <!-- Stashes Accordion -->
          <div class="git-section">
            <div class="git-section-header" @click="stashesCollapsed = !stashesCollapsed">
              <Icon :name="stashesCollapsed ? 'chevron-right' : 'chevron-down'" :size="13" class="sec-chev" />
              <span class="sec-title">{{ $t('git.stashes') }}</span>
              <span class="sec-count">{{ gitStore.stashes.length }}</span>
              <button
                class="mini-btn"
                :title="$t('git.stashSave')"
                :aria-label="$t('git.stashSave')"
                @click.stop="stashSaveOpen = true"
              >
                <Icon name="plus" :size="13" />
              </button>
            </div>
            <template v-if="!stashesCollapsed">
              <div v-if="gitStore.stashes.length === 0" class="git-file-empty">{{ $t('git.noStashes') }}</div>
              <div
                v-for="st in gitStore.stashes"
                :key="st.ref"
                class="stash-row"
              >
                <div class="stash-info">
                  <span class="stash-msg" :title="st.message">{{ st.message || st.ref }}</span>
                  <span class="stash-meta">{{ st.branch || 'WIP' }} · {{ formatDate(st.date) }}</span>
                </div>
                <div class="stash-ops">
                  <button class="mini-text-btn" :title="$t('git.stashApply')" @click="applyStash(st.index)">
                    {{ $t('git.apply') }}
                  </button>
                  <button class="mini-text-btn" :title="$t('git.stashPop')" @click="popStash(st.index)">
                    {{ $t('git.pop') }}
                  </button>
                  <button class="mini-btn danger" :title="$t('git.stashDrop')" @click="dropStash(st.index)">
                    <Icon name="trash" :size="12" />
                  </button>
                </div>
              </div>
            </template>
          </div>

          <!-- History Accordion -->
          <div class="git-section">
            <div class="git-section-header" @click="historyCollapsed = !historyCollapsed">
              <Icon :name="historyCollapsed ? 'chevron-right' : 'chevron-down'" :size="13" class="sec-chev" />
              <span class="sec-title">{{ $t('git.history') }}</span>
              <button
                class="mini-text-btn graph-link-btn"
                :title="$t('git.openGraph')"
                @click.stop="openGraphTab"
              >
                {{ $t('git.graphShort') }}
              </button>
            </div>
            <template v-if="!historyCollapsed">
              <div
                v-for="commit in commits"
                :key="commit.hash"
                class="commit-item"
                @click="openGraphTab"
              >
                <span class="commit-hash">{{ commit.hash.slice(0, 7) }}</span>
                <span class="commit-msg" :title="commit.message">{{ commit.message }}</span>
                <span class="commit-meta">{{ commit.author_name }}</span>
              </div>
            </template>
          </div>
        </div>
      </template>
    </template>

    <BranchSwitchConfirm
      v-if="showBranchConfirm"
      :branch="pendingBranch"
      @choice="onBranchConfirmChoice"
    />

    <PromptDialog
      :open="stashSaveOpen"
      :title="$t('git.stashSaveTitle')"
      :placeholder="$t('git.stashMessagePlaceholder')"
      @confirm="onStashSaveConfirm"
      @cancel="stashSaveOpen = false"
    />

    <PromptDialog
      :open="!!renameTargetBranch"
      :title="$t('git.renameBranchTitle', { branch: renameTargetBranch })"
      :placeholder="$t('git.newBranchName')"
      :initial-value="renameTargetBranch"
      @confirm="onRenameBranchConfirm"
      @cancel="renameTargetBranch = ''"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch, nextTick } from 'vue'
import { useI18n } from 'vue-i18n'
import { useProjectStore } from '../../stores/projects'
import { useTabStore } from '../../stores/tabs'
import { useGitStore } from '../../stores/git'
import { useContextMenu } from '../../composables/useContextMenu'
import type { GitConflictChoice } from '@shared/git'
import BranchSwitchConfirm from '../BranchSwitchConfirm.vue'
import PromptDialog from '../ui/PromptDialog.vue'
import Icon from '../ui/Icon.vue'

const { t } = useI18n()
const projectStore = useProjectStore()
const tabStore = useTabStore()
const gitStore = useGitStore()
const { show: showMenu } = useContextMenu()

const activeProject = computed(() => projectStore.activeProject)
const status = computed(() => gitStore.status)
const commits = computed(() => gitStore.commits)

interface GitFile {
  path: string
  indexStatus: string
  workingStatus: string
}

const commitMsg = ref('')
const stagedCollapsed = ref(false)
const changesCollapsed = ref(false)
const stashesCollapsed = ref(true)
const historyCollapsed = ref(false)
const viewTree = ref(false)
const collapsedDirs = ref<Set<string>>(new Set())

const showBranches = ref(false)
const branchFilter = ref('')
const newBranchName = ref('')
const branchSearchRef = ref<HTMLInputElement | null>(null)
const showBranchConfirm = ref(false)
const pendingBranch = ref('')
const renameTargetBranch = ref('')

const commitMenuOpen = ref(false)
const syncMenuOpen = ref(false)
const stashSaveOpen = ref(false)
const armedDiscardPath = ref('')
let armedDiscardTimer: ReturnType<typeof setTimeout> | null = null

const repoStateBannerVisible = computed(() => {
  const s = status.value?.repoState
  return s && s !== 'normal'
})

const repoStateLabel = computed(() => {
  switch (status.value?.repoState) {
    case 'merging': return 'MERGING'
    case 'rebasing': return 'REBASING'
    case 'cherry-picking': return 'CHERRY-PICKING'
    default: return ''
  }
})

const conflictedFiles = computed<GitFile[]>(() => {
  if (!status.value) return []
  const conflictSet = new Set(status.value.conflicted)
  return status.value.files
    .filter((f) => conflictSet.has(f.path) || (f.index === 'U' || f.working_dir === 'U'))
    .map((f) => ({ path: f.path, indexStatus: f.index, workingStatus: f.working_dir }))
})

const stagedFiles = computed<GitFile[]>(() => {
  if (!status.value) return []
  const conflictSet = new Set(conflictedFiles.value.map((c) => c.path))
  return status.value.files
    .filter((f) => !conflictSet.has(f.path) && f.index && f.index !== ' ' && f.index !== '?')
    .map((f) => ({ path: f.path, indexStatus: f.index, workingStatus: f.working_dir }))
})

const unstagedFiles = computed<GitFile[]>(() => {
  if (!status.value) return []
  const conflictSet = new Set(conflictedFiles.value.map((c) => c.path))
  return status.value.files
    .filter((f) => !conflictSet.has(f.path) && f.working_dir && f.working_dir !== ' ')
    .map((f) => ({ path: f.path, indexStatus: f.index, workingStatus: f.working_dir }))
})

interface TreeRow {
  key: string
  name: string
  depth: number
  isDir: boolean
  path?: string
  file?: GitFile
}

function buildTreeRows(files: GitFile[], prefix: string): TreeRow[] {
  interface DirNode {
    dirs: Map<string, DirNode>
    files: { name: string; file: GitFile }[]
  }
  const root: DirNode = { dirs: new Map(), files: [] }
  for (const f of files) {
    const parts = f.path.split('/')
    let cur = root
    for (let i = 0; i < parts.length - 1; i++) {
      let child = cur.dirs.get(parts[i])
      if (!child) {
        child = { dirs: new Map(), files: [] }
        cur.dirs.set(parts[i], child)
      }
      cur = child
    }
    cur.files.push({ name: parts[parts.length - 1], file: f })
  }

  const out: TreeRow[] = []
  function walk(node: DirNode, parentPath: string, depth: number) {
    const dirNames = [...node.dirs.keys()].sort()
    for (const d of dirNames) {
      const fullKey = parentPath ? `${parentPath}/${d}` : d
      out.push({ key: fullKey, name: d, depth, isDir: true })
      if (!collapsedDirs.value.has(`${prefix}:${fullKey}`)) {
        walk(node.dirs.get(d)!, fullKey, depth + 1)
      }
    }
    const sortedFiles = [...node.files].sort((a, b) => a.name.localeCompare(b.name))
    for (const item of sortedFiles) {
      out.push({
        key: item.file.path,
        name: item.name,
        depth,
        isDir: false,
        path: item.file.path,
        file: item.file
      })
    }
  }
  walk(root, '', 0)
  return out
}

const stagedTreeRows = computed(() => buildTreeRows(stagedFiles.value, 'staged'))
const unstagedTreeRows = computed(() => buildTreeRows(unstagedFiles.value, 'unstaged'))

function toggleDir(key: string) {
  const next = new Set(collapsedDirs.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  collapsedDirs.value = next
}

const filteredLocalBranches = computed(() => {
  const q = branchFilter.value.trim().toLowerCase()
  return gitStore.localBranches.filter((b) => !q || b.toLowerCase().includes(q))
})

const filteredRemoteBranches = computed(() => {
  const q = branchFilter.value.trim().toLowerCase()
  return gitStore.remoteBranches.filter((b) => !q || b.toLowerCase().includes(q))
})

function refreshNow() {
  // 远程项目不跑本地 git（锚点目录是空的）
  if (activeProject.value && !activeProject.value.remote) void gitStore.refreshAll(activeProject.value.path)
}

watch(
  () => [activeProject.value?.path, activeProject.value?.remote?.targetId] as const,
  ([path]) => {
    if (activeProject.value?.remote) return
    void gitStore.refreshAll(path || '')
  },
  { immediate: true }
)

let pollTimer: ReturnType<typeof setInterval> | null = null
function onDocClick() {
  commitMenuOpen.value = false
  syncMenuOpen.value = false
}

onMounted(() => {
  gitStore.bindGlobalListeners()
  pollTimer = setInterval(() => {
    if (!document.hidden && activeProject.value && !activeProject.value.remote) {
      void gitStore.refreshAll(activeProject.value.path)
    }
  }, 4000)
  window.addEventListener('focus', refreshNow)
  window.addEventListener('click', onDocClick)
})

onUnmounted(() => {
  if (pollTimer) clearInterval(pollTimer)
  if (armedDiscardTimer) clearTimeout(armedDiscardTimer)
  window.removeEventListener('focus', refreshNow)
  window.removeEventListener('click', onDocClick)
})

const runFetch = () =>
  gitStore.runAction(async () => {
    await window.electronAPI.gitFetch(activeProject.value!.path)
    window.dispatchEvent(new CustomEvent('mir-notification', { detail: { type: 'info', text: t('git.fetchDone') } }))
  }, t('git.fetching'))

const runPull = () =>
  gitStore.runAction(async () => {
    await window.electronAPI.gitPull(activeProject.value!.path)
    window.dispatchEvent(new CustomEvent('mir-notification', { detail: { type: 'success', text: t('git.pullDone') } }))
  }, t('git.pulling'))

const runPullRebase = () =>
  gitStore.runAction(async () => {
    await window.electronAPI.gitPullRebase(activeProject.value!.path)
    window.dispatchEvent(new CustomEvent('mir-notification', { detail: { type: 'success', text: t('git.pullDone') } }))
  }, t('git.pullingRebase'))

const runPushOrPublish = () =>
  gitStore.runAction(async () => {
    const s = status.value
    if (s && !s.tracking && s.branch) {
      await window.electronAPI.gitPushSetUpstream(activeProject.value!.path, s.branch)
    } else {
      await window.electronAPI.gitPush(activeProject.value!.path)
    }
    window.dispatchEvent(new CustomEvent('mir-notification', { detail: { type: 'success', text: t('git.pushDone') } }))
  }, t('git.pushing'))

async function runCommit() {
  if (!commitMsg.value.trim() || !activeProject.value) return
  const msg = commitMsg.value.trim()
  const ok = await gitStore.runAction(async () => {
    await window.electronAPI.gitCommit(activeProject.value!.path, msg)
    window.dispatchEvent(new CustomEvent('mir-notification', { detail: { type: 'success', text: t('git.commitDone') } }))
    return true
  }, t('git.committing'))
  if (ok) commitMsg.value = ''
}

async function runCommitAndPush() {
  commitMenuOpen.value = false
  if (!commitMsg.value.trim() || !activeProject.value) return
  const msg = commitMsg.value.trim()
  const ok = await gitStore.runAction(async () => {
    await window.electronAPI.gitCommit(activeProject.value!.path, msg)
    const s = status.value
    if (s && !s.tracking && s.branch) {
      await window.electronAPI.gitPushSetUpstream(activeProject.value!.path, s.branch)
    } else {
      await window.electronAPI.gitPush(activeProject.value!.path)
    }
    window.dispatchEvent(new CustomEvent('mir-notification', { detail: { type: 'success', text: t('git.pushDone') } }))
    return true
  }, t('git.committing'))
  if (ok) commitMsg.value = ''
}

async function runCommitAmend() {
  commitMenuOpen.value = false
  if (!commitMsg.value.trim() || !activeProject.value) return
  const msg = commitMsg.value.trim()
  const ok = await gitStore.runAction(async () => {
    await window.electronAPI.gitCommitAmend(activeProject.value!.path, msg)
    return true
  }, t('git.amending'))
  if (ok) commitMsg.value = ''
}

async function runUndoLastCommit() {
  commitMenuOpen.value = false
  if (!activeProject.value) return
  await gitStore.runAction(
    () => window.electronAPI.gitUndoLastCommit(activeProject.value!.path),
    t('git.undoingCommit')
  )
}

async function runRebaseContinue() {
  if (!activeProject.value) return
  await gitStore.runAction(
    () => window.electronAPI.gitRebaseContinue(activeProject.value!.path),
    t('git.continuing')
  )
}

async function runStateAbort() {
  if (!activeProject.value) return
  if (status.value?.repoState === 'rebasing') {
    await gitStore.runAction(
      () => window.electronAPI.gitRebaseAbort(activeProject.value!.path),
      t('git.aborting')
    )
  } else {
    await gitStore.runAction(
      () => window.electronAPI.gitMergeAbort(activeProject.value!.path),
      t('git.aborting')
    )
  }
}

async function stageFile(fp: string) {
  await gitStore.runAction(() => window.electronAPI.gitStage(activeProject.value!.path, fp), t('git.staging', { file: fp }))
}

async function unstageFile(fp: string) {
  await gitStore.runAction(() => window.electronAPI.gitUnstage(activeProject.value!.path, fp), t('git.unstaging', { file: fp }))
}

async function stageAll() {
  await gitStore.runAction(() => window.electronAPI.gitStageAll(activeProject.value!.path), t('git.staging', { file: 'all' }))
}

async function unstageAll() {
  await gitStore.runAction(() => window.electronAPI.gitUnstageAll(activeProject.value!.path), t('git.unstaging', { file: 'all' }))
}

async function discardFileWithConfirm(fp: string) {
  if (armedDiscardPath.value !== fp) {
    armedDiscardPath.value = fp
    if (armedDiscardTimer) clearTimeout(armedDiscardTimer)
    armedDiscardTimer = setTimeout(() => {
      armedDiscardPath.value = ''
    }, 2500)
    return
  }
  armedDiscardPath.value = ''
  await gitStore.runAction(
    () => window.electronAPI.gitDiscardFiles(activeProject.value!.path, [fp]),
    t('git.discarding')
  )
}

async function resolveFile(fp: string, choice: GitConflictChoice) {
  await gitStore.runAction(
    () => window.electronAPI.gitResolveConflict(activeProject.value!.path, fp, choice),
    t('git.resolving')
  )
}

async function viewDiff(fp: string, staged: boolean) {
  if (!activeProject.value) return
  await tabStore.addTab(activeProject.value.id, 'diff', {
    title: fp,
    diffFilePath: fp,
    diffStaged: staged,
    diffMode: staged ? 'staged' : 'working'
  })
}

async function openGraphTab() {
  if (!activeProject.value) return
  await tabStore.addTab(activeProject.value.id, 'git-graph', {
    title: t('git.graphTitle')
  })
}

function showFileMenu(e: MouseEvent, f: GitFile, staged: boolean, conflicted: boolean) {
  if (!activeProject.value) return
  const fullPath = `${activeProject.value.path}/${f.path}`
  // 远程项目的 fullPath 在本地锚点下（本地没这个文件），showItemInFolder 只会开个空目录。
  const isRemote = Boolean(activeProject.value.remote)
  const items: { label: string; icon: string; action: () => void | Promise<void> }[] = [
    {
      label: t('git.openFile'),
      icon: 'file',
      action: () => {
        void tabStore.addTab(activeProject.value!.id, 'file', {
          title: f.path.split('/').pop() || f.path,
          filePath: fullPath
        })
      }
    },
    { label: t('git.viewDiff'), icon: 'diff', action: () => { void viewDiff(f.path, staged) } },
    {
      label: staged ? t('git.unstage') : t('git.stage'),
      icon: staged ? 'minus' : 'plus',
      action: () => { void (staged ? unstageFile(f.path) : stageFile(f.path)) }
    },
    ...(isRemote
      ? []
      : [
          {
            label: t('git.revealInFinder'),
            icon: 'folder-open',
            action: () => { void window.electronAPI.showItemInFolder(fullPath) }
          }
        ]),
    { label: t('fileTree.copyPath'), icon: 'copy', action: () => { void navigator.clipboard.writeText(f.path) } }
  ]

  if (!staged && !conflicted) {
    items.push({
      label: t('git.discard'),
      icon: 'rotate',
      action: () => {
        void gitStore.runAction(
          () => window.electronAPI.gitDiscardFiles(activeProject.value!.path, [f.path]),
          t('git.discarding')
        )
      }
    })
  }
  showMenu(e, items)
}

async function toggleBranchPopover() {
  showBranches.value = !showBranches.value
  if (showBranches.value && activeProject.value) {
    branchFilter.value = ''
    await gitStore.loadBranches(activeProject.value.path)
    await nextTick()
    branchSearchRef.value?.focus()
  }
}

async function checkoutBranch(branch: string) {
  showBranches.value = false
  if (branch === status.value?.branch) return
  const project = activeProject.value
  if (!project) return
  if (gitStore.isDirty) {
    pendingBranch.value = branch
    showBranchConfirm.value = true
    return
  }
  await doCheckout(branch)
}

async function doCheckout(branch: string, mode?: 'stash' | 'discard') {
  const project = activeProject.value
  if (!project) return
  await gitStore.runAction(async () => {
    if (mode === 'stash') {
      await window.electronAPI.gitStashPush(project.path, `WIP before switching to ${branch}`)
      await window.electronAPI.gitCheckout(project.path, branch)
      await window.electronAPI.gitStashPop(project.path).catch((err: unknown) => {
        window.dispatchEvent(new CustomEvent('mir-notification', {
          detail: { type: 'warning', text: err instanceof Error ? err.message : 'Stash pop failed' }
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
  void doCheckout(pendingBranch.value, choice)
}

async function createBranch() {
  if (!newBranchName.value.trim() || !activeProject.value) return
  const name = newBranchName.value.trim()
  showBranches.value = false
  newBranchName.value = ''
  await gitStore.runAction(
    () => window.electronAPI.gitCreateBranch(activeProject.value!.path, name),
    t('git.creatingBranch', { branch: name })
  )
}

async function mergeBranch(name: string) {
  showBranches.value = false
  if (!activeProject.value) return
  await gitStore.runAction(
    () => window.electronAPI.gitMergeBranch(activeProject.value!.path, name),
    t('git.mergingBranch', { branch: name })
  )
}

async function deleteBranch(name: string) {
  if (!activeProject.value) return
  await gitStore.runAction(
    () => window.electronAPI.gitDeleteBranch(activeProject.value!.path, name, false),
    t('git.deletingBranch', { branch: name })
  )
}

function startRenameBranch(name: string) {
  showBranches.value = false
  renameTargetBranch.value = name
}

async function onRenameBranchConfirm(nextName: string) {
  const oldName = renameTargetBranch.value
  renameTargetBranch.value = ''
  const trimmed = nextName.trim()
  if (!oldName || !trimmed || trimmed === oldName || !activeProject.value) return
  await gitStore.runAction(
    () => window.electronAPI.gitRenameBranch(activeProject.value!.path, oldName, trimmed),
    t('git.renamingBranch')
  )
}

function openBranchContextMenu(e: MouseEvent, branch: string, isRemote: boolean) {
  if (isRemote) return
  const items = [
    { label: t('git.switchBranch'), icon: 'git-branch', action: () => checkoutBranch(branch) },
    { label: t('git.renameBranch'), icon: 'edit', action: () => startRenameBranch(branch) }
  ]
  if (branch !== status.value?.branch) {
    items.push(
      { label: t('git.mergeIntoCurrent'), icon: 'plus', action: () => mergeBranch(branch) },
      { label: t('git.deleteBranch'), icon: 'trash', action: () => deleteBranch(branch) }
    )
  }
  showMenu(e, items)
}

async function onStashSaveConfirm(msg: string) {
  stashSaveOpen.value = false
  if (!activeProject.value) return
  await gitStore.runAction(
    () => window.electronAPI.gitStashSave(activeProject.value!.path, msg, true),
    t('git.stashing')
  )
}

async function applyStash(index: number) {
  if (!activeProject.value) return
  await gitStore.runAction(
    () => window.electronAPI.gitStashApply(activeProject.value!.path, index),
    t('git.applyingStash')
  )
}

async function popStash(index: number) {
  if (!activeProject.value) return
  await gitStore.runAction(
    () => window.electronAPI.gitStashPopIndex(activeProject.value!.path, index),
    t('git.poppingStash')
  )
}

async function dropStash(index: number) {
  if (!activeProject.value) return
  await gitStore.runAction(
    () => window.electronAPI.gitStashDrop(activeProject.value!.path, index),
    t('git.droppingStash')
  )
}

function statusClass(s: string): string {
  switch (s) {
    case 'M': return 'status-m'
    case 'A': return 'status-a'
    case 'D': return 'status-d'
    case 'R': return 'status-r'
    case '?': return 'status-u'
    case 'C':
    case 'U': return 'status-c'
    default: return ''
  }
}

function formatDate(d: string): string {
  try {
    return new Date(d).toLocaleDateString()
  } catch {
    return d
  }
}
</script>

<style scoped>
.git-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  font-size: var(--text-xs);
  position: relative;
}

.git-empty {
  padding: 20px;
  color: var(--text-faint);
  text-align: center;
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
  font-size: var(--text-sm);
}

.git-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--border-color);
  flex-shrink: 0;
}

.git-branch {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  background: var(--bg-tertiary);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  cursor: pointer;
  min-width: 0;
  flex: 1;
  color: var(--text-primary);
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease;
}

.git-branch:hover {
  background: var(--bg-hover);
  border-color: var(--border-color);
}

.git-branch-icon {
  display: inline-flex;
  color: var(--text-accent);
  flex-shrink: 0;
}

.branch-name {
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.branch-caret {
  color: var(--text-faint);
  margin-left: auto;
  flex-shrink: 0;
}

.badge-up {
  color: var(--text-success);
  font-size: var(--text-3xs);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.badge-down {
  color: var(--text-warning);
  font-size: var(--text-3xs);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.git-actions {
  display: flex;
  align-items: center;
  gap: 1px;
  flex-shrink: 0;
}

.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border-radius: var(--radius-xs);
  color: var(--text-secondary);
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease, transform var(--transition-fast) ease;
}

.icon-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.icon-btn:active:not(:disabled) {
  transform: scale(0.96);
}

.icon-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

.icon-btn.needs-publish {
  color: var(--text-accent);
}

/* Branch Popover */
.branch-popover-backdrop {
  position: absolute;
  inset: 0;
  z-index: 50;
  background: transparent;
}

.branch-popover {
  position: absolute;
  top: 40px;
  left: 8px;
  right: 8px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-2);
  display: flex;
  flex-direction: column;
  max-height: 360px;
  overflow: hidden;
}

.bp-search-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--border-subtle);
}

.bp-search-icon {
  color: var(--text-faint);
  flex-shrink: 0;
}

.bp-search-input {
  flex: 1;
  background: transparent;
  border: none;
  outline: none;
  font-size: var(--text-xs);
  color: var(--text-primary);
}

.bp-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 4px;
}

.bp-group-title {
  padding: 4px 8px 2px;
  font-size: var(--text-3xs);
  font-weight: 600;
  color: var(--text-faint);
  text-transform: uppercase;
  letter-spacing: 0.4px;
}

.bp-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  border-radius: var(--radius-xs);
  cursor: pointer;
}

.bp-item:hover {
  background: var(--bg-hover);
}

.bp-item.active {
  background: var(--bg-active);
  color: var(--text-accent);
}

.bp-item-icon {
  flex-shrink: 0;
  color: var(--text-faint);
}

.bp-item.active .bp-item-icon {
  color: var(--text-accent);
}

.bp-item-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bp-item-ops {
  display: none;
  align-items: center;
  gap: 2px;
}

.bp-item:hover .bp-item-ops {
  display: flex;
}

.bp-mini-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: var(--radius-xs);
  font-size: var(--text-3xs);
  color: var(--text-secondary);
}

.bp-mini-btn:hover {
  background: var(--bg-tertiary);
  color: var(--text-primary);
}

.bp-mini-btn.danger:hover {
  background: var(--danger-soft);
  color: var(--text-danger);
}

.bp-empty {
  padding: 16px;
  text-align: center;
  color: var(--text-faint);
}

.bp-create-row {
  display: flex;
  gap: 6px;
  padding: 8px;
  border-top: 1px solid var(--border-subtle);
  background: var(--bg-secondary);
}

.bp-create-input {
  flex: 1;
  min-width: 0;
  background: var(--bg-sunken);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-xs);
  padding: 4px 8px;
  font-size: var(--text-xs);
  color: var(--text-primary);
  outline: none;
}

.bp-create-btn {
  padding: 4px 10px;
  border-radius: var(--radius-xs);
  background: var(--accent);
  color: var(--text-on-accent);
  font-size: var(--text-xs);
  font-weight: 500;
}

.bp-create-btn:disabled {
  opacity: 0.45;
}

/* Status Banners */
.git-progress {
  padding: 5px 10px;
  background: var(--accent-soft);
  color: var(--text-accent);
  font-size: var(--text-2xs);
  flex-shrink: 0;
}

.git-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  background: var(--danger-soft);
  color: var(--text-danger);
  font-size: var(--text-2xs);
  flex-shrink: 0;
  word-break: break-word;
}

.err-close {
  color: var(--text-danger);
  flex-shrink: 0;
}

.repo-state-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  background: var(--warning-soft);
  border-bottom: 1px solid var(--border-color);
  flex-shrink: 0;
}

.rsb-left {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text-warning);
  font-weight: 600;
}

.rsb-badge {
  font-size: var(--text-3xs);
  letter-spacing: 0.5px;
}

.rsb-actions {
  display: flex;
  gap: 4px;
}

.rsb-btn {
  padding: 2px 8px;
  border-radius: var(--radius-xs);
  font-size: var(--text-2xs);
  font-weight: 500;
}

.rsb-btn.primary {
  background: var(--accent);
  color: var(--text-on-accent);
}

.rsb-btn.danger {
  background: var(--danger-soft);
  color: var(--text-danger);
}

/* Scrollable body */
.git-scroll-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
}

.changes-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 10px;
  border-bottom: 1px solid var(--border-subtle);
  color: var(--text-faint);
}

.changes-toolbar-label {
  font-size: var(--text-3xs);
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.4px;
}

.view-mode-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border-radius: var(--radius-xs);
  font-size: var(--text-2xs);
  color: var(--text-secondary);
}

.view-mode-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.git-section {
  border-bottom: 1px solid var(--border-subtle);
}

.conflict-section {
  background: var(--danger-soft);
}

.git-section-header {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 5px 8px;
  cursor: pointer;
  color: var(--text-secondary);
  font-size: var(--text-2xs);
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.3px;
}

.conflict-header {
  color: var(--text-danger);
  cursor: default;
}

.git-section-header:hover {
  background: var(--bg-hover);
}

.conflict-header:hover {
  background: transparent;
}

.sec-chev {
  color: var(--text-faint);
  flex-shrink: 0;
}

.sec-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sec-count {
  font-variant-numeric: tabular-nums;
  color: var(--text-faint);
  margin-right: auto;
}

.mini-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: var(--radius-xs);
  color: var(--text-secondary);
  flex-shrink: 0;
}

.mini-btn:hover {
  background: var(--bg-elevated);
  color: var(--text-primary);
}

.mini-btn.danger:hover,
.mini-btn.danger.armed {
  background: var(--danger-soft);
  color: var(--text-danger);
}

.mini-text-btn {
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  font-size: var(--text-3xs);
  color: var(--text-secondary);
  background: var(--bg-tertiary);
}

.mini-text-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.graph-link-btn {
  margin-left: auto;
  text-transform: none;
  font-weight: 500;
}

.git-file {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 3px 8px 3px 14px;
  cursor: pointer;
  min-height: 24px;
}

.git-file:hover {
  background: var(--bg-hover);
}

.git-file.is-dir {
  color: var(--text-secondary);
}

.dir-chev {
  color: var(--text-faint);
  flex-shrink: 0;
}

.dir-icon {
  color: var(--text-faint);
  flex-shrink: 0;
}

.dir-name {
  font-weight: 500;
}

.git-file-status {
  font-family: var(--font-mono);
  font-weight: 700;
  font-size: var(--text-3xs);
  width: 12px;
  text-align: center;
  flex-shrink: 0;
}

.status-m { color: var(--text-warning); }
.status-a { color: var(--text-success); }
.status-d { color: var(--text-danger); }
.status-r { color: var(--text-accent); }
.status-u { color: var(--text-success); }
.status-c { color: var(--text-danger); }

.git-file-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-xs);
}

.file-row-ops {
  display: flex;
  align-items: center;
  gap: 2px;
  opacity: 0;
  transition: opacity var(--transition-fast) ease;
}

.git-file:hover .file-row-ops {
  opacity: 1;
}

.conflict-quick-btns {
  display: flex;
  align-items: center;
  gap: 3px;
}

.git-file-empty {
  padding: 8px 14px;
  color: var(--text-faint);
  font-size: var(--text-2xs);
}

/* Commit Box */
.commit-box {
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  border-bottom: 1px solid var(--border-color);
  position: relative;
}

.commit-input {
  width: 100%;
  resize: vertical;
  font-size: var(--text-xs);
  background: var(--bg-sunken);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  padding: 6px 8px;
  color: var(--text-primary);
  outline: none;
}

.commit-input:focus {
  border-color: var(--accent-ring);
}

.commit-btn-group {
  display: flex;
  position: relative;
}

.commit-btn {
  flex: 1;
  padding: 5px 8px;
  font-size: var(--text-xs);
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}

.commit-more-btn {
  width: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-left: 1px solid rgba(255, 255, 255, 0.18);
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
}

.commit-dropdown {
  position: absolute;
  right: 0;
  top: calc(100% + 4px);
  z-index: 30;
  min-width: 170px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  box-shadow: var(--shadow-2);
  padding: 4px;
  display: flex;
  flex-direction: column;
}

.cd-item {
  text-align: left;
  padding: 6px 8px;
  border-radius: var(--radius-xs);
  font-size: var(--text-xs);
  color: var(--text-primary);
}

.cd-item:hover:not(:disabled) {
  background: var(--bg-hover);
}

.cd-item:disabled {
  opacity: 0.45;
}

.cd-item.danger {
  color: var(--text-danger);
}

/* Stashes */
.stash-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 5px 8px 5px 14px;
}

.stash-row:hover {
  background: var(--bg-hover);
}

.stash-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.stash-msg {
  font-size: var(--text-xs);
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.stash-meta {
  font-size: var(--text-3xs);
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}

.stash-ops {
  display: flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
}

/* History */
.commit-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px 4px 14px;
  cursor: pointer;
}

.commit-item:hover {
  background: var(--bg-hover);
}

.commit-hash {
  font-family: var(--font-mono);
  font-size: var(--text-3xs);
  color: var(--text-accent);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.commit-msg {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-xs);
}

.commit-meta {
  font-size: var(--text-3xs);
  color: var(--text-faint);
  flex-shrink: 0;
  max-width: 68px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
