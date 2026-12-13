import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import type {
  GitBranchInfo,
  GitCommit,
  GitGraphCommit,
  GitGraphQuery,
  GitStashEntry,
  GitStatus
} from '@shared/git'

export const useGitStore = defineStore('git', () => {
  const cwd = ref<string>('')
  const status = ref<GitStatus | null>(null)
  const commits = ref<GitCommit[]>([])
  const branches = ref<GitBranchInfo>({ current: '', all: [] })
  const stashes = ref<GitStashEntry[]>([])
  const graphCommits = ref<GitGraphCommit[]>([])
  const graphHasMore = ref<boolean>(true)
  const graphLoading = ref<boolean>(false)
  const loading = ref<boolean>(false)
  const running = ref<boolean>(false)
  const runningMsg = ref<string>('')
  const errorMsg = ref<string>('')
  const notARepo = ref<boolean>(false)

  const isDirty = computed(() => {
    const s = status.value
    if (!s) return false
    return (
      s.staged.length +
        s.modified.length +
        s.notAdded.length +
        s.deleted.length +
        s.renamed.length +
        s.conflicted.length >
      0
    )
  })

  const localBranches = computed(() =>
    branches.value.all.filter((b) => !b.startsWith('remotes/'))
  )

  const remoteBranches = computed(() =>
    branches.value.all
      .filter((b) => b.startsWith('remotes/'))
      .map((b) => b.replace(/^remotes\//, ''))
  )

  let refreshSeq = 0
  let initializedListeners = false

  function notifyRefreshed() {
    window.dispatchEvent(new CustomEvent('git-refreshed'))
  }

  async function refreshAll(targetCwd?: string) {
    const nextCwd = targetCwd ?? cwd.value
    if (!nextCwd) {
      status.value = null
      commits.value = []
      branches.value = { current: '', all: [] }
      stashes.value = []
      notARepo.value = false
      errorMsg.value = ''
      return
    }
    cwd.value = nextCwd
    const seq = ++refreshSeq
    loading.value = true
    try {
      const s = await window.electronAPI.gitStatus(nextCwd)
      if (seq !== refreshSeq) return
      if (!s) {
        status.value = null
        commits.value = []
        branches.value = { current: '', all: [] }
        stashes.value = []
        notARepo.value = true
        errorMsg.value = ''
        return
      }
      notARepo.value = false
      errorMsg.value = ''
      status.value = s
      const [logRes, branchRes, stashRes] = await Promise.all([
        window.electronAPI.gitLog(nextCwd).catch(() => [] as GitCommit[]),
        window.electronAPI.gitBranches(nextCwd).catch(() => ({ current: s.branch, all: [] })),
        window.electronAPI.gitStashList(nextCwd).catch(() => [] as GitStashEntry[])
      ])
      if (seq !== refreshSeq) return
      commits.value = logRes
      branches.value = branchRes
      stashes.value = stashRes
    } catch (e: unknown) {
      if (seq !== refreshSeq) return
      const msg = e instanceof Error ? e.message : String(e)
      if (/not a git repository/i.test(msg)) {
        status.value = null
        commits.value = []
        stashes.value = []
        notARepo.value = true
        errorMsg.value = ''
      } else {
        errorMsg.value = msg
      }
    } finally {
      if (seq === refreshSeq) loading.value = false
    }
  }

  async function loadBranches(targetCwd?: string) {
    const nextCwd = targetCwd ?? cwd.value
    if (!nextCwd) return
    const b = await window.electronAPI.gitBranches(nextCwd)
    branches.value = b
  }

  async function loadGraph(query: GitGraphQuery = {}, append = false) {
    const targetCwd = cwd.value
    if (!targetCwd) return
    graphLoading.value = true
    const limit = query.limit ?? 80
    const skip = append ? graphCommits.value.length : (query.skip ?? 0)
    try {
      const list = await window.electronAPI.gitLogGraph(targetCwd, {
        ...query,
        limit,
        skip
      })
      if (append) {
        const seen = new Set(graphCommits.value.map((c) => c.hash))
        graphCommits.value = [...graphCommits.value, ...list.filter((c) => !seen.has(c.hash))]
      } else {
        graphCommits.value = list
      }
      graphHasMore.value = list.length >= limit
    } finally {
      graphLoading.value = false
    }
  }

  async function runAction<T>(fn: () => Promise<T>, label: string, refresh = true): Promise<T | undefined> {
    running.value = true
    runningMsg.value = label
    errorMsg.value = ''
    try {
      const res = await fn()
      if (refresh) {
        await refreshAll()
        notifyRefreshed()
      }
      return res
    } catch (e: unknown) {
      errorMsg.value = e instanceof Error ? e.message : String(e)
      return undefined
    } finally {
      running.value = false
      runningMsg.value = ''
    }
  }

  function bindGlobalListeners() {
    if (initializedListeners) return
    initializedListeners = true
    window.addEventListener('git-refreshed', () => {
      if (cwd.value && !running.value) {
        void refreshAll(cwd.value)
      }
    })
  }

  return {
    cwd,
    status,
    commits,
    branches,
    stashes,
    graphCommits,
    graphHasMore,
    graphLoading,
    loading,
    running,
    runningMsg,
    errorMsg,
    notARepo,
    isDirty,
    localBranches,
    remoteBranches,
    refreshAll,
    loadBranches,
    loadGraph,
    runAction,
    notifyRefreshed,
    bindGlobalListeners
  }
})
